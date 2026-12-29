import logger from "../lib/logger.js";

export interface RateLimiterLike {
  take(key: string, cost?: number): boolean | Promise<boolean>;
}

// In-memory token bucket per grant (single hosted process). Default 120 tool
// calls per minute per grant.
export class RateLimiter implements RateLimiterLike {
  private buckets = new Map<string, { tokens: number; at: number }>();

  constructor(
    private capacity = 120,
    private perMs = 60_000,
    private now: () => number = Date.now,
    private maxBuckets = 50_000
  ) {}

  // True when the call may proceed; consumes `cost` tokens.
  take(key: string, cost = 1): boolean {
    const t = this.now();
    const refillPerMs = this.capacity / this.perMs;
    const existing = this.buckets.get(key);
    const b = existing ?? { tokens: this.capacity, at: t };
    b.tokens = Math.min(this.capacity, b.tokens + (t - b.at) * refillPerMs);
    b.at = t;
    if (b.tokens < cost) {
      if (existing) this.buckets.set(key, b);
      return false;
    }
    b.tokens -= cost;
    if (!existing && this.buckets.size >= this.maxBuckets) {
      this.evict(t, refillPerMs);
    }
    this.buckets.set(key, b);
    return true;
  }

  private evict(now: number, refillPerMs: number) {
    for (const [k, v] of this.buckets) {
      if (v.tokens + (now - v.at) * refillPerMs >= this.capacity) this.buckets.delete(k);
    }
    while (this.buckets.size >= this.maxBuckets) {
      const oldest = this.buckets.keys().next().value;
      if (oldest === undefined) break;
      this.buckets.delete(oldest);
    }
  }
}

export interface RedisEvalLike {
  eval(script: string, numkeys: number, ...args: (string | number)[]): Promise<unknown>;
}

// Atomic token bucket in Redis: KEYS[1]=bucket key, ARGV[1]=capacity,
// ARGV[2]=perMs, ARGV[3]=nowMs, ARGV[4]=cost, ARGV[5]=ttlMs. Returns 1 or 0.
const TOKEN_BUCKET_LUA = `
local cap = tonumber(ARGV[1])
local per_ms = tonumber(ARGV[2])
local now_ms = tonumber(ARGV[3])
local cost = tonumber(ARGV[4])
local ttl_ms = tonumber(ARGV[5])
local vals = redis.call("HMGET", KEYS[1], "t", "a")
local tokens = tonumber(vals[1])
local at = tonumber(vals[2])
if not tokens or not at then
  tokens = cap
  at = now_ms
else
  local elapsed = now_ms - at
  if elapsed > 0 then
    tokens = math.min(cap, tokens + (elapsed * cap / per_ms))
  end
  at = now_ms
end
if tokens < cost then
  if vals[1] then
    redis.call("HSET", KEYS[1], "t", tostring(tokens), "a", tostring(at))
    redis.call("PEXPIRE", KEYS[1], ttl_ms)
  end
  return 0
end
tokens = tokens - cost
redis.call("HSET", KEYS[1], "t", tostring(tokens), "a", tostring(at))
redis.call("PEXPIRE", KEYS[1], ttl_ms)
return 1
`;

// Multi-process token bucket backed by Redis, sharing limits across workers.
// Falls back to a local in-memory bucket on transient Redis errors so a brief
// Redis blip does not hard-block all MCP traffic.
export class RedisRateLimiter implements RateLimiterLike {
  private fallback: RateLimiter;

  constructor(
    private redis: RedisEvalLike,
    private capacity = 120,
    private perMs = 60_000,
    private prefix = "tbmcp:rl:",
    private now: () => number = Date.now
  ) {
    this.fallback = new RateLimiter(capacity, perMs, now);
  }

  async take(key: string, cost = 1): Promise<boolean> {
    const ttlMs = Math.max(1000, Math.round(this.perMs * 2));
    try {
      const allowed = await this.redis.eval(
        TOKEN_BUCKET_LUA,
        1,
        `${this.prefix}${key}`,
        this.capacity,
        this.perMs,
        this.now(),
        cost,
        ttlMs
      );
      return Number(allowed) === 1;
    } catch (err) {
      logger.warn(
        { err: err instanceof Error ? err.message : String(err) },
        "Redis rate limiter failed; falling back to local bucket"
      );
      return this.fallback.take(key, cost);
    }
  }
}
