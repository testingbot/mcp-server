import crypto from "crypto";
import { z } from "zod";
import "./live-view.js"; // registers liveView links, handOffToUser and recording links
import { fenceUntrusted } from "../lib/untrusted.js";
import {
  runInTool,
  sessionFeatures,
  toolInUse,
  type SessionContext,
} from "./session-extensions.js";
import logger from "../lib/logger.js";
import type { ToolCallExtra } from "../lib/types.js";
import { TUNNEL_DOCS_URL } from "../lib/mode-text.js";
import {
  Device,
  DeviceError,
  HubAuth,
  HubClient,
  HubError,
  LOCATOR_STRATEGIES,
  buildCapabilities as deviceCapabilities,
  errorMessage as hubMessage,
  formatElements,
  isEndedSession,
  pointer,
  type DeviceState,
  type Platform,
  type SessionKind,
  type SessionTarget,
} from "../device/index.js";
import { dialogNotice, isAlertOpen, noteNewTabs } from "./session-actions.js";
import { RedisSessionStore, type SessionStore, type StoredEntry } from "./session-store.js";
import "./page-tools.js"; // registers getPageSnapshot and getPageText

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

// Driving the session itself (taps, listings, screenshots) is src/device; this
// file adds what the hosted server needs around it: handles, users, plan
// limits, and the tools' wording.
export { encodeScreenshot, nativeElements, wireLocator } from "../device/index.js";
export type { ElementTarget, SessionKind } from "../device/index.js";

export interface Principal {
  sub: string;
  auth: HubAuth;
  client?: string; // OAuth client id, for usage numbers
}

export const STALE_ELEMENT =
  "The screen changed since that element id was listed (it is gone or moved). Call getSessionElements again and use the new id.";

export interface Entry extends DeviceState {
  handle: string;
  owner: string;
  state: "starting" | "ready" | "failed" | "stopped";
  hubSessionId?: string;
  error?: string;
  startedAt: number;
  lastUsed: number;
  auth: HubAuth;
  pending?: Promise<void>;
  description: string;
  // State of the features in session-extensions.ts (featureData).
  data?: Record<string, any>;
}

export interface SessionToolsOptions {
  hubUrl?: string;
  fetchImpl?: typeof fetch;
  startWaitMs?: number; // how long startSession blocks before returning "starting"
  startProgressMs?: number; // how often a waiting call sends progress, when asked for it
  sessionStartTimeoutMs?: number;
  store?: SessionStore; // shared handles (Redis); in memory when absent
  // Called once per start when it resolves (usage numbers).
  onStart?: (ev: {
    owner: string;
    client: string;
    handle: string;
    kind: SessionKind;
    platform: Platform;
    real: boolean;
    readyMs: number | null;
    ok: boolean;
  }) => void;
  maxSessionsPerUser?: number; // used only when the plan's own limit is unknown
  screenshotMaxSide?: number;
  now?: () => number;
}

const DEFAULTS = {
  startWaitMs: 40_000,
  startProgressMs: 5_000,
  sessionStartTimeoutMs: 330_000,
  maxSessionsPerUser: 3,
  screenshotMaxSide: 1000,
};

// Sessions forget themselves on the hub after this long without a command.
// Agents think between steps and hand over to people, so the idle limit is
// longer than a scripted test's.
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

// The session's maxMinutes, kept with its handle.
const maxMinutesOf = (e: { data?: Record<string, any> }): number =>
  e.data?.maxMinutes ?? DEFAULT_MAX_MINUTES;

// Plans count physical devices apart from browsers, emulators and simulators.
// Handles stored before `real` was kept count as physical when mobile, the
// default of startSession.
const isPhysical = (e: { platform: string; data?: Record<string, any> }): boolean =>
  e.platform !== "desktop" && e.data?.real !== false;

// A tunnel's identifier (--tunnel-identifier): letters, digits and . _ - only.
const TUNNEL_IDENTIFIER = /^[A-Za-z0-9._-]{1,100}$/;
const PLAN_LOOKUP_MS = 5_000;
const ACTION_SETTLE_MS = 300;

