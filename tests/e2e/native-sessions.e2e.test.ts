// Native app sessions (Appium UiAutomator2 / XCUITest) through the whole stack:
// MCP client -> hosted server -> HubClient over HTTP -> fake Appium driver.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import sharp from "sharp";
import logger from "../../src/lib/logger.js";
import { handleOf, imageOf, startHarness, textOf, type Harness } from "../harness/harness.js";

let h: Harness;
beforeAll(async () => {
  h = await startHarness({ registry: { startWaitMs: 400, maxSessionsPerUser: 3 } });
});
afterAll(async () => h?.close());
afterEach(() => {
  h.hub.faults.startDelayMs = 0;
  h.hub.faults.failStart = undefined;
  h.hub.faults.down = false;
});

const ANDROID = { platform: "Android", deviceName: "Pixel 9", app: "tb://calc-apk" };
const IOS = {
  platform: "iOS",
  deviceName: "iPhone 16",
  platformVersion: "18",
  app: "https://example.test/calc.ipa",
};

async function start(sub: string, args: Record<string, unknown>) {
  const tok = h.token(sub);
  const c = await h.connect(tok);
  const r = await c.call("startSession", args);
  expect(r.isError, textOf(r)).toBeFalsy();
  return { ...c, tok, r, sid: handleOf(r) };
}
const appOf = (sid: string) => {
  const created = h.hub.created.at(-1)!;
  return { app: h.hub.native.get(created.id)!, hubId: created.id, created, sid };
};

describe("Android native app", () => {
  it("runs a whole session: start, elements, type by id and UiAutomator, keys, rotate, stop", async () => {
    const { call, sid, tok, r } = await start("1001", ANDROID);
    const { app, hubId, created } = appOf(sid);

    // Ready with a downscaled JPEG. The hub session id (which drives the
    // session) stays out of the chat until the session is over.
    const info = JSON.parse(textOf(r).split(" Screenshot")[0]);
    expect(info).toMatchObject({ status: "ready", kind: "native" });
    expect(textOf(r)).not.toContain(hubId);
    const img = imageOf(r);
    expect(img.mimeType).toBe("image/jpeg");
    const meta = await sharp(Buffer.from(img.data, "base64")).metadata();
    expect(Math.max(meta.width!, meta.height!)).toBe(1000);

    // The opaque handle is not the hub's id; the hub saw the caller's bearer and our caps.
    expect(sid).not.toBe(hubId);
    expect(created.auth).toBe(`Bearer ${tok}`);
    expect(created.caps).toMatchObject({
      platformName: "Android",
      "appium:automationName": "UiAutomator2",
      "appium:app": "tb://calc-apk",
      "tb:options": { realDevice: true, idletimeout: 900, maxduration: 3600, build: "Hosted MCP" },
    });

    const els = textOf(await call("getSessionElements", { sessionId: sid }));
    expect(els).toMatch(/EditText/);
    expect(els).toMatch(/Reset/);

    await call("typeText", { sessionId: sid, using: "id", value: "inputA", text: "5" });
    await call("typeText", {
      sessionId: sid,
      using: "-android uiautomator",
      // A bare resource-id, as React Native sets it: only an exact UiSelector finds it.
      value: 'new UiSelector().resourceId("inputB")',
      text: "7",
    });
    expect(app.get("sum")!.value).toBe("12");

    // clear replaces instead of appending.
    await call("typeText", {
      sessionId: sid,
      using: "id",
      value: "inputA",
      text: "10",
      clear: true,
    });
    expect(app.get("sum")!.value).toBe("17");

    const found = textOf(
      await call("findElements", {
        sessionId: sid,
        using: "xpath",
        value: "//android.widget.EditText",
      })
    );
    // The two number fields, the PIN field (whose value never shows) and a note.
    expect(found).toMatch(/4 found/);

    await call("pressButton", { sessionId: sid, button: "home" });
    await call("pressButton", { sessionId: sid, button: "back" });
    expect(app.presses).toEqual(["keycode:3", "keycode:4"]);
    await call("pressButton", { sessionId: sid, button: "landscape" });
    expect(app.orientation).toBe("LANDSCAPE");

    const exec = await call("executeScript", { sessionId: sid, script: "return 1" });
    expect(exec.isError).toBe(true);

    const stop = await call("stopSession", { sessionId: sid });
    expect(textOf(stop)).toMatch(/Session stopped/);
    // By the dashboard id from the API, not the hub session id.
    expect(textOf(stop)).toContain("https://testingbot.com/members/tests/4242");
    expect(h.hub.deleted).toContain(hubId);
    const after = await call("getSessionScreenshot", { sessionId: sid });
    expect(after.isError).toBe(true);
    expect(textOf(after)).toMatch(/stopped/);
  });

  it("sends the caller's bearer on every hub request of the session", async () => {
    const before = h.hub.calls.length;
    const { call, sid, tok } = await start("1002", ANDROID);
    await call("getSessionElements", { sessionId: sid });
    await call("tap", { sessionId: sid, using: "accessibility id", value: "Reset" });
    await call("stopSession", { sessionId: sid });
    const mine = h.hub.calls.slice(before);
    expect(mine.length).toBeGreaterThan(4);
    for (const c of mine) expect(c.auth, `${c.method} ${c.path}`).toBe(`Bearer ${tok}`);
  });
});

