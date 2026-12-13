import { describe, expect, it } from "vitest";
import { z } from "zod";
import { checkToolArgs, suggest } from "../../src/hosted/tool-args.js";

const shape = {
  platform: z
    .string()
    .describe("'Android' or 'iOS' for devices; for desktop an OS code such as 'WIN11'."),
  browserName: z.string().optional().describe("chrome, safari, firefox, edge."),
  realDevice: z.boolean().optional(),
};

describe("hosted tool argument checks", () => {
  // The calls Gemini made in tests/clients before this existed; each "worked".
  it("refuses a call without the required argument, and says what it is", () => {
    const r = checkToolArgs("startSession", shape, {});
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.message).toMatch(/platform/);
      expect(r.message).toMatch(/platform \(required\): 'Android' or 'iOS'/);
    }
  });

  it("refuses unknown arguments and suggests the right names", () => {
    const r = checkToolArgs("startSession", shape, { browser: "chrome", os: "WIN11" });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.message).toContain("unknown argument `browser` (did you mean `browserName`?)");
      expect(r.message).toContain("unknown argument `os` (did you mean `platform`?)");
    }
    const probe = checkToolArgs("startSession", shape, {
      platform: "WIN11",
      test_param_invalid: 123,
    });
    expect(probe.ok).toBe(false);
  });

  it("reports wrong types", () => {
    const r = checkToolArgs("startSession", shape, { platform: "Android", realDevice: "yes" });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toMatch(/realDevice/);
  });

  it("passes valid arguments through", () => {
    expect(
      checkToolArgs("startSession", shape, { platform: "WIN11", browserName: "chrome" })
    ).toEqual({
      ok: true,
      data: { platform: "WIN11", browserName: "chrome" },
    });
    expect(checkToolArgs("x", undefined, { anything: 1 }).ok).toBe(true);
  });

  it("suggests by alias, spelling and case", () => {
    expect(suggest("session_id", ["sessionId", "x"])).toBe("sessionId");
    expect(suggest("devicename", ["deviceName"])).toBe("deviceName");
    expect(suggest("platfrom", ["platform"])).toBe("platform");
    expect(suggest("zzz", ["platform"])).toBeUndefined();
  });
});
