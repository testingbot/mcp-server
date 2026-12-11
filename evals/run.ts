// Tool-choice evals for the hosted server (TB-1480): Claude drives the real
// hosted server over MCP against the e2e harness, and each scenario scores
// what happened (harness state, calls made, final answer).
//
//   ant auth login   # or set ANTHROPIC_API_KEY
//   npm run eval                    # all scenarios
//   EVAL_ONLY=web-login,android-calc EVAL_REPEAT=3 npm run eval
//
// Costs real tokens. Never part of CI.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Anthropic from "@anthropic-ai/sdk";
import { findChromedriver, startHarness, type Harness } from "../tests/harness/harness.js";
import { SCENARIOS, type Call, type Scenario } from "./scenarios.js";

const MODEL = process.env.EVAL_MODEL ?? "claude-opus-5-5";
const EFFORT = (process.env.EVAL_EFFORT ?? "medium") as "low" | "medium" | "high";
const MAX_TURNS = 30;
const REPEAT = Number(process.env.EVAL_REPEAT ?? 1);
const ONLY = (process.env.EVAL_ONLY ?? "").split(",").filter(Boolean);
const here = path.dirname(fileURLToPath(import.meta.url));

const client = new Anthropic();

type McpContent = { type: string; text?: string; data?: string; mimeType?: string };
function toResultContent(content: McpContent[]): Anthropic.ToolResultBlockParam["content"] {
  return content.map((c) =>
    c.type === "image" && c.data
      ? ({
          type: "image",
          source: {
            type: "base64",
            media_type: (c.mimeType ?? "image/jpeg") as "image/jpeg",
            data: c.data,
          },
        } as const)
      : ({ type: "text", text: String(c.text ?? JSON.stringify(c)) } as const)
  );
}

async function runScenario(h: Harness, s: Scenario) {
  h.hub.faults.failStart = undefined;
  s.setup?.(h);
  const { client: mcp } = await h.connect(h.token("9001"));
  const listed = await mcp.listTools();
  const tools: Anthropic.Tool[] = listed.tools.map((t) => ({
    name: t.name,
    description: t.description ?? "",
    input_schema: t.inputSchema as Anthropic.Tool.InputSchema,
  }));
  const system = [
    "You are an assistant connected to the TestingBot MCP server. Use its tools to do what the user asks, then answer briefly.",
    mcp.getInstructions() ?? "",
  ].join("\n\n");

  const calls: Call[] = [];
  const hubCreatedBefore = h.hub.created.length;
  const messages: Anthropic.MessageParam[] = [{ role: "user", content: s.prompt(h) }];
  let answer = "";
  const usage = { input: 0, output: 0 };
  let stop = "";
  for (let turn = 0; turn < MAX_TURNS; turn++) {
    const res = await client.messages.create({
      model: MODEL,
      max_tokens: 16000,
      system,
      tools,
      output_config: { effort: EFFORT },
      cache_control: { type: "ephemeral" },
      messages,
    });
    usage.input += res.usage.input_tokens + (res.usage.cache_read_input_tokens ?? 0);
    usage.output += res.usage.output_tokens;
    stop = String(res.stop_reason);
    messages.push({ role: "assistant", content: res.content });
    if (res.stop_reason === "refusal") break;
    if (res.stop_reason === "pause_turn") continue;
    const uses = res.content.filter((b): b is Anthropic.ToolUseBlock => b.type === "tool_use");
    if (res.stop_reason !== "tool_use" || uses.length === 0) {
      answer = res.content
        .filter((b): b is Anthropic.TextBlock => b.type === "text")
        .map((b) => b.text)
        .join("\n");
      break;
    }
    const results: Anthropic.ToolResultBlockParam[] = [];
    for (const u of uses) {
      const out = (await mcp
        .callTool({ name: u.name, arguments: u.input as Record<string, unknown> }, undefined, {
          timeout: 120_000,
        })
        .catch((err) => ({
          isError: true,
          content: [{ type: "text", text: String(err?.message ?? err) }],
        }))) as {
        isError?: boolean;
        content: McpContent[];
      };
      calls.push({
        name: u.name,
        args: u.input as Record<string, any>,
        isError: Boolean(out.isError),
        text: out.content
          .filter((c) => c.type === "text")
          .map((c) => c.text)
          .join("\n"),
      });
      results.push({
        type: "tool_result",
        tool_use_id: u.id,
        content: toResultContent(out.content),
        is_error: Boolean(out.isError),
      });
    }
    messages.push({ role: "user", content: results });
  }
  await mcp.close().catch(() => null);
  const checks = s.checks({ h, calls, answer, hubCreatedBefore });
  return {
    id: s.id,
    stop,
    calls: calls.map((c) => `${c.name}${c.isError ? "!" : ""}`),
    checks,
    answer,
    usage,
  };
}

async function main() {
  const haveChrome = Boolean(findChromedriver());
  const h = await startHarness({ browsers: haveChrome, registry: { startWaitMs: 20_000 } });
  const picked = SCENARIOS.filter((s) => (ONLY.length ? ONLY.includes(s.id) : true)).filter(
    (s) => !s.needsChrome || haveChrome
  );
  const rows: any[] = [];
  try {
    for (const s of picked) {
      for (let i = 0; i < REPEAT; i++) {
        const r = await runScenario(h, s).catch((err) => ({
          id: s.id,
          stop: "error",
          calls: [],
          checks: [{ name: `run failed: ${err?.message ?? err}`, pass: false }],
          answer: "",
          usage: { input: 0, output: 0 },
        }));
        rows.push(r);
        const passed = r.checks.filter((c) => c.pass).length;
        console.log(
          `${passed === r.checks.length ? "PASS" : "FAIL"} ${s.id} (${passed}/${r.checks.length}) ${r.calls.join(" > ")}`
        );
        for (const c of r.checks.filter((c) => !c.pass)) console.log(`     x ${c.name}`);
      }
    }
  } finally {
    await h.close();
  }
  const full = rows.filter((r) => r.checks.every((c: any) => c.pass)).length;
  const checks = rows.flatMap((r) => r.checks);
  const tokens = rows.reduce(
    (a, r) => ({ input: a.input + r.usage.input, output: a.output + r.usage.output }),
    { input: 0, output: 0 }
  );
  console.log(
    `\n${full}/${rows.length} scenarios fully passed; ${checks.filter((c) => c.pass).length}/${checks.length} checks. Model ${MODEL}, effort ${EFFORT}. Tokens in ${tokens.input}, out ${tokens.output}.`
  );
  const dir = path.join(here, "results");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  fs.writeFileSync(file, JSON.stringify({ model: MODEL, effort: EFFORT, rows }, null, 2));
  console.log(`Details: ${file}`);
}

await main();
