// npm run test:clients [-- --only codex,claude,agy] [--scenario login,android] [--no-video] [--keep-open]
//
// Real AI clients, real models, our real server: each installed CLI gets the
// same tasks against the sandbox, and we check what actually happened (tool
// calls, the browser/app state, the answer), not just what the model says.
//
//   Codex CLI (OpenAI)        signs in with OAuth: its own Client ID Metadata
//                             Document, consent page driven in the recorded browser
//   Claude Code (Anthropic)   ready-made token via --mcp-config (Claude's OAuth is
//                             covered by tests/e2e/client-compat with its real CIMD)
//   Antigravity CLI (Google)  ready-made token: agy cannot sign in when headless
//
// Everything is recorded: the inspector (OAuth, requests, tool calls, screens,
// the client's transcript) and the consent pages, into one video under
// test-results/clients/<time>/. Costs model usage on your own accounts.
import { spawn, execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  writeFileSync,
  readdirSync,
  renameSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { startSandbox, type Sandbox } from "../../sandbox/sandbox.js";

const argv = process.argv.slice(2);
const opt = (f: string) => (argv.includes(f) ? argv[argv.indexOf(f) + 1] : undefined);
const ONLY = opt("--only")?.split(",");
const SCENARIOS = opt("--scenario")?.split(",") ?? ["login", "android"];
const VIDEO = !argv.includes("--no-video");
const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const OUT = join(process.cwd(), "test-results", "clients", stamp);
mkdirSync(join(OUT, "transcripts"), { recursive: true });
const SERVER = "tbsandbox";

const has = (bin: string) => {
  try {
    execFileSync("which", [bin], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
};

interface Scenario {
  id: string;
  prompt: (site: string) => string;
  check: (r: RunRecord, sb: Sandbox) => string[]; // failed checks
}
interface RunRecord {
  client: string;
  scenario: string;
  answer: string;
  transcript: string[];
  tools: { tool: string; isError: boolean }[];
  ms: number;
  exitCode: number | null;
  signedInWith: "oauth" | "token";
}

const RULES = `Use only the MCP tools of the server named "${SERVER}" (TestingBot). Do not run shell commands, write files or browse the web yourself.`;
const SCENARIO_LIST: Scenario[] = [
  {
    id: "login",
    prompt: (site) =>
      `${RULES}\n1. Start a Chrome browser session on Windows 11 that opens ${site}/login\n2. Sign in with email demo@example.com and password demo-pass\n3. Read the text the page shows after signing in\n4. Stop the session\nAnswer with just that text.`,
    check: (r) => {
      const fails: string[] = [];
      const names = r.tools.map((t) => t.tool);
      if (!names.includes("startSession")) fails.push("never started a session");
      if (!names.includes("stopSession")) fails.push("did not stop the session");
      if (!/welcome demo@example\.com/i.test(r.answer))
        fails.push(`answer lacks "Welcome demo@example.com": ${r.answer.slice(0, 120)}`);
      return fails;
    },
  },
  {
    id: "android",
    prompt: () =>
      `${RULES}\n1. Start a native app session on a real Android Pixel 9 with the app tb://calc\n2. Type 12 into the first number field and 30 into the second\n3. Tell me the result the app shows\n4. Stop the session\nAnswer with just the number.`,
    check: (r, sb) => {
      const fails: string[] = [];
      const names = r.tools.map((t) => t.tool);
      if (!names.includes("startSession")) fails.push("never started a session");
      if (!names.includes("stopSession")) fails.push("did not stop the session");
      const app = sb.hub && [...sb.hub.native.values()].at(-1);
      const a = app?.get("fieldA")?.value;
      const b = app?.get("fieldB")?.value;
      if (a !== "12" || b !== "30")
        fails.push(`fields hold ${JSON.stringify(a)} and ${JSON.stringify(b)}`);
      if (!/\b42\b/.test(r.answer)) fails.push(`answer lacks 42: ${r.answer.slice(0, 120)}`);
      return fails;
    },
  },
];

// Runs a process, streaming its output lines to the inspector's client pane.
function run(
  cmd: string,
  args: string[],
  o: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    stdin?: string;
    timeoutMs: number;
    onLine: (l: string) => void;
  }
) {
  return new Promise<{ code: number | null; out: string }>((resolve) => {
    const p = spawn(cmd, args, {
      cwd: o.cwd,
      env: { ...process.env, ...o.env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "";
    let buf = "";
    const feed = (d: Buffer) => {
      const s = d.toString();
      out += s;
      buf += s;
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() ?? "";
      // eslint-disable-next-line no-control-regex -- strips ANSI colours
      for (const l of lines) o.onLine(l.replace(/\x1b\[[0-9;]*[A-Za-z]/g, ""));
    };
    p.stdout.on("data", feed);
    p.stderr.on("data", feed);
    if (o.stdin) p.stdin.write(o.stdin);
    p.stdin.end();
    const timer = setTimeout(() => p.kill("SIGTERM"), o.timeoutMs);
    p.on("close", (code) => {
      clearTimeout(timer);
      if (buf) o.onLine(buf);
      resolve({ code, out });
    });
  });
}

async function main() {
  const sb = await startSandbox({ port: 3400 });
  const site = sb.siteUrl;
  console.log(`sandbox ${sb.resourceUrl}  inspector ${sb.inspectorUrl}\nresults ${OUT}`);

  const browser = await chromium.launch({ channel: "chrome", headless: true });
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    ...(VIDEO && { recordVideo: { dir: join(OUT, "raw"), size: { width: 1440, height: 900 } } }),
  });
  const page = await context.newPage();
  await page.goto(sb.inspectorUrl);
  const pause = (ms: number) => page.waitForTimeout(ms);
  const banner = (title: string) => sb.inspector.push({ kind: "info", title });
  const toClient = (line: string) =>
    line.trim() && sb.inspector.push({ kind: "client", title: line });

  const titleCard = async (heading: string, sub: string) => {
    if (!VIDEO) return;
    await page.setContent(
      `<body style="margin:0;height:100vh;display:grid;place-items:center;background:#14213d;color:#fff;font:600 44px system-ui"><div style="text-align:center">${heading}<div style="font:400 22px system-ui;color:#c8d1e0;margin-top:16px;max-width:1000px">${sub}</div></div></body>`
    );
    await pause(2600);
    await page.goto(sb.inspectorUrl);
  };

  // Shows the consent page in the recorded browser, approves like a user,
  // lets the redirect reach the client's loopback listener, then goes back.
  async function consentInBrowser(url: string, who: string) {
    await page.goto(url);
    await page.evaluate((w) => {
      const d = document.createElement("div");
      d.textContent = `${w} opened this sign-in page. The user approves…`;
      d.style.cssText =
        "position:fixed;top:0;left:0;right:0;padding:10px;background:#14213d;color:#fff;font:600 15px system-ui;text-align:center";
      document.body.appendChild(d);
    }, who);
    await pause(2200);
    await page.click("#approve");
    await page.waitForLoadState("load").catch(() => null);
    await pause(1800);
    const landed = page.url();
    await page.goto(sb.inspectorUrl);
    return landed;
  }

  const records: (RunRecord & { fails: string[] })[] = [];
  const cleanups: (() => void)[] = [];

  async function record(
    client: string,
    scenario: Scenario,
    signedInWith: RunRecord["signedInWith"],
    go: () => Promise<{ code: number | null; out: string }>,
    answerOf: (out: string) => string
  ) {
    banner(
      `${client}: ${scenario.id === "login" ? "sign in on a web page (Chrome, Windows 11)" : "Android app on a Pixel 9"}`
    );
    const before = sb.inspector.events.length;
    const transcript: string[] = [];
    const started = Date.now();
    const res = await go();
    await pause(1500);
    const tools = sb.inspector.events
      .slice(before)
      .filter(
        (e) =>
          e.kind === "tool" || (e.kind === "error" && / {2}(ok|failed) {2}\d+ ms$/.test(e.title))
      )
      .map((e) => ({ tool: e.title.split(/\s+/)[0], isError: e.kind === "error" }));
    const rec: RunRecord = {
      client,
      scenario: scenario.id,
      answer: answerOf(res.out).trim(),
      transcript,
      tools,
      ms: Date.now() - started,
      exitCode: res.code,
      signedInWith,
    };
    const fails = scenario.check(rec, sb);
    records.push({ ...rec, fails });
    writeFileSync(
      join(OUT, "transcripts", `${client.split(" ")[0].toLowerCase()}-${scenario.id}.txt`),
      res.out
    );
    banner(`${client}: ${fails.length ? "FAILED: " + fails.join("; ") : "passed"}`);
    console.log(
      `${fails.length ? "FAIL" : "PASS"} ${client} / ${scenario.id} (${Math.round(rec.ms / 1000)} s, ${tools.length} tool calls)${fails.length ? "\n  - " + fails.join("\n  - ") : ""}`
    );
    await pause(2000);
  }
  const scenarios = SCENARIO_LIST.filter((s) => SCENARIOS.includes(s.id));
  const want = (k: string) => !ONLY || ONLY.includes(k);

  try {
    await titleCard(
      "TestingBot hosted MCP",
      "Real AI clients, real models, the hosted MCP server, tested end to end"
    );

    // ── Codex CLI (OpenAI) ───────────────────────────────────────────────
    if (want("codex") && has("codex")) {
      await titleCard(
        "Codex CLI · OpenAI",
        "Signs in with OAuth (its own client metadata document), then does the tasks"
      );
      const cfg = ["-c", `mcp_servers.${SERVER}.url="${sb.resourceUrl}"`];
      banner("Codex CLI: OAuth sign-in");
      const login = spawn("codex", ["mcp", "login", SERVER, "--no-browser", ...cfg], {
        stdio: ["pipe", "pipe", "pipe"],
      });
      cleanups.push(() => {
        try {
          execFileSync("codex", ["mcp", "logout", SERVER, ...cfg], { stdio: "ignore" });
        } catch {
          /* not logged in */
        }
      });
      const authUrl = await new Promise<string>((resolve, reject) => {
        let seen = "";
        const onData = (d: Buffer) => {
          seen += d.toString();
          d.toString()
            .split(/\r?\n/)
            .forEach((l) => toClient(l.replace(/(code_challenge|state)=[^&\s]+/g, "$1=…")));
          const m = /(http:\/\/localhost:\d+\/oauth\/authorize\?\S+)/.exec(seen);
          if (m) resolve(m[1]);
        };
        login.stdout.on("data", onData);
        login.stderr.on("data", onData);
        setTimeout(
          () => reject(new Error(`no authorization URL from codex: ${seen.slice(0, 300)}`)),
          30_000
        );
      });
      const exited = new Promise((r) => login.once("exit", r)); // listen before it can exit
      const landed = await consentInBrowser(authUrl, "Codex CLI");
      await new Promise((r) => setTimeout(r, 1500));
      if (login.exitCode === null) login.stdin.write(landed + "\n");
      await Promise.race([exited, new Promise((r) => setTimeout(r, 15_000))]);
      if (login.exitCode !== 0) throw new Error(`codex mcp login failed (exit ${login.exitCode})`);
      for (const s of scenarios)
        await record(
          "Codex CLI (OpenAI)",
          s,
          "oauth",
          () =>
            run(
              "codex",
              [
                "exec",
                "--skip-git-repo-check",
                "--ephemeral",
                "-s",
                "read-only",
                "--color",
                "never",
                ...cfg,
                "-c",
                `mcp_servers.${SERVER}.default_tools_approval_mode="approve"`,
                s.prompt(site),
              ],
              {
                cwd: mkdtempSync(join(tmpdir(), "tb-codex-")),
                timeoutMs: 300_000,
                onLine: toClient,
              }
            ),
          (out) => {
            // codex prints the final message last, after a "codex" line
            const blocks = out.split(/\n(?=codex\n)/);
            return (blocks.at(-1) ?? out)
              .replace(/^codex\n/, "")
              .replace(/\ntokens used[\s\S]*$/, "");
          }
        );
    } else if (want("codex")) console.log("SKIP Codex CLI: not installed");

    // ── Claude Code (Anthropic) ──────────────────────────────────────────
    if (want("claude") && has("claude")) {
      await titleCard(
        "Claude Code · Anthropic",
        "Connected with a ready-made token (Claude's own sign-in is tested separately)"
      );
      const ws = mkdtempSync(join(tmpdir(), "tb-claude-"));
      const cfgFile = join(ws, "mcp.json");
      writeFileSync(
        cfgFile,
        JSON.stringify({
          mcpServers: {
            [SERVER]: {
              type: "http",
              url: sb.resourceUrl,
              headers: { Authorization: `Bearer ${sb.token()}` },
            },
          },
        })
      );
      for (const s of scenarios)
        await record(
          "Claude Code (Anthropic)",
          s,
          "token",
          () =>
            run(
              "claude",
              [
                "-p",
                s.prompt(site),
                "--mcp-config",
                cfgFile,
                "--strict-mcp-config",
                "--allowedTools",
                `mcp__${SERVER}__*`,
                "--output-format",
                "stream-json",
                "--verbose",
              ],
              {
                cwd: ws,
                timeoutMs: 300_000,
                onLine: (l) => {
                  try {
                    const j = JSON.parse(l);
                    if (j.type === "assistant")
                      for (const c of j.message?.content ?? []) {
                        if (c.type === "text" && c.text.trim()) toClient(c.text);
                        if (c.type === "tool_use")
                          toClient(
                            `→ ${c.name.replace(`mcp__${SERVER}__`, "")} ${JSON.stringify(c.input).slice(0, 140)}`
                          );
                      }
                    if (j.type === "system" && j.subtype === "init")
                      toClient(`Claude Code, model ${j.model}`);
                  } catch {
                    toClient(l);
                  }
                },
              }
            ),
          (out) => {
            const last = out
              .trim()
              .split("\n")
              .reverse()
              .find((l) => l.includes('"type":"result"'));
            try {
              return JSON.parse(last ?? "{}").result ?? "";
            } catch {
              return "";
            }
          }
        );
    } else if (want("claude")) console.log("SKIP Claude Code: not installed");

    // ── Antigravity CLI (Google Gemini) ─────────────────────────────────
    const agyCfg = join(homedir(), ".gemini", "config", "mcp_config.json");
    if (want("agy") && has("agy")) {
      await titleCard(
        "Antigravity CLI · Google Gemini",
        "Connected with a ready-made token (agy cannot sign in when headless)"
      );
      const backup = join(OUT, "agy-mcp_config.backup.json");
      if (existsSync(agyCfg)) copyFileSync(agyCfg, backup);
      cleanups.push(() => {
        if (existsSync(backup)) copyFileSync(backup, agyCfg);
      });
      execFileSync(
        "agy",
        ["mcp", "add", "--header", `Authorization: Bearer ${sb.token()}`, SERVER, sb.resourceUrl],
        { stdio: "ignore" }
      );
      const ws = mkdtempSync(join(tmpdir(), "tb-agy-"));
      for (const s of scenarios)
        await record(
          "Antigravity CLI (Gemini)",
          s,
          "token",
          () =>
            run(
              "agy",
              [
                "-p",
                s.prompt(site),
                "--settings",
                JSON.stringify({ permissions: { allow: [`mcp(${SERVER})`, `mcp(${SERVER}/*)`] } }),
                "--print-timeout",
                "280s",
              ],
              {
                cwd: ws,
                env: { BROWSER: "true" },
                timeoutMs: 300_000,
                onLine: toClient,
              }
            ),
          (out) => out
        );
    } else if (want("agy")) console.log("SKIP Antigravity CLI: not installed");
  } finally {
    for (const c of cleanups) c();
  }

  // Summary card at the end of the video, then the files.
  const rows = records
    .map(
      (r) =>
        `<tr><td>${r.client}</td><td>${r.scenario}</td><td>${r.signedInWith}</td><td>${r.tools.length}</td><td>${Math.round(r.ms / 1000)} s</td><td style="color:${r.fails.length ? "#b42318" : "#167a3e"};font-weight:700">${r.fails.length ? "FAIL" : "PASS"}</td></tr>`
    )
    .join("");
  if (VIDEO) {
    await page.setContent(
      `<body style="margin:0;padding:60px;background:#fff;font:18px system-ui;color:#14213d"><h1>Results</h1><table cellpadding="10" style="border-collapse:collapse;font-size:20px"><tr style="text-align:left;border-bottom:2px solid #14213d"><th>Client</th><th>Task</th><th>Sign-in</th><th>Tool calls</th><th>Time</th><th></th></tr>${rows}</table></body>`
    );
    await pause(5000);
  }
  await context.close();
  await browser.close();

  let video = "";
  if (VIDEO) {
    const raw = join(OUT, "raw");
    const webm = readdirSync(raw).find((f) => f.endsWith(".webm"));
    if (webm) {
      video = join(OUT, "real-clients.mp4");
      try {
        execFileSync("ffmpeg", [
          "-y",
          "-loglevel",
          "error",
          "-i",
          join(raw, webm),
          "-c:v",
          "libx264",
          "-pix_fmt",
          "yuv420p",
          "-crf",
          "26",
          "-movflags",
          "+faststart",
          video,
        ]);
      } catch {
        video = join(OUT, "real-clients.webm");
        renameSync(join(raw, webm), video);
      }
    }
  }
  writeFileSync(join(OUT, "results.json"), JSON.stringify(records, null, 2));
  // Everything the server saw (tool arguments, results, OAuth steps), for
  // working out why a model struggled. Screenshots left out.
  writeFileSync(
    join(OUT, "server-events.json"),
    JSON.stringify(
      sb.inspector.events.map(({ image, ...e }) => ({ ...e, screenshot: Boolean(image) })),
      null,
      2
    )
  );
  const md = [
    `# Real-client run ${stamp}`,
    "",
    "| Client | Task | Sign-in | Tool calls | Time | Result |",
    "|---|---|---|---|---|---|",
    ...records.map(
      (r) =>
        `| ${r.client} | ${r.scenario} | ${r.signedInWith} | ${r.tools.map((t) => t.tool + (t.isError ? "✗" : "")).join(", ")} | ${Math.round(r.ms / 1000)} s | ${r.fails.length ? "FAIL: " + r.fails.join("; ") : "PASS"} |`
    ),
    "",
    video ? `Video: ${video}` : "",
  ].join("\n");
  writeFileSync(join(OUT, "summary.md"), md);
  console.log(`\n${md}`);
  await sb.close();
  process.exit(records.some((r) => r.fails.length) ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(2);
});
