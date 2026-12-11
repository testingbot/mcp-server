// Browser sessions through the whole stack against a real chromedriver and
// headless Chrome: desktop (plain W3C WebDriver) and a mobile browser (device
// emulation standing in for a phone). Skips when no chromedriver is found.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import sharp from "sharp";
import {
  findChromedriver,
  handleOf,
  imageOf,
  startHarness,
  textOf,
  type Harness,
} from "../harness/harness.js";

const haveChrome = Boolean(findChromedriver());
let h: Harness;
beforeAll(async () => {
  if (haveChrome) h = await startHarness({ browsers: true });
}, 60_000);
afterAll(async () => h?.close());

const title = async (call: any, sid: string) =>
  JSON.parse(
    textOf(await call("executeScript", { sessionId: sid, script: "return document.title" })).match(
      /"[^"]*"|null/
    )![0]
  );
const path = async (call: any, sid: string) =>
  JSON.parse(
    textOf(
      await call("executeScript", { sessionId: sid, script: "return location.pathname" })
    ).match(/"[^"]*"/)![0]
  );

describe.skipIf(!haveChrome)("desktop browser (WebDriver)", () => {
  it("signs in on a page: elements, locator tap past a hidden duplicate, typing, submit", async () => {
    const tok = h.token("5001");
    const { call } = await h.connect(tok);
    const r = await call("startSession", {
      platform: "WIN11",
      browserName: "chrome",
      url: `${h.site.url}/`,
      name: "harness",
    });
    expect(r.isError, textOf(r)).toBeFalsy();
    const sid = handleOf(r);
    expect(h.hub.created.at(-1)!.caps).toMatchObject({
      browserName: "chrome",
      platformName: "WIN11",
    });
    expect(h.hub.created.at(-1)!.caps["appium:deviceName"]).toBeUndefined();

    // 1280x900 viewport comes back as a 1000 px wide JPEG.
    const meta = await sharp(Buffer.from(imageOf(r).data, "base64")).metadata();
    expect(meta.width).toBe(1000);

    // The element list holds what is visible: the hero "Log in", not the collapsed menu's.
    const els = textOf(await call("getSessionElements", { sessionId: sid }));
    expect(els).toMatch(/Page: Fixture Shop/);
    expect(els).toMatch(/button: Menu/);
    expect(els.match(/Log in/g)).toHaveLength(1);

    // A link-text locator matches both links; the visible one is tapped.
    const tap = await call("tap", { sessionId: sid, using: "link text", value: "Log in" });
    expect(tap.isError, textOf(tap)).toBeFalsy();
    expect(await path(call, sid)).toBe("/login");

    await call("typeText", {
      sessionId: sid,
      using: "css selector",
      value: "#email",
      text: "qa@example.test",
    });
    await call("typeText", {
      sessionId: sid,
      using: "id",
      value: "password",
      text: "not-a-real-password",
    });
    await call("typeText", {
      sessionId: sid,
      using: "css selector",
      value: "#email",
      text: "dev@example.test",
      clear: true,
      submit: true,
    });
    expect(await title(call, sid)).toBe("Signed in");
    const result = textOf(
      await call("findElements", { sessionId: sid, using: "css selector", value: "#result" })
    );
    expect(result).toMatch(/Welcome dev@example.test/);

    await call("pressButton", { sessionId: sid, button: "back" });
    expect(await path(call, sid)).toBe("/");

    const stop = await call("stopSession", { sessionId: sid });
    expect(textOf(stop)).toMatch(/Session stopped/);
    expect(h.hub.openBrowserSessions()).not.toContain(h.hub.created.at(-1)!.id);
  });

  it("taps by x/y in screenshot pixels and hits the element at that spot", async () => {
    const { call } = await h.connect(h.token("5002"));
    const sid = handleOf(
      await call("startSession", { platform: "WIN11", url: `${h.site.url}/coords` })
    );
    const shot = await call("getSessionScreenshot", { sessionId: sid });
    const meta = await sharp(Buffer.from(imageOf(shot).data, "base64")).metadata();
    const k = meta.width! / 1280; // image px per CSS px
    // Button centre in CSS px: (660, 430).
    await call("tap", { sessionId: sid, x: Math.round(660 * k), y: Math.round(430 * k) });
    expect(await title(call, sid)).toBe("clicked 1");
    // A miss does nothing.
    await call("tap", { sessionId: sid, x: 5, y: 5 });
    expect(await title(call, sid)).toBe("clicked 1");
    await call("stopSession", { sessionId: sid });
  });

  it("scrolls with swipe, opens URLs, caps the element list and slow pages still load", async () => {
    const { call } = await h.connect(h.token("5003"));
    const sid = handleOf(await call("startSession", { platform: "WIN11", url: `${h.site.url}/` }));
    await call("swipe", { sessionId: sid, direction: "up" });
    const y = textOf(
      await call("executeScript", { sessionId: sid, script: "return window.scrollY" })
    );
    expect(Number(y)).toBeGreaterThan(100);

    await call("openUrl", { sessionId: sid, url: `${h.site.url}/many` });
    const many = textOf(await call("getSessionElements", { sessionId: sid }));
    const count = many.split("\n").filter((l) => /^e\d+ /.test(l)).length;
    expect(count).toBeGreaterThan(50);
    expect(count).toBeLessThanOrEqual(120);

    const slow = await call("openUrl", { sessionId: sid, url: `${h.site.url}/slow` });
    expect(slow.isError, textOf(slow)).toBeFalsy();
    expect(await title(call, sid)).toBe("Slow");

    const bad = await call("openUrl", { sessionId: sid, url: "example.com" });
    expect(bad.isError).toBe(true);
    await call("stopSession", { sessionId: sid });
  });

  it("runs page JavaScript but refuses Appium mobile: commands", async () => {
    const { call } = await h.connect(h.token("5004"));
    const sid = handleOf(
      await call("startSession", { platform: "WIN11", url: `${h.site.url}/pricing` })
    );
    expect(
      textOf(
        await call("executeScript", { sessionId: sid, script: "return [1+1, document.title]" })
      )
    ).toContain('[2,"Pricing"]');
    const r = await call("executeScript", {
      sessionId: sid,
      script: "mobile: shell",
      args: [{ command: "id" }],
    });
    expect(r.isError).toBe(true);
    await call("stopSession", { sessionId: sid });
  });
});

