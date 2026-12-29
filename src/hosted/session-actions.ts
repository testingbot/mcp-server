import { z } from "zod";
import { fenceUntrusted } from "../lib/untrusted.js";
import { HubClient, HubError, elementId, elementRef, wireLocator } from "../device/index.js";
import type { Entry } from "./session-tools.js";
import {
  featureData,
  registerSessionFeature,
  type SessionContext as ActionContext,
} from "./session-extensions.js";
import { registerHostedTools, type HostedToolPolicy } from "./tool-policy.js";

// Browser and app actions beyond tap/type/swipe: keys, history, hover,
// <select>, tabs, JavaScript dialogs, scrolling to an element and waiting for
// something to appear. They share session-tools.ts's handle checks, element
// targets and "answer with a fresh screenshot" behaviour through SessionContext
// (session-extensions.ts); this file registers them itself (bottom).

type ToolDef = {
  name: string;
  description: string;
  schema: any;
  handler: (args: any) => Promise<any>;
};

const text = (t: string) => ({ content: [{ type: "text", text: t }] });
const fail = (t: string) => ({ content: [{ type: "text", text: t }], isError: true });

// W3C WebDriver key codes (WebDriver spec, "Keyboard actions").
export const WEB_KEYS: Record<string, string> = {
  Enter: "",
  Tab: "",
  Escape: "",
  Backspace: "",
  Delete: "",
  ArrowLeft: "",
  ArrowUp: "",
  ArrowRight: "",
  ArrowDown: "",
  Home: "",
  End: "",
  PageUp: "",
  PageDown: "",
  Space: "",
  ...Object.fromEntries(
    Array.from({ length: 12 }, (_, i) => [`F${i + 1}`, String.fromCharCode(0xe031 + i)])
  ),
};
const WEB_MODIFIERS: Record<string, string> = {
  Shift: "",
  Control: "",
  Alt: "",
  Meta: "",
};
// Android KeyEvent codes and meta states (UiAutomator2 press_keycode).
const ANDROID_KEYS: Record<string, number> = {
  Enter: 66,
  Tab: 61,
  Escape: 111,
  Backspace: 67,
  Delete: 112,
  ArrowUp: 19,
  ArrowDown: 20,
  ArrowLeft: 21,
  ArrowRight: 22,
  Home: 122,
  End: 123,
  PageUp: 92,
  PageDown: 93,
  Space: 62,
};
const ANDROID_META: Record<string, number> = { Shift: 1, Alt: 2, Control: 4096, Meta: 65536 };

const KEY_ALIASES: Record<string, string> = {
  return: "Enter",
  esc: "Escape",
  del: "Delete",
  up: "ArrowUp",
  down: "ArrowDown",
  left: "ArrowLeft",
  right: "ArrowRight",
  pgup: "PageUp",
  pgdn: "PageDown",
  " ": "Space",
};

// "enter", "Return", "ArrowUp", "a" -> a canonical name, or a single character.
export function normalizeKey(key: string): { name?: string; char?: string } | null {
  const k = String(key ?? "");
  if ([...k].length === 1 && k !== " ") return { char: k };
  const lower = k.trim().toLowerCase();
  if (Object.hasOwn(KEY_ALIASES, lower)) return { name: KEY_ALIASES[lower] };
  if (Object.hasOwn(KEY_ALIASES, k)) return { name: KEY_ALIASES[k] };
  const name = Object.keys(WEB_KEYS).find((n) => n.toLowerCase() === lower);
  return name ? { name } : null;
}

export function keyActions(
  key: { name?: string; char?: string },
  modifiers: string[],
  times: number
) {
  const code = key.char ?? WEB_KEYS[key.name!];
  const mods = modifiers.map((m) => WEB_MODIFIERS[m]);
  const actions: any[] = [];
  for (let i = 0; i < times; i++) {
    for (const m of mods) actions.push({ type: "keyDown", value: m });
    actions.push({ type: "keyDown", value: code }, { type: "keyUp", value: code });
    for (const m of [...mods].reverse()) actions.push({ type: "keyUp", value: m });
  }
  return [{ type: "key", id: "keyboard", actions }];
}

export function isAlertOpen(err: unknown): boolean {
  return (
    err instanceof HubError &&
    (err.error === "unexpected alert open" ||
      /unexpected alert open|modal dialog/i.test(err.message))
  );
}

