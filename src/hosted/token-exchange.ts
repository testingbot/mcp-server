// RFC 8693 token exchange (TB-1478): the token a client sends us is for this
// MCP server (aud = the MCP resource) and is never forwarded. For each one we
// get a short-lived token for the TestingBot API and hub from the web app's
// /oauth/token, authenticated with the internal introspection secret, and use
// that upstream. Cached per incoming token until shortly before it expires.
import { introspectFetch, tokenDigest } from "./introspection.js";

export const API_AUDIENCE = "https://api.testingbot.com";
const GRANT = "urn:ietf:params:oauth:grant-type:token-exchange";
const ACCESS_TOKEN = "urn:ietf:params:oauth:token-type:access_token";

export interface TokenExchangerOptions {
  url: string; // https://testingbot.com/oauth/token (internal address)
  secret: string;
  hostHeader?: string;
  audience?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  maxEntries?: number;
}

export class TokenExchangeError extends Error {
  constructor(
    message: string,
    public status: number,
    public error?: string
  ) {
    super(message);
  }
}

export class TokenExchanger {
  private cache = new Map<string, { token: string; until: number }>();
  private inflight = new Map<string, Promise<string>>();
  private opts: Required<Omit<TokenExchangerOptions, "hostHeader">> & { hostHeader?: string };
  exchanges = 0;

  constructor(opts: TokenExchangerOptions) {
    this.opts = {
      audience: API_AUDIENCE,
      fetchImpl: introspectFetch,
      now: Date.now,
      maxEntries: 10_000,
      ...opts,
    };
  }

  async exchange(subject: string): Promise<string> {
    const key = tokenDigest(subject);
    const hit = this.cache.get(key);
    if (hit && hit.until > this.opts.now()) return hit.token;
    const running = this.inflight.get(key);
    if (running) return running;
    const p = this.request(subject, key).finally(() => this.inflight.delete(key));
    this.inflight.set(key, p);
    return p;
  }

  // Forget a token's exchange (after the upstream refused it).
  forget(subject: string) {
    this.cache.delete(tokenDigest(subject));
  }

  private async request(subject: string, key: string): Promise<string> {
    const body = new URLSearchParams({
      grant_type: GRANT,
      subject_token: subject,
      subject_token_type: ACCESS_TOKEN,
      audience: this.opts.audience,
    }).toString();
    let res: Response;
    try {
      res = await this.opts.fetchImpl(this.opts.url, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
          "X-TB-Introspect-Secret": this.opts.secret,
          ...(this.opts.hostHeader ? { Host: this.opts.hostHeader } : {}),
        },
        body,
        signal: AbortSignal.timeout(5000),
      });
    } catch (err: any) {
      throw new TokenExchangeError(`token exchange unreachable: ${err?.message ?? err}`, 502);
    }
    let json: any = null;
    try {
      json = await res.json();
    } catch {
      /* not JSON */
    }
    if (!res.ok || typeof json?.access_token !== "string") {
      // invalid_grant: the client's token is no longer valid (revoked, expired).
      throw new TokenExchangeError(
        `token exchange failed: HTTP ${res.status} ${json?.error ?? ""}`.trim(),
        res.status === 400 && json?.error === "invalid_grant" ? 401 : 502,
        json?.error
      );
    }
    const ttl = Math.max(0, Number(json.expires_in) || 0);
    // Refresh 30 s early, and never cache a token with under 10 s left after that buffer.
    if (ttl > 40) {
      if (this.cache.size >= this.opts.maxEntries) {
        const now = this.opts.now();
        for (const [k, v] of this.cache) if (v.until <= now) this.cache.delete(k);
        if (this.cache.size >= this.opts.maxEntries)
          this.cache.delete(this.cache.keys().next().value!);
      }
      this.cache.set(key, { token: json.access_token, until: this.opts.now() + (ttl - 30) * 1000 });
    }
    this.exchanges++;
    return json.access_token;
  }
}
