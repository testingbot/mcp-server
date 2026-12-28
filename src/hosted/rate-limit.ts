// In-memory token bucket per grant (one hosted process on one host, so no
// shared store is needed). Default 120 tool calls per minute per grant.
export class RateLimiter {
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