// What an open JavaScript dialog says, for a message that tells the model to
// deal with it. The text comes from the page: fenced.
export async function dialogNotice(hub: HubClient, id: string): Promise<string> {
  const said = await hub.request("GET", hub.s(id, "/alert/text")).catch(() => null);
  const body =
    typeof said === "string" && said ? `\n${fenceUntrusted(said.slice(0, 1000), "page")}` : "";
  return `A JavaScript dialog (alert, confirm or prompt) is open and blocks the page. Call handleDialog with action 'accept' or 'dismiss' (and text, for a prompt).${body}`;
}

const SELECT_SCRIPT = `
const el = arguments[0], by = arguments[1], want = arguments[2];
if (!el || el.tagName !== 'SELECT') return { problem: 'not-select', tag: el ? el.tagName.toLowerCase() : null };
const opts = Array.from(el.options);
const t = (o) => (o.text || '').trim().replace(/\\s+/g, ' ');
let i = -1;
if (by === 'index') i = Number(want);
else if (by === 'value') i = opts.findIndex((o) => o.value === want);
else {
  const w = String(want).trim().toLowerCase();
  i = opts.findIndex((o) => t(o).toLowerCase() === w);
  if (i < 0) i = opts.findIndex((o) => t(o).toLowerCase().includes(w));
}
if (!(i >= 0 && i < opts.length)) return { problem: 'no-option', options: opts.slice(0, 60).map(t) };
if (opts[i].disabled) return { problem: 'disabled', label: t(opts[i]) };
el.focus();
el.selectedIndex = i;
opts[i].selected = true;
el.dispatchEvent(new Event('input', { bubbles: true }));
el.dispatchEvent(new Event('change', { bubbles: true }));
return { label: t(opts[i]), value: opts[i].value, index: i };
`;

// Scroll the first visible element whose text contains arguments[0] into view.
const SCROLL_TO_TEXT_SCRIPT = `
const want = String(arguments[0]).toLowerCase();
const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
let n;
while ((n = walker.nextNode())) {
  if (!n.textContent || !n.textContent.toLowerCase().includes(want)) continue;
  const el = n.parentElement;
  if (!el) continue;
  const st = getComputedStyle(el);
  if (st.display === 'none' || st.visibility === 'hidden') continue;
  const r = el.getBoundingClientRect();
  if (r.width === 0 && r.height === 0) continue;
  el.scrollIntoView({ block: 'center', inline: 'center' });
  return true;
}
return false;
`;

const PAGE_HAS_TEXT_SCRIPT =
  "return ((document.body && document.body.innerText) || '').toLowerCase().includes(String(arguments[0]).toLowerCase())";

const iosQuote = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

