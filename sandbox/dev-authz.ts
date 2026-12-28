// A development OAuth 2.1 authorization server with the same rules as the
// web app's (testingbot/web app/services/oauth/*, app/controllers/oauth/*):
//   - RFC 8414 metadata; public clients only (token_endpoint_auth_method none)
//   - RFC 7591 DCR: redirect URIs https, or http on a loopback host; no custom
//     schemes; one site plus loopback; grants authorization_code/refresh_token
//   - Client ID Metadata Documents (https client_id, fetched)
//   - PKCE S256 required; loopback redirect ports ignored (RFC 8252 7.3)
//   - scopes mcp:read mcp:write offline_access, default mcp:read; refresh
//     tokens always issued and rotated, 60 s grace, reuse revokes the family
//   - RFC 9207 iss on the redirect; resource (RFC 8707) must be the MCP URL
//   - RFC 8693 token exchange, RFC 7662 introspection and the usage sink for
//     the MCP server, behind the shared secret
// It is not a security boundary: it exists so `npm run sandbox` and the
// client tests run without the Rails app. When Rails and this disagree,
// Rails is right; tests/clients/profiles.test.ts runs the same client
// profiles against both (set SANDBOX_AUTHZ=rails for the Rails run).
import express, { type Request, type Response } from "express";
import { createHash, randomBytes } from "node:crypto";
import { lookup } from "node:dns/promises";
import https from "node:https";
import { BlockList, type AddressInfo } from "node:net";
import type http from "node:http";

export const SCOPES = ["mcp:read", "mcp:write", "offline_access"] as const;
const ACCESS_TTL_S = 3600;
const EXCHANGE_TTL_S = 300;
const CODE_TTL_MS = 60_000;
const REFRESH_GRACE_MS = 60_000;
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
const EXCHANGE_GRANT = "urn:ietf:params:oauth:grant-type:token-exchange";
export const API_AUDIENCE = "https://api.testingbot.com";
const CIMD_MAX_BYTES = 64 * 1024;

// Addresses a client metadata document may not be fetched from: loopback,
// private, link-local (cloud metadata), CGNAT, multicast and reserved ranges.
const NON_PUBLIC = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 3],
] as const)
  NON_PUBLIC.addSubnet(net, bits, "ipv4");
// IPv4-mapped IPv6 addresses (::ffff:a.b.c.d) are matched by the IPv4 rules.
for (const [net, bits] of [
  ["::", 127],
  ["64:ff9b::", 96],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
] as const)
  NON_PUBLIC.addSubnet(net, bits, "ipv6");
export const isPublicAddress = (address: string, family: number) =>
  !NON_PUBLIC.check(address, family === 6 ? "ipv6" : "ipv4");

// GET a Client ID Metadata Document the way the web app does: https only, the
// host must resolve to public addresses only, the connection goes to the
// address that was checked (no second DNS answer), no redirects, 5 s, 64 KB.
export async function fetchClientDocument(id: string): Promise<unknown> {
  const u = new URL(id);
  if (u.protocol !== "https:" || u.username || u.password) return null;
  const addresses = await lookup(u.hostname.replace(/^\[|\]$/g, ""), { all: true });
  if (!addresses.length || !addresses.every((a) => isPublicAddress(a.address, a.family)))
    return null;
  const pinned = addresses[0];
  return new Promise((resolve) => {
    const req = https.get(
      {
        host: u.hostname,
        servername: u.hostname,
        port: u.port || 443,
        path: u.pathname + u.search,
        headers: { Accept: "application/json" },
        timeout: 5000,
        lookup: (_host, options, cb) =>
          options.all
            ? (cb as any)(null, [pinned])
            : (cb as any)(null, pinned.address, pinned.family),
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          return resolve(null);
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (c: Buffer) => {
          size += c.length;
          if (size > CIMD_MAX_BYTES) {
            req.destroy();
            return resolve(null);
          }
          chunks.push(c);
        });
        res.on("end", () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
          } catch {
            resolve(null);
          }
        });
      }
    );
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve(null));
  });
}

