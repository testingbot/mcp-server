import { DeviceError, isEndedSession } from "./errors.js";
import {
  INPUT_TAG,
  PAGE_ELEMENTS_SCRIPT,
  nativeElements,
  nativeIdentity,
  wireLocator,
  type ElementTarget,
  type NativeElement,
  type Platform,
  type SessionKind,
} from "./elements.js";
import { HubClient, elementId, elementRef } from "./hub-client.js";
import type { SessionTarget } from "./capabilities.js";
import { encodeScreenshot } from "./screenshot.js";

// What has to be remembered about a session between two calls. It is plain
// data, so a stateless caller can store it and pick the session up again with
// new Device(hub, sessionId, state).
export interface DeviceState {
  kind: SessionKind;
  platform: Platform;
  // What the element ids given out stand for.
  elements: Map<string, ElementTarget>;
  // Last native element number given out. Never reused in a session, so an id
  // from an old listing cannot come to mean another element.
  lastRef?: number;
  // Pointer units per pixel of the last screenshot we returned.
  shotScale?: number;
}

// Where to tap or type: an element id from elements() or find(), a locator, or
// a point in the last screenshot's pixels.
export interface TargetArgs {
  elementId?: string;
  using?: string;
  value?: string;
  x?: number;
  y?: number;
}

export interface SwipeArgs {
  direction?: "up" | "down" | "left" | "right"; // the way the finger moves
  fromX?: number;
  fromY?: number;
  toX?: number;
  toY?: number;
}

export type Button = "home" | "back" | "enter" | "landscape" | "portrait";

export interface ListedElement {
  id: string;
  tag: string;
  type?: string; // web only
  label: string;
  value?: string;
  state: string[];
  depth: number; // how many listed elements it is inside (apps)
  tappable?: boolean; // apps only
}

export interface ElementListing {
  kind: SessionKind;
  page?: { title: string; url: string };
  elements: ListedElement[];
}

export interface Screenshot {
  data: string; // base64 JPEG
  mimeType: "image/jpeg";
  width: number;
  height: number;
}

export const DEFAULT_SCREENSHOT_MAX_SIDE = 1000;
const DEFAULT_START_TIMEOUT_MS = 330_000;
const MAX_ELEMENTS = 120;

// See Device.closeAndroidKeyboard.
const KEYBOARD_CLOSE_WAIT_MS = 1500;
const KEYBOARD_GAP_PX = 50;
const ANDROID_BLUR_SCRIPT = `
  var a = document.activeElement, t = arguments[0];
  if (!a || a === document.body || a === t || (t && a.contains && a.contains(t))) return false;
  var editable = a.isContentEditable || a.tagName === "TEXTAREA" ||
    (a.tagName === "INPUT" && !/^(button|submit|reset|checkbox|radio|file|image|range|color|hidden)$/i.test(a.type));
  if (!editable) return false;
  a.blur();
  return true;`;
const KEYBOARD_GAP_SCRIPT =
  "return window.visualViewport ? window.innerHeight - window.visualViewport.height : 0";
const BLOCKED_SCHEMES = /^(file|javascript|data|content|about|chrome|blob|view-source)$/;

const stale = () =>
  new DeviceError(
    "stale-element",
    "The screen changed since that element id was listed (it is gone or moved). List the elements again and use the new id."
  );
const needScreenshot = (what: string) =>
  new DeviceError("no-screenshot", `Take a screenshot first; ${what} are in its pixels.`, { what });

// One finger (or the mouse) going through W3C pointer action steps.
export async function pointer(
  hub: HubClient,
  id: string,
  kind: SessionKind,
  steps: Record<string, unknown>[]
) {
  await hub.request("POST", hub.s(id, "/actions"), {
    actions: [
      {
        type: "pointer",
        id: "finger1",
        parameters: { pointerType: kind === "desktop" ? "mouse" : "touch" },
        actions: steps,
      },
    ],
  });
  try {
    await hub.request("DELETE", hub.s(id, "/actions"));
  } catch {
    // Some drivers do not implement releaseActions; nothing is held anyway.
  }
}

