// The agent actions (session-actions.ts) through the whole stack against a
// real chromedriver and headless Chrome: keys, history, hover, <select>, tabs,
// JavaScript dialogs, scrolling to an element and waiting. Skips when no
// chromedriver is found.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  fencedValue,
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

const js = async (call: any, sid: string, script: string) =>
  fencedValue(await call("executeScript", { sessionId: sid, script }));
const textById = (call: any, sid: string, id: string) =>
  js(call, sid, `return document.getElementById('${id}').textContent`);

describe.skipIf(!haveChrome)("agent actions in a desktop browser", () => {
  let call: any;
  let sid: string;
  beforeAll(async () => {
    ({ call } = await h.connect(h.token("8101")));
    const r = await call("startSession", { platform: "WIN11", url: `${h.site.url}/actions` });
    expect(r.isError, textOf(r)).toBeFalsy();
    sid = handleOf(r);
    // Dialogs stay open for handleDialog.
    expect(h.hub.created.at(-1)!.caps.unhandledPromptBehavior).toBe("ignore");
  });
  afterAll(async () => call?.("stopSession", { sessionId: sid }));

  it("presses keys with modifiers into a focused field", async () => {
    const r = await call("pressKey", {
      sessionId: sid,
      key: "a",
      modifiers: ["Shift"],
      using: "id",
      value: "a",
    });
    expect(r.isError, textOf(r)).toBeFalsy();
    expect(imageOf(r)).toBeTruthy();
    await call("pressKey", { sessionId: sid, key: "Tab", screenshot: false });
    expect(await js(call, sid, "return document.activeElement.id")).toBe("b");
    await call("pressKey", {
      sessionId: sid,
      key: "down",
      modifiers: ["Control"],
      screenshot: false,
    });
    expect(await textById(call, sid, "keys")).toBe("S-Shift S-A Tab C-Control C-ArrowDown ");
    expect(await js(call, sid, "return document.getElementById('a').value")).toBe("A");
  });

  it("hovers without clicking", async () => {
    const r = await call("hover", {
      sessionId: sid,
      using: "id",
      value: "menu",
      screenshot: false,
    });
    expect(r.isError, textOf(r)).toBeFalsy();
    expect(await textById(call, sid, "tip")).toBe("Hovered menu");
  });

  it("selects a <select> option by label and fires change", async () => {
    const r = await call("selectOption", {
      sessionId: sid,
      using: "css selector",
      value: "#country",
      label: "belg",
      screenshot: false,
    });
    expect(r.isError, textOf(r)).toBeFalsy();
    expect(await textById(call, sid, "picked")).toBe("Picked be");
    const none = await call("selectOption", {
      sessionId: sid,
      using: "id",
      value: "country",
      label: "Narnia",
    });
    expect(none.isError).toBe(true);
    expect(textOf(none)).toMatch(/1: France\n2: Belgium/);
  });

  it("answers confirm and prompt; any other action meanwhile says a dialog is open", async () => {
    await call("tap", { sessionId: sid, using: "id", value: "confirm", screenshot: false });
    const blocked = await call("getSessionScreenshot", { sessionId: sid });
    expect(blocked.isError).toBe(true);
    expect(textOf(blocked)).toMatch(/dialog[\s\S]*handleDialog[\s\S]*Delete everything\?/);
    const read = await call("handleDialog", { sessionId: sid, action: "read" });
    expect(textOf(read)).toMatch(/Delete everything\?/);
    await call("handleDialog", { sessionId: sid, action: "dismiss", screenshot: false });
    expect(await textById(call, sid, "answer")).toBe("cancelled");

    await call("tap", { sessionId: sid, using: "id", value: "prompt", screenshot: false });
    const ok = await call("handleDialog", { sessionId: sid, action: "accept", text: "Ada" });
    expect(ok.isError, textOf(ok)).toBeFalsy();
    expect(imageOf(ok)).toBeTruthy();
    expect(await textById(call, sid, "answer")).toBe("Hi Ada");
    expect(textOf(await call("handleDialog", { sessionId: sid, action: "accept" }))).toBe(
      "No dialog is open."
    );
  });

  it("waits for late content, then times out on content that never comes", async () => {
    await call("tap", { sessionId: sid, using: "id", value: "later", screenshot: false });
    const r = await call("waitFor", { sessionId: sid, text: "order placed", screenshot: false });
    expect(textOf(r)).toMatch(/^Done waiting/);
    const el = await call("waitFor", {
      sessionId: sid,
      using: "css selector",
      value: "#late",
      screenshot: false,
    });
    expect(textOf(el)).toMatch(/^Done waiting/);
    const never = await call("waitFor", {
      sessionId: sid,
      text: "Refund issued",
      timeoutSeconds: 1,
      screenshot: false,
    });
    expect(textOf(never)).toMatch(/^Timed out after/);
  });

  it("scrolls the bottom of the page into view", async () => {
    expect(await js(call, sid, "return window.scrollY")).toBe(0);
    const r = await call("scrollIntoView", {
      sessionId: sid,
      text: "very bottom",
      screenshot: false,
    });
    expect(r.isError, textOf(r)).toBeFalsy();
    expect(await js(call, sid, "return window.scrollY")).toBeGreaterThan(2000);
  });

  it("follows a link into a new tab, switches, closes it, and goes back and forward", async () => {
    await call("scrollIntoView", {
      sessionId: sid,
      using: "id",
      value: "newtab",
      screenshot: false,
    });
    const tap = await call("tap", {
      sessionId: sid,
      using: "id",
      value: "newtab",
      screenshot: false,
    });
    expect(textOf(tap)).toMatch(/A new tab or window opened \(2 open\)/);
    const list = textOf(await call("manageTabs", { sessionId: sid, action: "list" }));
    expect(list).toMatch(/1 \(current\): Actions/);
    expect(list).toMatch(/2: Pricing/);
    await call("manageTabs", { sessionId: sid, action: "switch", tab: 2, screenshot: false });
    expect(await js(call, sid, "return document.title")).toBe("Pricing");
    const closed = await call("manageTabs", { sessionId: sid, action: "close", screenshot: false });
    expect(textOf(closed)).toMatch(/now on tab 1 of 1/);
    expect(await js(call, sid, "return document.title")).toBe("Actions");

    await call("openUrl", { sessionId: sid, url: `${h.site.url}/pricing`, screenshot: false });
    await call("navigate", { sessionId: sid, action: "back", screenshot: false });
    expect(await js(call, sid, "return document.title")).toBe("Actions");
    await call("navigate", { sessionId: sid, action: "forward", screenshot: false });
    expect(await js(call, sid, "return document.title")).toBe("Pricing");
    const reload = await call("navigate", { sessionId: sid, action: "reload" });
    expect(reload.isError, textOf(reload)).toBeFalsy();
  });
});
