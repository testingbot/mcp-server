// Where hosted session handles live. In memory by default; with
// MCP_SESSION_STORE=redis://… several server processes share them and a
// restart keeps them. Entries are keyed by user and handle, so another user's
// handle is simply not found. Credentials are never stored: every hub call
// uses the token of the request that makes it.
import { Redis } from "ioredis";
import { randomBytes } from "node:crypto";

export interface StoredEntry {
  handle: string;
  owner: string;
  kind: string;
  platform: string;
  state: string;
  hubSessionId?: string;
  error?: string;
  startedAt: number;
  lastUsed: number;
  elements: [string, unknown][];
  shotScale?: number;
  description: string;
  maxMinutes?: number;
  tabs?: number; // browser tabs/windows open at the last look
  testId?: string; // the dashboard's id for the test (not the hub session id)
  handoff?: { reason: string; since: number };
}

export interface SessionStore {
  save(e: StoredEntry, ttlMs: number): Promise<void>;
  load(owner: string, handle: string): Promise<StoredEntry | undefined>;
  listOwner(owner: string): Promise<StoredEntry[]>;
  // Serialises "count open sessions, then add one" per user across processes.
  withOwnerLock<T>(owner: string, fn: () => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

const PREFIX = "tbmcp:";
const LOCK_MS = 10_000;
const RELEASE = `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end`;

export class RedisSessionStore implements SessionStore {
  readonly redis: Redis;
  constructor(url: string) {
    this.redis = new Redis(url, { maxRetriesPerRequest: 2, enableOfflineQueue: true });
  }
  private key(owner: string, handle: string) {
    return `${PREFIX}s:${owner}:${handle}`;
  }
  private ownerKey(owner: string) {
    return `${PREFIX}u:${owner}`;
  }
  async save(e: StoredEntry, ttlMs: number) {
    const ms = Math.max(1000, Math.round(ttlMs));
    await this.redis
      .multi()
      .set(this.key(e.owner, e.handle), JSON.stringify(e), "PX", ms)
      .sadd(this.ownerKey(e.owner), e.handle)
      .pexpire(this.ownerKey(e.owner), ms)
      .exec();
  }
  async load(owner: string, handle: string) {
    if (!/^[\w-]{1,100}$/.test(handle)) return undefined;
    const raw = await this.redis.get(this.key(owner, handle));
    return raw ? (JSON.parse(raw) as StoredEntry) : undefined;
  }
  async listOwner(owner: string) {
    const handles = await this.redis.smembers(this.ownerKey(owner));
    if (handles.length === 0) return [];
    const raws = await this.redis.mget(handles.map((h) => this.key(owner, h)));
    const gone = handles.filter((_, i) => !raws[i]);
    if (gone.length) await this.redis.srem(this.ownerKey(owner), ...gone);
    return raws.filter((r): r is string => Boolean(r)).map((r) => JSON.parse(r) as StoredEntry);
  }
  async withOwnerLock<T>(owner: string, fn: () => Promise<T>): Promise<T> {
    const k = `${PREFIX}lock:${owner}`;
    const token = randomBytes(12).toString("hex");
    const deadline = Date.now() + LOCK_MS;
    while ((await this.redis.set(k, token, "PX", LOCK_MS, "NX")) !== "OK") {
      if (Date.now() > deadline) throw new Error("Another session is being started; try again.");
      await new Promise((r) => setTimeout(r, 50));
    }
    try {
      return await fn();
    } finally {
      await this.redis.eval(RELEASE, 1, k, token).catch(() => null);
    }
  }
  async close() {
    await this.redis.quit().catch(() => this.redis.disconnect());
  }
}
