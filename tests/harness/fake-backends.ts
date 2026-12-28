// Stand-ins for testingbot.com's RFC 7662 introspection endpoint and for
// api.testingbot.com. Both record every request so tests can assert what the
// hosted server sent (and what it must never send).
import http from "node:http";
import type { AddressInfo } from "node:net";

export interface FakeToken {
  sub: string;
  scope?: string;
  aud?: string;
  client_id?: string;
  exp?: number; // seconds
  active?: boolean;
  tb_user_role?: string; // e.g. "viewer"
}

async function listen(server: http.Server) {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

// The host of an audience URL ("" when it is not a URL).
function hostOf(aud: string): string {
  try {
    return new URL(aud).hostname;
  } catch {
    return "";
  }
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let s = "";
    req.on("data", (c) => (s += c));
    req.on("end", () => resolve(s));
  });
}

export async function startFakeAuthz(secret: string, expectedHost: string) {
  const tokens = new Map<string, FakeToken>();
  const calls: { token: string; host?: string; secretOk: boolean }[] = [];
  const state = { mode: "up" as "up" | "down" | "garbage", delayMs: 0 };
  // RFC 8693 exchanges (subject -> issued) and usage batches received.
  const exchanges: { subject: string; issued: string; host?: string }[] = [];
  const usage: any[] = [];

  const server = http.createServer(async (req, res) => {
    const raw = await readBody(req);
    const authOk =
      req.headers["x-tb-introspect-secret"] === secret && req.headers.host === expectedHost;
    if (req.url?.endsWith("/mcp_usage")) {
      if (!authOk) return void res.writeHead(401).end("{}");
      const events = JSON.parse(raw || "{}").events ?? [];
      usage.push(...events);
      res.writeHead(202, { "Content-Type": "application/json" });
      return void res.end(JSON.stringify({ accepted: events.length }));
    }
    if (req.url?.endsWith("/token")) {
      const b = new URLSearchParams(raw);
      res.setHeader("Content-Type", "application/json");
      if (!authOk) return void res.writeHead(401).end('{"error":"invalid_client"}');
      if (b.get("grant_type") !== "urn:ietf:params:oauth:grant-type:token-exchange")
        return void res.writeHead(400).end('{"error":"unsupported_grant_type"}');
      const subject = b.get("subject_token") ?? "";
      const t = tokens.get(subject);
      // Only active tokens for the MCP resource can be exchanged.
      if (!t || t.active === false || !t.aud || hostOf(t.aud) === "api.testingbot.com")
        return void res.writeHead(400).end('{"error":"invalid_grant"}');
      const issued = `tbo_at_exchanged_${Math.random().toString(36).slice(2)}`;
      tokens.set(issued, { ...t, aud: b.get("audience") ?? "" });
      exchanges.push({ subject, issued, host: req.headers.host });
      return void res.end(
        JSON.stringify({
          access_token: issued,
          issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
          token_type: "Bearer",
          expires_in: 300,
          scope: t.scope ?? "mcp:read mcp:write",
        })
      );
    }
    const body = new URLSearchParams(raw);
    const token = body.get("token") ?? "";
    const secretOk = req.headers["x-tb-introspect-secret"] === secret;
    calls.push({ token, host: req.headers.host, secretOk });
    if (state.delayMs) await new Promise((r) => setTimeout(r, state.delayMs));
    if (state.mode === "down") {
      res.writeHead(502).end("bad gateway");
      return;
    }
    if (state.mode === "garbage") {
      res.writeHead(200, { "Content-Type": "application/json" }).end('{"active":"yes"}');
      return;
    }
    // Like Rails: wrong secret or host gets nothing useful.
    if (!secretOk || req.headers.host !== expectedHost) {
      res.writeHead(401, { "Content-Type": "application/json" }).end('{"active":false}');
      return;
    }
    const t = tokens.get(token);
    const now = Math.floor(Date.now() / 1000);
    const active = !!t && t.active !== false && (t.exp ?? now + 3600) > now;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify(
        active
          ? {
              active: true,
              sub: t.sub,
              scope: t.scope ?? "mcp:read mcp:write",
              aud: t.aud,
              client_id: t.client_id ?? "tbc_test",
              exp: t.exp ?? now + 3600,
              token_type: "Bearer",
              ...(t.tb_user_role && { tb_user_role: t.tb_user_role }),
            }
          : { active: false }
      )
    );
  });
  const url = await listen(server);
  return {
    url: `${url}/oauth/introspect`,
    tokenUrl: `${url}/oauth/token`,
    usageUrl: `${url}/oauth/mcp_usage`,
    exchanges,
    usage,
    tokens,
    calls,
    state,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

// The shape of api.testingbot.com/v1/devices (2026-12).
export const FAKE_DEVICES = [
  { id: 44, name: "iPhone 17 Pro", platform_name: "iOS", version: "26.5", available: false },
  { id: 59, name: "iPhone 15 Pro", platform_name: "iOS", version: "18.6", available: true },
  { id: 61, name: "Pixel 9", platform_name: "Android", version: "16", available: true },
  { id: 62, name: "Galaxy S24", platform_name: "Android", version: "15", available: false },
];

export async function startFakeApi() {
  const calls: { method: string; path: string; auth?: string; body?: string }[] = [];
  const server = http.createServer(async (req, res) => {
    const body = await readBody(req);
    calls.push({
      method: req.method ?? "",
      path: req.url ?? "",
      auth: req.headers.authorization,
      body,
    });
    res.setHeader("Content-Type", "application/json");
    if (!req.headers.authorization?.startsWith("Bearer ")) {
      res.writeHead(401).end('{"error":"Not authorized"}');
      return;
    }
    // The account's tunnels (startSession's tunnel by numeric ID).
    if (req.url?.startsWith("/v1/tunnel/list")) {
      res.end(JSON.stringify([{ id: 7, identifier: "harness-laptop", state: "READY" }]));
      return;
    }
    if (req.url?.startsWith("/v1/devices")) {
      res.end(JSON.stringify(FAKE_DEVICES));
      return;
    }
    // A test's details: the dashboard id the live-view links use.
    const test = /^\/v1\/tests\/([^/?]+)/.exec(req.url ?? "");
    if (test && req.method === "PUT") {
      res.end(JSON.stringify({ success: true }));
      return;
    }
    if (test && req.method === "GET") {
      res.end(
        JSON.stringify({ id: 4242, session_id: decodeURIComponent(test[1]), state: "RUNNING" })
      );
      return;
    }
    if (req.url?.startsWith("/v1/user")) {
      res.end(JSON.stringify({ first_name: "Harness", plan: "Pro", max_concurrent: 5 }));
      return;
    }
    res.end("[]");
  });
  const url = await listen(server);
  return { url, calls, close: () => new Promise<void>((r) => server.close(() => r())) };
}
