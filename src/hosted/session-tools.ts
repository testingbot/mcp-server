import crypto from "crypto";
import { z } from "zod";
import sharp from "sharp";
import { fenceUntrusted } from "./untrusted.js";
import logger from "../lib/logger.js";
import { HubAuth, HubClient, HubError, elementId } from "./hub-client.js";
import { RedisSessionStore, type SessionStore, type StoredEntry } from "./session-store.js";
import { addSessionActionTools, dialogNotice, isAlertOpen } from "./session-actions.js";
import { addPageTools } from "./page-tools.js";
import { TUNNEL_DOCS_URL } from "../lib/mode-text.js";

// Interactive WebDriver and Appium sessions for the hosted (HTTP) server.
//
// A chat client cannot run a WebDriver client of its own, so these tools drive
// one session on the TestingBot hub on the user's behalf:
//   - desktop browsers (Chrome, Edge, Firefox, Safari): plain W3C WebDriver;
//   - mobile browsers (Chrome on Android, Safari on iOS): WebDriver through
//     Appium on the hub, on real devices or emulators/simulators;
//   - native apps (an app stored on TestingBot, tb://...): Appium
//     (UiAutomator2 / XCUITest).
//
// The model gets an opaque handle from startSession and passes it back on
// every call. The handle maps to the hub session in this process and is bound
// to the OAuth user (`sub`) that started it: another user's handle reads as
// "not found". A restart of this process forgets the handles; the hub ends the
// orphaned session after its idle timeout.

export type SessionKind = "desktop" | "mobile-browser" | "native";

export interface Principal {
  sub: string;
  auth: HubAuth;
  client?: string; // OAuth client id, for usage numbers
}

export interface ElementTarget {
  webId?: string; // a W3C element reference
  x?: number; // centre, in pointer (viewport / window) units
  y?: number;
  label: string;
  // Native apps: how to find the element again (resource id or accessibility
  // id), and its class, so a tap on an old id never hits whatever moved there.
  locator?: { using: string; value: string };
  cls?: string;
  input?: boolean; // a text field's label is its text, which typing changes
  // Position among listed elements of the same class (and label, unless a
  // text field), and how many there were: the soft keyboard pans the window,
  // so an id-less field is found again by order, not by coordinates.
  ordinal?: number;
  peers?: number;
}

export const STALE_ELEMENT =
  "The screen changed since that element id was listed (it is gone or moved). Call getSessionElements again and use the new id.";

export interface Entry {
  handle: string;
  owner: string;
  kind: SessionKind;
  platform: "android" | "ios" | "desktop";
  state: "starting" | "ready" | "failed" | "stopped";
  hubSessionId?: string;
  error?: string;
  startedAt: number;
  lastUsed: number;
  auth: HubAuth;
  pending?: Promise<void>;
  elements: Map<string, ElementTarget>;
  // Pointer units per pixel of the last screenshot we returned.
  shotScale?: number;
  description: string;
  maxMinutes?: number; // total length asked of the hub (DEFAULT_MAX_MINUTES when unset)
  tabs?: number; // browser tabs/windows open at the last look
  // The dashboard's numeric id for the test: links use it, because the hub
  // session id must stay out of the chat while the session runs.
  testId?: string;
  // The signed-in person has control (handOffToUser); actions are refused.
  handoff?: { reason: string; since: number };
}

export interface SessionToolsOptions {
  hubUrl?: string;
  fetchImpl?: typeof fetch;
  startWaitMs?: number; // how long startSession blocks before returning "starting"
  sessionStartTimeoutMs?: number;
  store?: SessionStore; // shared handles (Redis); in memory when absent
  // Called once per start when it resolves (usage numbers).
  onStart?: (ev: {
    owner: string;
    client: string;
    handle: string;
    kind: SessionKind;
    platform: "android" | "ios" | "desktop";
    real: boolean;
    readyMs: number | null;
    ok: boolean;
  }) => void;
  maxSessionsPerUser?: number;
  screenshotMaxSide?: number;
  now?: () => number;
}

const DEFAULTS = {
  startWaitMs: 40_000,
  sessionStartTimeoutMs: 330_000,
  maxSessionsPerUser: 3,
  screenshotMaxSide: 1000,
};

// Sessions forget themselves on the hub after this long without a command.
// Agents think between steps and hand over to people (handOffToUser), so the
// idle limit is longer than a scripted test's.
export const IDLE_TIMEOUT_S = 900;
// Total length: startSession's maxMinutes, this by default. The hub caps
// idletimeout and maxduration at 7200 s.
export const DEFAULT_MAX_MINUTES = 60;
export const MAX_MINUTES = 120;
export const MIN_MINUTES = 5;
const IDLE_MIN = IDLE_TIMEOUT_S / 60;

export function sessionMaxMinutes(requested: unknown): number {
  const n = Math.round(Number(requested));
  if (requested === undefined || requested === null || !Number.isFinite(n))
    return DEFAULT_MAX_MINUTES;
  return Math.min(MAX_MINUTES, Math.max(MIN_MINUTES, n));
}

// The test's tunnel: the identifier its tunnel was started with
// (--tunnel-identifier). Letters, digits and . _ - only.
const TUNNEL_IDENTIFIER = /^[A-Za-z0-9._-]{1,100}$/;
const MAX_ELEMENTS = 120;
const ACTION_SETTLE_MS = 300;
const BLOCKED_SCHEMES = /^(file|javascript|data|content|about|chrome|blob|view-source)$/;
const screenshotArg = z
  .boolean()
  .optional()
  .describe("Return a screenshot after the action (default true).");
// Element names (tag or class) that take text, across browsers, XCUITest and UiAutomator2.
const INPUT_TAG =
  /^(input|textarea|XCUIElementType(TextField|SecureTextField|SearchField|TextView)|android\.widget\.(EditText|AutoCompleteTextView|MultiAutoCompleteTextView))$/i;

export class SessionRegistry {
  // This process's view. With a store, the store is the truth and these are
  // refreshed from it; the start promise and the starting token stay local.
  private entries = new Map<string, Entry>();
  readonly opts: Required<Omit<SessionToolsOptions, "hubUrl" | "fetchImpl" | "store" | "onStart">> &
    Pick<SessionToolsOptions, "hubUrl" | "fetchImpl" | "store" | "onStart">;

  constructor(opts: SessionToolsOptions = {}) {
    this.opts = {
      ...DEFAULTS,
      now: Date.now,
      ...opts,
    } as any;
  }

  get shared(): boolean {
    return Boolean(this.opts.store);
  }

  client(auth: HubAuth): HubClient {
    return new HubClient({ hubUrl: this.opts.hubUrl, auth, fetchImpl: this.opts.fetchImpl });
  }

  private ttl(e: Entry) {
    return (
      e.startedAt + ((e.maxMinutes ?? DEFAULT_MAX_MINUTES) * 60 + 120) * 1000 - this.opts.now()
    );
  }

  async add(e: Entry) {
    this.entries.set(e.handle, e);
    await this.save(e);
  }

  async save(e: Entry | undefined) {
    if (!e || !this.opts.store) return;
    const stored: StoredEntry = {
      handle: e.handle,
      owner: e.owner,
      kind: e.kind,
      platform: e.platform,
      state: e.state,
      hubSessionId: e.hubSessionId,
      error: e.error,
      startedAt: e.startedAt,
      lastUsed: e.lastUsed,
      elements: [...e.elements.entries()],
      shotScale: e.shotScale,
      description: e.description,
      maxMinutes: e.maxMinutes,
      tabs: e.tabs,
      testId: e.testId,
      handoff: e.handoff,
    };
    await this.opts.store.save(stored, this.ttl(e));
  }

