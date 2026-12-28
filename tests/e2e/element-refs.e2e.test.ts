// Element ids (TB-1476): a tap on an id listed before the screen changed must
// never hit whatever is there now; ids for elements that only moved still work.
// Element state is listed, password values never are, and query filters.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  findChromedriver,
  handleOf,
  startHarness,
  textOf,
  type Harness,
} from "../harness/harness.js";

const haveChrome = Boolean(findChromedriver());
let h: Harness;
beforeAll(async () => {
  h = await startHarness({ browsers: haveChrome, registry: { startWaitMs: 20000 } });
});
afterAll(async () => h?.close());

async function start(sub: string, args: Record<string, unknown>) {
  const c = await h.connect(h.token(sub));
  const r = await c.call("startSession", args);
  expect(r.isError, textOf(r)).toBeFalsy();
  const created = h.hub.created.at(-1)!;
  return { ...c, sid: handleOf(r), app: h.hub.native.get(created.id) };
}
const idFor = (list: string, re: RegExp) => {
  const line = list.split("\n").find((l) => re.test(l));
  expect(line, `no line matching ${re} in\n${list}`).toBeTruthy();
  return line!.split(" ")[0];
};

describe.each([
  ["Android", { platform: "Android", deviceName: "Pixel 9", app: "tb://calc" }],
  ["iOS", { platform: "iOS", deviceName: "iPhone 16", platformVersion: "18", app: "tb://calc" }],
] as const)("%s native element ids", (name, caps) => {
  it("refuses an id whose element is gone, follows one that moved", async () => {
    const { call, sid, app } = await start(`70${name.length}1`, caps);
    const list = textOf(await call("getSessionElements", { sessionId: sid }));
    const reset = idFor(list, /Reset/);
    const more = idFor(list, /More/);
    const fieldA = idFor(list, name === "iOS" ? /TextField: inputA/ : /EditText/);

    // "More" removes Reset and moves field A down.
    const m = await call("tap", { sessionId: sid, elementId: more, screenshot: false });
    expect(m.isError, textOf(m)).toBeFalsy();
    expect(app!.get("reset")).toBeUndefined();

    const stale = await call("tap", { sessionId: sid, elementId: reset, screenshot: false });
    expect(stale.isError).toBe(true);
    expect(textOf(stale)).toMatch(/screen changed/);

    // The field moved; its id still types into it, at its new place.
    const t = await call("typeText", {
      sessionId: sid,
      elementId: fieldA,
      text: "7",
      screenshot: false,
    });
    expect(t.isError, textOf(t)).toBeFalsy();
    expect(app!.get("fieldA")!.value).toBe("7");
    await call("stopSession", { sessionId: sid });
  });

  it("keeps ids across listings, never reuses one, and answers a stale id with the screen", async () => {
    const { call, sid } = await start(`70${name.length}7`, caps);
    const first = textOf(await call("getSessionElements", { sessionId: sid }));
    const reset = idFor(first, /Reset/);
    const more = idFor(first, /More/);
    const field = name === "iOS" ? /TextField: inputB/ : undefined;
    await call("tap", { sessionId: sid, elementId: more, screenshot: false });

    const second = textOf(await call("getSessionElements", { sessionId: sid }));
    if (field) expect(idFor(second, field)).toBe(idFor(first, field));
    expect(second).not.toMatch(new RegExp(`\\b${reset} `));

    // Before, ids were renumbered: this one would have named another element.
    const stale = await call("tap", { sessionId: sid, elementId: reset, screenshot: false });
    expect(stale.isError).toBe(true);
    const now = textOf(stale);
    expect(now).toMatch(/Nothing was done\. On screen now/);
    expect(now).toMatch(/untrusted-content/);
    const usable = idFor(now, /TextField|EditText/);
    const typed = await call("typeText", {
      sessionId: sid,
      elementId: usable,
      text: "5",
      screenshot: false,
    });
    expect(typed.isError, textOf(typed)).toBeFalsy();
    await call("stopSession", { sessionId: sid });
  });

  it("keeps an id-less text field's id valid after typing changes its text", async () => {
    // Found again by class and position only: its label is its text.
    const { call, sid, app } = await start(`70${name.length}3`, caps);
    const list = textOf(await call("getSessionElements", { sessionId: sid }));
    const lines = list.split("\n").filter((l) => /^e\d+ (EditText|TextField)/.test(l));
    const note = lines.at(-1)!.split(" ")[0];
    for (const ch of ["ab", "c"]) {
      const r = await call("typeText", {
        sessionId: sid,
        elementId: note,
        text: ch,
        screenshot: false,
      });
      expect(r.isError, textOf(r)).toBeFalsy();
    }
    expect(app!.get("note")!.value).toBe("abc");
    await call("stopSession", { sessionId: sid });
  });

  it("follows an id-less field the soft keyboard panned away", async () => {
    const { call, sid, app } = await start(`70${name.length}4`, caps);
    app!.panOnKeyboard = true;
    const list = textOf(await call("getSessionElements", { sessionId: sid }));
    const lines = list.split("\n").filter((l) => /^e\d+ (EditText|TextField)/.test(l));
    const note = lines.at(-1)!.split(" ")[0];
    for (const ch of ["x", "y"]) {
      const r = await call("typeText", {
        sessionId: sid,
        elementId: note,
        text: ch,
        screenshot: false,
      });
      expect(r.isError, textOf(r)).toBeFalsy();
    }
    expect(app!.panned).toBe(true);
    expect(app!.get("note")!.value).toBe("xy");
    await call("stopSession", { sessionId: sid });
  });

  it("types by element id into a field with a bare (React Native) resource id", async () => {
    // Real UiAutomator2 adds the app package to a bare id, so "id" finds nothing.
    const { call, sid, app } = await start(`70${name.length}6`, caps);
    const list = textOf(await call("getSessionElements", { sessionId: sid }));
    const fields = list.split("\n").filter((l) => /^e\d+ (EditText|TextField)/.test(l));
    const b = fields[1].split(" ")[0];
    const r = await call("typeText", {
      sessionId: sid,
      elementId: b,
      text: "9",
      screenshot: false,
    });
    expect(r.isError, textOf(r)).toBeFalsy();
    expect(app!.get("fieldB")!.value).toBe("9");
    await call("stopSession", { sessionId: sid });
  });

  it("lists what a text field holds", async () => {
    const { call, sid } = await start(`70${name.length}5`, caps);
    await call("typeText", {
      sessionId: sid,
      using: "accessibility id",
      value: "inputB",
      text: "31",
      screenshot: false,
    });
    const list = textOf(await call("getSessionElements", { sessionId: sid }));
    // iOS labels a field by its name; Android shows its text as the label.
    expect(list).toMatch(name === "iOS" ? /TextField: inputB value "31"/ : /EditText: 31/);
    await call("stopSession", { sessionId: sid });
  });

  it("hides password values and filters with query", async () => {
    const { call, sid, app } = await start(`70${name.length}2`, caps);
    const pin = idFor(
      textOf(await call("getSessionElements", { sessionId: sid })),
      /password field/
    );
    await call("typeText", { sessionId: sid, elementId: pin, text: "4321", screenshot: false });
    expect(app!.get("pin")!.value).toBe("4321");

    const list = textOf(await call("getSessionElements", { sessionId: sid }));
    expect(list).toMatch(/\(password field\)/);
    expect(list).not.toContain("4321");

    const q = textOf(await call("getSessionElements", { sessionId: sid, query: "more" }));
    expect(q).toMatch(/More/);
    expect(q).not.toMatch(/Reset|inputB/);
    const none = textOf(await call("getSessionElements", { sessionId: sid, query: "zzz" }));
    expect(none).toMatch(/No element matches "zzz"/);
    await call("stopSession", { sessionId: sid });
  });
});

