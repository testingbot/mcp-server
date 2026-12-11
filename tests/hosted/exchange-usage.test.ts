import { describe, expect, it, vi } from "vitest";
import { TokenExchanger, TokenExchangeError } from "../../src/hosted/token-exchange.js";
import { UsageReporter, sessionHash } from "../../src/hosted/usage-reporter.js";

const json = (status: number, body: unknown) =>
  ({ ok: status >= 200 && status < 300, status, json: async () => body }) as Response;

describe("TokenExchanger", () => {
  it("sends the RFC 8693 request with the secret and Host, and caches the result", async () => {
    const fetchImpl = vi.fn(async (_url: any, init: any) => {
      const b = new URLSearchParams(init.body);
      expect(b.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:token-exchange");
      expect(b.get("subject_token")).toBe("tbo_at_client");
      expect(b.get("audience")).toBe("https://api.testingbot.com");
      expect(init.headers["X-TB-Introspect-Secret"]).toBe("s3");
      expect(init.headers.Host).toBe("testingbot.com");
      return json(200, { access_token: "tbo_at_api", expires_in: 300 });
    });
    let now = 1_000_000;
    const x = new TokenExchanger({
      url: "http://x/oauth/token",
      secret: "s3",
      hostHeader: "testingbot.com",
      fetchImpl: fetchImpl as any,
      now: () => now,
    });
    const [a, b] = await Promise.all([x.exchange("tbo_at_client"), x.exchange("tbo_at_client")]);
    expect([a, b]).toEqual(["tbo_at_api", "tbo_at_api"]);
    expect(fetchImpl).toHaveBeenCalledTimes(1); // concurrent callers share one request
    now += 260_000;
    await x.exchange("tbo_at_client");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    now += 15_000; // within 30 s of expiry: exchange again
    await x.exchange("tbo_at_client");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("maps invalid_grant to 401 and other failures to 502, caching nothing", async () => {
    const bad = new TokenExchanger({
      url: "u",
      secret: "s",
      fetchImpl: (async () => json(400, { error: "invalid_grant" })) as any,
    });
    await expect(bad.exchange("t")).rejects.toMatchObject({ status: 401, error: "invalid_grant" });
    const down = new TokenExchanger({
      url: "u",
      secret: "s",
      fetchImpl: (async () => {
        throw new Error("ECONNREFUSED");
      }) as any,
    });
    await expect(down.exchange("t")).rejects.toBeInstanceOf(TokenExchangeError);
    await expect(down.exchange("t")).rejects.toMatchObject({ status: 502 });
    const weird = new TokenExchanger({
      url: "u",
      secret: "s",
      fetchImpl: (async () => json(200, { nope: 1 })) as any,
    });
    await expect(weird.exchange("t")).rejects.toMatchObject({ status: 502 });
  });

  it("does not cache a token that expires within 10 s", async () => {
    const fetchImpl = vi.fn(async () => json(200, { access_token: "short", expires_in: 5 }));
    const x = new TokenExchanger({ url: "u", secret: "s", fetchImpl: fetchImpl as any });
    await x.exchange("t");
    await x.exchange("t");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});

describe("UsageReporter", () => {
  it("batches, drops bad user ids, truncates, and gives up on a failed batch", async () => {
    const sent: any[] = [];
    let fail = false;
    const r = new UsageReporter({
      url: "u",
      secret: "s",
      batch: 2,
      flushMs: 60_000,
      fetchImpl: (async (_u: any, init: any) => {
        if (fail) return json(503, {});
        sent.push(JSON.parse(init.body).events);
        return json(202, {});
      }) as any,
    });
    r.record({ user_id: 0, client: "c", tool: "t", ok: true, ms: 1 });
    r.record({ user_id: Number("x"), client: "c", tool: "t", ok: true, ms: 1 });
    r.record({ user_id: 5, client: "c".repeat(200), tool: "tap", ok: true, ms: 1.6 });
    r.record({ user_id: 5, client: "c", tool: "tap", ok: false, ms: 2 });
    r.record({ user_id: 5, client: "c", tool: "tap", ok: true, ms: 3 });
    await r.flush();
    expect(sent.map((b) => b.length)).toEqual([2, 1]);
    expect(sent[0][0].client).toHaveLength(80);
    expect(sent[0][0].ms).toBe(2);
    fail = true;
    r.record({ user_id: 5, client: "c", tool: "tap", ok: true, ms: 3 });
    await r.flush();
    expect(r.dropped).toBe(1);
    await r.close();
  });

  it("caps its buffer", async () => {
    const r = new UsageReporter({
      url: "u",
      secret: "s",
      maxBuffered: 3,
      batch: 500,
      flushMs: 60_000,
      fetchImpl: (async () => json(202, {})) as any,
    });
    for (let i = 0; i < 5; i++) r.record({ user_id: 1, client: "c", tool: "t", ok: true, ms: i });
    expect(r.dropped).toBe(2);
    await r.close();
  });

  it("hashes session handles to 16 hex characters", () => {
    expect(sessionHash("abc")).toMatch(/^[0-9a-f]{16}$/);
    expect(sessionHash("abc")).not.toBe(sessionHash("abd"));
    expect(sessionHash(undefined)).toBeUndefined();
  });
});
