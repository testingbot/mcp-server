// Auth, protocol and HTTP hardening of the hosted server, end to end over real
// HTTP: real Express app, real Introspector, fake authorization server.
import http from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startHarness, textOf, type Harness } from "../harness/harness.js";
import { hostedToolPolicy } from "../../src/hosted/tool-policy.js";

let h: Harness;
beforeAll(async () => {
  h = await startHarness({ rateLimit: { capacity: 5, perMs: 60_000 }, introspectTtlMs: 400 });
});
afterAll(async () => h?.close());

const rpc = (method: string, params: unknown = {}, id = 1) => ({
  jsonrpc: "2.0",
  id,
  method,
  params,
});
const callTool = (name: string, args: unknown = {}) => rpc("tools/call", { name, arguments: args });
const init = rpc("initialize", {
  protocolVersion: "2025-06-18",
  capabilities: {},
  clientInfo: { name: "raw", version: "0" },
});

describe("discovery (RFC 9728)", () => {
  it("serves protected resource metadata at the root and path-suffixed URLs", async () => {
    for (const path of [
      "/.well-known/oauth-protected-resource",
      "/.well-known/oauth-protected-resource/mcp",
    ]) {
      const res = await fetch(h.baseUrl + path);
      expect(res.status).toBe(200);
      const prm = await res.json();
      expect(prm).toMatchObject({
        resource: h.resourceUrl,
        authorization_servers: ["http://testingbot.test"],
        bearer_methods_supported: ["header"],
      });
      expect(prm.scopes_supported).toEqual(expect.arrayContaining(["mcp:read", "mcp:write"]));
    }
  });

  it("answers a tool call without a token with 401 and a resource_metadata pointer", async () => {
    const r = await h.raw(callTool("getUserInfo"));
    expect(r.status).toBe(401);
    const www = r.headers.get("www-authenticate") ?? "";
    expect(www).toMatch(/^Bearer /);
    expect(www).toContain(
      `resource_metadata="${h.baseUrl}/.well-known/oauth-protected-resource/mcp"`
    );
  });

  it("lets anyone initialize and call public tools without signing in", async () => {
    expect((await h.raw(init)).status).toBe(200);
    const { call } = await h.connect(null);
    const r = await call("maestroCheatSheet");
    expect(r.isError).toBeFalsy();
  });
});

