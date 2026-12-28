// startSession and getSessionStatus wait for a device. A client that puts a
// progress token on the call gets progress while they wait, over real HTTP,
// in both protocol eras; a call without a token is still one JSON body.
import http from "http";
import type { AddressInfo } from "net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { asksForProgress, createHostedApp } from "../../src/hosted/http-app.js";
import { SessionRegistry } from "../../src/hosted/session-tools.js";

function fakeHub(startDelayMs: number) {
  return vi.fn(async (url: any, init: any) => {
    const path = String(url).replace("https://hub.test/wd/hub", "");
    const ok = (value: unknown) => new Response(JSON.stringify({ value }), { status: 200 });
    if (path === "/session" && init.method === "POST") {
      await new Promise((r) => setTimeout(r, startDelayMs));
      return ok({ sessionId: "hub-123", capabilities: {} });
    }
    return ok(null);
  });
}

let server: http.Server | undefined;
afterEach(async () => {
  await new Promise((r) => (server ? server.close(r) : r(null)));
  server = undefined;
});

async function start(opts: { startDelayMs: number; startWaitMs: number }) {
  const holder: { app?: any } = {};
  server = http.createServer((req, res) => holder.app(req, res));
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
  const host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  const resourceUrl = `http://${host}/mcp`;
  holder.app = createHostedApp({
    resourceUrl,
    issuer: "https://testingbot.com",
    apiBase: "https://api.testingbot.com",
    allowedHosts: ["127.0.0.1"],
    introspector: {
      introspect: async () => ({
        active: true,
        sub: "1001",
        client_id: "c1",
        scope: "mcp:read mcp:write",
        aud: resourceUrl,
      }),
    },
    apiFactory: () => ({ getUserInfo: vi.fn().mockResolvedValue({}) }),
    sessionRegistry: new SessionRegistry({
      hubUrl: "https://hub.test/wd/hub",
      fetchImpl: fakeHub(opts.startDelayMs) as any,
      startWaitMs: opts.startWaitMs,
      startProgressMs: 40,
    }),
  } as any);
  return resourceUrl;
}

async function connect(resourceUrl: string, clientOptions: Record<string, unknown>) {
  const contentTypes: string[] = [];
  const client = new Client({ name: "progress", version: "1" }, clientOptions);
  await client.connect(
    new StreamableHTTPClientTransport(new URL(resourceUrl), {
      requestInit: { headers: { Authorization: "Bearer tok" } },
      fetch: async (input: any, init: any) => {
        const res = await fetch(input, init);
        contentTypes.push(String(res.headers.get("content-type")));
        return res;
      },
    })
  );
  return { client, contentTypes };
}

const ERAS: Array<[string, Record<string, unknown>]> = [
  ["2025 (initialize handshake)", { versionNegotiation: { mode: "legacy" } }],
  ["2026-07-28", { versionNegotiation: { mode: { pin: "2026-07-28" } } }],
];

const textOf = (r: any) => r.content.find((c: any) => c.type === "text").text;

describe.each(ERAS)("hosted progress, %s client", (_label, clientOptions) => {
  it("sends progress while startSession waits, then the result", async () => {
    const url = await start({ startDelayMs: 300, startWaitMs: 2_000 });
    const { client, contentTypes } = await connect(url, clientOptions);
    const updates: any[] = [];
    const r: any = await client.callTool(
      { name: "startSession", arguments: { platform: "Windows", browserName: "chrome" } },
      { onprogress: (p: any) => updates.push(p) }
    );
    expect(r.isError).toBeFalsy();
    expect(textOf(r)).toContain('"status":"ready"');
    expect(updates.length).toBeGreaterThanOrEqual(2);
    expect(updates[0].message).toMatch(/^Waiting for the browser or device to start \(\d+ s\)$/);
    expect(contentTypes.at(-1)).toContain("text/event-stream");
    await client.close();
  });

  it("sends progress while getSessionStatus waits for a slow start", async () => {
    const url = await start({ startDelayMs: 400, startWaitMs: 10 });
    const { client } = await connect(url, clientOptions);
    const started: any = await client.callTool({
      name: "startSession",
      arguments: { platform: "Windows", browserName: "chrome" },
    });
    const { sessionId } = JSON.parse(textOf(started));
    expect(textOf(started)).toContain('"status":"starting"');
    const updates: any[] = [];
    const r: any = await client.callTool(
      { name: "getSessionStatus", arguments: { sessionId } },
      { onprogress: (p: any) => updates.push(p) }
    );
    expect(textOf(r)).toContain('"status":"ready"');
    expect(updates.length).toBeGreaterThanOrEqual(2);
    await client.close();
  });

  it("answers with one JSON body when the call has no progress token", async () => {
    const url = await start({ startDelayMs: 150, startWaitMs: 2_000 });
    const { client, contentTypes } = await connect(url, clientOptions);
    const r: any = await client.callTool({
      name: "startSession",
      arguments: { platform: "Windows", browserName: "chrome" },
    });
    expect(textOf(r)).toContain('"status":"ready"');
    expect(contentTypes.at(-1)).toContain("application/json");
    await client.close();
  });

  it("keeps a tool that sends no progress as JSON, token or not", async () => {
    const url = await start({ startDelayMs: 0, startWaitMs: 10 });
    const { client, contentTypes } = await connect(url, clientOptions);
    await client.callTool(
      { name: "getSessionStatus", arguments: { sessionId: "nope" } },
      { onprogress: () => {} }
    );
    // getSessionStatus may stream for a 2025 client that asked; listing never does.
    await client.listTools();
    expect(contentTypes.at(-1)).toContain("application/json");
    await client.close();
  });
});

describe("asksForProgress", () => {
  const call = (name: string, meta?: any) => ({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, arguments: {}, ...(meta ? { _meta: meta } : {}) },
  });
  it("is true only for a single waiting tool call with a token", () => {
    expect(asksForProgress(call("startSession", { progressToken: 1 }))).toBe(true);
    expect(asksForProgress(call("getSessionStatus", { progressToken: "a" }))).toBe(true);
    expect(asksForProgress(call("startSession"))).toBe(false);
    expect(asksForProgress(call("getTests", { progressToken: 1 }))).toBe(false);
    expect(asksForProgress([call("startSession", { progressToken: 1 })])).toBe(false);
    expect(asksForProgress(null)).toBe(false);
    expect(asksForProgress({ method: "tools/list" })).toBe(false);
  });
});