// Android can lose sight of an app: the first time the soft keyboard opens in a
// session, some phones (Galaxy S26 and A57 on Android 16, 2026-12-29) report the
// whole app as one empty view, and every lookup finds nothing although the app
// is plainly on screen. It comes back by itself, about 8 s after the tap that
// opened the keyboard; resetting UiAutomator2's accessibility cache or turning
// on enableMultiWindows does not bring it back sooner. So: wait for it.
const LOST_SCREEN_WAIT_MS = 10_000;
const LOST_SCREEN_POLL_MS = 500;

// Sessions whose app stayed a single view for the whole wait: that is how the
// app is built (a game, a canvas), so it is not waited for again.
const singleViewApps = new WeakSet<object>();

function screenIsLost(source: string): boolean {
  const views = source.match(/<(?!hierarchy\b)[A-Za-z][\w.$-]*/g) ?? [];
  return views.length === 1;
}

// The app's screen as XML, waiting for an Android screen that went missing.
// `on` is the session's own state object, the same one on every call.
export async function nativeSource(
  hub: HubClient,
  id: string,
  on: { platform: Platform }
): Promise<string> {
  const read = async () => String((await hub.request("GET", hub.s(id, "/source"))) ?? "");
  let source = await read();
  if (on.platform !== "android" || singleViewApps.has(on)) return source;
  const deadline = Date.now() + LOST_SCREEN_WAIT_MS;
  while (screenIsLost(source)) {
    if (Date.now() >= deadline) {
      singleViewApps.add(on);
      break;
    }
    await new Promise((r) => setTimeout(r, LOST_SCREEN_POLL_MS));
    source = await read();
  }
  return source;
}

// All elements matching a locator. "None" is only believed on Android when the
// app's screen can be read (see above).
export async function findAll(
  hub: HubClient,
  id: string,
  on: { kind: SessionKind; platform: Platform },
  locator: { using: string; value: string }
): Promise<unknown[]> {
  const find = async () =>
    ((await hub.request("POST", hub.s(id, "/elements"), locator)) ?? []) as unknown[];
  const found = await find();
  if (found.length || on.kind !== "native" || on.platform !== "android") return found;
  await nativeSource(hub, id, on);
  return find();
}

// One line per element, as a person or a model reads them.
export function formatElements(list: ElementListing): string[] {
  return list.elements.map((el) => {
    const label = el.label || "(no label)";
    if (list.kind === "native") {
      const value = el.value !== undefined ? ` value "${el.value}"` : "";
      const state = el.state.length ? ` (${el.state.join(", ")})` : "";
      return `${"  ".repeat(Math.min(el.depth, 8))}${el.id} ${el.tag}${el.tappable ? "" : " (text)"}: ${label}${value}${state}`;
    }
    const st = [...el.state, ...(el.value !== undefined ? [`value "${el.value}"`] : [])];
    return `${el.id} ${el.tag}${el.type ? `[${el.type}]` : ""}: ${label}${st.length ? ` (${st.join(", ")})` : ""}`;
  });
}

// A running session on the TestingBot hub: a desktop browser, a mobile browser
// or an app on a device. It keeps no connection open; every call is a few HTTP
// requests to the hub.
export class Device {
  private screenshotMaxSide: number;

  constructor(
    readonly hub: HubClient,
    readonly sessionId: string,
    // Changed in place as elements are listed and screenshots taken.
    readonly state: DeviceState,
    opts: { screenshotMaxSide?: number } = {}
  ) {
    this.screenshotMaxSide = opts.screenshotMaxSide ?? DEFAULT_SCREENSHOT_MAX_SIDE;
  }

  // Starts a session for buildCapabilities()'s target. A real device can take
  // minutes. The session uses the account's minutes until stop().
  static async start(
    hub: HubClient,
    target: SessionTarget,
    opts: { timeoutMs?: number; state?: DeviceState; screenshotMaxSide?: number } = {}
  ): Promise<Device> {
    const s = await hub.newSession(target.caps, opts.timeoutMs ?? DEFAULT_START_TIMEOUT_MS);
    const state = opts.state ?? {
      kind: target.kind,
      platform: target.platform,
      elements: new Map(),
    };
    return new Device(hub, s.sessionId, state, opts);
  }

  async stop(): Promise<void> {
    await this.hub.request("DELETE", this.hub.s(this.sessionId));
  }