  // The entry for this user's handle, refreshed from the store. A handle of
  // another user is the same as an unknown one.
  async get(handle: string, owner: string, auth?: HubAuth): Promise<Entry | undefined> {
    const key = String(handle ?? "");
    const local = this.entries.get(key);
    if (!this.opts.store) return local && local.owner === owner ? local : undefined;
    const stored = await this.opts.store.load(owner, key);
    if (!stored) {
      if (local?.owner === owner) this.entries.delete(key);
      return undefined;
    }
    const e: Entry =
      local && local.owner === owner
        ? local
        : ({ auth: auth ?? { basic: "" }, elements: new Map() } as unknown as Entry);
    Object.assign(e, {
      handle: stored.handle,
      owner: stored.owner,
      kind: stored.kind,
      platform: stored.platform,
      hubSessionId: stored.hubSessionId,
      error: stored.error,
      startedAt: stored.startedAt,
      lastUsed: Math.max(stored.lastUsed, local?.lastUsed ?? 0),
      shotScale: stored.shotScale,
      description: stored.description,
      maxMinutes: stored.maxMinutes,
      tabs: stored.tabs,
      testId: stored.testId ?? local?.testId,
      handoff: stored.handoff,
      elements: new Map(stored.elements as [string, ElementTarget][]),
    });
    // The process that is starting it knows best while its start is pending.
    if (!(local?.pending && local.state === "starting")) e.state = stored.state as Entry["state"];
    // A start whose process went away never finishes: call it failed.
    if (
      e.state === "starting" &&
      !e.pending &&
      this.opts.now() - e.startedAt > this.opts.sessionStartTimeoutMs + 60_000
    ) {
      e.state = "failed";
      e.error = "The server restarted while this session was starting. Start it again.";
    }
    if (auth) e.auth = auth;
    this.entries.set(key, e);
    return e;
  }

  // This process's copy, as the last tool call left it (no store read).
  local(handle: string, owner: string): Entry | undefined {
    const e = this.entries.get(String(handle ?? ""));
    return e && e.owner === owner ? e : undefined;
  }

  async activeFor(owner: string): Promise<Entry[]> {
    const idleCutoff = this.opts.now() - IDLE_TIMEOUT_S * 1000;
    const all: { state: string; lastUsed: number; owner: string }[] = this.opts.store
      ? await this.opts.store.listOwner(owner)
      : [...this.entries.values()];
    return all.filter(
      (e) =>
        e.owner === owner &&
        (e.state === "starting" || (e.state === "ready" && e.lastUsed > idleCutoff))
    ) as Entry[];
  }

  async withOwnerLock<T>(owner: string, fn: () => Promise<T>): Promise<T> {
    return this.opts.store ? this.opts.store.withOwnerLock(owner, fn) : fn();
  }

  // On shutdown: end every live session, so a deploy does not leave devices
  // held (and minutes running) until the hub's idle timeout. With a shared
  // store the sessions outlive this process, so they are left running.
  async stopAll(timeoutMs = 10_000): Promise<number> {
    if (this.opts.store) {
      await this.opts.store.close();
      return 0;
    }
    const live = [...this.entries.values()].filter((e) => e.state === "ready" && e.hubSessionId);
    await Promise.all(
      live.map(async (e) => {
        e.state = "stopped";
        await this.client(e.auth)
          .request(
            "DELETE",
            `/session/${encodeURIComponent(e.hubSessionId!)}`,
            undefined,
            timeoutMs
          )
          .catch(() => null);
      })
    );
    return live.length;
  }

  // Drop local entries the hub has certainly ended (idle or max duration
  // passed). The store expires its copies on its own.
  prune() {
    const now = this.opts.now();
    for (const [k, e] of this.entries) {
      const idle = now - e.lastUsed > IDLE_TIMEOUT_S * 1000 + 60_000;
      const old = now - e.startedAt > (e.maxMinutes ?? DEFAULT_MAX_MINUTES) * 60_000 + 60_000;
      if (e.state !== "starting" && (idle || old)) this.entries.delete(k);
    }
  }
}

let defaultRegistry: SessionRegistry | undefined;
export function sessionRegistry(): SessionRegistry {
  const storeUrl = process.env.MCP_SESSION_STORE;
  defaultRegistry ??= new SessionRegistry({
    hubUrl: process.env.TB_HUB_URL,
    store: storeUrl ? new RedisSessionStore(storeUrl) : undefined,
  });
  return defaultRegistry;
}

type ToolDef = {
  name: string;
  description: string;
  schema: any;
  handler: (args: any) => Promise<any>;
};

const text = (t: string) => ({ content: [{ type: "text", text: t }] });
const fail = (t: string) => ({ content: [{ type: "text", text: t }], isError: true });

const LOCATOR_STRATEGIES = [
  "css selector",
  "xpath",
  "id",
  "accessibility id",
  "link text",
  "partial link text",
  "-android uiautomator",
  "-ios predicate string",
  "-ios class chain",
  "class name",
  "name",
  "tag name",
] as const;

const handleArg = z.string().describe("The sessionId returned by startSession.");
const CSS_ESCAPE = (c: string) => c.replace(/[^\w-]/g, (ch) => `\\${ch}`);

// W3C WebDriver only knows css selector, link text, partial link text, tag
// name and xpath; Selenium clients rewrite id/name/class name to CSS before
// sending. Browser sessions get the same rewrite; Appium takes them as they are.
export function wireLocator(kind: SessionKind, using: string, value: string) {
  if (kind === "native") return { using, value };
  const q = (v: string) => `"${v.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  switch (using) {
    case "id":
      return { using: "css selector", value: `[id=${q(value)}]` };
    case "name":
      return { using: "css selector", value: `[name=${q(value)}]` };
    case "class name":
      return {
        using: "css selector",
        value: `.${value
          .trim()
          .split(/\s+/)
          .map((c) => CSS_ESCAPE(c))
          .join(".")}`,
      };
    default:
      return { using, value };
  }
}

const locatorArgs = {
  using: z
    .enum(LOCATOR_STRATEGIES)
    .optional()
    .describe(
      "Locator strategy, as in WebDriver/Appium: 'css selector' or 'xpath' for web pages; 'accessibility id', 'id', 'xpath', '-android uiautomator', '-ios predicate string' or '-ios class chain' for native apps."
    ),
  value: z.string().optional().describe("Locator value for `using`."),
};

export function testUrl(hubSessionId: string) {
  return `https://testingbot.com/members/tests/${encodeURIComponent(hubSessionId)}`;
}

export const DASHBOARD_URL = "https://testingbot.com/members";

// The test's page in the user's dashboard, by its numeric id: while the
// session runs it shows the live view, afterwards the recording.
export function dashboardTestUrl(testId: string | number) {
  return `${DASHBOARD_URL}/tests/${encodeURIComponent(String(testId))}`;
}

export interface SessionLinkOptions {
  // The dashboard's numeric id of the test a hub session belongs to
  // (GET /v1/tests/:sessionId with the caller's token).
  lookupTestId?: (hubSessionId: string) => Promise<string | number | undefined | null>;
  // The account's running tunnels (GET /v1/tunnel/list), to map a numeric
  // tunnel ID to the identifier the hub routes by.
  listTunnels?: () => Promise<{ id?: unknown; identifier?: unknown }[]>;
}

function describeTarget(args: any): string {
  const where = args.deviceName
    ? `${args.deviceName}${args.platformVersion ? ` (${args.platform} ${args.platformVersion})` : ` (${args.platform})`}`
    : `${args.platform}`;
  const what = args.app
    ? `app ${args.app}`
    : `${args.browserName}${args.browserVersion ? ` ${args.browserVersion}` : ""}`;
  return `${what} on ${where}${args.deviceName ? (args.realDevice === false ? ", emulator/simulator" : ", real device") : ""}`;
}

