import { describe, it, expect, vi, beforeEach } from "vitest";
import request from "supertest";
import { createHostedApp, requiredScope } from "../../src/hosted/http-app.js";
import { HOSTED_TOOLS, hostedToolPolicies } from "../../src/hosted/tool-policy.js";
import { RateLimiter } from "../../src/hosted/rate-limit.js";
import { createBearerApi } from "../../src/hosted/bearer-api.js";
import { Introspector } from "../../src/hosted/introspection.js";

const RESOURCE = "https://mcp.testingbot.com/mcp";
const PRM = "https://mcp.testingbot.com/.well-known/oauth-protected-resource/mcp";
const HOST = "mcp.testingbot.com";

const tokens: Record<string, any> = {
  tbo_at_read: { active: true, sub: "1", client_id: "c1", scope: "mcp:read", aud: RESOURCE },
  tbo_at_write: {
    active: true,
    sub: "1",
    client_id: "c1",
    scope: "mcp:read mcp:write",
    aud: RESOURCE,
  },
  tbo_at_other_aud: {
    active: true,
    sub: "1",
    client_id: "c1",
    scope: "mcp:read",
    aud: "https://evil/mcp",
  },
};

function fakeApi() {
  return {
    getBrowsers: vi.fn().mockResolvedValue([{ name: "chrome", version: "120", platform: "WIN11" }]),
    getTests: vi.fn().mockResolvedValue({ data: [], meta: { offset: 0, count: 0, total: 0 } }),
    stopTest: vi.fn().mockResolvedValue({ success: true }),
  };
}

let api: any;
let apiTokens: Array<string | null>;

function makeApp(extra: Record<string, any> = {}) {
  apiTokens = [];
  return createHostedApp({
    resourceUrl: RESOURCE,
    issuer: "https://testingbot.com",
    apiBase: "https://api.testingbot.com",
    allowedHosts: [HOST],
    introspector: { introspect: async (t: string) => tokens[t] ?? { active: false } },
    apiFactory: (token) => {
      apiTokens.push(token);
      return api;
    },
    ...extra,
  });
}

const rpc = (method: string, params: any = {}, id = 1) => ({ jsonrpc: "2.0", id, method, params });
const call = (name: string, args: any = {}) => rpc("tools/call", { name, arguments: args });

function post(app: any, body: any, token?: string) {
  const r = request(app)
    .post("/mcp")
    .set("Host", HOST)
    .set("Accept", "application/json, text/event-stream")
    .set("Content-Type", "application/json");
  if (token) r.set("Authorization", `Bearer ${token}`);
  return r.send(body);
}

