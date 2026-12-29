import { describe, expect, it, vi } from "vitest";
import sharp from "sharp";
import {
  SessionRegistry,
  addSessionTools,
  buildCapabilities,
  nativeElements,
} from "../../src/hosted/session-tools.js";

// A fake W3C hub: records every request, answers the endpoints the tools use.
async function png(width: number, height: number) {
  const buf = await sharp({
    create: { width, height, channels: 3, background: { r: 200, g: 10, b: 10 } },
  })
    .png()
    .toBuffer();
  return buf.toString("base64");
}

function fakeHub(
  opts: {
    startDelayMs?: number;
    failStart?: string;
    source?: string;
    shot?: string;
    windowWidth?: number;
  } = {}
) {
  const calls: { method: string; path: string; body: any; auth: string }[] = [];
  const fetchImpl = vi.fn(async (url: any, init: any) => {
    const path = String(url).replace("https://hub.test/wd/hub", "");
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method: init.method, path, body, auth: init.headers.Authorization });
    const ok = (value: unknown) => new Response(JSON.stringify({ value }), { status: 200 });
    if (path === "/session" && init.method === "POST") {
      if (opts.startDelayMs) await new Promise((r) => setTimeout(r, opts.startDelayMs));
      if (opts.failStart) {
        return new Response(
          JSON.stringify({ value: { error: "session not created", message: opts.failStart } }),
          { status: 500 }
        );
      }
      return ok({ sessionId: "hub-123", capabilities: {} });
    }
    if (path.endsWith("/screenshot")) return ok(opts.shot);
    if (path.endsWith("/window/rect"))
      return ok({ x: 0, y: 0, width: opts.windowWidth ?? 412, height: 915 });
    if (path.endsWith("/execute/sync")) {
      if (
        String(body.script).includes("innerWidth") &&
        !String(body.script).includes("querySelectorAll")
      ) {
        return ok(opts.windowWidth ?? 412);
      }
      return ok({
        elements: [{ n: 1, tag: "a", type: "", label: "Pricing", x: 100, y: 50 }],
        title: "Home",
        url: "https://x.test/",
      });
    }
    if (path.endsWith("/source")) return ok(opts.source ?? "<hierarchy/>");
    if (path.endsWith("/element")) return ok({ "element-6066-11e4-a52e-4f735466cecf": "el-1" });
    if (path.endsWith("/elements"))
      return ok([
        { "element-6066-11e4-a52e-4f735466cecf": "hidden-1" },
        { "element-6066-11e4-a52e-4f735466cecf": "shown-2" },
      ]);
    if (path.endsWith("/displayed")) return ok(path.includes("shown-2"));
    return ok(null);
  });
  return { calls, fetchImpl: fetchImpl as unknown as typeof fetch };
}

const alice = { sub: "1001", auth: { bearer: "tok-alice" } };
const bob = { sub: "2002", auth: { bearer: "tok-bob" } };
const textOf = (r: any) =>
  r.content
    .filter((c: any) => c.type === "text")
    .map((c: any) => c.text)
    .join("\n");

