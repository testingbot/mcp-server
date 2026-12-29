import { describe, expect, it } from "vitest";
import { boolArg, intArg, numArg, toolInputSchema } from "../../src/lib/tool-schema.js";
import { usable } from "../../src/lib/utils.js";

describe("shared Zod argument helpers", () => {
  it("intArg accepts numbers and numeric strings, and rejects empty/whitespace/float strings", () => {
    const schema = intArg(1, 100);
    expect(schema.parse(10)).toBe(10);
    expect(schema.parse("42")).toBe(42);
    expect(schema.parse(" 7 ")).toBe(7);
    expect(schema.safeParse("").success).toBe(false);
    expect(schema.safeParse("   ").success).toBe(false);
    expect(schema.safeParse("3.5").success).toBe(false);
    expect(schema.safeParse(0).success).toBe(false);
    expect(schema.safeParse(101).success).toBe(false);

    const pos = intArg({ positive: true });
    expect(pos.parse("1")).toBe(1);
    expect(pos.safeParse("0").success).toBe(false);
    expect(pos.safeParse("").success).toBe(false);
  });

  it("numArg accepts floats and rejects empty/non-numeric strings", () => {
    const schema = numArg({ min: 0, max: 60 });
    expect(schema.parse(2.5)).toBe(2.5);
    expect(schema.parse("1.5")).toBe(1.5);
    expect(schema.safeParse("").success).toBe(false);
    expect(schema.safeParse("abc").success).toBe(false);
    expect(schema.safeParse(-1).success).toBe(false);
  });

  it("boolArg accepts booleans and true/false/1/0 case-insensitively, rejecting invalid strings", () => {
    const schema = boolArg();
    expect(schema.parse(true)).toBe(true);
    expect(schema.parse(false)).toBe(false);
    expect(schema.parse("true")).toBe(true);
    expect(schema.parse("TRUE")).toBe(true);
    expect(schema.parse("1")).toBe(true);
    expect(schema.parse("false")).toBe(false);
    expect(schema.parse("FALSE")).toBe(false);
    expect(schema.parse("0")).toBe(false);
    expect(schema.safeParse("yes").success).toBe(false);
    expect(schema.safeParse("typo").success).toBe(false);
    expect(schema.safeParse("").success).toBe(false);
  });

  it("produces valid JSON Schema via toolInputSchema", () => {
    const json = toolInputSchema({
      count: intArg(1, 50),
      wait: numArg({ min: 0, max: 10 }),
      flag: boolArg(),
    });
    expect(json.type).toBe("object");
    expect(Object.keys(json.properties ?? {})).toEqual(["count", "wait", "flag"]);
  });

  it("usable() strips whitespace and treats unsubstituted template placeholders as empty", () => {
    expect(usable("  abc  ")).toBe("abc");
    expect(usable("${user_config.toolsets}")).toBe("");
    expect(usable("  ${input:KEY}  ")).toBe("");
    expect(usable(undefined)).toBe("");
  });
});
