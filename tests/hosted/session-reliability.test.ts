import { describe, expect, it } from "vitest";
import sharp from "sharp";
import { HubClient } from "../../src/device/hub-client.js";
import { PANEL_HTML } from "../../src/hosted/live-view-panel.js";
import { SNAPSHOT_MAX_CHARS } from "../../src/hosted/page-tools.js";
import { normalizeKey } from "../../src/hosted/session-actions.js";
import type { SessionStore, StoredEntry } from "../../src/hosted/session-store.js";
import { SessionRegistry, addSessionTools } from "../../src/hosted/session-tools.js";

function memoryStore(): SessionStore & { saved: StoredEntry[]; ttls: Map<string, number> } {
  const map = new Map<string, StoredEntry>();
  const ttls = new Map<string, number>();
  const saved: StoredEntry[] = [];
  return {
    saved,
    ttls,
    async save(e, ttlMs) {
      const copy = JSON.parse(JSON.stringify(e)) as StoredEntry;
      map.set(`${e.owner}:${e.handle}`, copy);
      ttls.set(`${e.owner}:${e.handle}`, ttlMs);
      saved.push(copy);
    },
    async load(owner, handle) {
      const v = map.get(`${owner}:${handle}`);
      return v ? (JSON.parse(JSON.stringify(v)) as StoredEntry) : undefined;
    },
    async listOwner(owner) {
      return [...map.values()]
        .filter((e) => e.owner === owner)
        .map((e) => JSON.parse(JSON.stringify(e)) as StoredEntry);
    },
    async withOwnerLock(_owner, fn) {
      return fn();
    },
    async close() {},
  };
}

async function tinyPngBase64() {
  return (
    await sharp({ create: { width: 200, height: 100, channels: 3, background: "#fff" } })
      .png()
      .toBuffer()
  ).toString("base64");
}

const textOf = (r: any) =>
  r.content
    .filter((c: any) => c.type === "text")
    .map((c: any) => c.text)
    .join("\n");