  // The screen as a JPEG. x/y given to tap() and swipe() are in its pixels.
  async screenshot(): Promise<Screenshot> {
    const { hub, sessionId: id, state: e } = this;
    const png = await hub.request("GET", hub.s(id, "/screenshot"));
    const shot = await encodeScreenshot(String(png), this.screenshotMaxSide);
    // Pointer units (CSS px in a browser, window units in an app) per pixel of
    // the image we return, so tap x/y can be given in image coordinates.
    let pointerWidth: number | undefined;
    try {
      if (e.kind === "native") {
        const rect = await hub.request("GET", hub.s(id, "/window/rect"));
        pointerWidth = Number(rect?.width) || undefined;
      } else {
        const vw = await hub.request("POST", hub.s(id, "/execute/sync"), {
          // Appium's XCUITest driver turns pointer actions in Safari into
          // native taps in screen points, and the screenshot is the whole
          // screen; elsewhere both are the CSS viewport.
          script: e.platform === "ios" ? "return window.screen.width" : "return window.innerWidth",
          args: [],
        });
        pointerWidth = Number(vw) || undefined;
      }
    } catch {
      pointerWidth = undefined;
    }
    e.shotScale = pointerWidth ? pointerWidth / shot.width : undefined;
    return { data: shot.data, mimeType: "image/jpeg", width: shot.width, height: shot.height };
  }

  // The visible elements, each with an id for tap() and type(). In apps an
  // element that is still there keeps its id; on web pages ids last until the
  // next call.
  async elements(): Promise<ElementListing> {
    const { hub, sessionId: id, state: e } = this;
    if (e.kind === "native") return { kind: e.kind, elements: await this.listNative() };
    for (const k of [...e.elements.keys()]) if (k.startsWith("e")) e.elements.delete(k);
    const page = await hub.request("POST", hub.s(id, "/execute/sync"), {
      script: PAGE_ELEMENTS_SCRIPT,
      args: [MAX_ELEMENTS],
    });
    const elements: ListedElement[] = [];
    for (const el of page?.elements ?? []) {
      const key = `e${el.n}`;
      let webId = elementId(el.el) ?? undefined;
      if (!webId) {
        const found = await hub
          .request("POST", hub.s(id, "/element"), {
            using: "css selector",
            value: `[data-tbmcp="${el.n}"]`,
          })
          .catch(() => null);
        webId = elementId(found) ?? undefined;
      }
      e.elements.set(key, {
        webId,
        x: el.x,
        y: el.y,
        label: el.label || el.tag,
      });
      elements.push({
        id: key,
        tag: el.tag,
        ...(el.type ? { type: el.type } : {}),
        label: el.label,
        ...(typeof el.value === "string" && el.value !== "" ? { value: el.value } : {}),
        state: Array.isArray(el.st) ? el.st : [],
        depth: 0,
      });
    }
    return {
      kind: e.kind,
      page: { title: page?.title ?? "", url: page?.url ?? "" },
      elements,
    };
  }

  // Up to 20 elements matching a WebDriver/Appium locator, each with an id.
  async find(
    using: string,
    value: string
  ): Promise<{ total: number; elements: { id: string; label: string }[] }> {
    const { hub, sessionId: id, state: e } = this;
    const found = await findAll(hub, id, e, wireLocator(e.kind, using, value));
    for (const k of [...e.elements.keys()]) if (k.startsWith("f")) e.elements.delete(k);
    const elements: { id: string; label: string }[] = [];
    for (const [i, f] of found.slice(0, 20).entries()) {
      const webId = elementId(f);
      if (!webId) continue;
      let label = "";
      try {
        label = String((await hub.request("GET", hub.s(id, `/element/${webId}/text`))) ?? "")
          .trim()
          .slice(0, 80);
      } catch {
        label = "";
      }
      const key = `f${i + 1}`;
      e.elements.set(key, { webId, label });
      elements.push({ id: key, label });
    }
    return { total: found.length, elements };
  }

  // Taps (clicks), and returns what was tapped.
  async tap(args: TargetArgs): Promise<ElementTarget> {
    const { hub, sessionId: id, state: e } = this;
    const t = await this.resolveTarget(args);
    const webId = t.webId;
    if (webId) {
      if (e.kind === "mobile-browser" && e.platform === "android") {
        await this.closeAndroidKeyboard(webId);
      }
      await hub.request("POST", hub.s(id, `/element/${encodeURIComponent(webId)}/click`));
    } else {
      await this.tapAt(t);
    }
    return t;
  }

