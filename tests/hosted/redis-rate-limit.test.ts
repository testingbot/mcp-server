import { describe, expect, it } from "vitest";
import request from "supertest";
import { RedisRateLimiter, type RedisEvalLike } from "../../src/hosted/rate-limit.js";
import { createHostedApp } from "../../src/hosted/http-app.js";

describe("RedisRateLimiter", () => {
  it("delegates atomic token bucket checks to Redis eval and respects 1/0 responses", async () => {
    const calls: unknown[][] = [];
    const redis: RedisEvalLike = {
      async eval(script, numkeys, ...args) {
        calls.push([script, numkeys, ...args]);
        return calls.length <= 2 ? 1 : 0;
      },
    };
    const rl = new RedisRateLimiter(redis, 10, 60_000, "test:rl:", () => 1_000_000);

    expect(await rl.take("user:1", 2)).toBe(true);
    expect(await rl.take("user:1", 2)).toBe(true);
    expect(await rl.take("user:1", 2)).toBe(false);
    expect(calls).toHaveLength(3);
    expect(calls[0][1]).toBe(1);
    expect(calls[0][2]).toBe("test:rl:user:1");
    expect(calls[0][3]).toBe(10);
    expect(calls[0][4]).toBe(60_000);
    expect(calls[0][5]).toBe(1_000_000);
    expect(calls[0][6]).toBe(2);
    expect(calls[0][7]).toBe(120_000);
  });

  it("falls back to the local in-memory bucket when Redis throws", async () => {
    const redis: RedisEvalLike = {
      async eval() {
        throw new Error("ECONNREFUSED");
      },
    };
    const rl = new RedisRateLimiter(redis, 2, 60_000, "test:rl:", () => 1_000_000);
    expect(await rl.take("ip:1", 1)).toBe(true);
    expect(await rl.take("ip:1", 1)).toBe(true);
    expect(await rl.take("ip:1", 1)).toBe(false);
  });

  it("works end-to-end with createHostedApp async rateLimiter and ipRateLimiter", async () => {
    let ipCount = 0;
    const app = createHostedApp({
      resourceUrl: "https://mcp.testingbot.com/mcp",
      issuer: "https://testingbot.com",
      apiBase: "https://api.testingbot.com",
      allowedHosts: ["mcp.testingbot.com"],
      introspector: { introspect: async () => ({ active: false }) } as any,
      ipRateLimiter: {
        take: async () => ++ipCount <= 1,
      },
    });
    const first = await request(app)
      .post("/mcp")
      .set("Host", "mcp.testingbot.com")
      .set("Accept", "application/json, text/event-stream")
      .send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(first.status).toBe(200);

    const second = await request(app)
      .post("/mcp")
      .set("Host", "mcp.testingbot.com")
      .set("Accept", "application/json, text/event-stream")
      .send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    expect(second.status).toBe(429);
  });
});