describe("iOS native app (XCUITest quirks)", () => {
  it("types into the text field, not the wrapper that shares its accessibility id, and clears it", async () => {
    const { call, sid } = await start("1101", IOS);
    const { app, created } = appOf(sid);
    expect(created.caps["appium:automationName"]).toBe("XCUITest");

    await call("typeText", {
      sessionId: sid,
      using: "accessibility id",
      value: "inputA",
      text: "200",
    });
    await call("typeText", {
      sessionId: sid,
      using: "accessibility id",
      value: "inputB",
      text: "220",
    });
    expect(app.get("sum")!.value).toBe("420");
    // XCUITest's clear is a no-op here; the server must fall back to backspaces.
    const r1 = await call("typeText", {
      sessionId: sid,
      using: "accessibility id",
      value: "inputA",
      text: "20",
      clear: true,
    });
    const r2 = await call("typeText", {
      sessionId: sid,
      using: "-ios predicate string",
      value: "name == 'inputB'",
      text: "22",
      clear: true,
    });
    expect(r1.isError, textOf(r1)).toBeFalsy();
    expect(r2.isError, textOf(r2)).toBeFalsy();
    expect(app.get("fieldA")!.value).toBe("20");
    expect(app.get("sum")!.value).toBe("42");

    const chain = textOf(
      await call("findElements", {
        sessionId: sid,
        using: "-ios class chain",
        value: "**/XCUIElementTypeTextField",
      })
    );
    expect(chain).toMatch(/3 found/); // A, B and the note (not the secure PIN field)
    expect(chain).toMatch(/20/);

    // Element list skips the container that repeats the field.
    const els = textOf(await call("getSessionElements", { sessionId: sid }));
    expect(els).not.toMatch(/Other/);
    await call("stopSession", { sessionId: sid });
  });

  it("maps x/y in screenshot pixels to points, so a tap focuses the field under it", async () => {
    const { call, sid } = await start("1102", IOS);
    const { app } = appOf(sid);
    const shot = await call("getSessionScreenshot", { sessionId: sid });
    const meta = await sharp(Buffer.from(imageOf(shot).data, "base64")).metadata();
    // fieldB centre in points (20+175, 160+22) -> image px: 1000/844 * points.
    const scale = meta.height! / 844;
    await call("tap", { sessionId: sid, x: Math.round(195 * scale), y: Math.round(182 * scale) });
    expect(app.activeId).toBe("fieldB");
    // With no target, typing goes to the focused field.
    await call("typeText", { sessionId: sid, text: "9" });
    expect(app.get("fieldB")!.value).toBe("9");
    await call("pressButton", { sessionId: sid, button: "home" });
    expect(app.presses.some((p) => p.startsWith("mobile: pressButton"))).toBe(true);
    await call("stopSession", { sessionId: sid });
  });
});

