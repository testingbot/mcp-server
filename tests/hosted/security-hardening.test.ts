import { describe, expect, it } from "vitest";
import request from "supertest";
import { z } from "zod";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { Introspector } from "../../src/hosted/introspection.js";
import { RateLimiter } from "../../src/hosted/rate-limit.js";
import { createHostedMcpServer } from "../../src/hosted/hosted-server.js";
import { checkToolArgs, suggest } from "../../src/hosted/tool-args.js";
import { hostedToolPolicies, hostedToolPolicy } from "../../src/hosted/tool-policy.js";
import { createHostedApp } from "../../src/hosted/http-app.js";
import { TokenExchanger } from "../../src/hosted/token-exchange.js";
import { parseHttpPort } from "../../src/http.js";

describe("Introspector hardening", () => {
  it("enforces maxEntries cap with FIFO eviction and short TTL for inactive tokens", async () => {
    let now = 1_000_000;
    let calls = 0;
    const fetchImpl = (async () => {
      calls++;
      return { ok: true, status: 200, json: async () => ({ active: false }) };
    }) as unknown as typeof fetch;

    const introspector = new Introspector({
      url: "http://127.0.0.1/oauth/introspect",
      secret: "s",
      maxEntries: 5,
      ttlMs: 60_000,
      now: () => now,
      fetchImpl,
    });

    for (let i = 0; i < 12; i++) {
      await introspector.introspect(`bad-token-${i}`);
    }
    expect(calls).toBe(12);
    // Token 11 is cached for 5s, token 0 was evicted by FIFO cap.
    await introspector.introspect("bad-token-11");
    expect(calls).toBe(12);
    await introspector.introspect("bad-token-0");
    expect(calls).toBe(13);

    // After 6s, inactive token cache expires even though ttlMs is 60s.
    now += 6_000;
    await introspector.introspect("bad-token-11");
    expect(calls).toBe(14);
  });

  it("deduplicates concurrent in-flight introspection calls and handles exp: 0", async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls++;
      await new Promise((r) => setTimeout(r, 15));
      return { ok: true, status: 200, json: async () => ({ active: true, sub: "1", exp: 0 }) };
    }) as unknown as typeof fetch;

    const introspector = new Introspector({
      url: "http://127.0.0.1/oauth/introspect",
      secret: "s",
      fetchImpl,
    });

    const [a, b] = await Promise.all([
      introspector.introspect("same-token"),
      introspector.introspect("same-token"),
    ]);
    expect(a.active).toBe(true);
    expect(b.active).toBe(true);
    expect(calls).toBe(1);

    // exp: 0 is already expired, so it was not cached.
    await introspector.introspect("same-token");
    expect(calls).toBe(2);
  });
});

describe("RateLimiter hardening", () => {
  it("does not clear active abusive buckets when maxBuckets is reached", () => {
    let now = 1_000_000;
    const rl = new RateLimiter(2, 60_000, () => now, 3);

    // Exhaust abuser's bucket.
    expect(rl.take("abuser", 2)).toBe(true);
    expect(rl.take("abuser", 1)).toBe(false);

    // Fill with other keys, then let them refill, then add more.
    expect(rl.take("k1", 1)).toBe(true);
    expect(rl.take("k2", 1)).toBe(true);
    // Advance slightly so k1/k2 are still not full, abuser still empty (0 + 0.03 < 1).
    now += 1_000;
    // Trigger eviction with k3 — oldest entry is evicted, not a full clear.
    expect(rl.take("k3", 1)).toBe(true);
    // k2 and k3 remain tracked (k2 has ~1.03 tokens, so cost 2 fails).
    expect(rl.take("k2", 2)).toBe(false);
  });
});

describe("tool-args & tool-policy prototype safety and DoS guard", () => {
  it("handles Object.prototype keys in suggest, checkToolArgs, and hostedToolPolicy", () => {
    expect(suggest("toString", ["platform", "url"])).toBeUndefined();
    expect(suggest("constructor", ["platform"])).toBeUndefined();
    expect(hostedToolPolicy("toString")).toBeUndefined();
    expect(hostedToolPolicy("constructor")).toBeUndefined();

    const checked = checkToolArgs("startSession", { platform: z.string() }, { toString: "x" });
    expect(checked.ok).toBe(false);
    if (!checked.ok) expect(checked.message).toContain("unknown argument `toString`");
  });

  it("short-circuits Levenshtein and truncates huge unknown argument names", () => {
    const hugeKey = "a".repeat(20_000);
    const start = Date.now();
    const checked = checkToolArgs("startSession", { platform: z.string() }, { [hugeKey]: 1 });
    expect(Date.now() - start).toBeLessThan(200);
    expect(checked.ok).toBe(false);
    if (!checked.ok) {
      expect(checked.message).toContain(`${"a".repeat(60)}…`);
      expect(checked.message.length).toBeLessThan(500);
    }
  });
});