describe("token validation", () => {
  it("accepts a valid token and forwards it to the REST API as Bearer", async () => {
    const tok = h.token("501");
    const { call } = await h.connect(tok);
    const r = await call("getUserInfo");
    expect(r.isError).toBeFalsy();
    const apiCall = h.api.calls.find((c) => c.path.startsWith("/v1/user"));
    expect(apiCall?.auth).toBe(`Bearer ${tok}`);
  });

  it("refuses a token issued for another resource (audience)", async () => {
    const tok = h.token("502", { aud: "https://other.example/mcp" });
    const r = await h.raw(callTool("getUserInfo"), { Authorization: `Bearer ${tok}` });
    expect(r.status).toBe(401);
    expect(r.headers.get("www-authenticate")).toContain('error="invalid_token"');
  });

  it("refuses a token with no audience", async () => {
    const tok = h.token("502", { aud: undefined });
    const r = await h.raw(callTool("getUserInfo"), { Authorization: `Bearer ${tok}` });
    expect(r.status).toBe(401);
  });

  it("refuses expired, inactive and unknown tokens, even for public tools", async () => {
    const expired = h.token("503", { exp: Math.floor(Date.now() / 1000) - 5 });
    const inactive = h.token("503", { active: false });
    for (const tok of [expired, inactive, "tbo_at_never_issued"]) {
      const r = await h.raw(callTool("getBrowsers"), { Authorization: `Bearer ${tok}` });
      expect(r.status).toBe(401);
    }
  });

  it("refuses Basic and other schemes", async () => {
    const r = await h.raw(callTool("getUserInfo"), { Authorization: "Basic a2V5OnNlY3JldA==" });
    expect(r.status).toBe(401);
    expect(r.headers.get("www-authenticate")).toContain('error="invalid_request"');
  });

  it("gives a read-only token read tools but 403 insufficient_scope on write tools", async () => {
    const tok = h.token("504", { scope: "mcp:read" });
    expect((await h.raw(callTool("getUserInfo"), { Authorization: `Bearer ${tok}` })).status).toBe(
      200
    );
    const w = await h.raw(callTool("startSession", { platform: "WIN11" }), {
      Authorization: `Bearer ${tok}`,
    });
    expect(w.status).toBe(403);
    expect(w.headers.get("www-authenticate")).toContain('error="insufficient_scope"');
    expect(h.hub.calls.filter((c) => c.path === "/session")).toHaveLength(0);
  });

  it("applies the strictest scope in a JSON-RPC batch", async () => {
    const tok = h.token("504", { scope: "mcp:read" });
    const r = await h.raw(
      [callTool("getUserInfo"), { ...callTool("stopSession", { sessionId: "x" }), id: 2 }],
      { Authorization: `Bearer ${tok}` }
    );
    expect(r.status).toBe(403);
  });

  it("sends the shared secret and Host to introspection, and the token only in the body", async () => {
    const tok = h.token("505");
    await h.raw(callTool("getUserInfo"), { Authorization: `Bearer ${tok}` });
    const c = h.authz.calls.find((x) => x.token === tok)!;
    expect(c.secretOk).toBe(true);
    expect(c.host).toBe("testingbot.test");
  });

  it("caches introspection briefly, so a revoked token stops working within the TTL", async () => {
    const tok = h.token("506");
    const before = h.authz.calls.length;
    await h.raw(callTool("getUserInfo"), { Authorization: `Bearer ${tok}` });
    await h.raw(callTool("getUserInfo"), { Authorization: `Bearer ${tok}` });
    expect(h.authz.calls.length - before).toBe(1);
    h.authz.tokens.get(tok)!.active = false; // revoked
    await new Promise((r) => setTimeout(r, 450));
    expect((await h.raw(callTool("getUserInfo"), { Authorization: `Bearer ${tok}` })).status).toBe(
      401
    );
  });

  it("fails closed with 503 when the authorization server is down, and recovers", async () => {
    const tok = h.token("507");
    h.authz.state.mode = "down";
    try {
      const r = await h.raw(callTool("getUserInfo"), { Authorization: `Bearer ${tok}` });
      expect(r.status).toBe(503);
      expect(h.api.calls.some((c) => c.auth === `Bearer ${tok}`)).toBe(false);
    } finally {
      h.authz.state.mode = "up";
    }
    // The outage was not cached as "inactive".
    expect((await h.raw(callTool("getUserInfo"), { Authorization: `Bearer ${tok}` })).status).toBe(
      200
    );
  });

  it("treats a malformed introspection answer as inactive", async () => {
    const tok = h.token("508");
    h.authz.state.mode = "garbage";
    try {
      expect(
        (await h.raw(callTool("getUserInfo"), { Authorization: `Bearer ${tok}` })).status
      ).toBe(401);
    } finally {
      h.authz.state.mode = "up";
    }
  });
});