  // Types into the target, or into the field that has focus without one.
  async type(args: TargetArgs & { text: string; clear?: boolean; submit?: boolean }) {
    const { hub, sessionId: id } = this;
    let webId: string | undefined;
    if (args.elementId || (args.using && args.value)) {
      const t = await this.resolveTarget(args, true);
      webId = t.webId;
      if (!webId && t.x !== undefined) {
        await this.tapAt(t);
      }
    }
    if (!webId) {
      webId =
        elementId(await hub.request("GET", hub.s(id, "/element/active")).catch(() => null)) ??
        undefined;
    }
    const value = String(args.text) + (args.submit ? "\uE007" : "");
    if (webId) {
      if (args.clear) await this.clearField(webId);
      await hub.request("POST", hub.s(id, `/element/${encodeURIComponent(webId)}/value`), {
        text: value,
        value: [...value],
      });
    } else {
      const keys = [...value].flatMap((c) => [
        { type: "keyDown", value: c },
        { type: "keyUp", value: c },
      ]);
      await hub.request("POST", hub.s(id, "/actions"), {
        actions: [{ type: "key", id: "keyboard", actions: keys }],
      });
    }
  }

  // Browsers scroll the page for a direction; everything else moves a finger.
  async swipe(args: SwipeArgs): Promise<"scrolled" | "swiped"> {
    const { hub, sessionId: id, state: e } = this;
    if (e.kind !== "native" && args.direction) {
      const dy = args.direction === "up" ? 1 : args.direction === "down" ? -1 : 0;
      const dx = args.direction === "left" ? 1 : args.direction === "right" ? -1 : 0;
      await hub.request("POST", hub.s(id, "/execute/sync"), {
        script:
          "window.scrollBy(arguments[0] * innerWidth * 0.7, arguments[1] * innerHeight * 0.7)",
        args: [dx, dy],
      });
      return "scrolled";
    }
    let from: [number, number], to: [number, number];
    if (args.direction) {
      const rect = await hub.request("GET", hub.s(id, "/window/rect"));
      const w = Number(rect.width),
        h = Number(rect.height);
      const cx = Math.round(w / 2),
        cy = Math.round(h / 2);
      const dy = Math.round(h * 0.3),
        dx = Math.round(w * 0.35);
      const map: Record<string, [[number, number], [number, number]]> = {
        up: [
          [cx, cy + dy],
          [cx, cy - dy],
        ],
        down: [
          [cx, cy - dy],
          [cx, cy + dy],
        ],
        left: [
          [cx + dx, cy],
          [cx - dx, cy],
        ],
        right: [
          [cx - dx, cy],
          [cx + dx, cy],
        ],
      };
      [from, to] = map[args.direction];
    } else if (
      typeof args.fromX === "number" &&
      typeof args.fromY === "number" &&
      typeof args.toX === "number" &&
      typeof args.toY === "number"
    ) {
      if (!e.shotScale) throw needScreenshot("coordinates");
      const s = e.shotScale;
      from = [Math.round(args.fromX * s), Math.round(args.fromY * s)];
      to = [Math.round(args.toX * s), Math.round(args.toY * s)];
    } else {
      throw new DeviceError("invalid", "Give a direction, or fromX, fromY, toX and toY.");
    }
    await pointer(hub, id, e.kind, [
      { type: "pointerMove", duration: 0, x: from[0], y: from[1], origin: "viewport" },
      { type: "pointerDown", button: 0 },
      { type: "pause", duration: 100 },
      { type: "pointerMove", duration: 400, x: to[0], y: to[1], origin: "viewport" },
      { type: "pointerUp", button: 0 },
    ]);
    return "swiped";
  }