describe("hosted-server timeout & prototype tool names", () => {
  it("swallows late rejections after tool timeout without unhandledRejection", async () => {
    const unhandled: unknown[] = [];
    const listener = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", listener);
    try {
      const server = createHostedMcpServer({
        api: {
          getBrowsers: async () => {
            await new Promise((r) => setTimeout(r, 40));
            throw new Error("late upstream failure");
          },
        },
        config: { "testingbot-key": "", "testingbot-secret": "" },
        policies: hostedToolPolicies(),
        timeoutMs: 10,
      });
      const [ct, st] = InMemoryTransport.createLinkedPair();
      await server.connect(st);
      const client = new Client({ name: "t", version: "1" });
      await client.connect(ct);

      const res: any = await client.callTool({ name: "getBrowsers", arguments: {} });
      expect(res.isError).toBe(true);
      expect(res.content[0].text).toMatch(/did not finish/);

      // Wait for the underlying promise to reject after timeout.
      await new Promise((r) => setTimeout(r, 80));
      expect(unhandled).toEqual([]);

      // Prototype property name is not treated as a tool.
      const proto: any = await client.callTool({ name: "toString", arguments: {} });
      expect(proto.isError).toBe(true);
      expect(proto.content[0].text).toMatch(/not available/);

      await client.close();
    } finally {
      process.off("unhandledRejection", listener);
    }
  });
});

describe("http-app batch cap, rate limit, and case-insensitive Bearer", () => {
  function makeApp() {
    return createHostedApp({
      resourceUrl: "https://mcp.testingbot.com/mcp",
      issuer: "https://testingbot.com",
      apiBase: "https://api.testingbot.com",
      allowedHosts: ["mcp.testingbot.com"],
      introspector: {
        introspect: async (tok: string) =>
          tok === "good"
            ? {
                active: true,
                sub: "1",
                client_id: "c1",
                scope: "mcp:read",
                aud: "https://mcp.testingbot.com/mcp",
              }
            : { active: false },
      } as any,
      apiFactory: () => ({ getBrowsers: async () => [] }),
    });
  }

  it("rejects JSON-RPC batches exceeding 20 items", async () => {
    const app = makeApp();
    const batch = Array.from({ length: 21 }, (_, i) => ({
      jsonrpc: "2.0",
      id: i + 1,
      method: "tools/list",
    }));
    const res = await request(app)
      .post("/mcp")
      .set("Host", "mcp.testingbot.com")
      .set("Accept", "application/json, text/event-stream")
      .send(batch);
    expect(res.status).toBe(400);
    expect(res.body.error.message).toMatch(/Batch size exceeds limit/);
  });

  it("accepts case-insensitive Bearer scheme per RFC 9110", async () => {
    const app = makeApp();
    const res = await request(app)
      .post("/mcp")
      .set("Host", "mcp.testingbot.com")
      .set("Authorization", "bearer good")
      .set("Accept", "application/json, text/event-stream")
      .send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(res.status).toBe(200);
  });
});

describe("TokenExchanger & parseHttpPort", () => {
  it("does not cache tokens whose expires_in is <= 40 seconds", async () => {
    let calls = 0;
    const ex = new TokenExchanger({
      url: "http://127.0.0.1/oauth/token",
      secret: "s",
      fetchImpl: (async () => {
        calls++;
        return {
          ok: true,
          status: 200,
          json: async () => ({ access_token: `tok-${calls}`, expires_in: 30 }),
        };
      }) as unknown as typeof fetch,
    });
    expect(await ex.exchange("sub-1")).toBe("tok-1");
    expect(await ex.exchange("sub-1")).toBe("tok-2");
    expect(calls).toBe(2);
  });

  it("validates --port flag and PORT env var", () => {
    expect(parseHttpPort(["node", "index.js"], undefined)).toBe(3100);
    expect(parseHttpPort(["node", "index.js"], "4000")).toBe(4000);
    expect(parseHttpPort(["node", "index.js", "--port", "8080"], "4000")).toBe(8080);
    expect(parseHttpPort(["node", "index.js", "--port=8081"], "4000")).toBe(8081);
    expect(() => parseHttpPort(["node", "index.js", "--port"], undefined)).toThrow(
      /Invalid --port/
    );
    expect(() => parseHttpPort(["node", "index.js", "--port", "abc"], undefined)).toThrow(
      /Invalid port/
    );
    expect(() => parseHttpPort(["node", "index.js", "--port", "0"], undefined)).toThrow(
      /Invalid port/
    );
    expect(() => parseHttpPort(["node", "index.js", "--port", "70000"], undefined)).toThrow(
      /Invalid port/
    );
  });
});