export interface DevUser {
  id: string;
  name: string;
  role: "member" | "viewer"; // a viewer never gets mcp:write (as in Rails)
}
export const DEV_USERS: DevUser[] = [
  { id: "1001", name: "Ada Lovelace (member)", role: "member" },
  { id: "1002", name: "Grace Hopper (viewer, read only)", role: "viewer" },
];

export interface Client {
  client_id: string;
  kind: "dcr" | "cimd";
  client_name?: string;
  redirect_uris: string[];
}
interface Grant {
  id: number;
  user: DevUser;
  client: Client;
  scopes: string[];
  revoked: boolean;
}
interface Token {
  kind: "access" | "refresh";
  grant: Grant;
  aud: string;
  scopes: string[];
  exp: number; // seconds
  revoked: boolean;
  successor?: string;
  rotatedAt?: number;
  exchanged?: boolean;
}

export type AuthzEvent =
  | { type: "metadata" }
  | { type: "register"; client: Client }
  | { type: "register_refused"; error: string; description: string; metadata: unknown }
  | { type: "cimd"; client: Client }
  | { type: "authorize"; client: Client; scopes: string[]; redirect_uri: string }
  | { type: "authorize_refused"; error: string; description: string; client_id?: string }
  | { type: "consent"; client: Client; user: DevUser; scopes: string[]; approved: boolean }
  | { type: "token"; grant: string; client_id?: string; scopes?: string[]; error?: string }
  | { type: "exchange"; sub: string; error?: string }
  | { type: "introspect"; active: boolean }
  | { type: "revoke" }
  | { type: "usage"; events: number };

export interface DevAuthzOptions {
  resourceUrl: string; // the MCP URL tokens are for
  secret: string; // X-TB-Introspect-Secret
  port?: number;
  autoApprove?: string; // user id to approve as without showing the page
  fetchDocument?: (url: string) => Promise<unknown>; // CIMD; default fetch
  onEvent?: (e: AuthzEvent) => void;
}

const digest = (s: string) => createHash("sha256").update(s).digest("hex");
const b64url = (b: Buffer) => b.toString("base64url");
const esc = (s: string) =>
  s.replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!
  );

export function acceptableRedirectUri(value: string): boolean {
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    return false;
  }
  if (!u.hostname || u.hash || u.username || u.password) return false;
  if (u.protocol === "https:") return true;
  return u.protocol === "http:" && LOOPBACK.has(u.hostname.toLowerCase());
}
const isLoopback = (u: URL) => u.protocol === "http:" && LOOPBACK.has(u.hostname.toLowerCase());
export function redirectMatches(registered: string, candidate: string): boolean {
  if (registered === candidate) return true;
  try {
    const r = new URL(registered);
    const c = new URL(candidate);
    return (
      isLoopback(r) &&
      isLoopback(c) &&
      r.hostname === c.hostname &&
      r.pathname === c.pathname &&
      r.search === c.search &&
      !c.hash
    );
  } catch {
    return false;
  }
}
// Rails uses the registrable domain (PublicSuffix.domain), so vscode.dev and
// insiders.vscode.dev are one site. Approximation without the suffix list:
// the last two labels, three under a two-letter country code's second level.
const site = (u: string) => {
  const x = new URL(u);
  if (isLoopback(x)) return "loopback";
  const labels = x.hostname.toLowerCase().split(".");
  const cc2 =
    labels.length > 2 &&
    labels.at(-1)!.length === 2 &&
    /^(co|com|net|org|ac|gov|edu)$/.test(labels.at(-2)!);
  return labels.slice(cc2 ? -3 : -2).join(".");
};

class OAuthError extends Error {
  constructor(
    public error: string,
    public description: string,
    public status = 400
  ) {
    super(description);
  }
}

