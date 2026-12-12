// Usage numbers for the hosted server (TB-1483): one small event per tool call
// and per resolved session start, batched to the web app's internal
// /oauth/mcp_usage endpoint. Never arguments, typed text, URLs or tokens:
// user id, OAuth client id, tool name, ok, duration, a hash of the session
// handle, and for starts the device kind.
import crypto from "node:crypto";
import logger from "../lib/logger.js";
import { introspectFetch } from "./introspection.js";

export interface UsageEvent {
  at: string;
  user_id: number;
  client: string;
  tool: string;
  ok: boolean;
  ms: number;
  session?: string;
  start?: {
    kind: "browser" | "mobile-browser" | "native";
    platform: "desktop" | "android" | "ios";
    real: boolean;
    ready_ms: number | null;
    ok: boolean;
  };
}

export interface UsageReporterOptions {
  url: string;
  secret: string;
  hostHeader?: string;
  flushMs?: number;
  batch?: number; // the endpoint takes at most 500
  maxBuffered?: number;
  fetchImpl?: typeof fetch;
}

export const sessionHash = (handle: unknown): string | undefined =>
  typeof handle === "string" && handle
    ? crypto.createHash("sha256").update(`tbmcp:${handle}`).digest("hex").slice(0, 16)
    : undefined;

// A resolved session start as a usage event (for SessionRegistry onStart).
export function startUsageEvent(ev: {
  owner: string;
  client: string;
  handle: string;
  kind: "desktop" | "mobile-browser" | "native";
  platform: "android" | "ios" | "desktop";
  real: boolean;
  readyMs: number | null;
  ok: boolean;
}): Omit<UsageEvent, "at"> {
  return {
    user_id: Number(ev.owner),
    client: ev.client || "unknown",
    tool: "session_start",
    ok: ev.ok,
    ms: ev.readyMs ?? 0,
    session: sessionHash(ev.handle),
    start: {
      kind: ev.kind === "desktop" ? "browser" : ev.kind,
      platform: ev.platform,
      real: ev.real,
      ready_ms: ev.readyMs,
      ok: ev.ok,
    },
  };
}

export class UsageReporter {
  private buf: UsageEvent[] = [];
  private timer: NodeJS.Timeout;
  private warned = false;
  private flushing: Promise<void> | null = null;
  dropped = 0;
  private readonly opts: Required<Omit<UsageReporterOptions, "hostHeader">> & {
    hostHeader?: string;
  };

  constructor(opts: UsageReporterOptions) {
    this.opts = {
      flushMs: 10_000,
      batch: 500,
      maxBuffered: 5000,
      fetchImpl: introspectFetch,
      ...opts,
    };
    this.timer = setInterval(() => void this.flush(), this.opts.flushMs);
    this.timer.unref();
  }

  record(e: Omit<UsageEvent, "at"> & { at?: string }) {
    const user = Number(e.user_id);
    if (!Number.isSafeInteger(user) || user <= 0) return;
    this.buf.push({
      ...e,
      at: e.at ?? new Date().toISOString(),
      user_id: user,
      client: String(e.client ?? "").slice(0, 80),
      tool: String(e.tool).slice(0, 60),
      ms: Math.max(0, Math.round(e.ms)),
    });
    if (this.buf.length > this.opts.maxBuffered) {
      const over = this.buf.length - this.opts.maxBuffered;
      this.buf.splice(0, over);
      this.dropped += over;
    }
    if (this.buf.length >= this.opts.batch) void this.flush();
  }

  // Sends what is buffered. A failed batch is dropped (with one warning)
  // rather than retried forever: these are statistics, not billing.
  async flush(): Promise<void> {
    if (this.flushing) return this.flushing;
    this.flushing = (async () => {
      while (this.buf.length) {
        const events = this.buf.splice(0, this.opts.batch);
        try {
          const res = await this.opts.fetchImpl(this.opts.url, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-TB-Introspect-Secret": this.opts.secret,
              ...(this.opts.hostHeader ? { Host: this.opts.hostHeader } : {}),
            },
            body: JSON.stringify({ events }),
            signal: AbortSignal.timeout(5000),
          });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          this.warned = false;
        } catch (err: any) {
          this.dropped += events.length;
          if (!this.warned) {
            this.warned = true;
            logger.warn(`usage: sending ${events.length} events failed: ${err?.message ?? err}`);
          }
          break;
        }
      }
    })().finally(() => {
      this.flushing = null;
    });
    return this.flushing;
  }

  async close() {
    clearInterval(this.timer);
    await this.flush();
  }
}