describe("isolation and limits", () => {
  it("never lets another user see or drive a session (same answer as an unknown id)", async () => {
    const alice = await start("2001", ANDROID);
    const bob = await h.connect(h.token("2002"));
    const fake = "00000000-0000-4000-8000-000000000000";
    for (const [tool, extra] of [
      ["getSessionStatus", {}],
      ["getSessionScreenshot", {}],
      ["getSessionElements", {}],
      ["tap", { x: 1, y: 1 }],
      ["typeText", { text: "x" }],
      ["openUrl", { url: "https://example.com" }],
      ["stopSession", {}],
    ] as const) {
      const r = await bob.call(tool, { sessionId: alice.sid, ...extra });
      const unknown = await bob.call(tool, { sessionId: fake, ...extra });
      expect(r.isError, tool).toBe(true);
      expect(textOf(r), tool).toBe(textOf(unknown));
    }
    // Alice's session is untouched.
    expect(
      JSON.parse(
        textOf(await alice.call("getSessionStatus", { sessionId: alice.sid })).split(
          " Screenshot"
        )[0]
      ).status
    ).toBe("ready");
    await alice.call("stopSession", { sessionId: alice.sid });
  });

  it("issues unguessable handles", async () => {
    const a = await start("2101", ANDROID);
    expect(a.sid).toMatch(/^[0-9a-f-]{36}$/);
    await a.call("stopSession", { sessionId: a.sid });
  });

  it("caps open sessions per user and frees a slot on stop", async () => {
    const tok = h.token("2201");
    const c = await h.connect(tok);
    const sids: string[] = [];
    for (let i = 0; i < 3; i++) sids.push(handleOf(await c.call("startSession", ANDROID)));
    const fourth = await c.call("startSession", ANDROID);
    expect(fourth.isError).toBe(true);
    expect(textOf(fourth)).toMatch(/3/);
    // Another user is not affected by this user's cap.
    const other = await start("2202", ANDROID);
    await other.call("stopSession", { sessionId: other.sid });
    await c.call("stopSession", { sessionId: sids[0] });
    const again = await c.call("startSession", ANDROID);
    expect(again.isError, textOf(again)).toBeFalsy();
    for (const s of [...sids.slice(1), handleOf(again)])
      await c.call("stopSession", { sessionId: s });
  });
});