  async press(b: Button): Promise<void> {
    const { hub, sessionId: id, state: e } = this;
    if (b === "landscape" || b === "portrait") {
      if (e.platform === "desktop")
        throw new DeviceError("invalid", "Desktop browsers cannot rotate.");
      await hub.request("POST", hub.s(id, "/orientation"), { orientation: b.toUpperCase() });
    } else if (b === "back" && e.kind !== "native") {
      await hub.request("POST", hub.s(id, "/back"));
    } else if (b === "enter" && e.platform === "desktop") {
      await hub.request("POST", hub.s(id, "/actions"), {
        actions: [
          {
            type: "key",
            id: "keyboard",
            actions: [
              { type: "keyDown", value: "\uE007" },
              { type: "keyUp", value: "\uE007" },
            ],
          },
        ],
      });
    } else if (e.platform === "android") {
      const code = { home: 3, back: 4, enter: 66 }[b as "home" | "back" | "enter"];
      await hub.request("POST", hub.s(id, "/appium/device/press_keycode"), { keycode: code });
    } else if (e.platform === "ios") {
      if (b === "back")
        throw new DeviceError("invalid", "iOS has no back button; tap the app's own back control.");
      if (b === "home") {
        await hub.request("POST", hub.s(id, "/execute/sync"), {
          script: "mobile: pressButton",
          args: [{ name: "home" }],
        });
      } else {
        const active = elementId(
          await hub.request("GET", hub.s(id, "/element/active")).catch(() => null)
        );
        if (!active) throw new DeviceError("invalid", "No field has focus to press Enter in.");
        await hub.request("POST", hub.s(id, `/element/${encodeURIComponent(active)}/value`), {
          text: "\n",
          value: ["\n"],
        });
      }
    } else {
      throw new DeviceError("invalid", `${b} is not available on desktop browsers.`);
    }
  }