describe("hosted MCP HTTP app", () => {
  beforeEach(() => {
    api = fakeApi();
  });

  it("serves protected resource metadata at both well-known paths", async () => {
    const app = makeApp();
    for (const path of [
      "/.well-known/oauth-protected-resource",
      "/.well-known/oauth-protected-resource/mcp",
    ]) {
      const res = await request(app).get(path).set("Host", HOST);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        resource: RESOURCE,
        authorization_servers: ["https://testingbot.com"],
        bearer_methods_supported: ["header"],
      });
      expect(res.body.scopes_supported).toEqual(["mcp:read", "mcp:write"]);
    }
  });

  it("answers GET and DELETE /mcp with 405 (stateless, no SSE stream)", async () => {
    const app = makeApp();
    expect((await request(app).get("/mcp").set("Host", HOST)).status).toBe(405);
    expect((await request(app).delete("/mcp").set("Host", HOST)).status).toBe(405);
  });

  it("refuses a foreign Host header", async () => {
    const res = await request(makeApp()).post("/mcp").set("Host", "evil.example").send(rpc("ping"));
    expect(res.status).toBe(421);
  });

  it("lets initialize and tools/list through without a token, with annotations", async () => {
    const app = makeApp();
    const init = await post(
      app,
      rpc("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "t", version: "1" },
      })
    );
    expect(init.status).toBe(200);
    expect(init.body.result.instructions.length).toBeGreaterThan(100);
    expect(init.headers["mcp-session-id"]).toBeUndefined();

    const list = await post(app, rpc("tools/list"));
    expect(list.status).toBe(200);
    const names = list.body.result.tools.map((t: any) => t.name);
    expect(names).toContain("getTests");
    expect(names).not.toContain("tb_login");
    expect(names).not.toContain("uploadFile");
    expect(names).not.toContain("startTunnel");
    expect(names).not.toContain("deleteTest");
    const getTests = list.body.result.tools.find((t: any) => t.name === "getTests");
    expect(getTests.annotations.readOnlyHint).toBe(true);
    expect(getTests.inputSchema.type).toBe("object");
    const stop = list.body.result.tools.find((t: any) => t.name === "stopTest");
    expect(stop.annotations.readOnlyHint).toBe(false);
  });

  it("runs a public tool without a token, sending no credentials upstream", async () => {
    const res = await post(makeApp(), call("getBrowsers"));
    expect(res.status).toBe(200);
    expect(res.body.result.isError).toBeFalsy();
    expect(apiTokens).toEqual([null]);
  });

  it("answers a protected tools/call without a token with 401 + resource_metadata", async () => {
    const res = await post(makeApp(), call("getTests"));
    expect(res.status).toBe(401);
    const www = res.headers["www-authenticate"];
    expect(www).toContain('error="invalid_token"');
    expect(www).toContain(`resource_metadata="${PRM}"`);
    expect(api.getTests).not.toHaveBeenCalled();
  });

  it("answers an inactive token with 401, even for public calls", async () => {
    expect((await post(makeApp(), call("getTests"), "tbo_at_dead")).status).toBe(401);
    expect((await post(makeApp(), rpc("tools/list"), "tbo_at_dead")).status).toBe(401);
  });

  it("refuses a token issued for another resource", async () => {
    expect((await post(makeApp(), call("getTests"), "tbo_at_other_aud")).status).toBe(401);
  });

  it("runs a read tool with mcp:read and forwards the bearer", async () => {
    const res = await post(makeApp(), call("getTests"), "tbo_at_read");
    expect(res.status).toBe(200);
    expect(api.getTests).toHaveBeenCalled();
    expect(apiTokens).toEqual(["tbo_at_read"]);
  });

  it("steps up a write tool with a read-only token: 403 insufficient_scope", async () => {
    const res = await post(makeApp(), call("stopTest", { sessionId: "abc" }), "tbo_at_read");
    expect(res.status).toBe(403);
    expect(res.headers["www-authenticate"]).toContain('error="insufficient_scope"');
    expect(res.headers["www-authenticate"]).toContain('scope="mcp:read mcp:write"');
    expect(api.stopTest).not.toHaveBeenCalled();
  });

  it("runs a write tool with mcp:write", async () => {
    const res = await post(makeApp(), call("stopTest", { sessionId: "abc" }), "tbo_at_write");
    expect(res.status).toBe(200);
    expect(api.stopTest).toHaveBeenCalled();
  });

  it("checks the strictest scope across a batch", () => {
    const policies = hostedToolPolicies({});
    expect(requiredScope([call("getBrowsers"), call("stopTest")], policies)).toBe("mcp:write");
    expect(requiredScope([rpc("tools/list"), call("getTests")], policies)).toBe("mcp:read");
    expect(requiredScope(call("nope"), policies)).toBe("public");
  });

  it("rate limits per grant", async () => {
    const app = makeApp({ rateLimiter: new RateLimiter(2, 60_000) });
    expect((await post(app, call("getTests"), "tbo_at_read")).status).toBe(200);
    expect((await post(app, call("getTests"), "tbo_at_read")).status).toBe(200);
    const third = await post(app, call("getTests"), "tbo_at_read");
    expect(third.status).toBe(429);
    expect(third.headers["retry-after"]).toBeDefined();
  });

  it("returns 503 when introspection is down (fails closed)", async () => {
    const app = makeApp({
      introspector: {
        introspect: async () => {
          throw new Error("down");
        },
      },
    });
    expect((await post(app, call("getTests"), "tbo_at_read")).status).toBe(503);
  });

  it("refuses a local flowsPath in uploadMaestroFlows", async () => {
    const res = await post(
      makeApp(),
      call("uploadMaestroFlows", { projectId: 1, flowsPath: "/etc" }),
      "tbo_at_write"
    );
    expect(res.status).toBe(200);
    expect(res.body.result.isError).toBe(true);
    expect(res.body.result.content[0].text).toContain("unknown argument `flowsPath`");
  });

  it("serves OpenAI's domain-verification token only when one is configured", async () => {
    const get = (app: any) =>
      request(app).get("/.well-known/openai-apps-challenge").set("Host", HOST);
    const res = await get(makeApp({ openaiAppsChallenge: " tok-123\n" }));
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toMatch(/^text\/plain/);
    expect(res.text).toBe("tok-123");
    expect((await get(makeApp())).status).toBe(404);
    expect((await get(makeApp({ openaiAppsChallenge: "" }))).status).toBe(404);
  });

  it("caps tool execution time", async () => {
    api.getTests = vi.fn(() => new Promise(() => {}));
    const res = await post(makeApp({ toolTimeoutMs: 50 }), call("getTests"), "tbo_at_read");
    expect(res.body.result.isError).toBe(true);
    expect(res.body.result.content[0].text).toMatch(/did not finish/);
  });

  it("offers the delete tools only behind MCP_HOSTED_DESTRUCTIVE_TOOLS=1", () => {
    expect(Object.keys(hostedToolPolicies({}))).not.toContain("deleteTest");
    const p = hostedToolPolicies({ MCP_HOSTED_DESTRUCTIVE_TOOLS: "1" });
    expect(p.deleteTest.destructive).toBe(true);
    // Only the delete* tools are held back; the other destructive ones
    // (stopping, cancelling, overwriting) are offered with destructiveHint.
    expect(
      Object.keys(HOSTED_TOOLS)
        .filter((n) => HOSTED_TOOLS[n].destructive)
        .sort()
    ).toEqual(["cancelMaestroRun", "stopSession", "stopTest", "updateTest", "uploadMaestroFlows"]);
  });

  it("offers the script tools only behind MCP_HOSTED_EXECUTE_SCRIPT=1", () => {
    expect(Object.keys(hostedToolPolicies({}))).not.toContain("executeScript");
    expect(Object.keys(hostedToolPolicies({}))).not.toContain("runDesktopScript");
    const p = hostedToolPolicies({ MCP_HOSTED_EXECUTE_SCRIPT: "1" });
    expect(p.executeScript).toMatchObject({ scope: "mcp:write", openWorld: true });
    expect(p.runDesktopScript).toMatchObject({ scope: "mcp:write", destructive: true });
    expect(p.deleteTest).toBeUndefined();
  });
});