export function buildCapabilities(args: any): {
  caps: Record<string, any>;
  kind: SessionKind;
  platform: Entry["platform"];
} {
  const isMobile = Boolean(args.deviceName) || /^(android|ios)$/i.test(String(args.platform ?? ""));
  const platformLower = String(args.platform ?? "").toLowerCase();
  const tb: Record<string, unknown> = {
    name: args.name || "Hosted MCP session",
    build: "Hosted MCP",
    idletimeout: IDLE_TIMEOUT_S,
    maxduration: sessionMaxMinutes(args.maxMinutes) * 60,
  };
  if (args.tunnelIdentifier) tb.tunnelIdentifier = String(args.tunnelIdentifier);
  if (!isMobile) {
    if (args.app)
      throw new Error("`app` needs a mobile `platform` (Android or iOS) and a `deviceName`.");
    if (args.screenResolution) tb["screen-resolution"] = args.screenResolution;
    return {
      kind: "desktop",
      platform: "desktop",
      caps: {
        browserName: args.browserName || "chrome",
        // Leave alert/confirm/prompt open for handleDialog; the default
        // ("dismiss and notify") would answer them before the model sees them.
        unhandledPromptBehavior: "ignore",
        ...(args.browserVersion ? { browserVersion: args.browserVersion } : {}),
        platformName: args.platform || "WIN11",
        "tb:options": tb,
      },
    };
  }
  if (platformLower !== "android" && platformLower !== "ios") {
    throw new Error("For a device set `platform` to 'Android' or 'iOS'.");
  }
  if (!args.deviceName) throw new Error("Set `deviceName` (from getDevices) for a mobile session.");
  if (args.realDevice !== false) tb.realDevice = true;
  const ios = platformLower === "ios";
  const caps: Record<string, any> = {
    platformName: ios ? "iOS" : "Android",
    "appium:deviceName": args.deviceName,
    ...(args.platformVersion ? { "appium:platformVersion": String(args.platformVersion) } : {}),
    "appium:automationName": ios ? "XCUITest" : "UiAutomator2",
    "tb:options": tb,
  };
  if (args.app) {
    if (!/^(tb:\/\/|https:\/\/)/.test(String(args.app))) {
      throw new Error(
        "`app` must be a tb:// id from getStorageFiles or uploadRemoteFile, or an https URL."
      );
    }
    caps["appium:app"] = args.app;
    return { kind: "native", platform: ios ? "ios" : "android", caps };
  }
  caps.browserName = args.browserName || (ios ? "safari" : "chrome");
  return { kind: "mobile-browser", platform: ios ? "ios" : "android", caps };
}

function isEndedSession(err: unknown): boolean {
  return (
    err instanceof HubError &&
    (err.error === "invalid session id" ||
      /terminated or not started|session .*not found|invalid session id/i.test(err.message))
  );
}

function hubMessage(err: unknown): string {
  if (err instanceof HubError) {
    if (err.status === 401 || err.status === 403) {
      return "TestingBot refused the session for this account. Check the plan includes this device or browser.";
    }
    return err.message;
  }
  return err instanceof Error ? err.message : String(err);
}

// Downscale and JPEG-encode a WebDriver screenshot so it fits a chat tool result.
export async function encodeScreenshot(
  base64Png: string,
  maxSide: number
): Promise<{ data: string; width: number; height: number; srcWidth: number }> {
  const img = sharp(Buffer.from(base64Png, "base64"));
  const meta = await img.metadata();
  const srcWidth = meta.width ?? 0;
  const srcHeight = meta.height ?? 0;
  const scale = Math.min(1, maxSide / Math.max(srcWidth || 1, srcHeight || 1));
  const width = Math.max(1, Math.round(srcWidth * scale));
  const height = Math.max(1, Math.round(srcHeight * scale));
  const buf = await img.resize(width, height).jpeg({ quality: 70 }).toBuffer();
  return { data: buf.toString("base64"), width, height, srcWidth };
}

// Visible, interactive parts of a web page, tagged so a tap can find them again.
const PAGE_ELEMENTS_SCRIPT = `
const max = arguments[0];
const sel = 'a[href],button,input,select,textarea,summary,[role=button],[role=link],[role=tab],[role=menuitem],[role=checkbox],[onclick],h1,h2,h3,label';
const out = [];
let n = 0;
for (const el of document.querySelectorAll(sel)) {
  const r = el.getBoundingClientRect();
  if (r.width < 2 || r.height < 2 || r.bottom < 0 || r.right < 0 || r.top > innerHeight || r.left > innerWidth) continue;
  const st = getComputedStyle(el);
  if (st.visibility === 'hidden' || st.display === 'none' || st.opacity === '0') continue;
  n += 1;
  el.setAttribute('data-tbmcp', String(n));
  const label = (el.getAttribute('aria-label') || el.innerText || el.value || el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('name') || '').trim().replace(/\\s+/g, ' ').slice(0, 80);
  const t = (el.getAttribute('type') || '').toLowerCase();
  const isField = /^(input|textarea|select)$/i.test(el.tagName);
  const flags = [];
  if (el.disabled || el.getAttribute('aria-disabled') === 'true') flags.push('disabled');
  if (el.checked || el.getAttribute('aria-checked') === 'true') flags.push('checked');
  if (el.getAttribute('aria-expanded') === 'true') flags.push('expanded');
  let value = null;
  if (isField && t !== 'checkbox' && t !== 'radio' && t !== 'submit' && t !== 'button') value = t === 'password' ? (el.value ? '(hidden)' : '') : String(el.value || '').slice(0, 60);
  out.push({ n, tag: el.tagName.toLowerCase(), type: t || el.getAttribute('role') || '', label: t === 'password' ? (el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('name') || 'password') : label, x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), st: flags, value });
  if (out.length >= max) break;
}
return { elements: out, title: document.title, url: location.href, vw: innerWidth, vh: innerHeight };
`;

function parseAttrs(s: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  for (const m of s.matchAll(/([\w:-]+)="([^"]*)"/g)) attrs[m[1]] = decodeXml(m[2]);
  return attrs;
}
function decodeXml(s: string) {
  return s
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#10;/g, " ")
    .replace(/&amp;/g, "&");
}

// Appium page source -> the elements a person would look at or tap.
export function nativeElements(xml: string, platform: "android" | "ios") {
  const out: {
    cls: string;
    label: string;
    x: number;
    y: number;
    w: number;
    h: number;
    tappable: boolean;
    input: boolean;
    secure: boolean;
    value?: string; // a text field's content (never for password fields)
    locator?: { using: string; value: string };
  }[] = [];
  for (const m of xml.matchAll(/<([\w.]+)\s([^>]*?)\/?>/g)) {
    const cls = m[1];
    const a = parseAttrs(m[2]);
    let x: number, y: number, w: number, h: number;
    let label: string;
    let tappable: boolean;
    if (platform === "android") {
      const b = /\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]/.exec(a.bounds ?? "");
      if (!b) continue;
      x = +b[1];
      y = +b[2];
      w = +b[3] - x;
      h = +b[4] - y;
      label = (a.text || a["content-desc"] || "").trim();
      tappable = a.clickable === "true" || a["long-clickable"] === "true";
      if (a.displayed === "false") continue;
      if (!label && !tappable) continue;
      if (!label && a["resource-id"]) label = `#${a["resource-id"].split("/").pop()}`;
    } else {
      if (a.visible !== "true") continue;
      x = Number(a.x);
      y = Number(a.y);
      w = Number(a.width);
      h = Number(a.height);
      label = (a.label || a.name || a.value || "").trim();
      const t = (a.type || cls).replace("XCUIElementType", "");
      tappable =
        /^(Button|Cell|Link|TextField|SecureTextField|Switch|SearchField|TextView|Tab|Key|Slider|Image|Icon)$/.test(
          t
        );
      if (!label && !tappable) continue;
      // Containers repeat their children's labels; the children are listed.
      if (/^(Window|Application|Other)$/.test(t)) continue;
    }
    if (!(w > 1 && h > 1)) continue;
    const input = INPUT_TAG.test(cls) || INPUT_TAG.test(a.type ?? "");
    const secure =
      platform === "android" ? a.password === "true" : /SecureTextField$/.test(a.type || cls);
    let locator: { using: string; value: string } | undefined;
    if (platform === "android") {
      // UiAutomator2's "id" adds the app package to a bare id, so a bare
      // resource-id (React Native testID) is only found with an exact
      // UiSelector. The accessibility id is the simplest when there is one.
      const rid = a["resource-id"];
      if (a["content-desc"]) locator = { using: "accessibility id", value: a["content-desc"] };
      else if (rid && rid.includes(":id/")) locator = { using: "id", value: rid };
      else if (rid)
        locator = {
          using: "-android uiautomator",
          value: `new UiSelector().resourceId(${JSON.stringify(rid)})`,
        };
    } else if (a.name) {
      locator = { using: "accessibility id", value: a.name };
    }
    // Android puts a field's content in text (so it is the label); XCUITest
    // labels a field by its accessibility name and keeps the content in value.
    const value = !input || secure ? undefined : platform === "android" ? a.text : a.value;
    out.push({
      cls: cls.replace(/^android\.widget\.|^XCUIElementType/, ""),
      value: value === undefined ? undefined : value.slice(0, 80),
      label: secure ? "(password field)" : label.slice(0, 80),
      x,
      y,
      w,
      h,
      tappable,
      input,
      secure,
      locator,
    });
  }
  return out;
}