  // A web page in a browser session, a deep link in an app.
  async openUrl(url: string): Promise<void> {
    const { hub, sessionId: id, state: e } = this;
    const scheme = /^([a-z][\w+.-]*):/i.exec(url)?.[1]?.toLowerCase();
    if (!scheme || !/^[a-z][\w+.-]*:\/\//i.test(url))
      throw new DeviceError("invalid", "Give a full URL, e.g. https://example.com.");
    // Browsers: web pages only (no file:, javascript:, data:, chrome:).
    // Apps: deep links, but not schemes that read local files or run code.
    if (e.kind !== "native" ? !/^https?$/.test(scheme) : BLOCKED_SCHEMES.test(scheme))
      throw new DeviceError("invalid", `${scheme}: URLs are not allowed here.`);
    await hub.request("POST", hub.s(id, "/url"), { url }, 55_000);
  }

  // Runs JavaScript in the page (or an Appium "mobile:" command in an app).
  execute(script: string, args: unknown[] = []): Promise<unknown> {
    return this.hub.request("POST", this.hub.s(this.sessionId, "/execute/sync"), { script, args });
  }

  // Turns what a caller points at into an element or a point on screen.
  async resolveTarget(args: TargetArgs, preferInput = false): Promise<ElementTarget> {
    const { hub, sessionId: id, state: e } = this;
    if (args.elementId) {
      // Refs may come back as "@s12" or "ref=s12", as the snapshot prints them.
      const key = String(args.elementId)
        .trim()
        .replace(/^@|^\[?ref=|\]$/g, "");
      const t = e.elements.get(key);
      if (!t) {
        throw new DeviceError(
          "unknown-element",
          `Unknown elementId ${args.elementId}. List the elements again.`,
          { elementId: String(args.elementId) }
        );
      }
      if (t.webId === undefined && t.x === undefined)
        throw new DeviceError("invalid", "That element has no position.");
      if (e.kind === "native") return this.refindNative(t);
      return t;
    }
    if (args.using && args.value) {
      // Pages often repeat an element (a desktop and a mobile nav): take the
      // first one that is displayed, as a person would.
      const found = await findAll(
        hub,
        id,
        e,
        wireLocator(e.kind, String(args.using), String(args.value))
      );
      const ids = found.map(elementId).filter((x): x is string => Boolean(x));
      if (ids.length === 0)
        throw new DeviceError("invalid", `No element matches ${args.using} "${args.value}".`);
      let webId: string | undefined;
      for (const candidate of ids.slice(0, 10)) {
        const enc = encodeURIComponent(candidate);
        const shown = await hub
          .request("GET", hub.s(id, `/element/${enc}/displayed`))
          .catch(() => true);
        if (!shown) continue;
        if (!preferInput) {
          webId = candidate;
          break;
        }
        // A label and its field can share an accessibility id: type into the field.
        const tag = String(
          (await hub.request("GET", hub.s(id, `/element/${enc}/name`)).catch(() => "")) ?? ""
        );
        if (INPUT_TAG.test(tag)) {
          webId = candidate;
          break;
        }
        webId ??= candidate;
      }
      if (!webId) {
        throw new DeviceError(
          "invalid",
          `${ids.length} element(s) match ${args.using} "${args.value}", but none is visible. Open the menu or scroll first, then try again.`
        );
      }
      return { webId, label: `${args.using} "${args.value}"` };
    }
    if (typeof args.x === "number" && typeof args.y === "number") {
      if (!e.shotScale) throw needScreenshot("x/y");
      return {
        x: Math.round(args.x * e.shotScale),
        y: Math.round(args.y * e.shotScale),
        label: `(${args.x}, ${args.y})`,
      };
    }
    throw new DeviceError(
      "invalid",
      "Give an elementId, a locator (using + value), or x and y from the last screenshot."
    );
  }

  private tapAt(t: ElementTarget): Promise<void> {
    return pointer(this.hub, this.sessionId, this.state.kind, [
      { type: "pointerMove", duration: 0, x: t.x, y: t.y, origin: "viewport" },
      { type: "pointerDown", button: 0 },
      { type: "pause", duration: 80 },
      { type: "pointerUp", button: 0 },
    ]);
  }

  // A native element id is a promise about the screen at listing time. Find
  // the element again: by its locator when it has one (closest match to where
  // it was), else by class, label and position in the current page source.
  private async refindNative(t: ElementTarget): Promise<ElementTarget> {
    const { hub, sessionId: id, state: e } = this;
    // Taps on native elements stay coordinate taps (XCUITest wrappers share
    // the field's accessibility id); only the position is refreshed.
    if (t.locator) {
      const found = await findAll(hub, id, e, t.locator);
      const ids = found
        .map(elementId)
        .filter((x): x is string => Boolean(x))
        .slice(0, 5);
      let best: { x: number; y: number; d: number } | undefined;
      for (const candidate of ids) {
        const r = await hub
          .request("GET", hub.s(id, `/element/${candidate}/rect`))
          .catch(() => null);
        if (!r || !(r.width > 0) || !(r.height > 0)) continue;
        const x = Math.round(r.x + r.width / 2);
        const y = Math.round(r.y + r.height / 2);
        const d = Math.hypot(x - (t.x ?? 0), y - (t.y ?? 0));
        if (!best || d < best.d) best = { x, y, d };
      }
      if (!best) throw stale();
      return { ...t, x: best.x, y: best.y };
    }
    const xml = await nativeSource(hub, id, e);
    const peers = nativeElements(xml, e.platform as "android" | "ios")
      .slice(0, MAX_ELEMENTS)
      .filter((el) => el.cls === t.cls && (t.input || (el.label || el.cls) === t.label));
    // Same number of such elements as when listed: take the same one, wherever
    // it is now. Otherwise only an element still at the same spot will do.
    const same =
      t.peers !== undefined && peers.length === t.peers && t.ordinal !== undefined
        ? peers[t.ordinal]
        : peers.find(
            (el) =>
              Math.abs(el.x + el.w / 2 - (t.x ?? 0)) <= 8 &&
              Math.abs(el.y + el.h / 2 - (t.y ?? 0)) <= 8
          );
    if (!same) throw stale();
    return { ...t, x: Math.round(same.x + same.w / 2), y: Math.round(same.y + same.h / 2) };
  }

  // What is on a native screen. An element that is still there keeps its id.
  private async listNative(): Promise<ListedElement[]> {
    const { hub, sessionId: id, state: e } = this;
    const xml = await nativeSource(hub, id, e);
    const els = nativeElements(xml, e.platform as "android" | "ios").slice(0, MAX_ELEMENTS);
    const count = (keys: (string | undefined)[]) => {
      const n = new Map<string, number>();
      for (const k of keys) if (k !== undefined) n.set(k, (n.get(k) ?? 0) + 1);
      return n;
    };
    const peerKey = (el: NativeElement) => (el.input ? el.cls : `${el.cls}\u0000${el.label}`);
    const peerCount = count(els.map(peerKey));
    // Only an element that is one of a kind, before and now, is surely the same
    // one: of three "Delete" buttons nobody can tell which row went away.
    const before = [...e.elements.entries()].filter(([k]) => k.startsWith("e"));
    const countBefore = count(before.map(([, t]) => t.identity));
    const countNow = count(els.map(nativeIdentity));
    const known = new Map<string, string>();
    for (const [k, t] of before)
      if (t.identity !== undefined && countBefore.get(t.identity) === 1) known.set(t.identity, k);
    for (const [k] of before) e.elements.delete(k);

    const seen = new Map<string, number>();
    return els.map((el) => {
      const identity = nativeIdentity(el);
      const kept =
        identity !== undefined && countNow.get(identity) === 1 ? known.get(identity) : undefined;
      const key = kept ?? `e${(e.lastRef = (e.lastRef ?? 0) + 1)}`;
      const ordinal = seen.get(peerKey(el)) ?? 0;
      seen.set(peerKey(el), ordinal + 1);
      e.elements.set(key, {
        x: Math.round(el.x + el.w / 2),
        y: Math.round(el.y + el.h / 2),
        label: el.label || el.cls,
        locator: el.locator,
        cls: el.cls,
        input: el.input,
        ordinal,
        peers: peerCount.get(peerKey(el)),
        identity,
      });
      return {
        id: key,
        tag: el.cls,
        label: el.secure ? "(password field)" : el.label,
        ...(el.input && !el.secure && el.value !== undefined && el.value !== el.label
          ? { value: el.value }
          : {}),
        state: el.state,
        depth: el.depth,
        tappable: el.tappable,
      };
    });
  }

  // Real Android Chrome: after type() the soft keyboard is still up, and a
  // WebDriver element click lands while it closes and the viewport grows back.
  // Chrome reports success but the click goes nowhere (a login form stayed
  // unsubmitted on a Galaxy S23; reproduced with plain WebDriver, 2026-12-18).
  // Blurring the focused field first and waiting until the visual viewport is
  // full height again made the same click submit. Skipped when the target is
  // the focused field itself or nothing editable has focus. Never fails the tap.
  private async closeAndroidKeyboard(webId: string): Promise<void> {
    const { hub, sessionId: id } = this;
    try {
      const blurred = await hub.request("POST", hub.s(id, "/execute/sync"), {
        script: ANDROID_BLUR_SCRIPT,
        args: [elementRef(webId)],
      });
      if (!blurred) return;
      const deadline = Date.now() + KEYBOARD_CLOSE_WAIT_MS;
      while (Date.now() < deadline) {
        const gap = Number(
          await hub.request("POST", hub.s(id, "/execute/sync"), {
            script: KEYBOARD_GAP_SCRIPT,
            args: [],
          })
        );
        if (!(gap > KEYBOARD_GAP_PX)) return;
        await new Promise((r) => setTimeout(r, 100));
      }
    } catch (err) {
      if (isEndedSession(err)) throw err;
    }
  }

  // WebDriver clear, then backspaces for drivers where clear does nothing
  // (XCUITest number pads). Fails loudly rather than appending to old text.
  private async clearField(webId: string): Promise<void> {
    const { hub, sessionId: id, state: e } = this;
    const enc = encodeURIComponent(webId);
    await hub.request("POST", hub.s(id, `/element/${enc}/clear`)).catch(() => null);
    // What the field holds: a DOM property in a browser, the value attribute in
    // XCUITest (its text is the label), the text in UiAutomator2.
    const path =
      e.kind !== "native"
        ? `/element/${enc}/property/value`
        : e.platform === "ios"
          ? `/element/${enc}/attribute/value`
          : `/element/${enc}/text`;
    const current = async () =>
      String((await hub.request("GET", hub.s(id, path)).catch(() => "")) ?? "");
    let left = await current();
    if (!left) return;
    const backspaces = "\uE003".repeat(Math.min(left.length + 2, 200));
    await hub.request("POST", hub.s(id, `/element/${enc}/value`), {
      text: backspaces,
      value: [...backspaces],
    });
    left = await current();
    if (left) {
      throw new DeviceError(
        "not-cleared",
        `Could not clear the field; it still contains "${left.slice(0, 40)}".`,
        { left: left.slice(0, 40), kind: e.kind }
      );
    }
  }
}
