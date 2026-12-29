// TB-1475: session handles in Redis. Two server processes share one user's
// sessions, a restart keeps them, the per-user cap holds across processes, and
// another user's handle is still unknown. No credential is ever stored.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Redis } from "ioredis";
import { RedisSessionStore } from "../../src/hosted/session-store.js";
import { handleOf, startHarness, startRedis, textOf, type Harness } from "../harness/harness.js";

const redis = await startRedis();
let h: Harness;
let peek: Redis;
const store = () => new RedisSessionStore(redis!.url);

beforeAll(async () => {
  if (!redis) return;
  h = await startHarness({
    registry: { startWaitMs: 400, maxSessionsPerUser: 2, store: store() },
  });
  peek = new Redis(redis.url);
});
afterAll(async () => {
  await h?.close();
  await peek?.quit();
  await redis?.close();
});

const ANDROID = { platform: "Android", deviceName: "Pixel 9", app: "tb://calc" };

describe.skipIf(!redis)("shared session store (Redis)", () => {
  it("lets a second process drive a session the first one started, with the same element ids", async () => {
    const tok = h.token("8101");
    const a = await h.connect(tok);
    const r = await a.call("startSession", ANDROID);
    expect(r.isError, textOf(r)).toBeFalsy();
    const sid = handleOf(r);
    const els = textOf(await a.call("getSessionElements", { sessionId: sid }));
    const fieldB = els
      .split("\n")
      .find((l) => /EditText/.test(l) && !/e1 /.test(l))!
      .split(" ")[0];

    const replica = await h.replica({ store: store() });
    const b = await replica.connect(tok);
    const t = await b.call("typeText", {
      sessionId: sid,
      elementId: fieldB,
      text: "5",
      screenshot: false,
    });
    expect(t.isError, textOf(t)).toBeFalsy();
    const app = h.hub.native.get(h.hub.created.at(-1)!.id)!;
    expect(app.get("fieldB")!.value).toBe("5");

    // The replica's hub calls carry the caller's token, not a stored one.
    expect(h.hub.calls.filter((c) => c.method === "POST").at(-1)!.auth).toBe(`Bearer ${tok}`);

    // Ids mean the same in every process: a named element keeps its id, and a
    // new id is one no process has given out before.
    const idsOf = (l: string) => [...l.matchAll(/^\s*(e\d+) (.*)$/gm)].map((m) => [m[1], m[2]]);
    const here = idsOf(els);
    const there = idsOf(textOf(await b.call("getSessionElements", { sessionId: sid })));
    const kept = there.filter(([id]) => here.some(([old]) => old === id));
    expect(kept.length).toBeGreaterThan(0);
    const highest = Math.max(...here.map(([id]) => Number(id.slice(1))));
    for (const [id] of there)
      if (!kept.some(([k]) => k === id)) expect(Number(id.slice(1))).toBeGreaterThan(highest);

    // Nothing in Redis holds a token.
    const keys = await peek.keys("tbmcp:*");
    for (const k of keys.filter((k) => k.startsWith("tbmcp:s:"))) {
      const v = (await peek.get(k)) ?? "";
      expect(v).not.toContain("tbo_at_");
      expect(v).not.toMatch(/bearer|basic/i);
    }

    const stop = await b.call("stopSession", { sessionId: sid });
    expect(textOf(stop)).toMatch(/Session stopped/);
    expect(h.hub.deleted).toContain(h.hub.created.at(-1)!.id);
    const again = await a.call("tap", { sessionId: sid, x: 1, y: 1 });
    expect(textOf(again)).toMatch(/stopped/);
    await replica.close();
  });

  it("keeps sessions across a restart instead of stopping them", async () => {
    const tok = h.token("8102");
    const first = await h.replica({ store: store() });
    const a = await first.connect(tok);
    const sid = handleOf(await a.call("startSession", ANDROID));
    const hubId = h.hub.created.at(-1)!.id;

    expect(await first.registry.stopAll()).toBe(0); // shutdown hook: leaves it running
    await first.close();
    expect(h.hub.deleted).not.toContain(hubId);

    const second = await h.replica({ store: store() });
    const b = await second.connect(tok);
    const s = await b.call("getSessionStatus", { sessionId: sid });
    expect(textOf(s)).toMatch(/"status":"ready"/);
    await b.call("stopSession", { sessionId: sid });
    await second.close();
  });

  it("holds the per-user cap across processes, even for concurrent starts", async () => {
    const tok = h.token("8103");
    const r1 = await h.replica({ store: store() });
    const r2 = await h.replica({ store: store() });
    const [a, b] = [await r1.connect(tok), await r2.connect(tok)];
    const results = await Promise.all([
      a.call("startSession", ANDROID),
      b.call("startSession", ANDROID),
      a.call("startSession", ANDROID),
      b.call("startSession", ANDROID),
    ]);
    const ok = results.filter((r) => !r.isError);
    expect(ok).toHaveLength(2);
    expect(results.filter((r) => /already have 2 sessions/.test(textOf(r)))).toHaveLength(2);
    for (const r of ok) await a.call("stopSession", { sessionId: handleOf(r) });
    // Stopped sessions free the slots for the other process too.
    const again = await b.call("startSession", ANDROID);
    expect(again.isError, textOf(again)).toBeFalsy();
    await b.call("stopSession", { sessionId: handleOf(again) });
    await r1.close();
    await r2.close();
  });

  it("never shows one user's session to another, on any process", async () => {
    const alice = await h.connect(h.token("8104"));
    const sid = handleOf(await alice.call("startSession", ANDROID));
    const replica = await h.replica({ store: store() });
    const mallory = await replica.connect(h.token("8105"));
    for (const [tool, args] of [
      ["getSessionStatus", {}],
      ["tap", { x: 1, y: 1 }],
      ["stopSession", {}],
    ] as const) {
      const r = await mallory.call(tool, { sessionId: sid, ...args });
      expect(r.isError).toBe(true);
      expect(textOf(r)).toMatch(/Unknown sessionId/);
    }
    // A handle shaped to escape the key prefix is just unknown.
    const odd = await mallory.call("getSessionStatus", { sessionId: `x:8104:${sid}` });
    expect(textOf(odd)).toMatch(/Unknown sessionId/);
    await alice.call("stopSession", { sessionId: sid });
    await replica.close();
  });
});
