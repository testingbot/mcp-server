// TB-1478 (MCP side): the client's token never leaves this server; the API
// and hub get a token exchanged for them (RFC 8693), cached per client token.
// TB-1483: usage numbers reach the web app, without arguments or typed text.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { handleOf, startHarness, type Harness } from "../harness/harness.js";

let h: Harness;
beforeAll(async () => {
  h = await startHarness({ exchange: true, usage: true, registry: { startWaitMs: 2000 } });
});
afterAll(async () => h?.close());

const ANDROID = { platform: "Android", deviceName: "Pixel 9", app: "tb://calc" };
const flushed = async () => {
  await h.usage!.flush();
};

describe("token exchange", () => {
  it("sends only exchanged tokens to the API and hub, exchanging once per client token", async () => {
    const tok = h.token("6101");
    const { call } = await h.connect(tok);
    const apiBefore = h.api.calls.length;
    const hubBefore = h.hub.calls.length;
    const exBefore = h.authz.exchanges.length;

    expect((await call("getUserInfo")).isError).toBeFalsy();
    const sid = handleOf(await call("startSession", ANDROID));
    await call("typeText", {
      sessionId: sid,
      using: "accessibility id",
      value: "inputA",
      text: "4",
      screenshot: false,
    });
    await call("stopSession", { sessionId: sid });

    const mine = h.authz.exchanges.slice(exBefore).filter((x) => x.subject === tok);
    expect(mine).toHaveLength(1);
    const issued = `Bearer ${mine[0].issued}`;
    const upstream = [...h.api.calls.slice(apiBefore), ...h.hub.calls.slice(hubBefore)]
      .map((c) => c.auth)
      .filter(Boolean);
    expect(upstream.length).toBeGreaterThan(3);
    expect(upstream.every((a) => a === issued)).toBe(true);
    expect(upstream.some((a) => a!.includes(tok))).toBe(false);
  });

  it("refuses an exchanged (API) token at the MCP endpoint", async () => {
    const tok = h.token("6102");
    const { call } = await h.connect(tok);
    await call("getUserInfo");
    const issued = h.authz.exchanges.find((x) => x.subject === tok)!.issued;
    const r = await h.raw(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "getUserInfo", arguments: {} },
      },
      { Authorization: `Bearer ${issued}` }
    );
    expect(r.status).toBe(401);
  });

  it("does not exchange for initialize or tools/list", async () => {
    const before = h.authz.exchanges.length;
    const { client } = await h.connect(h.token("6103"));
    await client.listTools();
    expect(h.authz.exchanges.length).toBe(before);
  });
});

describe("usage numbers", () => {
  it("records each tool call and the resolved start, without arguments", async () => {
    const tok = h.token("6201", { client_id: "tbc_claude" });
    const { call } = await h.connect(tok);
    await flushed();
    const before = h.authz.usage.length;
    const sid = handleOf(await call("startSession", ANDROID));
    await call("typeText", {
      sessionId: sid,
      using: "accessibility id",
      value: "inputA",
      text: "typed-secret-77",
      screenshot: false,
    });
    await call("tap", { sessionId: sid, x: -5, y: -5 }); // fails: off screen or unknown
    await call("stopSession", { sessionId: sid });
    await flushed();

    const ev = h.authz.usage.slice(before);
    const tools = ev.map((e) => e.tool);
    expect(tools).toEqual(
      expect.arrayContaining(["startSession", "session_start", "typeText", "tap", "stopSession"])
    );
    for (const e of ev) {
      expect(e.user_id).toBe(6201);
      expect(e.client).toBe("tbc_claude");
      expect(typeof e.ok).toBe("boolean");
      expect(typeof e.ms).toBe("number");
    }
    // One session hash for every call on the session; it is not the handle.
    const hashes = new Set(ev.filter((e) => e.tool !== "startSession").map((e) => e.session));
    expect(hashes.size).toBe(1);
    expect([...hashes][0]).toMatch(/^[0-9a-f]{16}$/);
    expect(JSON.stringify(ev)).not.toContain(sid);
    expect(JSON.stringify(ev)).not.toContain("typed-secret-77");
    expect(JSON.stringify(ev)).not.toContain("inputA");

    const start = ev.find((e) => e.tool === "session_start")!;
    expect(start.start).toMatchObject({
      kind: "native",
      platform: "android",
      real: true,
      ok: true,
    });
    expect(start.start.ready_ms).toBeGreaterThanOrEqual(0);
  });

  it("records a failed start", async () => {
    h.hub.faults.failStart = { status: 500, message: "no device" };
    try {
      const { call } = await h.connect(h.token("6202"));
      await flushed();
      const before = h.authz.usage.length;
      await call("startSession", ANDROID);
      await flushed();
      const start = h.authz.usage.slice(before).find((e) => e.tool === "session_start");
      expect(start.start).toMatchObject({ ok: false, ready_ms: null });
    } finally {
      h.hub.faults.failStart = undefined;
    }
  });
});