describe("HTTP hardening", () => {
  it("rejects a foreign Host header (DNS rebinding) with 421", async () => {
    const port = new URL(h.baseUrl).port;
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port,
          path: "/mcp",
          method: "POST",
          headers: { Host: "evil.example", "Content-Type": "application/json" },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        }
      );
      req.on("error", reject);
      req.end(JSON.stringify(init));
    });
    expect(status).toBe(421);
  });

  it("answers GET and DELETE on the endpoint with 405 (stateless, no SSE stream)", async () => {
    for (const method of ["GET", "DELETE"]) {
      const res = await fetch(h.resourceUrl, { method, headers: { Accept: "text/event-stream" } });
      expect(res.status).toBe(405);
      expect(res.headers.get("allow")).toContain("POST");
    }
  });

  it("rejects malformed JSON with a JSON-RPC parse error", async () => {
    const r = await h.raw("{not json");
    expect(r.status).toBe(400);
    expect(r.json.error.code).toBe(-32700);
  });

  it("rejects oversized bodies with 413", async () => {
    const r = await h.raw(callTool("typeText", { sessionId: "x", text: "a".repeat(5_000_000) }));
    expect(r.status).toBe(413);
  });

  it("answers CORS preflight without credentials", async () => {
    const res = await fetch(h.resourceUrl, {
      method: "OPTIONS",
      headers: { Origin: "https://chatgpt.com", "Access-Control-Request-Method": "POST" },
    });
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-credentials")).toBeNull();
    expect(res.headers.get("access-control-expose-headers")).toContain("WWW-Authenticate");
  });

  it("does not advertise the framework", async () => {
    const res = await fetch(`${h.baseUrl}/healthz`);
    expect(res.headers.get("x-powered-by")).toBeNull();
  });

  it("rate-limits tool calls per user and client with 429 + Retry-After", async () => {
    const a = h.token("601");
    const b = h.token("602");
    const statuses: number[] = [];
    for (let i = 0; i < 7; i++)
      statuses.push(
        (await h.raw(callTool("getUserInfo"), { Authorization: `Bearer ${a}` })).status
      );
    expect(statuses.slice(0, 5).every((s) => s === 200)).toBe(true);
    expect(statuses[6]).toBe(429);
    const limited = await h.raw(callTool("getUserInfo"), { Authorization: `Bearer ${a}` });
    expect(limited.headers.get("retry-after")).toBeTruthy();
    // Another user is not affected.
    expect((await h.raw(callTool("getUserInfo"), { Authorization: `Bearer ${b}` })).status).toBe(
      200
    );
  });
});

describe("tool catalogue", () => {
  it("lists every tool with a policy, annotations and an input schema", async () => {
    const { client } = await h.connect(h.token("701"));
    const { tools } = await client.listTools();
    expect(tools.length).toBeGreaterThan(30);
    for (const t of tools) {
      const policy = hostedToolPolicy(t.name);
      expect(policy, `${t.name} has no hosted policy`).toBeDefined();
      expect(t.annotations, `${t.name} annotations`).toBeDefined();
      expect(t.inputSchema.type).toBe("object");
      const write = policy!.scope === "mcp:write";
      expect(t.annotations!.readOnlyHint, `${t.name} readOnlyHint`).toBe(!write);
    }
    for (const name of ["startSession", "getSessionScreenshot", "tap", "typeText", "stopSession"]) {
      expect(tools.map((t) => t.name)).toContain(name);
    }
    // Stopping, cancelling and overwriting are destructive (OpenAI's definition).
    for (const name of ["stopSession", "stopTest", "cancelMaestroRun", "updateTest"]) {
      expect(tools.find((t) => t.name === name)?.annotations?.destructiveHint, name).toBe(true);
    }
  });

  it("does not expose local-only tools (tunnels, local files, share links)", async () => {
    const { client } = await h.connect(h.token("702"));
    const names = (await client.listTools()).tools.map((t) => t.name);
    for (const banned of [
      "startTunnel",
      "stopTunnel",
      "uploadFile",
      "getAuthenticationHashForSharing",
    ]) {
      expect(names).not.toContain(banned);
    }
  });

  it("reports an unknown tool as an error, not a crash", async () => {
    const { call } = await h.connect(h.token("703"));
    const r = await call("noSuchTool").catch((e: Error) => ({
      isError: true,
      content: [{ type: "text", text: e.message }],
    }));
    expect(r.isError).toBe(true);
    expect(textOf(r)).toMatch(/noSuchTool|not found|unknown/i);
  });
});