export async function startDevAuthz(opts: DevAuthzOptions) {
  const clients = new Map<string, Client>();
  const codes = new Map<
    string,
    {
      client_id: string;
      redirect_uri: string;
      challenge: string;
      scopes: string[];
      user: DevUser;
      exp: number;
    }
  >();
  const tokens = new Map<string, Token>(); // digest -> token
  let grantSeq = 0;
  const emit = (e: AuthzEvent) => opts.onEvent?.(e);
  const now = () => Math.floor(Date.now() / 1000);

  const app = express();
  app.disable("x-powered-by");
  app.use(express.urlencoded({ extended: false, limit: "64kb" }));
  app.use(express.json({ limit: "1mb" }));
  let issuer = "";

  const metadata = () => ({
    issuer,
    authorization_endpoint: `${issuer}/oauth/authorize`,
    token_endpoint: `${issuer}/oauth/token`,
    registration_endpoint: `${issuer}/oauth/register`,
    revocation_endpoint: `${issuer}/oauth/revoke`,
    scopes_supported: SCOPES,
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    token_endpoint_auth_methods_supported: ["none"],
    revocation_endpoint_auth_methods_supported: ["none"],
    code_challenge_methods_supported: ["S256"],
    client_id_metadata_document_supported: true,
    authorization_response_iss_parameter_supported: true,
    service_documentation: "https://testingbot.com/support/ai/mcp/remote",
  });
  app.get("/.well-known/oauth-authorization-server", (_req, res) => {
    emit({ type: "metadata" });
    res.json(metadata());
  });

  function validateRedirectUris(value: unknown): string[] {
    const uris = [...new Set((Array.isArray(value) ? value : []).map(String))];
    if (!uris.length) throw new OAuthError("invalid_redirect_uri", "redirect_uris is required.");
    if (uris.length > 10) throw new OAuthError("invalid_redirect_uri", "At most 10 redirect_uris.");
    for (const u of uris)
      if (u.length > 2048 || !acceptableRedirectUri(u))
        throw new OAuthError(
          "invalid_redirect_uri",
          "Each redirect_uri must be https, or http on a loopback address."
        );
    return uris;
  }
  const clean = (v: unknown) =>
    v == null
      ? undefined
      : String(v)
          .replace(/[\p{Cc}]/gu, "")
          .trim()
          .slice(0, 255) || undefined;

  app.post("/oauth/register", (req, res) => {
    const m = (req.body ?? {}) as Record<string, any>;
    try {
      if ((m.token_endpoint_auth_method ?? "none") !== "none")
        throw new OAuthError(
          "invalid_client_metadata",
          'Only public clients (token_endpoint_auth_method "none") are supported.'
        );
      const uris = validateRedirectUris(m.redirect_uris);
      if (new Set(uris.map(site).filter((s) => s !== "loopback")).size > 1)
        throw new OAuthError(
          "invalid_redirect_uri",
          "All redirect_uris must be on one site (plus, optionally, loopback addresses)."
        );
      const grants: string[] = m.grant_types ?? ["authorization_code"];
      if (grants.some((g) => !["authorization_code", "refresh_token"].includes(g)))
        throw new OAuthError(
          "invalid_client_metadata",
          "Only the authorization_code and refresh_token grants are supported."
        );
      const rt: string[] = m.response_types ?? ["code"];
      if (rt.length !== 1 || rt[0] !== "code")
        throw new OAuthError("invalid_client_metadata", 'Only response_type "code" is supported.');
      const client: Client = {
        client_id: `tbc_${b64url(randomBytes(24))}`,
        kind: "dcr",
        client_name: clean(m.client_name),
        redirect_uris: uris,
      };
      clients.set(client.client_id, client);
      emit({ type: "register", client });
      res.status(201).json({
        client_id: client.client_id,
        client_id_issued_at: now(),
        client_name: client.client_name,
        redirect_uris: uris,
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
      });
    } catch (e) {
      const err = e as OAuthError;
      emit({
        type: "register_refused",
        error: err.error,
        description: err.description,
        metadata: m,
      });
      res.status(400).json({ error: err.error, error_description: err.description });
    }
  });

  async function resolveClient(id: string): Promise<Client | null> {
    if (!id || id.length > 191) return null;
    if (!id.startsWith("https://")) return clients.get(id) ?? null;
    const cached = clients.get(id);
    if (cached) return cached;
    try {
      const doc = (await (opts.fetchDocument ?? fetchClientDocument)(id)) as Record<string, any>;
      if (!doc || doc.client_id !== id) return null;
      const methods = [
        doc.token_endpoint_auth_method ?? "none",
        ...(doc.token_endpoint_auth_methods_supported ?? []),
      ];
      if (doc.token_endpoint_auth_method && doc.token_endpoint_auth_method !== "none")
        if (!methods.includes("none")) return null;
      const client: Client = {
        client_id: id,
        kind: "cimd",
        client_name: clean(doc.client_name),
        redirect_uris: validateRedirectUris(doc.redirect_uris),
      };
      clients.set(id, client);
      emit({ type: "cimd", client });
      return client;
    } catch {
      return null;
    }
  }

  // Validates an authorization request. Errors before the redirect URI is
  // trusted render a page; later ones go back to the client (CIMD only, as
  // in Rails: a DCR client's redirect URIs are unverified).
  async function validateFlow(q: Record<string, any>) {
    const client = await resolveClient(String(q.client_id ?? ""));
    if (!client) throw new OAuthError("invalid_client", "Unknown client.");
    const redirect = String(q.redirect_uri ?? "");
    if (!client.redirect_uris.some((r) => redirectMatches(r, redirect)))
      throw new OAuthError("invalid_request", "redirect_uri is not registered for this client.");
    if (q.response_type !== "code")
      throw new OAuthError("unsupported_response_type", 'Only response_type "code" is supported.');
    if (q.code_challenge_method !== "S256")
      throw new OAuthError("invalid_request", "PKCE with code_challenge_method S256 is required.");
    if (!/^[A-Za-z0-9_-]{43,128}$/.test(String(q.code_challenge ?? "")))
      throw new OAuthError("invalid_request", "Malformed code_challenge.");
    if (q.resource && q.resource !== opts.resourceUrl)
      throw new OAuthError("invalid_target", "Unknown resource.");
    const requested = String(q.scope ?? "")
      .split(/\s+/)
      .filter(Boolean);
    const scopes = requested.length ? [...new Set(requested)] : ["mcp:read"];
    if (scopes.some((s) => !(SCOPES as readonly string[]).includes(s)))
      throw new OAuthError("invalid_scope", "Unsupported scope.");
    return { client, redirect, scopes };
  }
  const effectiveScopes = (user: DevUser, scopes: string[]) => {
    const s = new Set(scopes.filter((x) => x !== "mcp:write" || user.role === "member"));
    s.add("mcp:read");
    return SCOPES.filter((x) => s.has(x));
  };
  const callback = (redirect: string, params: Record<string, string | undefined>) => {
    const u = new URL(redirect);
    for (const [k, v] of Object.entries({ ...params, iss: issuer }))
      if (v) u.searchParams.set(k, v);
    return u.toString();
  };

  app.get("/oauth/authorize", async (req, res) => {
    const q = req.query as Record<string, any>;
    let flow;
    try {
      flow = await validateFlow(q);
    } catch (e) {
      const err = e as OAuthError;
      emit({
        type: "authorize_refused",
        error: err.error,
        description: err.description,
        client_id: q.client_id,
      });
      return void res.status(400).type("html").send(errorPage(err));
    }
    emit({
      type: "authorize",
      client: flow.client,
      scopes: flow.scopes,
      redirect_uri: flow.redirect,
    });
    if (opts.autoApprove) return decide(res, q, flow, opts.autoApprove, true);
    res.type("html").send(consentPage(q, flow.client, flow.scopes, flow.redirect));
  });
  app.post("/oauth/authorize", async (req, res) => {
    const q = req.body as Record<string, any>;
    let flow;
    try {
      flow = await validateFlow(q);
    } catch (e) {
      return void res
        .status(400)
        .type("html")
        .send(errorPage(e as OAuthError));
    }
    decide(res, q, flow, String(q.user_id ?? ""), q.decision === "approve");
  });
  function decide(
    res: Response,
    q: Record<string, any>,
    flow: { client: Client; redirect: string; scopes: string[] },
    userId: string,
    approved: boolean
  ) {
    const user = DEV_USERS.find((u) => u.id === userId) ?? DEV_USERS[0];
    const scopes = effectiveScopes(user, flow.scopes);
    emit({ type: "consent", client: flow.client, user, scopes, approved });
    if (!approved)
      return void res.redirect(
        callback(flow.redirect, { error: "access_denied", state: q.state || undefined })
      );
    const code = b64url(randomBytes(32));
    codes.set(digest(code), {
      client_id: flow.client.client_id,
      redirect_uri: flow.redirect,
      challenge: String(q.code_challenge),
      scopes,
      user,
      exp: Date.now() + CODE_TTL_MS,
    });
    res.redirect(callback(flow.redirect, { code, state: q.state || undefined }));
  }

  function mint(grant: Grant, aud = opts.resourceUrl, scopes = grant.scopes, refresh = true) {
    const access = `tbo_at_${b64url(randomBytes(32))}`;
    const exchanged = aud === API_AUDIENCE;
    tokens.set(digest(access), {
      kind: "access",
      grant,
      aud,
      scopes,
      exp: now() + (exchanged ? EXCHANGE_TTL_S : ACCESS_TTL_S),
      revoked: false,
      exchanged,
    });
    const out: Record<string, unknown> = {
      access_token: access,
      token_type: "Bearer",
      expires_in: exchanged ? EXCHANGE_TTL_S : ACCESS_TTL_S,
      scope: scopes.join(" "),
    };
    if (refresh) {
      const rt = `tbo_rt_${b64url(randomBytes(32))}`;
      tokens.set(digest(rt), {
        kind: "refresh",
        grant,
        aud,
        scopes,
        exp: now() + 30 * 86400,
        revoked: false,
      });
      out.refresh_token = rt;
    }
    return { out, access };
  }
  const secretOk = (req: Request) => req.headers["x-tb-introspect-secret"] === opts.secret;

  app.post("/oauth/token", async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const b = req.body as Record<string, string>;
    const fail = (error: string, status = 400) => {
      emit({ type: "token", grant: b.grant_type, client_id: b.client_id, error });
      res.status(status).json({ error });
    };
    try {
      if (b.grant_type === EXCHANGE_GRANT) {
        if (!secretOk(req)) return fail("invalid_client", 401);
        if (b.subject_token_type !== "urn:ietf:params:oauth:token-type:access_token")
          return fail("invalid_request");
        if (b.audience !== API_AUDIENCE) return fail("invalid_target");
        const t = tokens.get(digest(b.subject_token ?? ""));
        if (
          !t ||
          t.kind !== "access" ||
          t.revoked ||
          t.grant.revoked ||
          t.exp < now() ||
          t.exchanged
        )
          return (
            emit({ type: "exchange", sub: "?", error: "invalid_grant" }),
            fail("invalid_grant")
          );
        const asked = String(b.scope ?? "")
          .split(/\s+/)
          .filter(Boolean);
        if (asked.some((s) => !t.scopes.includes(s))) return fail("invalid_scope");
        const { out } = mint(t.grant, API_AUDIENCE, asked.length ? asked : t.scopes, false);
        emit({ type: "exchange", sub: t.grant.user.id });
        return void res.json({
          ...out,
          issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
        });
      }
      const client = await resolveClient(b.client_id ?? "");
      if (!client) return fail("invalid_client", 401);
      if (b.grant_type === "authorization_code") {
        const key = digest(b.code ?? "");
        const c = codes.get(key);
        codes.delete(key); // single use
        if (!c || c.exp < Date.now()) return fail("invalid_grant");
        if (c.client_id !== client.client_id || c.redirect_uri !== b.redirect_uri)
          return fail("invalid_grant");
        if (
          b64url(
            createHash("sha256")
              .update(b.code_verifier ?? "")
              .digest()
          ) !== c.challenge
        )
          return fail("invalid_grant");
        if (b.resource && b.resource !== opts.resourceUrl) return fail("invalid_target");
        const grant: Grant = {
          id: ++grantSeq,
          user: c.user,
          client,
          scopes: c.scopes,
          revoked: false,
        };
        emit({ type: "token", grant: b.grant_type, client_id: client.client_id, scopes: c.scopes });
        return void res.json(mint(grant).out);
      }
      if (b.grant_type === "refresh_token") {
        const t = tokens.get(digest(b.refresh_token ?? ""));
        if (!t || t.kind !== "refresh" || t.grant.client.client_id !== client.client_id)
          return fail("invalid_grant");
        if (t.grant.revoked || t.exp < now()) return fail("invalid_grant");
        if (t.revoked) {
          // Replay: within the grace window a lost response can be retried
          // once; otherwise the whole grant is revoked (reuse detection).
          if (t.rotatedAt && Date.now() - t.rotatedAt < REFRESH_GRACE_MS && t.successor) {
            const succ = tokens.get(t.successor);
            if (succ) succ.revoked = true;
          } else {
            t.grant.revoked = true;
            return fail("invalid_grant");
          }
        }
        t.revoked = true;
        t.rotatedAt = Date.now();
        const { out } = mint(t.grant);
        t.successor = digest(String(out.refresh_token));
        emit({ type: "token", grant: b.grant_type, client_id: client.client_id, scopes: t.scopes });
        return void res.json(out);
      }
      fail("unsupported_grant_type");
    } catch {
      fail("server_error", 500);
    }
  });

  app.post("/oauth/introspect", (req, res) => {
    if (!secretOk(req)) return void res.status(401).json({ error: "invalid_client" });
    const t = tokens.get(digest(String(req.body?.token ?? "")));
    const active = !!t && t.kind === "access" && !t.revoked && !t.grant.revoked && t.exp > now();
    emit({ type: "introspect", active });
    if (!active) return void res.json({ active: false });
    res.json({
      active: true,
      sub: t!.grant.user.id,
      client_id: t!.grant.client.client_id,
      scope: t!.scopes.join(" "),
      aud: t!.aud,
      exp: t!.exp,
      token_type: "Bearer",
      tb_user_role: t!.grant.user.role,
    });
  });
  app.post("/oauth/revoke", (req, res) => {
    const t = tokens.get(digest(String(req.body?.token ?? "")));
    if (t) {
      if (t.kind === "refresh") t.grant.revoked = true;
      t.revoked = true;
    }
    emit({ type: "revoke" });
    res.status(200).json({});
  });
  const usage: any[] = [];
  app.post("/oauth/mcp_usage", (req, res) => {
    if (!secretOk(req)) return void res.status(401).json({});
    const events = Array.isArray(req.body?.events) ? req.body.events : [];
    usage.push(...events);
    emit({ type: "usage", events: events.length });
    res.status(202).json({ accepted: events.length });
  });

  function consentPage(q: Record<string, any>, client: Client, scopes: string[], redirect: string) {
    const hidden = Object.entries(q)
      .filter(([k]) =>
        [
          "response_type",
          "client_id",
          "redirect_uri",
          "code_challenge",
          "code_challenge_method",
          "scope",
          "state",
          "resource",
        ].includes(k)
      )
      .map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(String(v))}">`)
      .join("");
    const users = DEV_USERS.map(
      (u, i) =>
        `<label class="user"><input type="radio" name="user_id" value="${u.id}"${i ? "" : " checked"}> ${esc(u.name)}</label>`
    ).join("");
    const scopeText: Record<string, string> = {
      "mcp:read": "See your account, tests and devices",
      "mcp:write": "Start and control browsers and devices",
      offline_access: "Stay connected",
    };
    return page(
      "Connect to TestingBot",
      `<p class="muted">Sandbox authorization server: the real one is testingbot.com.</p>
      <h1>Connect ${esc(client.client_name ?? "an app")} to TestingBot</h1>
      <p>It will be able to:</p><ul>${scopes.map((s) => `<li>${esc(scopeText[s] ?? s)}</li>`).join("")}</ul>
      <p class="muted">After you approve, you go back to <code>${esc(new URL(redirect).host)}</code>.</p>
      <form method="post" action="/oauth/authorize">${hidden}<fieldset><legend>Sign in as</legend>${users}</fieldset>
      <button name="decision" value="approve" class="primary" id="approve">Approve</button>
      <button name="decision" value="deny" id="deny">Cancel</button></form>`
    );
  }
  function errorPage(e: OAuthError) {
    return page(
      "Authorization error",
      `<h1>This app could not connect</h1><p><code>${esc(e.error)}</code>: ${esc(e.description)}</p>`
    );
  }
  function page(title: string, body: string) {
    return `<!doctype html><html><head><meta charset="utf-8"><title>${esc(title)}</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:34rem;margin:3rem auto;padding:0 1rem;color:#14213d}
h1{font-size:1.4rem}.muted{color:#5c677d;font-size:.9rem}fieldset{border:1px solid #d0d7e2;border-radius:8px;margin:1rem 0}
.user{display:block;padding:.25rem 0}button{font:inherit;padding:.6rem 1.2rem;border-radius:8px;border:1px solid #c5cdd9;background:#fff;margin-right:.5rem;cursor:pointer}
.primary{background:#ff6a00;border-color:#ff6a00;color:#fff}code{background:#f1f4f8;padding:0 .3rem;border-radius:4px}</style>
</head><body>${body}</body></html>`;
  }

  const server: http.Server = await new Promise((r) => {
    const s = app.listen(opts.port ?? 0, "127.0.0.1", () => r(s));
  });
  issuer = `http://localhost:${(server.address() as AddressInfo).port}`;
  return {
    issuer,
    url: issuer,
    introspectUrl: `${issuer}/oauth/introspect`,
    tokenUrl: `${issuer}/oauth/token`,
    usageUrl: `${issuer}/oauth/mcp_usage`,
    clients,
    usage,
    // A ready-made access token, for clients set up with a static header
    // (curl, `claude -p --mcp-config`, Codex bearer_token_env_var).
    issueToken(
      userId = "1001",
      scopes: string[] = ["mcp:read", "mcp:write"],
      clientName = "sandbox token"
    ) {
      const user = DEV_USERS.find((u) => u.id === userId) ?? DEV_USERS[0];
      const client: Client = {
        client_id: `tbc_static_${userId}`,
        kind: "dcr",
        client_name: clientName,
        redirect_uris: [],
      };
      const grant: Grant = {
        id: ++grantSeq,
        user,
        client,
        scopes: effectiveScopes(user, scopes),
        revoked: false,
      };
      return mint(grant, opts.resourceUrl, grant.scopes, false).access;
    },
    // Revoke everything a user holds (simulates "disconnect" in the account).
    revokeUser(id: string) {
      for (const t of tokens.values()) if (t.grant.user.id === id) t.grant.revoked = true;
    },
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}
export type DevAuthz = Awaited<ReturnType<typeof startDevAuthz>>;