describe.skipIf(!haveChrome)("browser element ids", () => {
  it("lists state, hides password values, and refuses ids from before a rebuild", async () => {
    const { call, sid } = await start("7101", {
      platform: "WIN11",
      browserName: "chrome",
      url: `${h.site.url}/refs`,
    });
    const list = textOf(await call("getSessionElements", { sessionId: sid }));
    expect(list).toMatch(/input\[checkbox\].*\(checked\)/);
    expect(list).toMatch(/button: Continue \(disabled\)/);
    expect(list).toMatch(/value "red shoes"/);
    expect(list).toMatch(/\[password\]: Secret \(value "\(hidden\)"\)/);
    expect(list).not.toContain("hunter2");

    const search = idFor(list, /\[text\]/);
    const rebuild = idFor(list, /Rebuild/);
    const r = await call("tap", { sessionId: sid, elementId: rebuild, screenshot: false });
    expect(r.isError, textOf(r)).toBeFalsy();

    const stale = await call("typeText", {
      sessionId: sid,
      elementId: search,
      text: "x",
      screenshot: false,
    });
    expect(stale.isError).toBe(true);
    expect(textOf(stale)).toMatch(/screen changed/);

    const q = textOf(await call("getSessionElements", { sessionId: sid, query: "continue" }));
    expect(q).toMatch(/Page: Rebuilt/);
    expect(q.split("\n").filter((l) => /^e\d/.test(l))).toHaveLength(1);
    await call("stopSession", { sessionId: sid });
  });
});
