import { beforeEach, describe, expect, it } from "vitest";
import {
  buildHostedTools,
  clearHostedToolListCache,
  listHostedTools,
} from "../../src/hosted/hosted-server.js";
import { hostedToolPolicies } from "../../src/hosted/tool-policy.js";
import { cachedCatalogCall, clearPublicCatalogCache } from "../../src/hosted/bearer-api.js";

describe("hosted tools/list schema caching", () => {
  beforeEach(() => {
    clearHostedToolListCache();
  });

  it("reuses the compiled tool list for identical policy sets and separates different policy sets", () => {
    const cfg = { "testingbot-key": "", "testingbot-secret": "" };
    const basePolicies = hostedToolPolicies({});
    const toolsA = buildHostedTools({}, cfg, basePolicies);
    const toolsB = buildHostedTools({}, cfg, basePolicies);

    const listA = listHostedTools(toolsA, basePolicies);
    const listB = listHostedTools(toolsB, basePolicies);
    expect(listA).toBe(listB); // exact same cached array reference

    const extPolicies = hostedToolPolicies({ MCP_HOSTED_EXECUTE_SCRIPT: "1" });
    const toolsC = buildHostedTools({}, cfg, extPolicies);
    const listC = listHostedTools(toolsC, extPolicies);
    expect(listC).not.toBe(listA);
    expect(listC.length).toBe(listA.length + 2); // executeScript, runDesktopScript
  });
});

describe("public catalog TTL cache", () => {
  beforeEach(() => {
    clearPublicCatalogCache();
  });

  it("caches results for TTL, deduplicates concurrent calls, and expires after TTL", async () => {
    let now = 1_000_000;
    let calls = 0;
    const fetcher = async () => {
      calls++;
      await new Promise((r) => setTimeout(r, 10));
      return [{ name: `chrome-${calls}` }];
    };

    const [a, b] = await Promise.all([
      cachedCatalogCall("browsers:test", fetcher, 60_000, () => now),
      cachedCatalogCall("browsers:test", fetcher, 60_000, () => now),
    ]);
    expect(a).toEqual([{ name: "chrome-1" }]);
    expect(b).toEqual([{ name: "chrome-1" }]);
    expect(calls).toBe(1);

    // Still cached within TTL.
    now += 30_000;
    expect(await cachedCatalogCall("browsers:test", fetcher, 60_000, () => now)).toEqual([
      { name: "chrome-1" },
    ]);
    expect(calls).toBe(1);

    // Refreshes after TTL expires.
    now += 31_000;
    expect(await cachedCatalogCall("browsers:test", fetcher, 60_000, () => now)).toEqual([
      { name: "chrome-2" },
    ]);
    expect(calls).toBe(2);
  });

  it("does not cache rejected fetches", async () => {
    let calls = 0;
    const fetcher = async () => {
      calls++;
      if (calls === 1) throw new Error("transient error");
      return ["ok"];
    };
    await expect(cachedCatalogCall("devices:test", fetcher, 60_000)).rejects.toThrow("transient");
    expect(await cachedCatalogCall("devices:test", fetcher, 60_000)).toEqual(["ok"]);
    expect(calls).toBe(2);
  });
});