describe("buildCapabilities", () => {
  it("desktop browsers get plain W3C WebDriver capabilities", () => {
    const { caps, kind } = buildCapabilities({
      platform: "WIN11",
      browserName: "firefox",
      browserVersion: "latest",
    });
    expect(kind).toBe("desktop");
    expect(caps).toMatchObject({
      browserName: "firefox",
      browserVersion: "latest",
      platformName: "WIN11",
    });
    expect(caps["appium:deviceName"]).toBeUndefined();
    expect(caps["tb:options"]).toMatchObject({ idletimeout: 900, maxduration: 3600 });
  });

  it("mobile browsers go through Appium, real device by default", () => {
    const { caps, kind } = buildCapabilities({
      platform: "iOS",
      deviceName: "iPhone 16",
      platformVersion: "18",
    });
    expect(kind).toBe("mobile-browser");
    expect(caps).toMatchObject({
      platformName: "iOS",
      browserName: "safari",
      "appium:deviceName": "iPhone 16",
      "appium:platformVersion": "18",
      "appium:automationName": "XCUITest",
    });
    expect(caps["tb:options"].realDevice).toBe(true);
  });

  it("native apps are Appium sessions; emulators on request", () => {
    const { caps, kind } = buildCapabilities({
      platform: "Android",
      deviceName: "Pixel 9",
      app: "tb://abc",
      realDevice: false,
    });
    expect(kind).toBe("native");
    expect(caps["appium:app"]).toBe("tb://abc");
    expect(caps["appium:automationName"]).toBe("UiAutomator2");
    expect(caps.browserName).toBeUndefined();
    expect(caps["tb:options"].realDevice).toBeUndefined();
  });

  it("refuses an app from a local path or without a device", () => {
    expect(() =>
      buildCapabilities({ platform: "Android", deviceName: "Pixel 9", app: "/tmp/a.apk" })
    ).toThrow(/tb:\/\//);
    expect(() => buildCapabilities({ platform: "WIN11", app: "tb://abc" })).toThrow(/mobile/);
  });
});

describe("session lifecycle", () => {
  it("starts with the caller's bearer and returns a ready session with a screenshot", async () => {
    const hub = fakeHub({ shot: await png(1080, 2340), windowWidth: 412 });
    const reg = new SessionRegistry({
      hubUrl: "https://hub.test/wd/hub",
      fetchImpl: hub.fetchImpl,
    });
    const tools = addSessionTools(reg, alice);
    const r = await tools.startSession.handler({
      platform: "Android",
      deviceName: "Galaxy S24",
      url: "https://x.test/",
    });
    expect(r.isError).toBeUndefined();
    const image = r.content.find((c: any) => c.type === "image");
    expect(image.mimeType).toBe("image/jpeg");
    const meta = await sharp(Buffer.from(image.data, "base64")).metadata();
    expect(Math.max(meta.width!, meta.height!)).toBe(1000);
    const info = JSON.parse(textOf(r).split(" Screenshot")[0]);
    expect(info).toMatchObject({
      status: "ready",
      kind: "mobile-browser",
    });
    // The hub session id drives the session; it stays out of the chat while live.
    expect(textOf(r)).not.toContain("hub-123");
    expect(hub.calls[0].auth).toBe("Bearer tok-alice");
    expect(
      hub.calls.some((c) => c.path === "/session/hub-123/url" && c.body.url === "https://x.test/")
    ).toBe(true);
    // The model never sees the hub's own session id as its handle.
    expect(info.sessionId).not.toBe("hub-123");
  });

  it("returns 'starting' when the device is slow, then ready on getSessionStatus", async () => {
    const hub = fakeHub({ startDelayMs: 80, shot: await png(200, 400) });
    const reg = new SessionRegistry({
      hubUrl: "https://hub.test/wd/hub",
      fetchImpl: hub.fetchImpl,
      startWaitMs: 10,
    });
    const tools = addSessionTools(reg, alice);
    const r = await tools.startSession.handler({ platform: "iOS", deviceName: "iPhone 16" });
    const started = JSON.parse(textOf(r));
    expect(started.status).toBe("starting");
    const s = await tools.getSessionStatus.handler({ sessionId: started.sessionId });
    expect(textOf(s)).toContain('"status":"ready"');
  });

  it("reports why a session could not start", async () => {
    const hub = fakeHub({ failStart: "No device available matching Galaxy S99" });
    const reg = new SessionRegistry({
      hubUrl: "https://hub.test/wd/hub",
      fetchImpl: hub.fetchImpl,
    });
    const r = await addSessionTools(reg, alice).startSession.handler({
      platform: "Android",
      deviceName: "Galaxy S99",
    });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("No device available matching Galaxy S99");
  });

  it("another user's sessionId is unknown, never usable", async () => {
    const hub = fakeHub({ shot: await png(100, 200) });
    const reg = new SessionRegistry({
      hubUrl: "https://hub.test/wd/hub",
      fetchImpl: hub.fetchImpl,
    });
    const r = await addSessionTools(reg, alice).startSession.handler({ platform: "WIN11" });
    const handle = JSON.parse(textOf(r).split(" Screenshot")[0]).sessionId;
    const asBob = addSessionTools(reg, bob);
    for (const tool of ["getSessionScreenshot", "tap", "stopSession"]) {
      const out = await asBob[tool].handler({ sessionId: handle, x: 1, y: 1 });
      expect(out.isError).toBe(true);
      expect(textOf(out)).toMatch(/Unknown sessionId/);
    }
    expect(hub.calls.filter((c) => c.auth === "Bearer tok-bob")).toHaveLength(0);
  });

  it("caps open sessions per user", async () => {
    const hub = fakeHub({ shot: await png(100, 200) });
    const reg = new SessionRegistry({
      hubUrl: "https://hub.test/wd/hub",
      fetchImpl: hub.fetchImpl,
      maxSessionsPerUser: 1,
    });
    const tools = addSessionTools(reg, alice);
    await tools.startSession.handler({ platform: "WIN11" });
    const second = await tools.startSession.handler({ platform: "WIN11" });
    expect(second.isError).toBe(true);
    expect(
      (await addSessionTools(reg, bob).startSession.handler({ platform: "WIN11" })).isError
    ).toBeUndefined();
  });

  describe("the plan's session limit", () => {
    const phone = { platform: "Android", deviceName: "Pixel 9" };
    const emulator = { ...phone, realDevice: false };
    async function toolsFor(getUserInfo: () => Promise<any>) {
      const hub = fakeHub({ shot: await png(100, 200) });
      const reg = new SessionRegistry({
        hubUrl: "https://hub.test/wd/hub",
        fetchImpl: hub.fetchImpl,
      });
      return addSessionTools(reg, alice, { getUserInfo });
    }
    async function startMany(tools: any, args: any, n: number) {
      for (let i = 0; i < n; i++)
        expect((await tools.startSession.handler(args)).isError).toBeUndefined();
    }

    it("lets a five-session pack run five, not three", async () => {
      const tools = await toolsFor(async () => ({ max_concurrent: 5, max_concurrent_mobile: 5 }));
      await startMany(tools, { platform: "WIN11" }, 5);
      const sixth = await tools.startSession.handler({ platform: "WIN11" });
      expect(sixth.isError).toBe(true);
      expect(textOf(sixth)).toContain("plan runs 5 browser or emulator sessions at a time");
    });

    it("counts real devices apart from browsers and emulators", async () => {
      const tools = await toolsFor(async () => ({ max_concurrent: 2, max_concurrent_mobile: 1 }));
      await startMany(tools, phone, 1);
      await startMany(tools, emulator, 1);
      await startMany(tools, { platform: "WIN11" }, 1);
      expect(textOf(await tools.startSession.handler(phone))).toContain("1 real device session at");
      expect((await tools.startSession.handler(emulator)).isError).toBe(true);
    });

    it("frees a place when a session stops", async () => {
      const tools = await toolsFor(async () => ({ max_concurrent: 1 }));
      const r = await tools.startSession.handler({ platform: "WIN11" });
      const { sessionId } = JSON.parse(textOf(r).split(" Screenshot")[0]);
      await tools.stopSession.handler({ sessionId });
      await startMany(tools, { platform: "WIN11" }, 1);
    });

    it.each([
      ["the lookup fails", () => Promise.reject(new Error("API down"))],
      ["the account has no limit in it", () => Promise.resolve({})],
    ])("falls back to three when %s", async (_, lookup) => {
      const tools = await toolsFor(lookup as () => Promise<any>);
      await startMany(tools, { platform: "WIN11" }, 3);
      expect(textOf(await tools.startSession.handler({ platform: "WIN11" }))).toContain(
        "already have 3 sessions"
      );
    });
  });

  it("needs a signed-in user", async () => {
    const reg = new SessionRegistry({
      hubUrl: "https://hub.test/wd/hub",
      fetchImpl: fakeHub().fetchImpl,
    });
    const r = await addSessionTools(reg, null).startSession.handler({ platform: "WIN11" });
    expect(r.isError).toBe(true);
  });
});

describe("acting on a session", () => {
  async function readySession(windowWidth = 412) {
    const hub = fakeHub({ shot: await png(1080, 2340), windowWidth });
    const reg = new SessionRegistry({
      hubUrl: "https://hub.test/wd/hub",
      fetchImpl: hub.fetchImpl,
    });
    const tools = addSessionTools(reg, alice);
    const r = await tools.startSession.handler({ platform: "Android", deviceName: "Pixel 9" });
    const sessionId = JSON.parse(textOf(r).split(" Screenshot")[0]).sessionId;
    return { hub, tools, sessionId };
  }

  it("taps x/y in screenshot pixels, scaled to CSS pixels", async () => {
    const { hub, tools, sessionId } = await readySession(412);
    // The 1080x2340 screenshot comes back as 462x1000; 412 / 462 CSS px per image px.
    await tools.tap.handler({ sessionId, x: 231, y: 500 });
    const act = hub.calls.find((c) => c.path.endsWith("/actions") && c.method === "POST")!;
    const move = act.body.actions[0].actions[0];
    expect(act.body.actions[0].parameters.pointerType).toBe("touch");
    expect(move.x).toBe(206);
    expect(move.y).toBe(Math.round(500 * (412 / 462)));
  });

  it("taps a listed web element by clicking it", async () => {
    const { hub, tools, sessionId } = await readySession();
    const list = await tools.getSessionElements.handler({ sessionId });
    expect(textOf(list)).toContain("e1 a: Pricing");
    await tools.tap.handler({ sessionId, elementId: "e1" });
    expect(hub.calls.some((c) => c.path === "/session/hub-123/element/el-1/click")).toBe(true);
  });

  it("closes the Android keyboard before clicking a web element", async () => {
    const { hub, tools, sessionId } = await readySession();
    await tools.getSessionElements.handler({ sessionId });
    hub.calls.length = 0;
    await tools.tap.handler({ sessionId, elementId: "e1", screenshot: false });
    const paths = hub.calls.map((c) => c.path);
    const blur = hub.calls.findIndex(
      (c) => c.path.endsWith("/execute/sync") && String(c.body.script).includes("blur()")
    );
    const click = paths.indexOf("/session/hub-123/element/el-1/click");
    expect(blur).toBeGreaterThanOrEqual(0);
    expect(blur).toBeLessThan(click);
    expect(hub.calls[blur].body.args[0]).toMatchObject({
      "element-6066-11e4-a52e-4f735466cecf": "el-1",
    });
  });

  it("does not blur before clicking in a native app", async () => {
    const hub = fakeHub({ shot: await png(1080, 2340) });
    const reg = new SessionRegistry({
      hubUrl: "https://hub.test/wd/hub",
      fetchImpl: hub.fetchImpl,
    });
    const tools = addSessionTools(reg, alice);
    const r = await tools.startSession.handler({
      platform: "Android",
      deviceName: "Pixel 9",
      app: "tb://abc",
    });
    const sessionId = JSON.parse(textOf(r).split(" Screenshot")[0]).sessionId;
    await tools.tap.handler({
      sessionId,
      using: "accessibility id",
      value: "Login",
      screenshot: false,
    });
    expect(hub.calls.some((c) => String(c.body?.script ?? "").includes("blur()"))).toBe(false);
    expect(hub.calls.some((c) => c.path === "/session/hub-123/element/shown-2/click")).toBe(true);
  });

  it("takes WebDriver/Appium locators directly", async () => {
    const { hub, tools, sessionId } = await readySession();
    await tools.tap.handler({ sessionId, using: "accessibility id", value: "Login" });
    const find = hub.calls.find((c) => c.path === "/session/hub-123/elements")!;
    expect(find.body).toEqual({ using: "accessibility id", value: "Login" });
    // The first match is hidden; the visible one is clicked.
    expect(hub.calls.some((c) => c.path === "/session/hub-123/element/shown-2/click")).toBe(true);
  });

  it("presses Android buttons through Appium key codes", async () => {
    const { hub, tools, sessionId } = await readySession();
    await tools.pressButton.handler({ sessionId, button: "home" });
    expect(hub.calls.find((c) => c.path.endsWith("/appium/device/press_keycode"))!.body).toEqual({
      keycode: 3,
    });
  });

  it("refuses Appium mobile: commands through executeScript", async () => {
    const { tools, sessionId } = await readySession();
    const r = await tools.executeScript.handler({
      sessionId,
      script: "mobile: shell",
      args: [{ command: "ls" }],
    });
    expect(r.isError).toBe(true);
  });

  it("stop deletes the hub session and links the test page", async () => {
    const { hub, tools, sessionId } = await readySession();
    const r = await tools.stopSession.handler({ sessionId });
    expect(textOf(r)).toContain("https://testingbot.com/members/tests/hub-123");
    expect(hub.calls.some((c) => c.method === "DELETE" && c.path === "/session/hub-123")).toBe(
      true
    );
    expect((await tools.getSessionScreenshot.handler({ sessionId })).isError).toBe(true);
  });
});

describe("a session the hub has ended", () => {
  it("says it ended and why, and forgets it", async () => {
    const shot = await png(100, 200);
    let ended = false;
    const fetchImpl = (async (url: any, _init: any) => {
      const path = String(url).replace("https://hub.test/wd/hub", "");
      if (path === "/session") {
        return new Response(JSON.stringify({ value: { sessionId: "hub-9" } }), { status: 200 });
      }
      if (ended) {
        return new Response(
          JSON.stringify({
            value: {
              error: "invalid session id",
              message: "A session is either terminated or not started",
            },
          }),
          { status: 404 }
        );
      }
      if (path.endsWith("/screenshot"))
        return new Response(JSON.stringify({ value: shot }), { status: 200 });
      return new Response(JSON.stringify({ value: 100 }), { status: 200 });
    }) as unknown as typeof fetch;
    const reg = new SessionRegistry({ hubUrl: "https://hub.test/wd/hub", fetchImpl });
    const tools = addSessionTools(reg, alice);
    const r = await tools.startSession.handler({ platform: "WIN11" });
    const sessionId = JSON.parse(textOf(r).split(" Screenshot")[0]).sessionId;
    ended = true;
    const out = await tools.getSessionScreenshot.handler({ sessionId });
    expect(out.isError).toBe(true);
    expect(textOf(out)).toMatch(/has ended.*after 15 idle minutes/);
    expect(textOf(await tools.tap.handler({ sessionId, x: 1, y: 1 }))).toMatch(/stopped/);
  });
});

describe("clearing a field", () => {
  it("falls back to backspaces when WebDriver clear leaves the text", async () => {
    const shot = await png(100, 200);
    let fieldText = "200";
    const sent: any[] = [];
    const valuePaths: string[] = [];
    const fetchImpl = (async (url: any, init: any) => {
      const path = String(url).replace("https://hub.test/wd/hub", "");
      const body = init.body ? JSON.parse(init.body) : undefined;
      const ok = (value: unknown) => new Response(JSON.stringify({ value }), { status: 200 });
      if (path === "/session") return ok({ sessionId: "hub-c" });
      if (path.endsWith("/screenshot")) return ok(shot);
      if (path.endsWith("/elements"))
        return ok([
          { "element-6066-11e4-a52e-4f735466cecf": "label-1" },
          { "element-6066-11e4-a52e-4f735466cecf": "field-2" },
        ]);
      if (path.endsWith("/displayed")) return ok(true);
      if (path.endsWith("/clear")) return ok(null); // XCUITest: no effect
      if (path.endsWith("/attribute/value")) return ok(fieldText);
      if (path.endsWith("/name"))
        return ok(path.includes("/field-2/") ? "XCUIElementTypeTextField" : "XCUIElementTypeOther");
      if (path.endsWith("/value")) {
        sent.push(body.text);
        valuePaths.push(path);
        if (body.text.startsWith("\uE003")) fieldText = "";
        else fieldText += body.text;
        return ok(null);
      }
      return ok(100);
    }) as unknown as typeof fetch;
    const reg = new SessionRegistry({ hubUrl: "https://hub.test/wd/hub", fetchImpl });
    const tools = addSessionTools(reg, alice);
    const r = await tools.startSession.handler({
      platform: "iOS",
      deviceName: "iPhone 13",
      app: "tb://x",
    });
    const sessionId = JSON.parse(textOf(r).split(" Screenshot")[0]).sessionId;
    const out = await tools.typeText.handler({
      sessionId,
      using: "accessibility id",
      value: "inputA",
      text: "20",
      clear: true,
    });
    expect(out.isError).toBeUndefined();
    expect(fieldText).toBe("20");
    expect(sent[0]).toBe("\uE003".repeat(5));
    // The field, not the label that shares its accessibility id.
    expect(valuePaths.every((p) => p.includes("/field-2/"))).toBe(true);
  });
});

describe("nativeElements", () => {
  it("reads Android UiAutomator2 source", () => {
    const xml = `<hierarchy><android.widget.FrameLayout bounds="[0,0][1080,2340]" clickable="false"><android.widget.Button text="Sign in" clickable="true" bounds="[100,200][500,300]"/><android.widget.TextView text="Welcome &amp; hello" clickable="false" bounds="[0,0][1080,100]"/><android.view.View clickable="false" bounds="[0,0][10,10]"/></android.widget.FrameLayout></hierarchy>`;
    const els = nativeElements(xml, "android");
    expect(els.map((e) => e.label)).toEqual(["Sign in", "Welcome & hello"]);
    expect(els[0]).toMatchObject({ x: 100, y: 200, w: 400, h: 100, tappable: true });
  });

  it("reads iOS XCUITest source and skips hidden elements", () => {
    const xml = `<AppiumAUT><XCUIElementTypeApplication type="XCUIElementTypeApplication" name="Demo" visible="true" x="0" y="0" width="390" height="844"><XCUIElementTypeButton type="XCUIElementTypeButton" name="login" label="Log in" visible="true" x="20" y="700" width="350" height="44"/><XCUIElementTypeButton type="XCUIElementTypeButton" label="Hidden" visible="false" x="0" y="0" width="10" height="10"/></XCUIElementTypeApplication></AppiumAUT>`;
    const els = nativeElements(xml, "ios");
    expect(els.map((e) => e.label)).toEqual(["Log in"]);
    expect(els[0]).toMatchObject({ cls: "Button", tappable: true });
  });
});

describe("nativeElements hierarchy and state", () => {
  it("nests elements under the listed element they are inside", () => {
    const xml = `<hierarchy><android.widget.FrameLayout bounds="[0,0][1080,2340]"><android.view.ViewGroup clickable="true" resource-id="com.x:id/row" bounds="[0,100][1080,200]"><android.widget.LinearLayout bounds="[0,100][500,200]"><android.widget.TextView text="a > b" bounds="[0,100][500,200]"/></android.widget.LinearLayout><android.widget.Button text="Delete" clickable="true" enabled="false" bounds="[900,100][1080,200]"/></android.view.ViewGroup><android.widget.CheckBox text="Agree" clickable="true" checkable="true" checked="true" bounds="[0,300][1080,400]"></android.widget.CheckBox><android.widget.TextView text="Footer" bounds="[0,500][1080,600]"/></android.widget.FrameLayout></hierarchy>`;
    const els = nativeElements(xml, "android");
    expect(els.map((e) => [e.label, e.depth, e.state])).toEqual([
      ["#row", 0, []],
      ["a > b", 1, []],
      ["Delete", 1, ["disabled"]],
      ["Agree", 0, ["checked"]],
      ["Footer", 0, []],
    ]);
  });

  it("reads iOS switches and nested class names", () => {
    const xml = `<AppiumAUT><XCUIElementTypeCell type="XCUIElementTypeCell" visible="true" x="0" y="0" width="390" height="44"><XCUIElementTypeStaticText type="XCUIElementTypeStaticText" label="Wi-Fi" visible="true" x="0" y="0" width="90" height="44"/><XCUIElementTypeSwitch type="XCUIElementTypeSwitch" name="wifi" value="1" enabled="true" visible="true" x="300" y="0" width="50" height="44"/></XCUIElementTypeCell></AppiumAUT>`;
    const els = nativeElements(xml, "ios");
    expect(els.map((e) => [e.cls, e.depth, e.state])).toEqual([
      ["Cell", 0, []],
      ["StaticText", 1, []],
      ["Switch", 1, ["on"]],
    ]);
  });
});

describe("dev-only hub credentials", () => {
  it("are refused unless the resource URL is on localhost", async () => {
    const { createHostedApp } = await import("../../src/hosted/http-app.js");
    const base = {
      issuer: "https://testingbot.com",
      apiBase: "https://api.testingbot.com",
      introspector: { introspect: async () => ({ active: false }) },
      allowedHosts: ["mcp.testingbot.com", "localhost"],
      devHubBasicAuth: "key:secret",
    };
    expect(() =>
      createHostedApp({ ...base, resourceUrl: "https://mcp.testingbot.com/mcp" })
    ).toThrow(/local development only/);
    expect(() =>
      createHostedApp({ ...base, resourceUrl: "http://localhost:3100/mcp" })
    ).not.toThrow();
  });
});