describe("hosted session reliability & store fixes", () => {
  it("persists shotScale and testId after startSession so coordinate tap works across store reload", async () => {
    const shot = await tinyPngBase64();
    const store = memoryStore();
    const fetchImpl = (async (url: any, init: any) => {
      const path = String(url).replace("https://hub.test/wd/hub", "");
      const json = (value: unknown, status = 200) =>
        new Response(JSON.stringify({ value }), { status });
      if (path === "/session" && init.method === "POST")
        return json({ sessionId: "hub-1", capabilities: {} });
      if (path.endsWith("/screenshot")) return json(shot);
      if (path.endsWith("/execute/sync")) return json(200);
      if (path.endsWith("/window/handles")) return json(["w1"]);
      return json(null);
    }) as unknown as typeof fetch;

    const reg1 = new SessionRegistry({ hubUrl: "https://hub.test/wd/hub", fetchImpl, store });
    const api = { getTestDetails: async () => ({ id: 901 }) };
    const tools1 = addSessionTools(reg1, { sub: "u1", auth: { bearer: "t" } }, api);

    const startRes = await tools1.startSession.handler({ platform: "WIN11" });
    const sessionId = JSON.parse(textOf(startRes).split(" Screenshot")[0]).sessionId as string;

    // A fresh registry (simulating another process) loads from the shared store.
    const reg2 = new SessionRegistry({ hubUrl: "https://hub.test/wd/hub", fetchImpl, store });
    const tools2 = addSessionTools(reg2, { sub: "u1", auth: { bearer: "t" } }, api);
    const stored = await store.load("u1", sessionId);
    expect(stored?.shotScale).toBeGreaterThan(0);
    expect(stored?.data?.testId).toBe("901");

    const tapRes = await tools2.tap.handler({ sessionId, x: 50, y: 25 });
    expect(tapRes.isError).toBeUndefined();
  });

  it("deletes newly created hub session if another process stopped it while starting", async () => {
    const shot = await tinyPngBase64();
    const store = memoryStore();
    let releaseStart!: () => void;
    const startGate = new Promise<void>((r) => {
      releaseStart = r;
    });
    const deleted: string[] = [];

    const fetchImpl = (async (url: any, init: any) => {
      const path = String(url).replace("https://hub.test/wd/hub", "");
      const json = (value: unknown, status = 200) =>
        new Response(JSON.stringify({ value }), { status });
      if (path === "/session" && init.method === "POST") {
        await startGate;
        return json({ sessionId: "hub-orphan-1", capabilities: {} });
      }
      if (path === "/session/hub-orphan-1" && init.method === "DELETE") {
        deleted.push(path);
        return json(null);
      }
      if (path.endsWith("/screenshot")) return json(shot);
      return json(null);
    }) as unknown as typeof fetch;

    const regA = new SessionRegistry({
      hubUrl: "https://hub.test/wd/hub",
      fetchImpl,
      store,
      startWaitMs: 20,
    });
    const toolsA = addSessionTools(regA, { sub: "u1", auth: { bearer: "t" } });
    const startRes = await toolsA.startSession.handler({ platform: "WIN11" });
    const sessionId = JSON.parse(textOf(startRes)).sessionId as string;

    // Process B stops the session while Process A is still inside hub.newSession().
    const regB = new SessionRegistry({ hubUrl: "https://hub.test/wd/hub", fetchImpl, store });
    const toolsB = addSessionTools(regB, { sub: "u1", auth: { bearer: "t" } });
    await toolsB.stopSession.handler({ sessionId });

    releaseStart();
    await regA.local(sessionId, "u1")?.pending;

    expect(deleted).toEqual(["/session/hub-orphan-1"]);
    const stored = await store.load("u1", sessionId);
    expect(stored?.state).toBe("stopped");
  });

  it("ignores stale starting sessions in activeFor() and evicts them in prune()", async () => {
    let now = 1_000_000;
    const store = memoryStore();
    const reg = new SessionRegistry({
      hubUrl: "https://hub.test/wd/hub",
      store,
      now: () => now,
      sessionStartTimeoutMs: 60_000,
    });
    await store.save(
      {
        handle: "s-stuck",
        owner: "u1",
        kind: "desktop",
        platform: "desktop",
        state: "starting",
        startedAt: now,
        lastUsed: now,
        elements: [],
        description: "WIN11",
      },
      3_600_000
    );
    expect(await reg.activeFor("u1")).toHaveLength(1);
    now += 121_000; // > sessionStartTimeoutMs + 60_000
    expect(await reg.activeFor("u1")).toHaveLength(0);
  });

  it("getSessionElements uses element refs returned directly from execute/sync without extra /element calls", async () => {
    const shot = await tinyPngBase64();
    const elementLookups: string[] = [];
    const fetchImpl = (async (url: any, init: any) => {
      const path = String(url).replace("https://hub.test/wd/hub", "");
      const json = (value: unknown, status = 200) =>
        new Response(JSON.stringify({ value }), { status });
      if (path === "/session" && init.method === "POST")
        return json({ sessionId: "hub-fast", capabilities: {} });
      if (path.endsWith("/screenshot")) return json(shot);
      if (path.endsWith("/element")) {
        elementLookups.push(path);
        return json({ "element-6066-11e4-a52e-4f735466cecf": "fallback" });
      }
      if (path.endsWith("/execute/sync")) {
        const body = JSON.parse(String(init.body ?? "{}"));
        if (String(body.script).includes("data-tbmcp")) {
          return json({
            title: "T",
            url: "https://example.test",
            elements: [
              {
                n: 1,
                el: { "element-6066-11e4-a52e-4f735466cecf": "direct-id-1" },
                tag: "button",
                type: "",
                label: "Submit",
                x: 10,
                y: 20,
                st: [],
                value: null,
              },
            ],
          });
        }
        return json(200);
      }
      return json(null);
    }) as unknown as typeof fetch;

    const reg = new SessionRegistry({ hubUrl: "https://hub.test/wd/hub", fetchImpl });
    const tools = addSessionTools(reg, { sub: "u1", auth: { bearer: "t" } });
    const start = await tools.startSession.handler({ platform: "WIN11" });
    const sessionId = JSON.parse(textOf(start).split(" Screenshot")[0]).sessionId as string;

    await tools.getSessionElements.handler({ sessionId });
    expect(elementLookups).toEqual([]);
    expect(reg.local(sessionId, "u1")?.elements.get("e1")?.webId).toBe("direct-id-1");
  });

  it("HubClient.request aborts when reading res.text() stalls past timeoutMs", async () => {
    const fetchImpl = (async (_url: any, init: any) => {
      const signal: AbortSignal = init.signal;
      return {
        ok: true,
        status: 200,
        text: () =>
          new Promise<string>((_resolve, reject) => {
            signal.addEventListener("abort", () => {
              const err = new Error("aborted");
              err.name = "AbortError";
              reject(err);
            });
          }),
      } as unknown as Response;
    }) as unknown as typeof fetch;

    const hub = new HubClient({
      hubUrl: "https://hub.test/wd/hub",
      auth: { bearer: "t" },
      fetchImpl,
    });
    await expect(hub.request("GET", "/status", undefined, 30)).rejects.toThrow(/did not answer/i);
  });

  it("getPageSnapshot truncates a single line longer than SNAPSHOT_MAX_CHARS instead of keeping it", async () => {
    const shot = await tinyPngBase64();
    const hugeLine = "x".repeat(SNAPSHOT_MAX_CHARS + 5000);
    const fetchImpl = (async (url: any, init: any) => {
      const path = String(url).replace("https://hub.test/wd/hub", "");
      const json = (value: unknown, status = 200) =>
        new Response(JSON.stringify({ value }), { status });
      if (path === "/session" && init.method === "POST")
        return json({ sessionId: "hub-snap", capabilities: {} });
      if (path.endsWith("/screenshot")) return json(shot);
      if (path.endsWith("/execute/sync")) {
        const body = JSON.parse(String(init.body ?? "{}"));
        if (String(body.script).includes("__tbmcpSeq")) {
          return json({
            lines: [hugeLine],
            refs: [],
            truncated: false,
            title: "T",
            url: "https://a",
          });
        }
        return json(200);
      }
      return json(null);
    }) as unknown as typeof fetch;

    const reg = new SessionRegistry({ hubUrl: "https://hub.test/wd/hub", fetchImpl });
    const tools = addSessionTools(reg, { sub: "u1", auth: { bearer: "t" } });
    const start = await tools.startSession.handler({ platform: "WIN11" });
    const sessionId = JSON.parse(textOf(start).split(" Screenshot")[0]).sessionId as string;

    const snap = await tools.getPageSnapshot.handler({ sessionId });
    const out = textOf(snap);
    expect(out.length).toBeLessThan(SNAPSHOT_MAX_CHARS + 1000);
    expect(out).toContain("cut short");
  });

  it("normalizeKey rejects Object.prototype keys like toString and constructor", () => {
    expect(normalizeKey("toString")).toBeNull();
    expect(normalizeKey("constructor")).toBeNull();
    expect(normalizeKey("valueOf")).toBeNull();
    expect(normalizeKey("return")).toEqual({ name: "Enter" });
  });

  it("manageTabs list restores the current tab even if switching throws mid-loop", async () => {
    const shot = await tinyPngBase64();
    const switched: string[] = [];
    const fetchImpl = (async (url: any, init: any) => {
      const path = String(url).replace("https://hub.test/wd/hub", "");
      const json = (value: unknown, status = 200) =>
        new Response(JSON.stringify({ value }), { status });
      if (path === "/session" && init.method === "POST")
        return json({ sessionId: "hub-tabs", capabilities: {} });
      if (path.endsWith("/screenshot")) return json(shot);
      if (path.endsWith("/window/handles")) return json(["w1", "w2"]);
      if (path.endsWith("/window") && init.method === "GET") return json("w1");
      if (path.endsWith("/window") && init.method === "POST") {
        const h = JSON.parse(String(init.body)).handle;
        switched.push(h);
        if (h === "w2") return json({ error: "no such window", message: "closed" }, 404);
        return json(null);
      }
      if (path.endsWith("/execute/sync")) return json(200);
      return json(null);
    }) as unknown as typeof fetch;

    const reg = new SessionRegistry({ hubUrl: "https://hub.test/wd/hub", fetchImpl });
    const tools = addSessionTools(reg, { sub: "u1", auth: { bearer: "t" } });
    const start = await tools.startSession.handler({ platform: "WIN11" });
    const sessionId = JSON.parse(textOf(start).split(" Screenshot")[0]).sessionId as string;

    await tools.manageTabs.handler({ sessionId, action: "list" });
    expect(switched[switched.length - 1]).toBe("w1");
  });

  it("PANEL_HTML preserves control mode on refresh, checks origin, and clears expiryTimer on teardown", () => {
    expect(PANEL_HTML).toContain('const isControl = data && data.mode === "control"');
    expect(PANEL_HTML).toContain('isControl ? "handOffToUser" : "showLiveView"');
    // Refresh must not start a handoff: it uses the action that changes nothing.
    expect(PANEL_HTML).toContain('{ sessionId, action: "refresh" }');
    expect(PANEL_HTML).not.toContain('action: "start"');
    expect(PANEL_HTML).toContain("new URL(u).origin === ORIGIN");
    expect(PANEL_HTML).toMatch(/case "ui\/resource-teardown":[\s\S]*clearTimeout\(expiryTimer\)/);
  });
});
