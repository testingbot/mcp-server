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
}

async function listen(server: http.Server) {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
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

  const server = http.createServer(async (req, res) => {
    const body = new URLSearchParams(await readBody(req));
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
            }
          : { active: false }
      )
    );
  });
  const url = await listen(server);
  return {
    url: `${url}/oauth/introspect`,
    tokens,
    calls,
    state,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

export async function startFakeApi() {
  const calls: { method: string; path: string; auth?: string }[] = [];
  const server = http.createServer(async (req, res) => {
    await readBody(req);
    calls.push({ method: req.method ?? "", path: req.url ?? "", auth: req.headers.authorization });
    res.setHeader("Content-Type", "application/json");
    if (!req.headers.authorization?.startsWith("Bearer ")) {
      res.writeHead(401).end('{"error":"Not authorized"}');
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
