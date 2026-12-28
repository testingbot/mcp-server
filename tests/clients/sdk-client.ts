// An MCP client that signs in the way real clients do: the MCP SDK's own
// OAuth client (used by Claude Code, VS Code, Cursor, the MCP Inspector and
// many others), with a scripted user on the consent page. A profile sets what
// differs between clients: redirect URI, client metadata, and how they
// identify (DCR or a Client ID Metadata Document).
import {
  Client,
  StreamableHTTPClientTransport,
  UnauthorizedError,
  SdkHttpError,
} from "@modelcontextprotocol/client";
import type {
  OAuthClientProvider,
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthDiscoveryState,
  OAuthTokens,
} from "@modelcontextprotocol/client";

export interface ClientProfile {
  name: string; // e.g. "Claude Code"
  redirectUri: string;
  metadata?: Partial<OAuthClientMetadata>;
  // Client ID Metadata Document: the client_id is this URL and no DCR happens.
  cimdUrl?: string;
}

export interface SignInLog {
  consents: number; // how many times the user saw a consent page
  authorizeUrls: URL[];
  scopesGranted: string[];
}

// Plays the user: opens the authorization URL, approves (as `userId`) and
// returns the code from the redirect, without following it.
export async function approve(authorizationUrl: URL, userId = "1001", decision = "approve") {
  const page = await fetch(authorizationUrl, { redirect: "manual" });
  if (page.status >= 300 && page.status < 400) return new URL(page.headers.get("location")!);
  const html = await page.text();
  if (page.status !== 200) throw new Error(`authorize page ${page.status}: ${html.slice(0, 300)}`);
  const form = new URLSearchParams();
  for (const m of html.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g))
    form.set(
      m[1],
      m[2]
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&amp;/g, "&")
    );
  form.set("user_id", userId);
  form.set("decision", decision);
  const action = new URL("/oauth/authorize", authorizationUrl);
  const res = await fetch(action, { method: "POST", body: form, redirect: "manual" });
  if (res.status !== 302 && res.status !== 303)
    throw new Error(`consent POST ${res.status}: ${(await res.text()).slice(0, 300)}`);
  return new URL(res.headers.get("location")!);
}

export class ScriptedProvider implements OAuthClientProvider {
  info?: OAuthClientInformationMixed;
  saved?: OAuthTokens;
  verifier = "";
  discovery?: OAuthDiscoveryState;
  pendingRedirect?: URL;
  log: SignInLog = { consents: 0, authorizeUrls: [], scopesGranted: [] };
  constructor(
    private profile: ClientProfile,
    private userId = "1001"
  ) {
    if (profile.cimdUrl) this.info = { client_id: profile.cimdUrl };
  }
  get redirectUrl() {
    return this.profile.redirectUri;
  }
  get clientMetadataUrl() {
    return this.profile.cimdUrl;
  }
  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: this.profile.name,
      redirect_uris: [this.profile.redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      ...this.profile.metadata,
    } as OAuthClientMetadata;
  }
  clientInformation() {
    return this.info;
  }
  saveClientInformation(i: OAuthClientInformationMixed) {
    this.info = i;
  }
  tokens() {
    return this.saved;
  }
  saveTokens(t: OAuthTokens) {
    this.saved = t;
    this.log.scopesGranted = (t.scope ?? "").split(" ").filter(Boolean);
  }
  // Real clients implement this: the SDK calls it when a refresh token or a
  // client registration is no longer accepted, then signs in from scratch.
  invalidateCredentials(scope: "all" | "client" | "tokens" | "verifier" | "discovery") {
    if (scope === "all" || scope === "tokens") this.saved = undefined;
    if ((scope === "all" || scope === "client") && !this.profile.cimdUrl) this.info = undefined;
    if (scope === "all" || scope === "verifier") this.verifier = "";
    if (scope === "all" || scope === "discovery") this.discovery = undefined;
  }
  // Kept with the code verifier, so the SDK can check that the callback comes
  // from the authorization server the sign-in started at.
  saveDiscoveryState(state: OAuthDiscoveryState) {
    this.discovery = state;
  }
  discoveryState() {
    return this.discovery;
  }
  saveCodeVerifier(v: string) {
    this.verifier = v;
  }
  codeVerifier() {
    return this.verifier;
  }
  async redirectToAuthorization(url: URL) {
    this.log.authorizeUrls.push(url);
    this.log.consents++;
    this.pendingRedirect = await approve(url, this.userId);
  }
}

// Connects like a real client: on 401 it signs in (the provider approves),
// finishes the code exchange and connects again. Returns the connected client
// and the sign-in log. Step-up (403 insufficient_scope) is handled the same way.
export async function connectWithOAuth(mcpUrl: string, profile: ClientProfile, userId = "1001") {
  const provider = new ScriptedProvider(profile, userId);
  const make = () => new StreamableHTTPClientTransport(new URL(mcpUrl), { authProvider: provider });
  let client = new Client({ name: profile.name, version: "1.0.0" });
  for (let attempt = 0; ; attempt++) {
    const transport = make();
    try {
      await client.connect(transport);
      break;
    } catch (e) {
      if (!(e instanceof UnauthorizedError) || attempt > 2) throw e;
      const code = provider.pendingRedirect?.searchParams.get("code");
      if (!code) throw new Error(`sign-in did not return a code: ${provider.pendingRedirect}`);
      // The whole callback query, not just the code: the SDK checks `iss` (RFC 9207).
      await transport.finishAuth(provider.pendingRedirect!.searchParams);
      client = new Client({ name: profile.name, version: "1.0.0" });
    }
  }
  // A tool call that needs more scope than the token has: the SDK re-runs the
  // authorization with the scope from the 403 (step-up), then we retry.
  async function call(name: string, args: Record<string, unknown> = {}) {
    for (let attempt = 0; ; attempt++) {
      try {
        return (await client.callTool({ name, arguments: args }, { timeout: 120_000 })) as any;
      } catch (e) {
        const stepUp =
          e instanceof UnauthorizedError || (e instanceof SdkHttpError && e.status === 403);
        if (!stepUp || attempt > 1) throw e;
        const code = provider.pendingRedirect?.searchParams.get("code");
        if (!code) throw e;
        const t = make();
        await t.finishAuth(provider.pendingRedirect!.searchParams);
        client = new Client({ name: profile.name, version: "1.0.0" });
        await client.connect(make());
      }
    }
  }
  return { client: () => client, call, provider, log: provider.log };
}