describe.skipIf(!haveChrome)("mobile browser (Appium capabilities, emulated phone)", () => {
  it("starts with Appium capabilities and maps taps through the CSS viewport", async () => {
    const { call } = await h.connect(h.token("5101"));
    const r = await call("startSession", {
      platform: "Android",
      deviceName: "Pixel 8",
      url: `${h.site.url}/coords`,
    });
    expect(r.isError, textOf(r)).toBeFalsy();
    const sid = handleOf(r);
    expect(h.hub.created.at(-1)!.caps).toMatchObject({
      platformName: "Android",
      browserName: "chrome",
      "appium:deviceName": "Pixel 8",
      "appium:automationName": "UiAutomator2",
      "tb:options": { realDevice: true },
    });
    // Portrait phone: the long side is the height.
    const meta = await sharp(Buffer.from(imageOf(r).data, "base64")).metadata();
    expect(meta.height).toBe(1000);
    expect(meta.width!).toBeLessThan(meta.height!);

    // The fixture button sits at CSS (600..720, 400..460), off a 412 px screen:
    // scroll it into view, then tap where it is now.
    // Mobile Chrome zooms out to fit the page's 720 CSS px, as a phone does:
    // image px map to the layout viewport (innerWidth), not to the 412 px screen.
    const vw = Number(
      textOf(await call("executeScript", { sessionId: sid, script: "return innerWidth" }))
    );
    expect(vw).toBeGreaterThan(412);
    await call("getSessionScreenshot", { sessionId: sid });
    const k = meta.width! / vw;
    await call("tap", { sessionId: sid, x: Math.round(660 * k), y: Math.round(430 * k) });
    expect(await title(call, sid)).toBe("clicked 1");

    await call("pressButton", { sessionId: sid, button: "landscape" });
    expect(
      h.hub.calls.some(
        (c) => c.path.endsWith("/orientation") && c.body?.orientation === "LANDSCAPE"
      )
    ).toBe(true);
    await call("stopSession", { sessionId: sid });
  });
});