export function addSessionActionTools(ctx: ActionContext): Record<string, ToolDef> {
  const tools: Record<string, ToolDef> = {};
  const { ready, resolveTarget, afterAction, pointer } = ctx;
  const webOnly = (e: Entry, what: string) =>
    e.kind === "native" ? `${what} only works in browser sessions.` : null;

  tools.pressKey = {
    name: "pressKey",
    description:
      "Press a keyboard key in the session, optionally with modifiers and repeated: Enter, Tab, Escape, Backspace, Delete, arrows, Home, End, PageUp, PageDown, Space, F1-F12 or one character. Goes to the focused element, or first focuses elementId / a locator. E.g. Tab to move between fields, Escape to close a menu, Control+a to select all (Meta on macOS). Android apps get the matching key code; iOS only supports Enter, Backspace and characters.",
    schema: {
      sessionId: ctx.sessionIdArg,
      key: z
        .string()
        .describe(
          "Key name (Enter, Tab, Escape, Backspace, Delete, ArrowUp, ArrowDown, ArrowLeft, ArrowRight, Home, End, PageUp, PageDown, Space, F1-F12) or a single character."
        ),
      modifiers: z
        .array(z.enum(["Shift", "Control", "Alt", "Meta"]))
        .optional()
        .describe("Keys held down while `key` is pressed."),
      times: z
        .number()
        .int()
        .min(1)
        .max(20)
        .optional()
        .describe("Press it this many times (default 1)."),
      ...ctx.targetArgs,
      screenshot: ctx.screenshotArg,
    },
    handler: async (args: any) => {
      const { e, hub, id } = await ready(args.sessionId);
      const key = normalizeKey(args.key);
      if (!key)
        return fail(
          `Unknown key "${args.key}". Use a key name such as Enter, Tab, Escape, ArrowDown, or one character.`
        );
      const mods: string[] = Array.isArray(args.modifiers) ? args.modifiers : [];
      const times = Math.min(20, Math.max(1, Number(args.times) || 1));
      const label = `${mods.length ? `${mods.join("+")}+` : ""}${key.name ?? key.char}`;
      const hasTarget = Boolean(
        args.elementId ||
        (args.using && args.value) ||
        (typeof args.x === "number" && typeof args.y === "number")
      );
      if (hasTarget) {
        const t = await resolveTarget(e, hub, id, args, true);
        if (t.webId && e.kind !== "native") {
          await hub.request("POST", hub.s(id, "/execute/sync"), {
            script: "arguments[0].focus()",
            args: [elementRef(t.webId)],
          });
        } else if (t.webId) {
          await hub.request("POST", hub.s(id, `/element/${encodeURIComponent(t.webId)}/click`));
        } else {
          await pointer(hub, id, e.kind, [
            { type: "pointerMove", duration: 0, x: t.x, y: t.y, origin: "viewport" },
            { type: "pointerDown", button: 0 },
            { type: "pause", duration: 80 },
            { type: "pointerUp", button: 0 },
          ]);
        }
      }
      if (e.platform === "ios") {
        // XCUITest (apps and Safari) has no key events: type into the focused field.
        if (mods.length) return fail("Modifier keys are not available on iOS.");
        const ch =
          key.char ?? (key.name === "Enter" ? "\n" : key.name === "Backspace" ? "\b" : null);
        if (ch === null)
          return fail(
            `${key.name} is not available on iOS; only Enter, Backspace and characters are.`
          );
        const active = elementId(
          await hub.request("GET", hub.s(id, "/element/active")).catch(() => null)
        );
        if (!active) return fail("No field has focus. Give an elementId or locator of the field.");
        const value = ch.repeat(times);
        await hub.request("POST", hub.s(id, `/element/${encodeURIComponent(active)}/value`), {
          text: value,
          value: [...value],
        });
      } else if (e.kind === "native") {
        // Android app: a key code, or a character typed into the focused field.
        if (key.name) {
          const keycode = ANDROID_KEYS[key.name];
          if (keycode === undefined) return fail(`${key.name} is not available in Android apps.`);
          const metastate = mods.reduce((m, k) => m | ANDROID_META[k], 0);
          for (let i = 0; i < times; i++) {
            await hub.request("POST", hub.s(id, "/appium/device/press_keycode"), {
              keycode,
              ...(metastate ? { metastate } : {}),
            });
          }
        } else {
          if (mods.length)
            return fail("Modifiers with a character are not available in Android apps.");
          const active = elementId(
            await hub.request("GET", hub.s(id, "/element/active")).catch(() => null)
          );
          if (!active)
            return fail("No field has focus. Give an elementId or locator of the field.");
          const value = key.char!.repeat(times);
          await hub.request("POST", hub.s(id, `/element/${active}/value`), {
            text: value,
            value: [...value],
          });
        }
      } else {
        await hub.request("POST", hub.s(id, "/actions"), { actions: keyActions(key, mods, times) });
        await hub.request("DELETE", hub.s(id, "/actions")).catch(() => null);
      }
      return afterAction(
        e,
        hub,
        id,
        `Pressed ${label}${times > 1 ? ` ${times} times` : ""}.`,
        args
      );
    },
  };

  tools.navigate = {
    name: "navigate",
    description:
      "Go back, go forward or reload the page in a browser session (the browser's history buttons). In an Android app, back presses the system back button. To open a new address use openUrl.",
    schema: {
      sessionId: ctx.sessionIdArg,
      action: z.enum(["back", "forward", "reload"]),
      screenshot: ctx.screenshotArg,
    },
    handler: async (args: any) => {
      const { e, hub, id } = await ready(args.sessionId);
      const action = String(args.action);
      if (e.kind === "native") {
        if (action !== "back" || e.platform !== "android")
          return fail("In apps only Android has back; tap the app's own controls instead.");
        await hub.request("POST", hub.s(id, "/appium/device/press_keycode"), { keycode: 4 });
      } else {
        const path = { back: "/back", forward: "/forward", reload: "/refresh" }[action];
        if (!path) return fail("action must be back, forward or reload.");
        await hub.request("POST", hub.s(id, path), {}, 55_000);
      }
      const done = { back: "Went back", forward: "Went forward", reload: "Reloaded the page" }[
        action
      ];
      return afterAction(e, hub, id, `${done}.`, args);
    },
  };

  tools.hover = {
    name: "hover",
    description:
      "Move the mouse over an element (elementId, locator, or x/y in the last screenshot) without clicking, to open hover menus or tooltips. Desktop browsers only: touch screens have no hover.",
    schema: { sessionId: ctx.sessionIdArg, ...ctx.targetArgs, screenshot: ctx.screenshotArg },
    handler: async (args: any) => {
      const { e, hub, id } = await ready(args.sessionId);
      if (e.kind !== "desktop")
        return fail("Touch screens have no hover; tap the element instead.");
      const t = await resolveTarget(e, hub, id, args);
      const move = t.webId
        ? { type: "pointerMove", duration: 150, x: 0, y: 0, origin: elementRef(t.webId) }
        : { type: "pointerMove", duration: 150, x: t.x, y: t.y, origin: "viewport" };
      await pointer(hub, id, e.kind, [move, { type: "pause", duration: 200 }]);
      const shownLabel = args.elementId ? fenceUntrusted(t.label, "page") : t.label;
      return afterAction(e, hub, id, `Hovered over ${shownLabel}.`, args);
    },
  };

  tools.selectOption = {
    name: "selectOption",
    description:
      "Choose an option in a <select> dropdown of a web page, by its visible label (exact, else the first that contains it), value or 0-based index, and fire the page's change events. Target the <select> with an elementId or a locator. If no option matches, the error lists the options. For custom (non-<select>) dropdowns, tap them instead.",
    schema: {
      sessionId: ctx.sessionIdArg,
      ...ctx.targetArgs,
      label: z.string().optional().describe("Visible text of the option."),
      optionValue: z.string().optional().describe("The option's value attribute."),
      index: z.number().int().min(0).optional().describe("0-based position of the option."),
      screenshot: ctx.screenshotArg,
    },
    handler: async (args: any) => {
      const { e, hub, id } = await ready(args.sessionId);
      const notWeb = webOnly(e, "selectOption");
      if (notWeb) return fail(`${notWeb} In apps, tap the picker and then the option.`);
      const optionValue = args.optionValue;
      const [by, want] =
        args.label !== undefined
          ? ["label", String(args.label)]
          : optionValue !== undefined
            ? ["value", String(optionValue)]
            : args.index !== undefined
              ? ["index", Number(args.index)]
              : [null, null];
      if (!by) return fail("Give the option's label, optionValue or index.");
      const t = await resolveTarget(e, hub, id, args);
      if (!t.webId) return fail("Target the <select> with an elementId or a locator, not x/y.");
      const r = await hub.request("POST", hub.s(id, "/execute/sync"), {
        script: SELECT_SCRIPT,
        args: [elementRef(t.webId), by, want],
      });
      if (r?.problem === "not-select")
        return fail(
          `That element is a <${r.tag ?? "?"}>, not a <select>. For a custom dropdown, tap it and then tap the option.`
        );
      if (r?.problem === "disabled")
        return fail(`That option is disabled: ${fenceUntrusted(String(r.label), "page")}`);
      if (r?.problem === "no-option")
        return fail(
          `No option matches ${by} "${want}". The options are:\n${fenceUntrusted((r.options ?? []).map((o: string, i: number) => `${i}: ${o}`).join("\n"), "page")}`
        );
      const shownLabel = args.elementId ? fenceUntrusted(t.label, "page") : t.label;
      return afterAction(e, hub, id, `Selected option ${Number(r?.index)} of ${shownLabel}.`, args);
    },
  };

  tools.manageTabs = {
    name: "manageTabs",
    description:
      "List, switch to, open or close the browser's tabs and windows. Links that open a new tab leave the session on the old one until you switch. list shows each tab's number, title and URL; switch and close take `tab` (its number); new opens an empty tab, or `url`, and switches to it.",
    schema: {
      sessionId: ctx.sessionIdArg,
      action: z.enum(["list", "switch", "new", "close"]),
      tab: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe("Tab number from action 'list'. close without it closes the current tab."),
      url: z.string().optional().describe("For action 'new': an http(s) URL to open in it."),
      screenshot: ctx.screenshotArg,
    },
    handler: async (args: any) => {
      const { e, hub, id } = await ready(args.sessionId);
      const notWeb = webOnly(e, "manageTabs");
      if (notWeb) return fail(notWeb);
      const handles = ((await hub.request("GET", hub.s(id, "/window/handles"))) ?? []) as string[];
      const current = String(
        (await hub.request("GET", hub.s(id, "/window")).catch(() => "")) ?? ""
      );
      const pick = () => {
        const n = Number(args.tab);
        if (!(n >= 1 && n <= handles.length))
          throw new Error(
            `There ${handles.length === 1 ? "is 1 tab" : `are ${handles.length} tabs`}; give a tab number from action 'list'.`
          );
        return handles[n - 1];
      };
      const sw = (handle: string) =>
        hub.request("POST", hub.s(id, "/window"), { handle, name: handle });
      featureData(e).tabs = handles.length;
      switch (args.action) {
        case "list": {
          const lines: string[] = [];
          try {
            for (const [i, h] of handles.slice(0, 10).entries()) {
              await sw(h);
              const title = await hub.request("GET", hub.s(id, "/title")).catch(() => "");
              const url = await hub.request("GET", hub.s(id, "/url")).catch(() => "");
              lines.push(
                `${i + 1}${h === current ? " (current)" : ""}: ${String(title ?? "").slice(0, 100)} — ${String(url ?? "").slice(0, 200)}`
              );
            }
          } finally {
            if (current) await sw(current).catch(() => null);
          }
          const more = handles.length > 10 ? `\n${handles.length - 10} more not listed.` : "";
          return text(
            `${handles.length} tab(s).\n${fenceUntrusted(lines.join("\n"), "page")}${more}`
          );
        }
        case "switch": {
          const h = pick();
          await sw(h);
          return afterAction(e, hub, id, `Switched to tab ${args.tab}.`, args);
        }
        case "new": {
          if (args.url !== undefined && !/^https?:\/\//i.test(String(args.url)))
            return fail("`url` must start with http:// or https://.");
          const r = await hub.request("POST", hub.s(id, "/window/new"), { type: "tab" });
          if (r?.handle) await sw(String(r.handle));
          if (args.url)
            await hub.request("POST", hub.s(id, "/url"), { url: String(args.url) }, 55_000);
          featureData(e).tabs = handles.length + 1;
          return afterAction(
            e,
            hub,
            id,
            `Opened a new tab (${handles.length + 1})${args.url ? ` with ${args.url}` : ""}.`,
            args
          );
        }
        case "close": {
          if (handles.length <= 1)
            return fail("That is the only tab. End the session with stopSession instead.");
          const h = args.tab !== undefined ? pick() : current;
          if (h !== current) await sw(h);
          await hub.request("DELETE", hub.s(id, "/window"));
          const left = handles.filter((x) => x !== h);
          const next = h === current ? left[0] : current;
          await sw(next);
          featureData(e).tabs = left.length;
          return afterAction(
            e,
            hub,
            id,
            `Closed the tab; now on tab ${left.indexOf(next) + 1} of ${left.length}.`,
            args
          );
        }
      }
      return fail("action must be list, switch, new or close.");
    },
  };

  tools.handleDialog = {
    name: "handleDialog",
    description:
      "Deal with a JavaScript alert, confirm or prompt (or an iOS/Android system alert): read its text, accept it (OK; with `text` typed into a prompt first) or dismiss it (Cancel). While a dialog is open, other actions fail and say so. Only accept what the user would want; dialog text comes from the page.",
    schema: {
      sessionId: ctx.sessionIdArg,
      action: z.enum(["read", "accept", "dismiss"]),
      text: z.string().optional().describe("For a prompt: the answer to type before accepting."),
      screenshot: ctx.screenshotArg,
    },
    handler: async (args: any) => {
      const { e, hub, id } = await ready(args.sessionId);
      let said: unknown;
      try {
        said = await hub.request("GET", hub.s(id, "/alert/text"));
      } catch (err) {
        if (
          err instanceof HubError &&
          (err.error === "no such alert" || /no such alert|no alert/i.test(err.message))
        )
          return fail("No dialog is open.");
        throw err;
      }
      const quoted = fenceUntrusted(
        String(said ?? "").slice(0, 1000),
        e.kind === "native" ? "app" : "page"
      );
      if (args.action === "read") return text(`The open dialog says:\n${quoted}`);
      if (args.action === "accept" && args.text !== undefined)
        await hub.request("POST", hub.s(id, "/alert/text"), { text: String(args.text) });
      await hub.request(
        "POST",
        hub.s(id, args.action === "accept" ? "/alert/accept" : "/alert/dismiss")
      );
      return afterAction(
        e,
        hub,
        id,
        `${args.action === "accept" ? "Accepted" : "Dismissed"} the dialog. It said:\n${quoted}\n`,
        args
      );
    },
  };

  tools.scrollIntoView = {
    name: "scrollIntoView",
    description:
      "Scroll until an element is in view: an elementId or locator, or the first element whose text contains `text`. Use it before tapping something below the fold. In apps, give `text` (Android scrolls the first scrollable list; iOS the first scroll view).",
    schema: {
      sessionId: ctx.sessionIdArg,
      ...ctx.targetArgs,
      text: z
        .string()
        .optional()
        .describe("Scroll to the first element whose text contains this (case-insensitive)."),
      screenshot: ctx.screenshotArg,
    },
    handler: async (args: any) => {
      const { e, hub, id } = await ready(args.sessionId);
      const want = args.text !== undefined ? String(args.text) : undefined;
      if (e.kind === "native") {
        if (!want)
          return fail("In apps, give `text` to scroll to; element ids there are screen positions.");
        if (e.platform === "android") {
          const sel = `new UiScrollable(new UiSelector().scrollable(true)).scrollIntoView(new UiSelector().textContains(${JSON.stringify(want)}))`;
          const found = await hub
            .request("POST", hub.s(id, "/element"), { using: "-android uiautomator", value: sel })
            .catch((err) => {
              if (
                err instanceof HubError &&
                /no such element|could not be located/i.test(err.message)
              )
                return null;
              throw err;
            });
          if (!elementId(found))
            return fail(`No element with text containing "${want}" was found while scrolling.`);
        } else {
          await hub.request("POST", hub.s(id, "/execute/sync"), {
            script: "mobile: scroll",
            args: [
              {
                predicateString: `label CONTAINS[c] ${iosQuote(want)} OR value CONTAINS[c] ${iosQuote(want)}`,
                toVisible: true,
              },
            ],
          });
        }
        return afterAction(e, hub, id, `Scrolled to "${want}".`, args);
      }
      if (want !== undefined && !args.elementId && !args.using) {
        const ok = await hub.request("POST", hub.s(id, "/execute/sync"), {
          script: SCROLL_TO_TEXT_SCRIPT,
          args: [want],
        });
        if (!ok) return fail(`No visible element on the page contains "${want}".`);
        return afterAction(e, hub, id, `Scrolled to "${want}".`, args);
      }
      const t = await resolveTarget(e, hub, id, args);
      if (!t.webId) return fail("Give an elementId, a locator or text.");
      await hub.request("POST", hub.s(id, "/execute/sync"), {
        script: "arguments[0].scrollIntoView({ block: 'center', inline: 'center' })",
        args: [elementRef(t.webId)],
      });
      const shownLabel = args.elementId ? fenceUntrusted(t.label, "page") : t.label;
      return afterAction(e, hub, id, `Scrolled ${shownLabel} into view.`, args);
    },
  };

  tools.waitFor = {
    name: "waitFor",
    description:
      "Wait (up to timeoutSeconds, default 10, max 30) until something is true, then return a screenshot: `text` appears on the screen, `textGone` disappears, an element matching a locator (using + value) is visible (or gone, with gone: true), or the URL contains `urlContains`. Use it after an action that loads or changes the page slowly, instead of taking screenshots in a loop.",
    schema: {
      sessionId: ctx.sessionIdArg,
      text: z
        .string()
        .optional()
        .describe("Wait until this text is on the screen (case-insensitive)."),
      textGone: z.string().optional().describe("Wait until this text is no longer on the screen."),
      using: (ctx.targetArgs.using as z.ZodTypeAny) ?? z.string().optional(),
      value: z.string().optional().describe("Locator value for `using`."),
      gone: z
        .boolean()
        .optional()
        .describe("With a locator: wait until no matching element is visible."),
      urlContains: z
        .string()
        .optional()
        .describe("Browser sessions: wait until the URL contains this."),
      timeoutSeconds: z
        .number()
        .min(1)
        .max(30)
        .optional()
        .describe("Give up after this many seconds (default 10)."),
      screenshot: ctx.screenshotArg,
    },
    handler: async (args: any) => {
      const { e, hub, id } = await ready(args.sessionId);
      const conds = [args.text, args.textGone, args.using && args.value, args.urlContains].filter(
        (c) => c !== undefined && c !== null && c !== ""
      );
      if (conds.length !== 1)
        return fail("Give exactly one condition: text, textGone, using + value, or urlContains.");
      if (args.urlContains !== undefined && e.kind === "native")
        return fail("urlContains only works in browser sessions.");
      const timeoutMs = Math.min(30, Math.max(1, Number(args.timeoutSeconds) || 10)) * 1000;

      const hasText = async (t: string) => {
        if (e.kind !== "native")
          return Boolean(
            await hub.request("POST", hub.s(id, "/execute/sync"), {
              script: PAGE_HAS_TEXT_SCRIPT,
              args: [t],
            })
          );
        const xml = String(await hub.request("GET", hub.s(id, "/source")));
        return xml.toLowerCase().includes(t.toLowerCase());
      };
      const elementShown = async () => {
        const wire = wireLocator(e.kind, String(args.using), String(args.value));
        const found = ((await hub.request("POST", hub.s(id, "/elements"), wire)) ?? []) as any[];
        for (const f of found.slice(0, 5)) {
          const el = elementId(f);
          if (!el) continue;
          if (
            await hub
              .request("GET", hub.s(id, `/element/${encodeURIComponent(el)}/displayed`))
              .catch(() => false)
          )
            return true;
        }
        return false;
      };
      let what: string;
      let check: () => Promise<boolean>;
      if (args.text) {
        what = `the text "${args.text}" to appear`;
        check = () => hasText(String(args.text));
      } else if (args.textGone) {
        what = `the text "${args.textGone}" to go away`;
        check = async () => !(await hasText(String(args.textGone)));
      } else if (args.urlContains) {
        what = `the URL to contain "${args.urlContains}"`;
        check = async () =>
          String((await hub.request("GET", hub.s(id, "/url"))) ?? "").includes(
            String(args.urlContains)
          );
      } else {
        what = `${args.using} "${args.value}" to ${args.gone ? "go away" : "be visible"}`;
        check = async () => (await elementShown()) !== Boolean(args.gone);
      }
      const start = ctx.now();
      let met = false;
      for (;;) {
        met = await check();
        if (met || ctx.now() - start >= timeoutMs) break;
        await ctx.sleep(500);
      }
      const secs = ((ctx.now() - start) / 1000).toFixed(1);
      return afterAction(
        e,
        hub,
        id,
        met
          ? `Done waiting for ${what} (${secs} s).`
          : `Timed out after ${secs} s waiting for ${what}.`,
        args
      );
    },
  };

  return tools;
}

// After an action in a browser: a link with target=_blank leaves the session
// on the old tab, so say when the number of tabs went up.
export async function noteNewTabs(e: Entry, hub: HubClient, id: string, message: string) {
  if (e.kind === "native") return message;
  const handles = await hub.request("GET", hub.s(id, "/window/handles")).catch(() => null);
  if (!Array.isArray(handles)) return message;
  const data = featureData(e);
  if (handles.length > (data.tabs ?? 1))
    message += ` A new tab or window opened (${handles.length} open); the session is still on the old one. Call manageTabs to list or switch.`;
  data.tabs = handles.length;
  return message;
}

export const SESSION_ACTION_POLICIES: Record<string, HostedToolPolicy> = {
  pressKey: { scope: "mcp:write", title: "Press a key", openWorld: true },
  navigate: { scope: "mcp:write", title: "Back, forward or reload", openWorld: true },
  hover: { scope: "mcp:write", title: "Hover over an element", openWorld: true },
  selectOption: { scope: "mcp:write", title: "Choose a dropdown option", openWorld: true },
  manageTabs: { scope: "mcp:write", title: "List or switch tabs", openWorld: true },
  handleDialog: { scope: "mcp:write", title: "Answer a dialog", openWorld: true },
  scrollIntoView: { scope: "mcp:write", title: "Scroll to an element", openWorld: true },
  waitFor: { scope: "mcp:read", title: "Wait for the page", idempotent: true, openWorld: true },
};

registerHostedTools(SESSION_ACTION_POLICIES);
registerSessionFeature({
  name: "actions",
  hint: "Also pressKey, selectOption, hover, navigate, manageTabs, scrollIntoView, waitFor, handleDialog.",
  tools: (ctx) => addSessionActionTools(ctx),
});
