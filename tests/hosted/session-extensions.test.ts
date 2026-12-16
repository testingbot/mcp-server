import { afterEach, describe, expect, it } from "vitest";
import sharp from "sharp";
import { z } from "zod";
import { SessionRegistry, addSessionTools } from "../../src/hosted/session-tools.js";
import {
  featureData,
  registerSessionFeature,
  sessionFeatures,
  type SessionContext,
} from "../../src/hosted/session-extensions.js";
import { HOSTED_TOOLS, registerHostedTools } from "../../src/hosted/tool-policy.js";
import type { SessionStore, StoredEntry } from "../../src/hosted/session-store.js";

const textOf = (r: any) =>
  r.content
    .filter((c: any) => c.type === "text")
    .map((c: any) => c.text)
    .join("\n");

function memoryStore(): SessionStore {
  const m = new Map<string, StoredEntry>();
  return {
    save: async (e) => void m.set(e.handle, structuredClone(e)),
    load: async (_o, h) => structuredClone(m.get(h)),
    listOwner: async (o) => [...m.values()].filter((e) => e.owner === o),
    withOwnerLock: async (_o, fn) => fn(),
    close: async () => {},
  };
}

async function setup(opts: { store?: SessionStore; ended?: () => boolean } = {}) {
  const shot = (
    await sharp({ create: { width: 20, height: 10, channels: 3, background: "#fff" } })
      .png()
      .toBuffer()
  ).toString("base64");
  const fetchImpl = (async (url: any, init: any) => {
    const path = String(url).replace("https://hub.test/wd/hub", "");
    const json = (value: unknown, status = 200) =>
      new Response(JSON.stringify({ value }), { status });
    if (path === "/session" && init.method === "POST")
      return json({ sessionId: "hub-1", capabilities: {} });
    if (opts.ended?.() && path.startsWith("/session/hub-1/"))
      return json({ error: "invalid session id", message: "Session is terminated" }, 404);
    if (path.endsWith("/screenshot")) return json(shot);
    return json(null);
  }) as unknown as typeof fetch;
  const reg = new SessionRegistry({
    hubUrl: "https://hub.test/wd/hub",
    fetchImpl,
    ...(opts.store ? { store: opts.store } : {}),
  });
  const api = { marker: "api" };
  const tools = addSessionTools(reg, { sub: "42", auth: { bearer: "t" } }, api);
  const r = await tools.startSession.handler({ platform: "WIN11" });
  const sessionId = JSON.parse(textOf(r).split(" Screenshot")[0]).sessionId as string;
  return { tools, reg, sessionId, first: textOf(r) };
}

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

describe("session features (session-extensions.ts)", () => {
  it("adds a feature's tools with the shared context, and its hint to startSession", async () => {
    let seen: SessionContext | undefined;
    cleanups.push(
      registerSessionFeature({
        name: "test-echo",
        hint: "echoTest repeats a word.",
        tools: (ctx) => {
          seen = ctx;
          return {
            echoTest: {
              name: "echoTest",
              description: "Echo",
              schema: { sessionId: ctx.sessionIdArg, word: z.string() },
              handler: async (args: any) => {
                const { e } = await ctx.ready(args.sessionId);
                featureData(e).echoes = (featureData(e).echoes ?? 0) + 1;
                return { content: [{ type: "text", text: `${args.word} ${e.kind}` }] };
              },
            },
          };
        },
      })
    );
    const s = await setup();
    expect(s.tools.startSession.description).toContain("echoTest repeats a word.");
    expect(seen?.api).toEqual({ marker: "api" });
    expect(Object.keys(seen!.targetArgs)).toEqual(["elementId", "using", "value", "x", "y"]);
    expect(textOf(await s.tools.echoTest.handler({ sessionId: s.sessionId, word: "hi" }))).toBe(
      "hi desktop"
    );
    // Hub errors go through the same wrapper as every session tool.
    expect(textOf(await s.tools.echoTest.handler({ sessionId: "nope", word: "x" }))).toMatch(
      /Unknown sessionId/
    );
  });

  it("beforeUse sees the tool name and can refuse a call", async () => {
    const calls: string[] = [];
    cleanups.push(
      registerSessionFeature({
        name: "test-gate",
        beforeUse: (e, tool) => {
          calls.push(tool);
          if (tool === "tap" && featureData(e).locked) throw new Error("Locked.");
        },
      })
    );
    const s = await setup();
    await s.tools.getSessionScreenshot.handler({ sessionId: s.sessionId });
    expect(calls).toEqual(["getSessionScreenshot"]);
    s.reg.local(s.sessionId, "42")!.data = { locked: true };
    const tap = await s.tools.tap.handler({ sessionId: s.sessionId, x: 1, y: 1 });
    expect(tap.isError).toBe(true);
    expect(textOf(tap)).toBe("Locked.");
  });

  it("status fields and the recording link come from features", async () => {
    cleanups.push(
      registerSessionFeature({
        name: "test-links",
        statusFields: (_e, state) => (state === "ready" ? { watch: "W" } : { replay: "R" }),
        recordingUrl: async () => "https://example.test/rec",
      })
    );
    const s = await setup();
    expect(s.first).toContain('"watch":"W"');
    const stop = await s.tools.stopSession.handler({ sessionId: s.sessionId });
    expect(textOf(stop)).toBe("Session stopped. Video and logs: https://example.test/rec");
    const st = JSON.parse(
      textOf(await s.tools.getSessionStatus.handler({ sessionId: s.sessionId }))
    );
    expect(st).toMatchObject({ status: "stopped", replay: "R" });
  });

  it("an ended session reports a feature's recording link", async () => {
    let ended = false;
    cleanups.push(
      registerSessionFeature({
        name: "test-ended",
        recordingUrl: async () => "https://example.test/rec",
      })
    );
    const s = await setup({ ended: () => ended });
    ended = true;
    const r = await s.tools.getSessionScreenshot.handler({ sessionId: s.sessionId });
    expect(textOf(r)).toMatch(/has ended.*Its recording: https:\/\/example\.test\/rec/);
  });

  it("without features: test page link, no extra fields", async () => {
    const s = await setup();
    expect(textOf(await s.tools.stopSession.handler({ sessionId: s.sessionId }))).toBe(
      "Session stopped. Video and logs: https://testingbot.com/members/tests/hub-1"
    );
  });

  it("feature state is kept in the shared store", async () => {
    const store = memoryStore();
    const s = await setup({ store });
    s.reg.local(s.sessionId, "42")!.data = { tabs: 2 };
    await s.reg.save(s.reg.local(s.sessionId, "42"));
    const other = new SessionRegistry({ hubUrl: "https://hub.test/wd/hub", store });
    expect((await other.get(s.sessionId, "42"))?.data).toEqual({ tabs: 2 });
  });

  it("refuses a feature or policy that is registered twice", () => {
    cleanups.push(registerSessionFeature({ name: "test-twice" }));
    expect(() => registerSessionFeature({ name: "test-twice" })).toThrow(/already registered/);
    expect(() => registerHostedTools({ tap: HOSTED_TOOLS.tap })).toThrow(/exists already/);
  });
});

describe("startSession's description", () => {
  it("leaves room for the features' sentences (700 characters in all)", () => {
    const d = addSessionTools(new SessionRegistry({ hubUrl: "https://h" }), null).startSession
      .description;
    expect(d.length).toBeLessThanOrEqual(700);
    const hints = sessionFeatures().reduce((n, f) => n + (f.hint ? f.hint.length + 1 : 0), 0);
    // The features in this repo add about 210 characters together.
    expect(d.length - hints).toBeLessThanOrEqual(490);
  });
});