const screenshotArg = z
  .boolean()
  .optional()
  .describe("Return a screenshot after the action (default true).");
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
    return e.startedAt + (maxMinutesOf(e) * 60 + 120) * 1000 - this.opts.now();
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
      lastRef: e.lastRef,
      description: e.description,
      data: e.data,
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
      lastRef: stored.lastRef,
      description: stored.description,
      data: stored.data ?? local?.data,
      elements: new Map(stored.elements) as Entry["elements"],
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
    const now = this.opts.now();
    const idleCutoff = now - IDLE_TIMEOUT_S * 1000;
    const startCutoff = now - (this.opts.sessionStartTimeoutMs + 60_000);
    const all: { state: string; startedAt: number; lastUsed: number; owner: string }[] = this.opts
      .store
      ? await this.opts.store.listOwner(owner)
      : [...this.entries.values()];
    return all.filter(
      (e) =>
        e.owner === owner &&
        ((e.state === "starting" && e.startedAt > startCutoff) ||
          (e.state === "ready" && e.lastUsed > idleCutoff))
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
    const startMax = this.opts.sessionStartTimeoutMs + 60_000;
    for (const [k, e] of this.entries) {
      const idle = now - e.lastUsed > IDLE_TIMEOUT_S * 1000 + 60_000;
      const old = now - e.startedAt > maxMinutesOf(e) * 60_000 + 60_000;
      const stuckStart = e.state === "starting" && !e.pending && now - e.startedAt > startMax;
      if (stuckStart || (e.state !== "starting" && (idle || old))) this.entries.delete(k);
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
  handler: (args: any, extra?: ToolCallExtra) => Promise<any>;
};

const text = (t: string) => ({ content: [{ type: "text", text: t }] });
const fail = (t: string) => ({ content: [{ type: "text", text: t }], isError: true });

// A client that asked for progress hears this often while a start is awaited,
// so it sees the call is alive (and some clients restart their timeout on it).
function startProgress(since: number) {
  const seconds = Math.round((Date.now() - since) / 1000);
  return {
    progress: seconds,
    message: `Waiting for the browser or device to start (${seconds} s)`,
  };
}

// Wait for a starting session, at most `ms`, sending progress meanwhile.
async function waitForStart(
  pending: Promise<unknown>,
  ms: number,
  everyMs: number,
  extra?: ToolCallExtra
) {
  const since = Date.now();
  let timer: NodeJS.Timeout | undefined;
  const notes = extra
    ? setInterval(() => void extra.progress(startProgress(since)), everyMs)
    : undefined;
  try {
    await Promise.race([pending, new Promise((r) => (timer = setTimeout(r, ms)))]);
  } finally {
    clearTimeout(timer);
    clearInterval(notes);
  }
}

const handleArg = z.string().describe("The sessionId returned by startSession.");
const locatorArgs = {
  using: z
    .enum(LOCATOR_STRATEGIES)
    .optional()
    .describe(
      "Locator strategy, as in WebDriver/Appium: 'css selector' or 'xpath' for web pages; 'accessibility id', 'id', 'xpath', '-android uiautomator', '-ios predicate string' or '-ios class chain' for native apps."
    ),
  value: z.string().optional().describe("Locator value for `using`."),
};

export function buildCapabilities(args: any): SessionTarget {
  return deviceCapabilities(args, {
    name: args.name || "Hosted MCP session",
    build: "Hosted MCP",
    idleTimeoutS: IDLE_TIMEOUT_S,
    maxDurationS: sessionMaxMinutes(args.maxMinutes) * 60,
  });
}

// What went wrong, in terms of the tools the model has.
function toolMessage(err: unknown): string {
  if (!(err instanceof DeviceError)) return hubMessage(err);
  const d = err.details;
  switch (err.code) {
    case "unknown-element":
      return `Unknown elementId ${d.elementId}. Ids are replaced by the next call of the tool that listed them (getSessionElements, findElements or getPageSnapshot); list them again.`;
    case "stale-element":
      return STALE_ELEMENT;
    case "no-screenshot":
      return `Take a screenshot with getSessionScreenshot first; ${d.what} are in its pixels.`;
    case "not-cleared":
      return `Could not clear the field; it still contains ${fenceUntrusted(d.left, d.kind === "native" ? "app" : "page")}.`;
    case "no-device-name":
      return "Set `deviceName` (from getDevices) for a mobile session.";
    case "bad-app":
      return "`app` must be a tb:// id from getStorageFiles or uploadRemoteFile, or an https URL.";
    default:
      return err.message;
  }
}

export function testUrl(hubSessionId: string) {
  return `https://testingbot.com/members/tests/${encodeURIComponent(hubSessionId)}`;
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

export function addSessionTools(
  registry: SessionRegistry,
  principal: Principal | null,
  // The caller's TestingBot API client, for features that need it.
  api?: any
): Record<string, ToolDef> {
  const tools: Record<string, ToolDef> = {};
  const need = (): Principal => {
    if (!principal) throw new Error("Sign in to TestingBot to use sessions.");
    return principal;
  };

  async function ready(handle: string): Promise<{ e: Entry; hub: HubClient; id: string }> {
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
    for (const f of sessionFeatures()) await f.beforeUse?.(e, toolInUse());
    e.lastUsed = registry.opts.now();
    return { e, hub: registry.client(p.auth), id: e.hubSessionId };
  }

  const deviceOf = (e: Entry, hub: HubClient, id: string) =>
    new Device(hub, id, e, { screenshotMaxSide: registry.opts.screenshotMaxSide });

  async function readyDevice(handle: string) {
    const { e, hub, id } = await ready(handle);
    return { e, hub, id, device: deviceOf(e, hub, id) };
  }

  async function screenshotContent(e: Entry, hub: HubClient, id: string, caption: string) {
    const shot = await deviceOf(e, hub, id).screenshot();
    return {
      content: [
        { type: "image", data: shot.data, mimeType: shot.mimeType },
        {
          type: "text",
          text: `${caption} Screenshot ${shot.width}x${shot.height} px; tap and swipe x/y are in these pixels.`.trim(),
        },
      ],
    };
  }

  // Actions answer with what the screen shows now, so the model needs no extra
  // screenshot call (and no extra confirmation in clients that ask per call).
  async function afterAction(e: Entry, hub: HubClient, id: string, message: string, args: any) {
    if (args.screenshot !== false) await new Promise((r) => setTimeout(r, ACTION_SETTLE_MS));
    message = await noteNewTabs(e, hub, id, message);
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
  // routes a session through a tunnel only by its identifier.
  async function resolveTunnel(value: string): Promise<{ identifier: string } | { error: string }> {
    const restart = `Ask the user to restart the tunnel with a name, e.g. --tunnel-identifier my-tunnel (${TUNNEL_DOCS_URL}), and pass that name as tunnel.`;
    if (/^\d+$/.test(value) && api?.getTunnelList) {
      let tunnels: { id?: unknown; identifier?: unknown }[] = [];
      try {
        const list = await api.getTunnelList();
        tunnels = Array.isArray(list) ? list : [];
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

  // How many sessions of this sort the plan (or minute pack) runs at once, or
  // null when the account cannot be read: a failed lookup never blocks a start.
  async function planLimit(physical: boolean): Promise<number | null> {
    if (!api?.getUserInfo) return null;
    let timer: NodeJS.Timeout | undefined;
    try {
      const info: any = await Promise.race([
        api.getUserInfo(),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error("timed out")), PLAN_LOOKUP_MS);
        }),
      ]);
      const n = Number(physical ? info?.max_concurrent_mobile : info?.max_concurrent);
      return Number.isInteger(n) && n > 0 ? n : null;
    } catch (err) {
      logger.warn(`startSession: reading the plan's session limit failed: ${hubMessage(err)}`);
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  tools.startSession = {
    name: "startSession",
    description:
      // Kept short: features append a sentence each (below), and clients cut
      // long descriptions.
      "Start a TestingBot session to drive step by step: a desktop browser, or a mobile browser or app on a real or emulated Android/iOS device. " +
      "Real devices take 1-3 min: while 'starting', call getSessionStatus. " +
      "Then use getSessionScreenshot after every action, getSessionElements or findElements to target elements, tap, typeText, swipe, pressButton, openUrl. " +
      `Uses the account's minutes until stopSession ends it, or after ${IDLE_MIN} idle minutes or maxMinutes.`,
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
    handler: async (args: any, extra?: ToolCallExtra) => {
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
        return fail(toolMessage(err));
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
        data: {
          maxMinutes: sessionMaxMinutes(args.maxMinutes),
          real: built.platform !== "desktop" && args.realDevice !== false,
        },
      };
      const physical = isPhysical(e);
      const fromPlan = await planLimit(physical);
      const limit = fromPlan ?? registry.opts.maxSessionsPerUser;
      const full = await registry.withOwnerLock(p.sub, async () => {
        const open = await registry.activeFor(p.sub);
        // Without a plan limit every open session counts, whatever its sort.
        const counted = fromPlan ? open.filter((o) => isPhysical(o) === physical) : open;
        if (counted.length >= limit) return true;
        await registry.add(e);
        return false;
      });
      if (full) {
        return fail(
          fromPlan
            ? `The user's plan runs ${limit} ${physical ? "real device" : "browser or emulator"} session${limit === 1 ? "" : "s"} at a time, and ${limit === 1 ? "one is" : "that many are"} already open through this connector. Stop one with stopSession first.`
            : `You already have ${limit} sessions open through this connector. Stop one with stopSession first.`
        );
      }
      const hub = registry.client(p.auth);
      e.pending = (async () => {
        try {
          const device = await Device.start(hub, built, {
            timeoutMs: registry.opts.sessionStartTimeoutMs,
            state: e,
          });
          e.hubSessionId = device.sessionId;
          if (args.url && e.kind !== "native") {
            await hub.request(
              "POST",
              hub.s(device.sessionId, "/url"),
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
            // The hub queues a request while every matching device is taken, and
            // also while the account already runs all the sessions its plan
            // allows. It does not say which, and sessions started elsewhere
            // (a CI job, the dashboard) are not visible here.
            if (err instanceof HubError && err.status === 504) {
              const slots = fromPlan
                ? `the plan allows ${fromPlan} ${physical ? "real device" : "browser or emulator"} session${fromPlan === 1 ? "" : "s"} at a time`
                : "the plan limits how many sessions run at a time";
              e.error +=
                ` The request was still waiting in the queue, for one of two reasons. Either the account's sessions were all in use: ${slots}, counting those started elsewhere, such as a CI job or the dashboard. ` +
                "Or every matching device was in use or being reset after an earlier session (real devices need about 10 minutes): try another model or OS version (getDevices lists them), or an emulator/simulator.";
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
              real: physical,
              readyMs: e.state === "ready" ? e.lastUsed - e.startedAt : null,
              ok: e.state === "ready" && !e.error,
            });
          } catch {
            /* statistics never break a session */
          }
          // If stopSession ran on another process while hub.newSession() was
          // in flight, delete the newly created hub session instead of
          // overwriting the store back to "ready".
          if (registry.shared && e.state === "ready" && e.hubSessionId) {
            const latest = await registry.opts.store?.load(e.owner, e.handle).catch(() => null);
            if (latest?.state === "stopped") {
              await hub
                .request("DELETE", `/session/${encodeURIComponent(e.hubSessionId)}`)
                .catch(() => null);
              e.state = "stopped";
            }
          }
          await registry.save(e).catch((err) => {
            logger.warn(`session store: saving a started session failed: ${err?.message ?? err}`);
          });
        }
      })();
      await waitForStart(
        e.pending,
        registry.opts.startWaitMs,
        registry.opts.startProgressMs,
        extra
      );
      const res = await statusResult(e, p.auth);
      if (e.state === "ready") {
        await registry.save(e).catch((err) => {
          logger.warn(
            `session store: saving initial screenshot scale failed: ${err?.message ?? err}`
          );
        });
      }
      return res;
    },
  };

  async function featureFields(e: Entry, state: "ready" | "stopped") {
    const out: Record<string, unknown> = {};
    for (const f of sessionFeatures()) {
      try {
        Object.assign(out, await f.statusFields?.(e, state, context));
      } catch {
        /* a feature's extra fields never break the status */
      }
    }
    return out;
  }

  // The recording's link: a feature's (e.g. by the dashboard's test id), else
  // the test page by hub session id once the session is over.
  // Sets the test's pass/fail on TestingBot, so sessions driven by an AI
  // client don't all show as "Unknown". Returns the clause for stopSession's
  // reply; a failure to set it never fails stopSession.
  async function recordOutcome(e: Entry, passed: unknown, reason: unknown): Promise<string> {
    if (typeof passed !== "boolean") return "";
    const verdict = passed ? "passed" : "failed";
    if (!e.hubSessionId || !api?.updateTest)
      return ` (could not mark it ${verdict}: no test to update)`;
    const data: Record<string, string> = { "test[success]": passed ? "1" : "0" };
    if (typeof reason === "string" && reason.trim())
      data["test[status_message]"] = reason.trim().slice(0, 255);
    try {
      await api.updateTest(data, e.hubSessionId);
      return ` and marked ${verdict}`;
    } catch (err) {
      return ` (could not mark it ${verdict}: ${err instanceof Error ? err.message : String(err)})`;
    }
  }

  async function recordingUrl(e: Entry, fallback: boolean): Promise<string | undefined> {
    for (const f of sessionFeatures()) {
      const url = await f.recordingUrl?.(e, context).catch(() => undefined);
      if (url) return url;
    }
    return fallback && e.hubSessionId ? testUrl(e.hubSessionId) : undefined;
  }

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
      return text(
        JSON.stringify({
          sessionId: e.handle,
          status: "stopped",
          ...(await featureFields(e, "stopped")),
        })
      );
    }
    const hub = registry.client(auth);
    const info = {
      sessionId: e.handle,
      status: "ready",
      kind: e.kind,
      target: e.description,
      ...(await featureFields(e, "ready")),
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
    handler: async (args: any, extra?: ToolCallExtra) => {
      const p = need();
      let e = await registry.get(args.sessionId, p.sub, p.auth);
      if (!e) return fail("Unknown sessionId. Start a session with startSession.");
      if (e.state === "starting" && e.pending) {
        await waitForStart(e.pending, 25_000, registry.opts.startProgressMs, extra);
      } else if (e.state === "starting") {
        // Another server process is starting it: watch the store.
        const until = Date.now() + 25_000;
        const since = Date.now();
        let lastNote = since;
        while (e?.state === "starting" && !e.pending && Date.now() < until) {
          await new Promise((r) => setTimeout(r, 500));
          if (Date.now() - lastNote >= registry.opts.startProgressMs) {
            lastNote = Date.now();
            await extra?.progress(startProgress(since));
          }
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
      "List the visible elements on screen (web page links, buttons, inputs; native app buttons, text, fields) with an elementId each, for tap and typeText, plus state (disabled, checked, field values; passwords hidden). Set query to list only elements whose text contains it. In apps, elements inside another are indented under it, and a named element keeps its id in later lists while it is on screen; on web pages ids last until the next call. An id that is no longer on screen is refused rather than tapping the wrong thing, and in apps the error lists the current elements. On web pages getPageSnapshot gives a fuller outline.",
    schema: {
      sessionId: handleArg,
      query: z
        .string()
        .optional()
        .describe("Only list elements whose text, tag or type contains this (case-insensitive)."),
    },
    handler: async (args: any) => {
      const { e, device } = await readyDevice(args.sessionId);
      const list = await device.elements();
      const lines = [
        ...(list.page ? [`Page: ${list.page.title} ${list.page.url}`] : []),
        ...formatElements(list),
      ];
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
      const { e, device } = await readyDevice(args.sessionId);
      const { total, elements } = await device.find(String(args.using), String(args.value));
      const lines = elements.map((el) => `${el.id}: ${el.label || "(no text)"}`);
      return text(
        lines.length
          ? `${total} found.\n${fenceUntrusted(lines.join("\n"), e.kind === "native" ? "app" : "page")}`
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
      const { e, hub, id, device } = await readyDevice(args.sessionId);
      const t = await device.tap(args);
      const shownLabel = args.elementId
        ? fenceUntrusted(t.label, e.kind === "native" ? "app" : "page")
        : t.label;
      return afterAction(e, hub, id, `Tapped ${shownLabel}.`, args);
    },
  };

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
      const { e, hub, id, device } = await readyDevice(args.sessionId);
      await device.type({ ...args, text: String(args.text) });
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
      const { e, hub, id, device } = await readyDevice(args.sessionId);
      const how = await device.swipe(args);
      const done =
        how === "scrolled"
          ? `Scrolled (finger ${args.direction}).`
          : `Swiped ${args.direction ?? "as given"}.`;
      return afterAction(e, hub, id, done, args);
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
      const { e, hub, id, device } = await readyDevice(args.sessionId);
      await device.press(args.button);
      return afterAction(e, hub, id, `Pressed ${args.button}.`, args);
    },
  };

  tools.openUrl = {
    name: "openUrl",
    description: "Open a URL in the session's browser, or a deep link in a native app session.",
    schema: { sessionId: handleArg, url: z.string(), screenshot: screenshotArg },
    handler: async (args: any) => {
      const { e, hub, id, device } = await readyDevice(args.sessionId);
      const url = String(args.url);
      await device.openUrl(url);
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
      const { e, device } = await readyDevice(args.sessionId);
      if (e.kind === "native") return fail("executeScript only works in browser sessions.");
      if (/^\s*mobile\s*:/i.test(String(args.script)))
        return fail("Appium mobile: commands are not available here.");
      let result: unknown;
      try {
        result = await device.execute(
          String(args.script),
          Array.isArray(args.args) ? args.args : []
        );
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
      "End a session started with startSession. Returns the link to its test page with the video and logs. " +
      "If the session checked something (a sign-in works, a page shows the right text, an app computes the right answer), pass `passed` with the outcome and a one-line `reason`: the test then shows as passed or failed on TestingBot instead of Unknown. Leave `passed` out only when the session just explored.",
    schema: {
      sessionId: handleArg,
      passed: z
        .boolean()
        .optional()
        .describe(
          "The outcome of what you checked: true if it worked as expected, false if not. Shown as passed or failed on the test page."
        ),
      reason: z
        .string()
        .max(255)
        .optional()
        .describe(
          "One line on why it passed or failed, shown on the test page. Only with `passed`."
        ),
    },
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
      await registry.save(e);
      const outcome = await recordOutcome(e, args.passed, args.reason);
      const recording = await recordingUrl(e, true);
      return text(
        [`Session stopped${outcome}.`, recording ? `Video and logs: ${recording}` : ""]
          .filter(Boolean)
          .join(" ")
      );
    },
  };

  // Tools of the features in session-extensions.ts.
  const targetArgs: Record<string, z.ZodTypeAny> = {
    elementId: z.string().optional().describe("Element id from getSessionElements/findElements."),
    using: locatorArgs.using.describe("Locator strategy, as for tap."),
    value: z.string().optional().describe("Locator value for `using`."),
    x: z.number().optional().describe("x in the last screenshot's pixels."),
    y: z.number().optional().describe("y in the last screenshot's pixels."),
  };
  const context: SessionContext = {
    ready,
    resolveTarget: (e, hub, id, args, preferInput) =>
      deviceOf(e, hub, id).resolveTarget(args, preferInput),
    afterAction,
    pointer,
    sessionIdArg: handleArg,
    screenshotArg,
    targetArgs,
    principal,
    api,
    now: () => registry.opts.now(),
    sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)),
  };
  for (const f of sessionFeatures()) {
    if (f.hint) tools.startSession.description += ` ${f.hint}`;
    for (const [name, t] of Object.entries(f.tools?.(context) ?? {})) {
      if (tools[name]) throw new Error(`Session feature ${f.name}: tool ${name} exists already`);
      tools[name] = t;
    }
  }

  // The elements on a native screen, for an answer to a stale id. Never throws:
  // it only adds to an error that is reported either way.
  async function screenNow(handle: unknown): Promise<string | undefined> {
    const e = principal && registry.local(String(handle ?? ""), principal.sub);
    if (!e || e.kind !== "native" || !e.hubSessionId) return undefined;
    try {
      const device = deviceOf(e, registry.client(principal.auth), e.hubSessionId);
      const lines = formatElements(await device.elements());
      if (!lines.length) return undefined;
      return `Nothing was done. On screen now, with ids you can use:\n${fenceUntrusted(lines.join("\n"), "app")}`;
    } catch {
      return undefined;
    }
  }

  // Turn hub errors into tool errors the model can act on.
  for (const t of Object.values(tools)) {
    const inner = t.handler;
    t.handler = (args: any, extra?: ToolCallExtra) =>
      runInTool(t.name, async () => {
        const call: { ended?: Entry } = {};
        const out: any = await handle(args, call, extra);
        // A session that ended on the hub: where its recording is.
        const recording = call.ended && (await recordingUrl(call.ended, false).catch(() => ""));
        if (recording && out?.content?.[0]?.type === "text")
          out.content[0].text += ` Its recording: ${recording}`;
        return out;
      });
    const handle = async (args: any, call: { ended?: Entry }, extra?: ToolCallExtra) => {
      // Element ids, screenshot scale and last use go back to the store.
      const persist = async () => {
        if (!registry.shared || !principal || !args?.sessionId || t.name === "startSession") return;
        await registry.save(registry.local(args.sessionId, principal.sub)).catch(() => null);
      };
      try {
        const out = await inner(args, extra);
        await persist();
        return out;
      } catch (err) {
        if (
          err instanceof DeviceError &&
          (err.code === "stale-element" || err.code === "unknown-element")
        ) {
          const now = await screenNow(args?.sessionId);
          await persist();
          return fail(now ? `${toolMessage(err)}\n${now}` : toolMessage(err));
        }
        if (!isEndedSession(err)) await persist();
        if (
          err instanceof HubError &&
          (err.error === "stale element reference" || /stale element/i.test(err.message))
        ) {
          return fail(STALE_ELEMENT);
        }
        // An open alert blocks every command: say what it says and how to answer.
        if (isAlertOpen(err) && principal && t.name !== "handleDialog") {
          const e = registry.local(args?.sessionId, principal.sub);
          if (e?.hubSessionId)
            return fail(await dialogNotice(registry.client(principal.auth), e.hubSessionId));
        }
        if (isEndedSession(err) && principal) {
          const e = await registry.get(args?.sessionId, principal.sub).catch(() => undefined);
          if (e) {
            e.state = "stopped";
            await registry.save(e).catch(() => null);
            call.ended = e;
          }
          return fail(
            `This session has ended: TestingBot closes a session after ${IDLE_MIN} idle minutes or when it reaches its maxMinutes (default ${DEFAULT_MAX_MINUTES}), or when it is stopped from the dashboard. Start a new one with startSession.`
          );
        }
        return fail(toolMessage(err));
      }
    };
  }
  return tools;
}
