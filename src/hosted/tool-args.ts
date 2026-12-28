// Argument checks for hosted tool calls. The hosted server dispatches tools
// itself (no McpServer.tool), so nothing enforced the schemas it publishes:
// a call with no arguments, or with `os` instead of `platform`, reached the
// handler and "worked" with defaults. Models then never learned the right
// names (seen with Gemini in tests/clients). Here every call is parsed
// against its Zod shape, unknown arguments are refused with a suggestion,
// and the error lists what the tool accepts, so one retry fixes it.
import { z } from "zod";
import { parseToolArgs } from "@testingbot/automation-mcp";

// Names models reach for, and what we call them.
const ALIASES: Record<string, string[]> = {
  os: ["platform"],
  operatingSystem: ["platform"],
  browser: ["browserName"],
  device: ["deviceName"],
  version: ["platformVersion", "browserVersion"],
  session: ["sessionId"],
  session_id: ["sessionId"],
  id: ["sessionId", "elementId"],
  element: ["elementId"],
  value: ["text"],
};

const norm = (s: string) => s.toLowerCase().replace(/[_-]/g, "");

function distance(a: string, b: string) {
  if (Math.abs(a.length - b.length) > 2) return Infinity;
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++)
      d[i][j] = Math.min(
        d[i - 1][j] + 1,
        d[i][j - 1] + 1,
        d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)
      );
  return d[a.length][b.length];
}

export function suggest(unknown: string, known: string[]): string | undefined {
  const alias = Object.hasOwn(ALIASES, unknown)
    ? ALIASES[unknown].find((k) => known.includes(k))
    : undefined;
  if (alias) return alias;
  const n = norm(unknown);
  const exactish = known.find((k) => norm(k) === n || norm(k).includes(n) || n.includes(norm(k)));
  if (exactish) return exactish;
  const best = known.map((k) => [k, distance(n, norm(k))] as const).sort((x, y) => x[1] - y[1])[0];
  return best && best[1] <= 2 ? best[0] : undefined;
}

function describeShape(shape: Record<string, z.ZodType>) {
  return Object.entries(shape)
    .map(([k, s]) => {
      const optional = s.safeParse(undefined).success;
      const desc = (s.description ?? "").split(/(?<=\.)\s/)[0].slice(0, 110);
      return `- ${k}${optional ? "" : " (required)"}${desc ? `: ${desc}` : ""}`;
    })
    .join("\n");
}

export type ArgsCheck = { ok: true; data: any } | { ok: false; message: string };

export function checkToolArgs(
  tool: string,
  shape: Record<string, z.ZodType> | undefined,
  args: unknown
): ArgsCheck {
  if (!shape) return { ok: true, data: args ?? {} };
  const given =
    args && typeof args === "object" && !Array.isArray(args)
      ? (args as Record<string, unknown>)
      : {};
  const known = Object.keys(shape);
  const problems: string[] = [];
  for (const k of Object.keys(given)) {
    if (known.includes(k)) continue;
    const s = suggest(k, known);
    const shown = k.length > 60 ? `${k.slice(0, 60)}…` : k;
    problems.push(`unknown argument \`${shown}\`${s ? ` (did you mean \`${s}\`?)` : ""}`);
  }
  const parsed = parseToolArgs(shape, given);
  if (!parsed.success) problems.push(parsed.message);
  if (!problems.length) return { ok: true, data: (parsed as { data: unknown }).data };
  return {
    ok: false,
    message: `Invalid arguments for ${tool}: ${problems.join("; ")}.\n${tool} accepts:\n${describeShape(shape)}`,
  };
}