describe("slow starts and hub failures", () => {
  it("returns 'starting' for a slow device and getSessionStatus reaches ready", async () => {
    h.hub.faults.startDelayMs = 1500;
    const c = await h.connect(h.token("3001"));
    const r = await c.call("startSession", ANDROID);
    expect(JSON.parse(textOf(r)).status).toBe("starting");
    const sid = handleOf(r);
    // Actions wait for nothing: they say the session is still starting.
    expect(textOf(await c.call("tap", { sessionId: sid, x: 1, y: 1 }))).toMatch(/still starting/);
    let status = "starting";
    let last: any;
    for (let i = 0; i < 10 && status === "starting"; i++) {
      last = await c.call("getSessionStatus", { sessionId: sid });
      status = JSON.parse(textOf(last).split(" Screenshot")[0]).status;
    }
    expect(status).toBe("ready");
    expect(imageOf(last)).toBeTruthy();
    await c.call("stopSession", { sessionId: sid });
  });

  it("stopping a session that is still starting releases the device once it starts", async () => {
    h.hub.faults.startDelayMs = 800;
    const c = await h.connect(h.token("3002"));
    const sid = handleOf(await c.call("startSession", ANDROID));
    const stop = await c.call("stopSession", { sessionId: sid });
    expect(stop.isError, textOf(stop)).toBeFalsy();
    const hubId = h.hub.created.at(-1)!.id;
    expect(h.hub.deleted).toContain(hubId);
  });

  it("explains a start failure", async () => {
    h.hub.faults.failStart = {
      status: 500,
      message: "No device available for Pixel 9 / Android 99",
    };
    const c = await h.connect(h.token("3003"));
    const r = await c.call("startSession", ANDROID);
    const t = textOf(r);
    expect(t).toMatch(/No device available/);
    // A failed start does not use up a slot.
    h.hub.faults.failStart = undefined;
    for (let i = 0; i < 3; i++) {
      const ok = await c.call("startSession", ANDROID);
      expect(ok.isError, textOf(ok)).toBeFalsy();
      await c.call("stopSession", { sessionId: handleOf(ok) });
    }
  });

  it("turns a hub 401/403 into a plan message", async () => {
    h.hub.faults.failStart = { status: 403, message: "Forbidden: realDevice not in plan" };
    const c = await h.connect(h.token("3004"));
    const t = textOf(await c.call("startSession", ANDROID));
    expect(t).toMatch(/plan/);
  });

  it("says a session ended on the hub (idle timeout) and marks it stopped", async () => {
    const { call, sid } = await start("3005", ANDROID);
    h.hub.faults.ended.add(h.hub.created.at(-1)!.id);
    const r = await call("getSessionScreenshot", { sessionId: sid });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toMatch(/session has ended.*after 15 idle minutes/s);
    expect(textOf(await call("getSessionStatus", { sessionId: sid }))).toMatch(/stopped/);
  });

  it("survives the hub being unreachable", async () => {
    const { call, sid } = await start("3006", ANDROID);
    h.hub.faults.down = true;
    const r = await call("getSessionElements", { sessionId: sid });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toMatch(/Could not reach the TestingBot hub/);
    h.hub.faults.down = false;
    expect((await call("getSessionElements", { sessionId: sid })).isError).toBeFalsy();
    await call("stopSession", { sessionId: sid });
  });
});

describe("logging", () => {
  it("logs one line per tool call without arguments, typed text or tokens", async () => {
    const lines: string[] = [];
    const spies = (["info", "warn", "error", "debug"] as const).map((lvl) =>
      vi.spyOn(logger, lvl).mockImplementation(((...a: unknown[]) => {
        lines.push(JSON.stringify(a));
      }) as any)
    );
    try {
      const secret = "Hunter2-Pa55word!";
      const { call, sid, tok } = await start("4001", IOS);
      await call("typeText", {
        sessionId: sid,
        using: "accessibility id",
        value: "inputA",
        text: secret,
      });
      await call("openUrl", { sessionId: sid, url: "myapp://reset?token=abc123" });
      await call("stopSession", { sessionId: sid });
      const all = lines.join("\n");
      expect(lines.filter((l) => l.includes("tool call")).length).toBeGreaterThanOrEqual(3);
      expect(all).toContain('"tool":"typeText"');
      expect(all).toContain('"user":"4001"');
      for (const leaked of [secret, tok, "abc123", "inputA"]) expect(all).not.toContain(leaked);
    } finally {
      spies.forEach((s) => s.mockRestore());
    }
  });
});

describe("shutdown", () => {
  it("stops every live session so devices are not held until the idle timeout", async () => {
    const a = await start("8001", ANDROID);
    const b = await start("8002", IOS);
    const ids = h.hub.created.slice(-2).map((c) => c.id);
    expect(await h.registry.stopAll()).toBeGreaterThanOrEqual(2);
    for (const id of ids) expect(h.hub.deleted).toContain(id);
    expect(textOf(await a.call("getSessionStatus", { sessionId: a.sid }))).toMatch(/stopped/);
    expect(textOf(await b.call("getSessionStatus", { sessionId: b.sid }))).toMatch(/stopped/);
  });
});
