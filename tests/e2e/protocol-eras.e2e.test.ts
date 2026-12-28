// One endpoint, two protocol eras: a 2025 client (initialize handshake) and a
// 2026-07-28 client (no handshake, a per-request envelope) get the same hosted
// server over real HTTP: same tools, same auth, same sessions, same upstream
// token handling.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SdkHttpError, type ClientOptions } from "@modelcontextprotocol/client";
import { handleOf, startHarness, textOf, type Harness } from "../harness/harness.js";

let h: Harness;
beforeAll(async () => {
  h = await startHarness({ exchange: true, registry: { startWaitMs: 2000 } });
});
afterAll(async () => h?.close());

const ANDROID = { platform: "Android", deviceName: "Pixel 9", app: "tb://calc" };
const LEGACY: ClientOptions = {};
const PINNED: ClientOptions = { versionNegotiation: { mode: { pin: "2026-07-28" } } };
const AUTO: ClientOptions = { versionNegotiation: { mode: "auto" } };

const ERAS: Array<[string, ClientOptions, "legacy" | "modern"]> = [
  ["2025 (initialize handshake)", LEGACY, "legacy"],
  ["2026-07-28 (pinned)", PINNED, "modern"],
  ["negotiated (auto)", AUTO, "modern"],
];

describe.each(ERAS)("hosted server, protocol era %s", (_label, options, era) => {
  it("connects in the expected era", async () => {
    const { client } = await h.connect(null, undefined, options);
    expect(client.getProtocolEra()).toBe(era);
    expect(client.getServerVersion()?.name).toBe("@testingbot/mcp-server");
    expect(client.getInstructions()).toContain("TestingBot");
  });

  it("lets anyone list tools and call a public tool", async () => {
    const { client, call } = await h.connect(null, undefined, options);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(
      expect.arrayContaining(["getUserInfo", "startSession", "maestroCheatSheet"])
    );
    expect((await call("maestroCheatSheet")).isError).toBeFalsy();
  });

  it("answers a protected tool without a token with 401", async () => {
    const { call } = await h.connect(null, undefined, options);
    const error = await call("getUserInfo").catch((e) => e);
    expect(error).toBeInstanceOf(SdkHttpError);
    expect(error.status).toBe(401);
  });

  it("refuses a write tool on a read-only token with 403", async () => {
    const { call } = await h.connect(h.token("7001", { scope: "mcp:read" }), undefined, options);
    expect((await call("getUserInfo")).isError).toBeFalsy();
    const error = await call("startSession", ANDROID).catch((e) => e);
    expect(String(error?.message ?? error)).toMatch(/403|scope/i);
  });

  it("tells a Viewer about their role instead of asking them to sign in again", async () => {
    const tok = h.token("7002", { scope: "mcp:read", tb_user_role: "viewer" });
    const { call } = await h.connect(tok, undefined, options);
    const r = await call("startSession", ANDROID);
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("Viewer");
  });

  it("runs a whole device session, sending only exchanged tokens upstream", async () => {
    const tok = h.token(`71${era === "legacy" ? "0" : "1"}${options === AUTO ? "1" : "0"}`);
    const { call } = await h.connect(tok, undefined, options);
    const apiBefore = h.api.calls.length;
    const hubBefore = h.hub.calls.length;
    const exBefore = h.authz.exchanges.length;

    expect((await call("getUserInfo")).isError).toBeFalsy();
    const started = await call("startSession", ANDROID);
    expect(started.isError, textOf(started)).toBeFalsy();
    const sid = handleOf(started);
    const typed = await call("typeText", {
      sessionId: sid,
      using: "accessibility id",
      value: "inputA",
      text: "4",
      screenshot: false,
    });
    expect(typed.isError, textOf(typed)).toBeFalsy();
    expect((await call("stopSession", { sessionId: sid })).isError).toBeFalsy();

    const mine = h.authz.exchanges.slice(exBefore).filter((x) => x.subject === tok);
    expect(mine).toHaveLength(1);
    const issued = `Bearer ${mine[0].issued}`;
    const upstream = [...h.api.calls.slice(apiBefore), ...h.hub.calls.slice(hubBefore)]
      .map((c) => c.auth)
      .filter(Boolean);
    expect(upstream.length).toBeGreaterThan(3);
    expect(upstream.every((a) => a === issued)).toBe(true);
  });
});

describe("clients of both eras, same user", () => {
  it("serves identical tool lists", async () => {
    const legacy = await h.connect(null, undefined, LEGACY);
    const modern = await h.connect(null, undefined, PINNED);
    expect((await modern.client.listTools()).tools).toEqual(
      (await legacy.client.listTools()).tools
    );
  });

  it("lets a 2026-07-28 client drive and stop a session a 2025 client started", async () => {
    const tok = h.token("7200");
    const legacy = await h.connect(tok, undefined, LEGACY);
    const modern = await h.connect(tok, undefined, PINNED);
    const sid = handleOf(await legacy.call("startSession", ANDROID));
    const typed = await modern.call("typeText", {
      sessionId: sid,
      using: "accessibility id",
      value: "inputA",
      text: "4",
      screenshot: false,
    });
    expect(typed.isError, textOf(typed)).toBeFalsy();
    expect((await modern.call("stopSession", { sessionId: sid })).isError).toBeFalsy();
  });
});
