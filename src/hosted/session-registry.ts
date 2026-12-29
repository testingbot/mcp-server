import {
  HubAuth,
  HubClient,
  type DeviceState,
  type Platform,
  type SessionKind,
} from "../device/index.js";
import { RedisSessionStore, type SessionStore, type StoredEntry } from "./session-store.js";

export interface Principal {
  sub: string;
  auth: HubAuth;
  client?: string; // OAuth client id, for usage numbers
}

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

export function sessionMaxMinutes(requested: unknown): number {
  const n = Math.round(Number(requested));
  if (requested === undefined || requested === null || !Number.isFinite(n))
    return DEFAULT_MAX_MINUTES;
  return Math.min(MAX_MINUTES, Math.max(MIN_MINUTES, n));
}

// The session's maxMinutes, kept with its handle.
export const maxMinutesOf = (e: { data?: Record<string, any> }): number =>
  e.data?.maxMinutes ?? DEFAULT_MAX_MINUTES;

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
