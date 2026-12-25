import { describe, expect, it } from "vitest";
import sharp from "sharp";
import {
  SessionRegistry,
  addSessionTools,
  buildCapabilities,
  sessionMaxMinutes,
} from "../../src/hosted/session-tools.js";
import type { SessionStore, StoredEntry } from "../../src/hosted/session-store.js";

// A store that only records what it was asked to keep, and for how long.
function memoryStore(saved: number[]): SessionStore {
  const m = new Map<string, StoredEntry>();
  return {
    save: async (e, ttl) => {
      saved.push(ttl);
      m.set(e.handle, structuredClone(e));
    },
    load: async (_o, h) => structuredClone(m.get(h)),
    listOwner: async (o) => [...m.values()].filter((e) => e.owner === o),
    withOwnerLock: async (_o, fn) => fn(),
    close: async () => {},
  };
}

const textOf = (r: any) =>
  r.content
    .filter((c: any) => c.type === "text")
    .map((c: any) => c.text)
    .join("\n");

async function setup(tunnels: any[] = [], store?: any) {
  const shot = (
    await sharp({ create: { width: 20, height: 10, channels: 3, background: "#fff" } })
      .png()
      .toBuffer()
  ).toString("base64");
  const created: any[] = [];
  const fetchImpl = (async (url: any, init: any) => {
    const path = String(url).replace("https://hub.test/wd/hub", "");
    const json = (value: unknown) => new Response(JSON.stringify({ value }), { status: 200 });
    if (path === "/session" && init.method === "POST") {
      created.push(JSON.parse(init.body).capabilities.alwaysMatch);
      return json({ sessionId: `hub-${created.length}`, capabilities: {} });
    }
    if (path.endsWith("/screenshot")) return json(shot);
    if (path.endsWith("/window/handles")) return json(["w1"]);
    return json(null);
  }) as unknown as typeof fetch;
  let now = 1_000_000;
  let listed = 0;
  const reg = new SessionRegistry({
    hubUrl: "https://hub.test/wd/hub",
    fetchImpl,
    now: () => now,
    ...(store ? { store } : {}),
  });
  const tools = addSessionTools(
    reg,
    { sub: "42", auth: { bearer: "t" } },
    {
      // The API client's GET /v1/tunnel/list.
      getTunnelList: async () => {
        listed++;
        return tunnels;
      },
    }
  );
  return { tools, reg, created, listed: () => listed, advance: (ms: number) => (now += ms) };
}

describe("session length", () => {
  it("defaults to 60 minutes and 15 idle minutes, bounded 5-120", () => {
    expect(sessionMaxMinutes(undefined)).toBe(60);
    expect(sessionMaxMinutes(1)).toBe(5);
    expect(sessionMaxMinutes(500)).toBe(120);
    expect(sessionMaxMinutes(90)).toBe(90);
    const { caps } = buildCapabilities({ platform: "WIN11", maxMinutes: 90 });
    expect(caps["tb:options"]).toMatchObject({ idletimeout: 900, maxduration: 5400 });
  });

  it("the hub gets maxMinutes; the registry keeps the session that long", async () => {
    const s = await setup();
    const r = await s.tools.startSession.handler({ platform: "WIN11", maxMinutes: 120 });
    expect(r.isError).toBeFalsy();
    expect(s.created[0]["tb:options"]).toMatchObject({ idletimeout: 900, maxduration: 7200 });
    const sid = JSON.parse(textOf(r).split(" Screenshot")[0]).sessionId;
    // Used every 10 minutes for 100 minutes: still there (it would have been
    // pruned at 31 minutes before).
    for (let i = 0; i < 10; i++) {
      s.advance(10 * 60_000);
      const shot = await s.tools.getSessionScreenshot.handler({ sessionId: sid });
      expect(shot.isError, `after ${(i + 1) * 10} min`).toBeFalsy();
    }
  });

  it("an entry is pruned after 15 idle minutes", async () => {
    const s = await setup();
    const r = await s.tools.startSession.handler({ platform: "WIN11" });
    const sid = JSON.parse(textOf(r).split(" Screenshot")[0]).sessionId;
    s.advance(14 * 60_000);
    expect((await s.tools.getSessionScreenshot.handler({ sessionId: sid })).isError).toBeFalsy();
    s.advance(17 * 60_000);
    const gone = await s.tools.getSessionScreenshot.handler({ sessionId: sid });
    expect(textOf(gone)).toMatch(/Unknown sessionId\. It may have ended after 15 idle minutes/);
  });

  it("the store keeps a session as long as its maxMinutes", async () => {
    const saved: number[] = [];
    const s = await setup([], memoryStore(saved));
    await s.tools.startSession.handler({ platform: "WIN11", maxMinutes: 100 });
    expect(Math.max(...saved)).toBe((100 * 60 + 120) * 1000);
  });

  it("the description says sessions use minutes until stopped", () => {
    const d = (addSessionTools(new SessionRegistry({ hubUrl: "https://h" }), null) as any)
      .startSession.description;
    expect(d).toMatch(/minutes until stopSession ends it, or after 15 idle minutes or maxMinutes/);
  });
});

describe("startSession tunnel", () => {
  const tunnels = [
    { id: 7, identifier: "laptop", state: "READY" },
    { id: 8, state: "READY" },
  ];

  it("passes an identifier straight to the hub", async () => {
    const s = await setup(tunnels);
    const r = await s.tools.startSession.handler({ platform: "WIN11", tunnel: "my-app_1.2" });
    expect(r.isError).toBeFalsy();
    expect(s.created[0]["tb:options"].tunnelIdentifier).toBe("my-app_1.2");
    expect(s.listed()).toBe(0);
    expect(textOf(r)).toContain("via tunnel my-app_1.2");
  });

  it("maps a numeric ID to its identifier", async () => {
    const s = await setup(tunnels);
    await s.tools.startSession.handler({ platform: "Android", deviceName: "Pixel 9", tunnel: "7" });
    expect(s.created[0]["tb:options"].tunnelIdentifier).toBe("laptop");
  });

  it("refuses a tunnel without identifier, an unknown ID or a bad identifier, without starting", async () => {
    const s = await setup(tunnels);
    const noId = await s.tools.startSession.handler({ platform: "WIN11", tunnel: "8" });
    expect(textOf(noId)).toMatch(/started without an identifier.*--tunnel-identifier/);
    const unknown = await s.tools.startSession.handler({ platform: "WIN11", tunnel: "99" });
    expect(textOf(unknown)).toMatch(/No running tunnel has ID 99/);
    const bad = await s.tools.startSession.handler({ platform: "WIN11", tunnel: "a b;c" });
    expect(textOf(bad)).toMatch(/tunnel identifier \(letters, digits/);
    expect(s.created).toHaveLength(0);
  });

  it("no tunnel, no tunnelIdentifier", async () => {
    const s = await setup(tunnels);
    await s.tools.startSession.handler({ platform: "WIN11" });
    expect(s.created[0]["tb:options"].tunnelIdentifier).toBeUndefined();
  });
});
