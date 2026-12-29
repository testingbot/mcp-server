import { z } from "zod";

// One Zod -> JSON Schema conversion for the stdio and the hosted (HTTP) server,
// the same one @testingbot/automation-mcp uses.
export { toolInputSchema } from "@testingbot/automation-mcp";

export interface NumberArgOptions {
  min?: number;
  max?: number;
  positive?: boolean;
}

const parseNumericString = (s: string) => {
  const trimmed = s.trim();
  return trimmed === "" ? Number.NaN : Number(trimmed);
};

// Accepts a JSON number or numeric string (some MCP clients serialize numbers as
// strings), rejecting empty/whitespace strings instead of coercing them to 0.
export function numArg(opts?: NumberArgOptions) {
  let target = z.number();
  if (opts?.positive) target = target.positive();
  if (opts?.min !== undefined) target = target.min(opts.min);
  if (opts?.max !== undefined) target = target.max(opts.max);
  return z.union([z.number(), z.string().transform(parseNumericString)]).pipe(target);
}

export function intArg(minOrOpts?: number | NumberArgOptions, max?: number) {
  const opts: NumberArgOptions | undefined =
    typeof minOrOpts === "number" ? { min: minOrOpts, max } : minOrOpts;
  let target = z.number().int();
  if (opts?.positive) target = target.positive();
  if (opts?.min !== undefined) target = target.min(opts.min);
  if (opts?.max !== undefined) target = target.max(opts.max);
  return z.union([z.number(), z.string().transform(parseNumericString)]).pipe(target);
}

// Accepts a JSON boolean or "true"/"false"/"1"/"0" (case-insensitive),
// rejecting unrecognized strings instead of silently coercing them to false.
export function boolArg() {
  return z
    .union([
      z.boolean(),
      z.string().transform((s) => {
        const v = s.trim().toLowerCase();
        if (v === "true" || v === "1") return true;
        if (v === "false" || v === "0") return false;
        return s as unknown as boolean;
      }),
    ])
    .pipe(z.boolean());
}