describe("bearer API client", () => {
  it("sends Bearer instead of Basic and never reads local credentials", async () => {
    const client = createBearerApi("tbo_at_x", "http://127.0.0.1:9");
    const seen: any[] = [];
    // Replace the network call underneath the patched _send.
    const proto = Object.getPrototypeOf(client);
    const spy = vi.spyOn(proto, "_send").mockImplementation(function (opts: any) {
      seen.push(opts);
      return Promise.resolve({});
    });
    const fresh = createBearerApi("tbo_at_x", "http://127.0.0.1:9");
    await fresh.request({ method: "GET", url: "/tests" });
    spy.mockRestore();
    expect(seen[0].auth).toBeUndefined();
    expect(seen[0].headers.Authorization).toBe("Bearer tbo_at_x");
    expect(seen[0].url).toBe("http://127.0.0.1:9/v1/tests");
    expect(() => fresh.getAuthenticationHashForSharing("s")).toThrow();
  });
});

// The 2026-07-28 protocol revision: no initialize handshake; every request
// carries its protocol version and client identity in `_meta`, with matching
// MCP-Protocol-Version / Mcp-Method / Mcp-Name headers.
describe("hosted MCP HTTP app, protocol revision 2026-07-28", () => {
  const REVISION = "2026-07-28";
  const envelope = (revision = REVISION) => ({
    "io.modelcontextprotocol/protocolVersion": revision,
    "io.modelcontextprotocol/clientInfo": { name: "t", version: "1" },
    "io.modelcontextprotocol/clientCapabilities": {},
  });

  function modern(
    app: any,
    method: string,
    params: Record<string, any> = {},
    token?: string,
    revision = REVISION
  ) {
    const r = request(app)
      .post("/mcp")
      .set("Host", HOST)
      .set("Accept", "application/json, text/event-stream")
      .set("Content-Type", "application/json")
      .set("MCP-Protocol-Version", revision)
      .set("Mcp-Method", method);
    if (params.name) r.set("Mcp-Name", params.name);
    if (token) r.set("Authorization", `Bearer ${token}`);
    return r.send(rpc(method, { ...params, _meta: envelope(revision) }));
  }
  const modernCall = (app: any, name: string, args: any = {}, token?: string) =>
    modern(app, "tools/call", { name, arguments: args }, token);

  beforeEach(() => {
    api = fakeApi();
    tokens.tbo_at_viewer = {
      active: true,
      sub: "2",
      client_id: "c1",
      scope: "mcp:read",
      aud: RESOURCE,
      tb_user_role: "viewer",
    };
  });

  it("answers server/discover without a token", async () => {
    const res = await modern(makeApp(), "server/discover");
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toContain("application/json");
    expect(res.body.result.supportedVersions).toContain(REVISION);
    expect(res.body.result.capabilities).toMatchObject({ tools: {}, resources: {} });
    expect(res.body.result.instructions.length).toBeGreaterThan(100);
    expect(res.body.result._meta["io.modelcontextprotocol/serverInfo"]).toMatchObject({
      name: "@testingbot/mcp-server",
    });
  });

  it("lists exactly the tools a 2025 client sees", async () => {
    const app = makeApp();
    const legacy = await post(app, rpc("tools/list"));
    const current = await modern(app, "tools/list");
    expect(current.status).toBe(200);
    expect(current.body.result.resultType).toBe("complete");
    expect(legacy.body.result.resultType).toBeUndefined();
    expect(current.body.result.tools).toEqual(legacy.body.result.tools);
    expect(current.body.result.tools.length).toBeGreaterThan(10);
  });

  it("runs a public tool without a token, sending no credentials upstream", async () => {
    const res = await modernCall(makeApp(), "getBrowsers");
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toContain("application/json");
    expect(res.body.result.resultType).toBe("complete");
    expect(res.body.result.isError).toBeFalsy();
    expect(res.body.result.content[0].text).toContain("chrome");
    expect(apiTokens).toEqual([null]);
  });

  it("answers a protected tools/call without a token with 401 + resource_metadata", async () => {
    const res = await modernCall(makeApp(), "getTests");
    expect(res.status).toBe(401);
    expect(res.headers["www-authenticate"]).toContain('error="invalid_token"');
    expect(res.headers["www-authenticate"]).toContain(`resource_metadata="${PRM}"`);
    expect(api.getTests).not.toHaveBeenCalled();
  });

  it("answers an inactive token with 401, even for discovery", async () => {
    expect((await modern(makeApp(), "server/discover", {}, "tbo_at_dead")).status).toBe(401);
    expect((await modern(makeApp(), "tools/list", {}, "tbo_at_dead")).status).toBe(401);
  });

  it("needs a token for everything when public discovery is off", async () => {
    const app = makeApp({ publicDiscovery: false });
    expect((await modern(app, "server/discover")).status).toBe(401);
    expect((await modern(app, "server/discover", {}, "tbo_at_read")).status).toBe(200);
  });

  it("runs a read tool with mcp:read and forwards the bearer", async () => {
    const res = await modernCall(makeApp(), "getTests", {}, "tbo_at_read");
    expect(res.status).toBe(200);
    expect(res.body.result.isError).toBeFalsy();
    expect(api.getTests).toHaveBeenCalled();
    expect(apiTokens).toEqual(["tbo_at_read"]);
  });

  it("steps up a write tool with a read-only token: 403 insufficient_scope", async () => {
    const res = await modernCall(makeApp(), "stopTest", { sessionId: "abc" }, "tbo_at_read");
    expect(res.status).toBe(403);
    expect(res.headers["www-authenticate"]).toContain('error="insufficient_scope"');
    expect(api.stopTest).not.toHaveBeenCalled();
  });

  it("runs a write tool with mcp:write", async () => {
    const res = await modernCall(makeApp(), "stopTest", { sessionId: "abc" }, "tbo_at_write");
    expect(res.status).toBe(200);
    expect(res.body.result.isError).toBeFalsy();
    expect(api.stopTest).toHaveBeenCalled();
  });

  it("tells a Viewer about their role as a complete tool result", async () => {
    const app = makeApp();
    const res = await modernCall(app, "stopTest", { sessionId: "abc" }, "tbo_at_viewer");
    expect(res.status).toBe(200);
    expect(res.body.result).toMatchObject({ resultType: "complete", isError: true });
    expect(res.body.result.content[0].text).toContain("Viewer");
    // The 2025 answer is the same result without the 2026-only field.
    const legacy = await post(app, call("stopTest", { sessionId: "abc" }), "tbo_at_viewer");
    expect(legacy.status).toBe(200);
    expect(legacy.body.result.resultType).toBeUndefined();
    expect(legacy.body.result.content).toEqual(res.body.result.content);
    expect(api.stopTest).not.toHaveBeenCalled();
  });

  it("reports invalid arguments and unknown tools as tool errors", async () => {
    const bad = await modernCall(makeApp(), "getTests", { count: "many" }, "tbo_at_read");
    expect(bad.status).toBe(200);
    expect(bad.body.result.isError).toBe(true);
    const unknown = await modernCall(makeApp(), "tb_login", {}, "tbo_at_read");
    expect(unknown.status).toBe(200);
    expect(unknown.body.result.isError).toBe(true);
  });

  it("serves the live-view panel resource", async () => {
    const list = await modern(makeApp(), "resources/list");
    expect(list.status).toBe(200);
    expect(list.body.result.resources).toHaveLength(1);
  });

  it("answers resources/templates/list with an empty list", async () => {
    const list = await modern(makeApp(), "resources/templates/list");
    expect(list.status).toBe(200);
    expect(list.body.result.resourceTemplates).toEqual([]);
  });

  it("identifies itself with a title, website and icon", async () => {
    const res = await modern(makeApp(), "server/discover");
    expect(res.body.result._meta["io.modelcontextprotocol/serverInfo"]).toMatchObject({
      title: "TestingBot",
      websiteUrl: "https://testingbot.com/support/ai/mcp",
      icons: [{ mimeType: "image/png", sizes: ["512x512"] }],
    });
  });

  it("counts tool calls against the rate limit", async () => {
    const app = makeApp({ rateLimiter: new RateLimiter(1, 60_000) });
    expect((await modernCall(app, "getTests", {}, "tbo_at_read")).status).toBe(200);
    const limited = await modernCall(app, "getTests", {}, "tbo_at_read");
    expect(limited.status).toBe(429);
    expect(limited.headers["retry-after"]).toBe("30");
  });

  it("names the revisions it serves when asked for an unknown one", async () => {
    const res = await modern(makeApp(), "tools/list", {}, undefined, "2099-01-01");
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe(-32022);
    expect(res.body.error.data.supported).toContain(REVISION);
  });

  it("refuses a request whose headers disagree with its body", async () => {
    const res = await request(makeApp())
      .post("/mcp")
      .set("Host", HOST)
      .set("Accept", "application/json, text/event-stream")
      .set("Content-Type", "application/json")
      .set("MCP-Protocol-Version", REVISION)
      .set("Mcp-Method", "tools/list")
      .set("Mcp-Name", "getTests")
      .send(rpc("tools/call", { name: "getBrowsers", arguments: {}, _meta: envelope() }));
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe(-32020);
  });

  it("still refuses a foreign Host and a foreign Origin", async () => {
    const app = makeApp();
    const host = await request(app)
      .post("/mcp")
      .set("Host", "evil.example")
      .send(rpc("server/discover", { _meta: envelope() }));
    expect(host.status).toBe(421);
    const origin = await modern(app, "server/discover").set("Origin", "https://evil.example");
    expect(origin.status).toBe(403);
  });
});

describe("Introspector", () => {
  it("caches results for 60 s by token digest and fails closed on errors", async () => {
    let now = 0;
    const fetchImpl = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ active: true, scope: "mcp:read", exp: 10_000 }),
    });
    const i = new Introspector({
      url: "http://x/introspect",
      secret: "s",
      fetchImpl: fetchImpl as any,
      now: () => now,
    });
    await i.introspect("t");
    await i.introspect("t");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl.mock.calls[0][1].headers["X-TB-Introspect-Secret"]).toBe("s");
    now = 61_000;
    await i.introspect("t");
    expect(fetchImpl).toHaveBeenCalledTimes(2);

    const failing = new Introspector({
      url: "http://x",
      secret: "s",
      fetchImpl: vi.fn().mockResolvedValue({ ok: false, status: 500 }) as any,
    });
    await expect(failing.introspect("t")).rejects.toThrow();
  });
});