export function addSessionTools(
  registry: SessionRegistry,
  principal: Principal | null,
  links: SessionLinkOptions = {}
): Record<string, ToolDef> {
  const tools: Record<string, ToolDef> = {};
  const need = (): Principal => {
    if (!principal) throw new Error("Sign in to TestingBot to use sessions.");
    return principal;
  };

  // The test's dashboard page. While the session runs the link must not carry
  // the hub session id (it drives the session), so it waits for the numeric id.
  async function dashboardUrl(e: Entry, live: boolean): Promise<string | undefined> {
    if (!e.hubSessionId) return undefined;
    if (!e.testId && links.lookupTestId) {
      try {
        const id = await links.lookupTestId(e.hubSessionId);
        if (id !== undefined && id !== null && /^\d+$/.test(String(id))) e.testId = String(id);
      } catch {
        /* the test row can lag the session start by a moment */
      }
    }
    if (e.testId) return dashboardTestUrl(e.testId);
    return live ? undefined : testUrl(e.hubSessionId);
  }

  async function ready(
    handle: string,
    acting = false
  ): Promise<{ e: Entry; hub: HubClient; id: string }> {
    const p = need();
    registry.prune();
    const e = await registry.get(handle, p.sub, p.auth);
    if (!e) {
      throw new Error(
        `Unknown sessionId. It may have ended after ${IDLE_MIN} idle minutes; start a new session with startSession.`
      );
    }
    if (e.state === "starting") {
      throw new Error("The session is still starting. Call getSessionStatus until it is ready.");
    }
    if (e.state === "failed") throw new Error(`The session could not start: ${e.error}`);
    if (e.state === "stopped" || !e.hubSessionId) throw new Error("This session has been stopped.");
    if (acting && e.handoff) {
      throw new Error(
        "The user has control of this session (handOffToUser). Wait until they say they are done, then call handOffToUser with action 'resume'. Screenshots and reading the page still work."
      );
    }
    e.lastUsed = registry.opts.now();
    return { e, hub: registry.client(p.auth), id: e.hubSessionId };
  }

  async function screenshotContent(e: Entry, hub: HubClient, id: string, caption: string) {
    const png = await hub.request("GET", hub.s(id, "/screenshot"));
    const shot = await encodeScreenshot(String(png), registry.opts.screenshotMaxSide);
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
    return {
      content: [
        { type: "image", data: shot.data, mimeType: "image/jpeg" },
        {
          type: "text",
          text: `${caption} Screenshot ${shot.width}x${shot.height} px; tap and swipe x/y are in these pixels.`.trim(),
        },
      ],
    };
  }

  async function resolveTarget(
    e: Entry,
    hub: HubClient,
    id: string,
    args: any,
    preferInput = false
  ): Promise<ElementTarget> {
    if (args.elementId) {
      // Refs may come back as "@s12" or "ref=s12", as the snapshot prints them.
      const key = String(args.elementId)
        .trim()
        .replace(/^@|^\[?ref=|\]$/g, "");
      const t = e.elements.get(key);
      if (!t) {
        throw new Error(
          `Unknown elementId ${args.elementId}. Ids are replaced by the next call of the tool that listed them (getSessionElements, findElements or getPageSnapshot); list them again.`
        );
      }
      if (t.webId === undefined && t.x === undefined)
        throw new Error("That element has no position.");
      if (e.kind === "native") return refindNative(hub, id, e, t);
      return t;
    }
    if (args.using && args.value) {
      // Pages often repeat an element (a desktop and a mobile nav): take the
      // first one that is displayed, as a person would.
      const found = (await hub.request(
        "POST",
        hub.s(id, "/elements"),
        wireLocator(e.kind, String(args.using), String(args.value))
      )) as any[];
      const ids = (found ?? []).map(elementId).filter((x): x is string => Boolean(x));
      if (ids.length === 0) throw new Error(`No element matches ${args.using} "${args.value}".`);
      let webId: string | undefined;
      for (const candidate of ids.slice(0, 10)) {
        const shown = await hub
          .request("GET", hub.s(id, `/element/${candidate}/displayed`))
          .catch(() => true);
        if (!shown) continue;
        if (!preferInput) {
          webId = candidate;
          break;
        }
        // A label and its field can share an accessibility id: type into the field.
        const tag = String(
          (await hub.request("GET", hub.s(id, `/element/${candidate}/name`)).catch(() => "")) ?? ""
        );
        if (INPUT_TAG.test(tag)) {
          webId = candidate;
          break;
        }
        webId ??= candidate;
      }
      if (!webId) {
        throw new Error(
          `${ids.length} element(s) match ${args.using} "${args.value}", but none is visible. Open the menu or scroll first, then try again.`
        );
      }
      return { webId, label: `${args.using} "${args.value}"` };
    }
    if (typeof args.x === "number" && typeof args.y === "number") {
      if (!e.shotScale)
        throw new Error(
          "Take a screenshot with getSessionScreenshot first; x/y are in its pixels."
        );
      return {
        x: Math.round(args.x * e.shotScale),
        y: Math.round(args.y * e.shotScale),
        label: `(${args.x}, ${args.y})`,
      };
    }
    throw new Error(
      "Give an elementId, a locator (using + value), or x and y from the last screenshot."
    );
  }

  // A native element id is a promise about the screen at listing time. Find
  // the element again: by its locator when it has one (closest match to where
  // it was), else by class, label and position in the current page source.
  async function refindNative(
    hub: HubClient,
    id: string,
    e: Entry,
    t: ElementTarget
  ): Promise<ElementTarget> {
    // Taps on native elements stay coordinate taps (XCUITest wrappers share
    // the field's accessibility id); only the position is refreshed.
    if (t.locator) {
      const found = ((await hub.request("POST", hub.s(id, "/elements"), t.locator)) ?? []) as any[];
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
      if (!best) throw new Error(STALE_ELEMENT);
      return { ...t, x: best.x, y: best.y };
    }
    const xml = String(await hub.request("GET", hub.s(id, "/source")));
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
    if (!same) throw new Error(STALE_ELEMENT);
    return { ...t, x: Math.round(same.x + same.w / 2), y: Math.round(same.y + same.h / 2) };
  }

  async function pointer(hub: HubClient, id: string, kind: SessionKind, steps: any[]) {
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

  // Actions answer with what the screen shows now, so the model needs no extra
  // screenshot call (and no extra confirmation in clients that ask per call).
  async function afterAction(e: Entry, hub: HubClient, id: string, message: string, args: any) {
    if (args.screenshot !== false) await new Promise((r) => setTimeout(r, ACTION_SETTLE_MS));
    // A link with target=_blank leaves the session on the old tab: say so.
    if (e.kind !== "native") {
      const handles = await hub.request("GET", hub.s(id, "/window/handles")).catch(() => null);
      if (Array.isArray(handles)) {
        if (handles.length > (e.tabs ?? 1))
          message += ` A new tab or window opened (${handles.length} open); the session is still on the old one. Call manageTabs to list or switch.`;
        e.tabs = handles.length;
      }
    }
    if (args.screenshot === false) return text(message);
    try {
      return await screenshotContent(e, hub, id, message);
    } catch (err) {
      if (isEndedSession(err)) throw err;
      if (isAlertOpen(err)) return text(`${message} ${await dialogNotice(hub, id)}`);
      return text(`${message} (No screenshot: ${hubMessage(err)})`);
    }
  }

  // A tunnel by identifier, or by the numeric ID getTunnelList shows. The hub
  // only routes a session through a tunnel by its identifier.
  async function resolveTunnel(value: string): Promise<{ identifier: string } | { error: string }> {
    const restart = `Ask the user to restart the tunnel with a name, e.g. --tunnel-identifier my-tunnel (${TUNNEL_DOCS_URL}), and pass that name as tunnel.`;
    if (/^\d+$/.test(value) && links.listTunnels) {
      let tunnels: { id?: unknown; identifier?: unknown }[] = [];
      try {
        tunnels = (await links.listTunnels()) ?? [];
      } catch (err) {
        return { error: `Could not list the tunnels: ${hubMessage(err)}` };
      }
      const t = tunnels.find((x) => String(x?.id) === value);
      if (!t) {
        return {
          error: `No running tunnel has ID ${value}. getTunnelList shows the running ones; a tunnel runs on the user's own computer (${TUNNEL_DOCS_URL}).`,
        };
      }
      const id = typeof t.identifier === "string" ? t.identifier.trim() : "";
      if (!id) return { error: `Tunnel ${value} was started without an identifier. ${restart}` };
      if (!TUNNEL_IDENTIFIER.test(id))
        return {
          error: `Tunnel ${value} has an identifier this server cannot pass on. ${restart}`,
        };
      return { identifier: id };
    }
    if (!TUNNEL_IDENTIFIER.test(value)) {
      return {
        error:
          "`tunnel` is a tunnel identifier (letters, digits, . _ -) or a numeric tunnel ID from getTunnelList.",
      };
    }
    return { identifier: value };
  }

  tools.startSession = {
    name: "startSession",
    description:
      "Start an interactive TestingBot session and control it step by step: a desktop browser, a mobile browser on Android/iOS, or a native app, on real devices or emulators/simulators. " +
      "Pick devices with getDevices, browsers with getBrowsers. Real devices take 1-3 minutes: while status is 'starting', call getSessionStatus. " +
      "Then read the screen with getPageSnapshot (web) or getSessionElements and act with tap, typeText, pressKey, selectOption, swipe, openUrl, navigate; waitFor slow pages. " +
      "liveView is where the user can watch; handOffToUser for logins, CAPTCHAs and payments. " +
      `Bills minutes until stopped; ends after ${IDLE_MIN} idle minutes or maxMinutes. Always call stopSession when done.`,
    schema: {
      platform: z
        .string()
        .describe(
          "'Android' or 'iOS' for devices; for desktop an OS code such as 'WIN11', 'WIN10', 'SEQUOIA', 'SONOMA', 'LINUX'."
        ),
      deviceName: z
        .string()
        .optional()
        .describe(
          "Device name from getDevices, e.g. 'Galaxy S24' or 'iPhone 16'. Required for Android/iOS."
        ),
      platformVersion: z
        .string()
        .optional()
        .describe("OS version from getDevices, e.g. '14' or '18.2'."),
      realDevice: z
        .boolean()
        .optional()
        .describe(
          "Physical device (default true). Set false for an Android emulator or iOS simulator."
        ),
      browserName: z
        .string()
        .optional()
        .describe(
          "chrome, safari, firefox, edge. Defaults to chrome (Android, desktop) or safari (iOS). Ignored when `app` is set."
        ),
      browserVersion: z.string().optional().describe("Desktop browser version, e.g. 'latest'."),
      app: z
        .string()
        .optional()
        .describe(
          "Native app to install and open: a tb:// id from getStorageFiles or uploadRemoteFile. Makes this an Appium app session."
        ),
      url: z.string().optional().describe("Page to open once a browser session is ready."),
      screenResolution: z.string().optional().describe("Desktop only, e.g. '1920x1080'."),
      name: z.string().optional().describe("Test name shown in the TestingBot dashboard."),
      tunnel: z
        .string()
        .max(100)
        .optional()
        .describe(
          "Reach localhost or a private network through one of the user's running TestingBot tunnels: its identifier or numeric ID from getTunnelList."
        ),
      maxMinutes: z
        .number()
        .int()
        .min(MIN_MINUTES)
        .max(MAX_MINUTES)
        .optional()
        .describe(
          `Longest the session may run, ${MIN_MINUTES}-${MAX_MINUTES} minutes (default ${DEFAULT_MAX_MINUTES}).`
        ),
    },
    handler: async (args: any) => {
      const p = need();
      registry.prune();
      let tunnelIdentifier: string | undefined;
      if (args.tunnel !== undefined && String(args.tunnel).trim() !== "") {
        const resolved = await resolveTunnel(String(args.tunnel).trim());
        if ("error" in resolved) return fail(resolved.error);
        tunnelIdentifier = resolved.identifier;
      }
      let built;
      try {
        built = buildCapabilities({ ...args, tunnelIdentifier });
      } catch (err) {
        return fail(hubMessage(err));
      }
      if (args.url && !/^https?:\/\//i.test(String(args.url)))
        return fail("`url` must start with http:// or https://.");
      const now = registry.opts.now();
      const e: Entry = {
        handle: crypto.randomUUID(),
        owner: p.sub,
        kind: built.kind,
        platform: built.platform,
        state: "starting",
        startedAt: now,
        lastUsed: now,
        auth: p.auth,
        elements: new Map(),
        description:
          describeTarget({ ...args, browserName: built.caps.browserName }) +
          (tunnelIdentifier ? ` via tunnel ${tunnelIdentifier}` : ""),
        maxMinutes: sessionMaxMinutes(args.maxMinutes),
      };
      const full = await registry.withOwnerLock(p.sub, async () => {
        if ((await registry.activeFor(p.sub)).length >= registry.opts.maxSessionsPerUser)
          return true;
        await registry.add(e);
        return false;
      });
      if (full) {
        return fail(
          `You already have ${registry.opts.maxSessionsPerUser} sessions open through this connector. Stop one with stopSession first.`
        );
      }
      const hub = registry.client(p.auth);
      e.pending = (async () => {
        try {
          const s = await hub.newSession(built.caps, registry.opts.sessionStartTimeoutMs);
          e.hubSessionId = s.sessionId;
          if (args.url && e.kind !== "native") {
            await hub.request(
              "POST",
              hub.s(s.sessionId, "/url"),
              { url: String(args.url) },
              60_000
            );
          }
          e.state = "ready";
        } catch (err) {
          if (e.hubSessionId) {
            e.state = "ready";
            e.error = `Opening ${args.url} failed: ${hubMessage(err)}`;
          } else {
            e.state = "failed";
            e.error = hubMessage(err);
            // The hub queues a request until a matching device is free; a
            // timeout almost always means every device of that model was in
            // use or still being cleaned (real devices take ~10 minutes).
            if (err instanceof HubError && err.status === 504) {
              e.error +=
                " No matching device became free in that time: every one was in use or still being reset after an earlier session (real devices need about 10 minutes). Try another model or OS version (getDevices lists them), an emulator/simulator, or try again later.";
            }
          }
        } finally {
          e.lastUsed = registry.opts.now();
          try {
            registry.opts.onStart?.({
              owner: e.owner,
              client: p.client ?? "",
              handle: e.handle,
              kind: e.kind,
              platform: e.platform,
              real: e.platform !== "desktop" && args.realDevice !== false,
              readyMs: e.state === "ready" ? e.lastUsed - e.startedAt : null,
              ok: e.state === "ready" && !e.error,
            });
          } catch {
            /* statistics never break a session */
          }
          await registry.save(e).catch((err) => {
            logger.warn(`session store: saving a started session failed: ${err?.message ?? err}`);
          });
        }
      })();
      await Promise.race([e.pending, new Promise((r) => setTimeout(r, registry.opts.startWaitMs))]);
      return statusResult(e, p.auth);
    },
  };

  async function statusResult(e: Entry, auth: HubAuth) {
    if (e.state === "starting") {
      const s = Math.round((registry.opts.now() - e.startedAt) / 1000);
      return text(
        JSON.stringify({
          sessionId: e.handle,
          status: "starting",
          target: e.description,
          waitedSeconds: s,
          next: "Call getSessionStatus with this sessionId in about 15 seconds.",
        })
      );
    }
    if (e.state === "failed")
      return fail(`The session could not start (${e.description}): ${e.error}`);
    if (e.state === "stopped") {
      const replay = await dashboardUrl(e, false);
      return text(
        JSON.stringify({
          sessionId: e.handle,
          status: "stopped",
          ...(replay ? { recording: replay } : {}),
        })
      );
    }
    const hub = registry.client(auth);
    const live = await dashboardUrl(e, true);
    const info = {
      sessionId: e.handle,
      status: "ready",
      kind: e.kind,
      target: e.description,
      // The signed-in user can watch it there, and take over.
      liveView: live ?? `${DASHBOARD_URL} (open the running test there)`,
      ...(e.handoff
        ? {
            userHasControl: `since ${Math.round((registry.opts.now() - e.handoff.since) / 60_000)} min (${e.handoff.reason}); call handOffToUser with action 'resume' when they are done`,
          }
        : {}),
      ...(e.error ? { warning: e.error } : {}),
    };
    try {
      const shot = await screenshotContent(e, hub, e.hubSessionId!, "");
      const caption = String((shot.content[1] as { text?: string }).text ?? "").trim();
      shot.content[1] = { type: "text", text: `${JSON.stringify(info)} ${caption}` };
      return shot;
    } catch (err) {
      return text(JSON.stringify({ ...info, screenshotError: hubMessage(err) }));
    }
  }

  tools.getSessionStatus = {
    name: "getSessionStatus",
    description:
      "Check a session started with startSession. Waits up to 25 s for a starting session; returns 'ready' with a screenshot, 'starting', or why it failed.",
    schema: { sessionId: handleArg },
    handler: async (args: any) => {
      const p = need();
      let e = await registry.get(args.sessionId, p.sub, p.auth);
      if (!e) return fail("Unknown sessionId. Start a session with startSession.");
      if (e.state === "starting" && e.pending) {
        await Promise.race([e.pending, new Promise((r) => setTimeout(r, 25_000))]);
      } else if (e.state === "starting") {
        // Another server process is starting it: watch the store.
        const until = Date.now() + 25_000;
        while (e?.state === "starting" && !e.pending && Date.now() < until) {
          await new Promise((r) => setTimeout(r, 500));
          e = await registry.get(args.sessionId, p.sub, p.auth);
        }
        if (!e) return fail("Unknown sessionId. Start a session with startSession.");
      }
      return statusResult(e, p.auth);
    },
  };

  tools.getSessionScreenshot = {
    name: "getSessionScreenshot",
    description:
      "Screenshot of the session's screen (JPEG, at most 1000 px on the long side). tap and swipe x/y are in this image's pixels.",
    schema: { sessionId: handleArg },
    handler: async (args: any) => {
      const { e, hub, id } = await ready(args.sessionId);
      return screenshotContent(e, hub, id, `${e.description}.`);
    },
  };

  tools.getSessionElements = {
    name: "getSessionElements",
    description:
      "List the visible elements on screen (web page links, buttons, inputs; native app buttons, text, fields) with an elementId each, for tap and typeText, plus state (disabled, checked, field values; passwords hidden). Set query to list only elements whose text contains it. Ids are only valid until the next getSessionElements call; using one after the screen changed is refused rather than tapping the wrong thing. On web pages getPageSnapshot gives a fuller outline.",
    schema: {
      sessionId: handleArg,
      query: z
        .string()
        .optional()
        .describe("Only list elements whose text, tag or type contains this (case-insensitive)."),
    },
    handler: async (args: any) => {
      const { e, hub, id } = await ready(args.sessionId);
      for (const k of [...e.elements.keys()]) if (k.startsWith("e")) e.elements.delete(k);
      const lines: string[] = [];
      if (e.kind === "native") {
        const xml = String(await hub.request("GET", hub.s(id, "/source")));
        const els = nativeElements(xml, e.platform as "android" | "ios").slice(0, MAX_ELEMENTS);
        const peerKey = (el: (typeof els)[number]) =>
          el.input ? el.cls : `${el.cls}\u0000${el.label}`;
        const peerCount = new Map<string, number>();
        for (const el of els) peerCount.set(peerKey(el), (peerCount.get(peerKey(el)) ?? 0) + 1);
        const seen = new Map<string, number>();
        els.forEach((el, i) => {
          const key = `e${i + 1}`;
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
          });
          const shown = el.secure ? "(password field)" : el.label || "(no label)";
          const value =
            el.input && !el.secure && el.value !== undefined && el.value !== el.label
              ? ` value "${el.value}"`
              : "";
          lines.push(`${key} ${el.cls}${el.tappable ? "" : " (text)"}: ${shown}${value}`);
        });
      } else {
        const page = await hub.request("POST", hub.s(id, "/execute/sync"), {
          script: PAGE_ELEMENTS_SCRIPT,
          args: [MAX_ELEMENTS],
        });
        lines.push(`Page: ${page?.title ?? ""} ${page?.url ?? ""}`);
        for (const el of page?.elements ?? []) {
          const key = `e${el.n}`;
          const found = await hub
            .request("POST", hub.s(id, "/element"), {
              using: "css selector",
              value: `[data-tbmcp="${el.n}"]`,
            })
            .catch(() => null);
          e.elements.set(key, {
            webId: elementId(found) ?? undefined,
            x: el.x,
            y: el.y,
            label: el.label || el.tag,
          });
          const st = [
            ...(Array.isArray(el.st) ? el.st : []),
            ...(typeof el.value === "string" && el.value !== "" ? [`value "${el.value}"`] : []),
          ];
          lines.push(
            `${key} ${el.tag}${el.type ? `[${el.type}]` : ""}: ${el.label || "(no label)"}${st.length ? ` (${st.join(", ")})` : ""}`
          );
        }
      }
      if (lines.length === 0 || (e.kind !== "native" && lines.length === 1))
        lines.push("No visible elements found; use a screenshot and x/y.");
      let shown = lines;
      if (args.query) {
        const q = String(args.query).toLowerCase();
        const head = e.kind === "native" ? [] : lines.slice(0, 1);
        const body = (e.kind === "native" ? lines : lines.slice(1)).filter((l) =>
          l.toLowerCase().includes(q)
        );
        shown = [...head, ...(body.length ? body : [`No element matches "${args.query}".`])];
      }
      return text(fenceUntrusted(shown.join("\n"), e.kind === "native" ? "app" : "page"));
    },
  };

  tools.findElements = {
    name: "findElements",
    description:
      "Find elements with a WebDriver/Appium locator (css selector, xpath, id, accessibility id, -android uiautomator, -ios predicate string, -ios class chain). Returns up to 20 with an elementId each for tap and typeText.",
    schema: { sessionId: handleArg, using: locatorArgs.using.unwrap(), value: z.string() },
    handler: async (args: any) => {
      const { e, hub, id } = await ready(args.sessionId);
      const found =
        (await hub.request(
          "POST",
          hub.s(id, "/elements"),
          wireLocator(e.kind, String(args.using), String(args.value))
        )) ?? [];
      for (const k of [...e.elements.keys()]) if (k.startsWith("f")) e.elements.delete(k);
      const lines: string[] = [];
      for (const [i, f] of (found as any[]).slice(0, 20).entries()) {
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
        lines.push(`${key}: ${label || "(no text)"}`);
      }
      return text(
        lines.length
          ? `${found.length} found.\n${fenceUntrusted(lines.join("\n"), e.kind === "native" ? "app" : "page")}`
          : `No element matches ${args.using} "${args.value}".`
      );
    },
  };

  tools.tap = {
    name: "tap",
    description:
      "Tap (click) an element: an elementId from getSessionElements/findElements, a locator (using + value), or x/y in the last screenshot's pixels.",
    schema: {
      screenshot: screenshotArg,
      sessionId: handleArg,
      elementId: z.string().optional(),
      ...locatorArgs,
      x: z.number().optional(),
      y: z.number().optional(),
    },
    handler: async (args: any) => {
      const { e, hub, id } = await ready(args.sessionId, true);
      const t = await resolveTarget(e, hub, id, args);
      const webId = t.webId;
      if (webId) {
        await hub.request("POST", hub.s(id, `/element/${webId}/click`));
      } else {
        await pointer(hub, id, e.kind, [
          { type: "pointerMove", duration: 0, x: t.x, y: t.y, origin: "viewport" },
          { type: "pointerDown", button: 0 },
          { type: "pause", duration: 80 },
          { type: "pointerUp", button: 0 },
        ]);
      }
      return afterAction(e, hub, id, `Tapped ${t.label}.`, args);
    },
  };

  // WebDriver clear, then backspaces for drivers where clear does nothing
  // (XCUITest number pads). Fails loudly rather than appending to old text.
  async function clearField(e: Entry, hub: HubClient, id: string, webId: string) {
    await hub.request("POST", hub.s(id, `/element/${webId}/clear`)).catch(() => null);
    // What the field holds: a DOM property in a browser, the value attribute in
    // XCUITest (its text is the label), the text in UiAutomator2.
    const path =
      e.kind !== "native"
        ? `/element/${webId}/property/value`
        : e.platform === "ios"
          ? `/element/${webId}/attribute/value`
          : `/element/${webId}/text`;
    const current = async () =>
      String((await hub.request("GET", hub.s(id, path)).catch(() => "")) ?? "");
    let left = await current();
    if (!left) return;
    const backspaces = "\uE003".repeat(Math.min(left.length + 2, 200));
    await hub.request("POST", hub.s(id, `/element/${webId}/value`), {
      text: backspaces,
      value: [...backspaces],
    });
    left = await current();
    if (left)
      throw new Error(`Could not clear the field; it still contains "${left.slice(0, 40)}".`);
  }

  tools.typeText = {
    name: "typeText",
    description:
      "Type text into a field: an elementId, a locator (using + value), or, with neither, the field that has focus. Set clear to replace what is there; submit to press Enter afterwards.",
    schema: {
      screenshot: screenshotArg,
      sessionId: handleArg,
      text: z.string(),
      elementId: z.string().optional(),
      ...locatorArgs,
      clear: z.boolean().optional(),
      submit: z.boolean().optional(),
    },
    handler: async (args: any) => {
      const { e, hub, id } = await ready(args.sessionId, true);
      let webId: string | undefined;
      if (args.elementId || (args.using && args.value)) {
        const t = await resolveTarget(e, hub, id, args, true);
        webId = t.webId;
        if (!webId && t.x !== undefined) {
          await pointer(hub, id, e.kind, [
            { type: "pointerMove", duration: 0, x: t.x, y: t.y, origin: "viewport" },
            { type: "pointerDown", button: 0 },
            { type: "pause", duration: 80 },
            { type: "pointerUp", button: 0 },
          ]);
        }
      }
      if (!webId) {
        webId =
          elementId(await hub.request("GET", hub.s(id, "/element/active")).catch(() => null)) ??
          undefined;
      }
      const value = String(args.text) + (args.submit ? "" : "");
      if (webId) {
        if (args.clear) await clearField(e, hub, id, webId);
        await hub.request("POST", hub.s(id, `/element/${webId}/value`), {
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
      return afterAction(
        e,
        hub,
        id,
        `Typed ${String(args.text).length} characters${args.submit ? " and pressed Enter" : ""}.`,
        args
      );
    },
  };

  tools.swipe = {
    name: "swipe",
    description:
      "Swipe or scroll. direction is the way the finger moves: 'up' scrolls the content down. Or give fromX/fromY/toX/toY in the last screenshot's pixels.",
    schema: {
      screenshot: screenshotArg,
      sessionId: handleArg,
      direction: z.enum(["up", "down", "left", "right"]).optional(),
      fromX: z.number().optional(),
      fromY: z.number().optional(),
      toX: z.number().optional(),
      toY: z.number().optional(),
    },
    handler: async (args: any) => {
      const { e, hub, id } = await ready(args.sessionId, true);
      if (e.kind !== "native" && args.direction) {
        const dy = args.direction === "up" ? 1 : args.direction === "down" ? -1 : 0;
        const dx = args.direction === "left" ? 1 : args.direction === "right" ? -1 : 0;
        await hub.request("POST", hub.s(id, "/execute/sync"), {
          script:
            "window.scrollBy(arguments[0] * innerWidth * 0.7, arguments[1] * innerHeight * 0.7)",
          args: [dx, dy],
        });
        return afterAction(e, hub, id, `Scrolled (finger ${args.direction}).`, args);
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
      } else if ([args.fromX, args.fromY, args.toX, args.toY].every((v) => typeof v === "number")) {
        if (!e.shotScale)
          return fail(
            "Take a screenshot with getSessionScreenshot first; coordinates are in its pixels."
          );
        const s = e.shotScale;
        from = [Math.round(args.fromX * s), Math.round(args.fromY * s)];
        to = [Math.round(args.toX * s), Math.round(args.toY * s)];
      } else {
        return fail("Give a direction, or fromX, fromY, toX and toY.");
      }
      await pointer(hub, id, e.kind, [
        { type: "pointerMove", duration: 0, x: from[0], y: from[1], origin: "viewport" },
        { type: "pointerDown", button: 0 },
        { type: "pause", duration: 100 },
        { type: "pointerMove", duration: 400, x: to[0], y: to[1], origin: "viewport" },
        { type: "pointerUp", button: 0 },
      ]);
      return afterAction(e, hub, id, `Swiped ${args.direction ?? "as given"}.`, args);
    },
  };

  tools.pressButton = {
    name: "pressButton",
    description:
      "Press a device or browser button: home, back, enter, or rotate to landscape/portrait. home and the rotations are for Android and iOS sessions.",
    schema: {
      screenshot: screenshotArg,
      sessionId: handleArg,
      button: z.enum(["home", "back", "enter", "landscape", "portrait"]),
    },
    handler: async (args: any) => {
      const { e, hub, id } = await ready(args.sessionId, true);
      const b = args.button;
      if (b === "landscape" || b === "portrait") {
        if (e.platform === "desktop") return fail("Desktop browsers cannot rotate.");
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
                { type: "keyDown", value: "" },
                { type: "keyUp", value: "" },
              ],
            },
          ],
        });
      } else if (e.platform === "android") {
        const code = { home: 3, back: 4, enter: 66 }[b as "home" | "back" | "enter"];
        await hub.request("POST", hub.s(id, "/appium/device/press_keycode"), { keycode: code });
      } else if (e.platform === "ios") {
        if (b === "back") return fail("iOS has no back button; tap the app's own back control.");
        if (b === "home") {
          await hub.request("POST", hub.s(id, "/execute/sync"), {
            script: "mobile: pressButton",
            args: [{ name: "home" }],
          });
        } else {
          const active = elementId(
            await hub.request("GET", hub.s(id, "/element/active")).catch(() => null)
          );
          if (!active) return fail("No field has focus to press Enter in.");
          await hub.request("POST", hub.s(id, `/element/${active}/value`), {
            text: "\n",
            value: ["\n"],
          });
        }
      } else {
        return fail(`${b} is not available on desktop browsers.`);
      }
      return afterAction(e, hub, id, `Pressed ${b}.`, args);
    },
  };

  tools.openUrl = {
    name: "openUrl",
    description: "Open a URL in the session's browser, or a deep link in a native app session.",
    schema: { sessionId: handleArg, url: z.string(), screenshot: screenshotArg },
    handler: async (args: any) => {
      const { e, hub, id } = await ready(args.sessionId, true);
      const url = String(args.url);
      const scheme = /^([a-z][\w+.-]*):/i.exec(url)?.[1]?.toLowerCase();
      if (!scheme || !/^[a-z][\w+.-]*:\/\//i.test(url))
        return fail("Give a full URL, e.g. https://example.com.");
      // Browsers: web pages only (no file:, javascript:, data:, chrome:).
      // Apps: deep links, but not schemes that read local files or run code.
      if (e.kind !== "native" ? !/^https?$/.test(scheme) : BLOCKED_SCHEMES.test(scheme))
        return fail(`${scheme}: URLs are not allowed here.`);
      await hub.request("POST", hub.s(id, "/url"), { url }, 55_000);
      return afterAction(e, hub, id, `Opened ${url}.`, args);
    },
  };

  tools.executeScript = {
    name: "executeScript",
    description:
      "Run JavaScript in the page of a browser session (WebDriver executeScript) and return its result, e.g. 'return document.title'. Not available in native app sessions.",
    schema: {
      sessionId: handleArg,
      script: z.string(),
      args: z.array(z.any()).optional(),
    },
    handler: async (args: any) => {
      const { e, hub, id } = await ready(args.sessionId, true);
      if (e.kind === "native") return fail("executeScript only works in browser sessions.");
      if (/^\s*mobile\s*:/i.test(String(args.script)))
        return fail("Appium mobile: commands are not available here.");
      let result: unknown;
      try {
        result = await hub.request("POST", hub.s(id, "/execute/sync"), {
          script: String(args.script),
          args: Array.isArray(args.args) ? args.args : [],
        });
      } catch (err) {
        // A script error carries the page's own text (throw new Error(...)).
        if (isEndedSession(err)) throw err;
        return fail(`The script failed: ${fenceUntrusted(hubMessage(err), "script")}`);
      }
      const out = JSON.stringify(result ?? null);
      return text(
        fenceUntrusted(out.length > 20_000 ? `${out.slice(0, 20_000)}… (truncated)` : out, "script")
      );
    },
  };

  tools.stopSession = {
    name: "stopSession",
    description:
      "End a session started with startSession. Returns the link to its test page with the video and logs.",
    schema: { sessionId: handleArg },
    handler: async (args: any) => {
      const p = need();
      const e = await registry.get(args.sessionId, p.sub, p.auth);
      if (!e) return fail("Unknown sessionId.");
      if (e.state === "starting" && e.pending) await e.pending.catch(() => null);
      if (e.hubSessionId && e.state === "ready") {
        try {
          await registry
            .client(p.auth)
            .request("DELETE", `/session/${encodeURIComponent(e.hubSessionId)}`);
        } catch {
          // Already gone on the hub (idle timeout): still mark it stopped.
        }
      }
      e.state = "stopped";
      e.handoff = undefined;
      const replay = await dashboardUrl(e, false);
      await registry.save(e);
      return text(
        replay
          ? `Session stopped. The recording (video, screenshots, logs and every command) is at ${replay}; the video can take a minute to appear.`
          : "Session stopped."
      );
    },
  };

  const HANDOFF_STEP: Record<string, string> = {
    login: "Sign in to the site.",
    captcha: "Solve the CAPTCHA or bot check.",
    "2fa": "Enter the verification code (2FA / one-time code).",
    payment: "Enter the payment details and confirm the payment.",
    other: "Do the step described below.",
  };

  tools.handOffToUser = {
    name: "handOffToUser",
    description:
      "Hand the session to the signed-in person for a step you must not or cannot do: signing in, a CAPTCHA, a 2FA code, a payment, a consent screen. Never ask for passwords, codes or card numbers in the chat. action 'start' returns a dashboard link and steps to pass on to the person; your actions are refused until you call it again with action 'resume', after they say they are done (screenshots and page reads keep working meanwhile).",
    schema: {
      sessionId: handleArg,
      action: z.enum(["start", "resume"]),
      reason: z
        .enum(["login", "captcha", "2fa", "payment", "other"])
        .optional()
        .describe("What the person needs to do (start)."),
      instructions: z
        .string()
        .max(300)
        .optional()
        .describe(
          "One or two sentences for the person, e.g. 'Sign in with your work account, then stop on the inbox page.'"
        ),
    },
    handler: async (args: any) => {
      const { e, hub, id } = await ready(args.sessionId);
      if (args.action === "resume") {
        if (!e.handoff) return fail("The session was not handed over; carry on.");
        const mins = Math.max(0, Math.round((registry.opts.now() - e.handoff.since) / 60_000));
        e.handoff = undefined;
        return afterAction(
          e,
          hub,
          id,
          `You have control again (the user had it for ${mins} min). Check the screen before carrying on.`,
          {}
        );
      }
      const reason = HANDOFF_STEP[args.reason] ? String(args.reason) : "other";
      e.handoff = { reason, since: registry.opts.now() };
      const url = await dashboardUrl(e, true);
      const where = url
        ? `Open ${url}`
        : `Open ${DASHBOARD_URL} and click the running test (it is at the top of the list)`;
      const idleMin = Math.round(IDLE_TIMEOUT_S / 60);
      const step = [
        HANDOFF_STEP[reason],
        args.instructions ? String(args.instructions).slice(0, 300) : "",
      ]
        .filter(Boolean)
        .join(" ");
      return text(
        [
          "Handed over. Pass these steps on to the user:",
          `1. ${where} (signed in to TestingBot). It shows this session live.`,
          '2. Click "Transfer to Live Session" to use the browser or device with your own mouse and keyboard.',
          `3. ${step}`,
          '4. When you are done, close that tab and say so here. Do not click "Stop test", "Breakpoint/Pause" or the Live session\'s stop button: each of them ends or freezes the session.',
          `TestingBot ends a session after about ${idleMin} minutes without commands from you, so the user should finish within that.`,
          "When they say they are done, call handOffToUser with action 'resume'.",
        ].join("\n")
      );
    },
  };

  // The target of an action: as for tap, with shorter descriptions (every
  // tool's schema is sent to the client on each turn).
  const targetArgs: Record<string, any> = {
    elementId: z.string().optional().describe("Element id from getSessionElements/findElements."),
    using: locatorArgs.using.describe("Locator strategy, as for tap."),
    value: z.string().optional().describe("Locator value for `using`."),
    x: z.number().optional().describe("x in the last screenshot's pixels."),
    y: z.number().optional().describe("y in the last screenshot's pixels."),
  };
  const actionContext = {
    ready,
    resolveTarget,
    afterAction,
    pointer,
    sessionIdArg: handleArg,
    screenshotArg,
    targetArgs,
    now: () => registry.opts.now(),
    sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)),
  };
  Object.assign(tools, addSessionActionTools(actionContext), addPageTools(actionContext));

  // Turn hub errors into tool errors the model can act on.
  for (const t of Object.values(tools)) {
    const inner = t.handler;
    t.handler = async (args: any) => {
      // Element ids, screenshot scale and last use go back to the store.
      const persist = async () => {
        if (!registry.shared || !principal || !args?.sessionId || t.name === "startSession") return;
        await registry.save(registry.local(args.sessionId, principal.sub)).catch(() => null);
      };
      try {
        const out = await inner(args);
        await persist();
        return out;
      } catch (err) {
        if (
          err instanceof HubError &&
          (err.error === "stale element reference" || /stale element/i.test(err.message))
        ) {
          return fail(STALE_ELEMENT);
        }
        if (isAlertOpen(err) && principal && t.name !== "handleDialog") {
          const e = registry.local(args?.sessionId, principal.sub);
          if (e?.hubSessionId)
            return fail(await dialogNotice(registry.client(principal.auth), e.hubSessionId));
        }
        if (isEndedSession(err) && principal) {
          const e = await registry.get(args?.sessionId, principal.sub).catch(() => undefined);
          let replay: string | undefined;
          if (e) {
            e.state = "stopped";
            e.handoff = undefined;
            replay = await dashboardUrl(e, false).catch(() => undefined);
            await registry.save(e).catch(() => null);
          }
          return fail(
            `This session has ended: TestingBot closes a session after ${IDLE_MIN} idle minutes or when it reaches its maxMinutes (default ${DEFAULT_MAX_MINUTES}), or when it is stopped from the dashboard. Start a new one with startSession.${replay ? ` Its recording: ${replay}` : ""}`
          );
        }
        return fail(hubMessage(err));
      }
    };
  }
  return tools;
}
