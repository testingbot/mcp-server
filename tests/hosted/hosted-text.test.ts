import { describe, expect, it } from "vitest";
import { buildHostedTools } from "../../src/hosted/hosted-server.js";
import { hostedToolPolicies } from "../../src/hosted/tool-policy.js";
import { SessionRegistry } from "../../src/hosted/session-tools.js";
import { toolInputSchema } from "../../src/lib/tool-schema.js";
import addBrowserTools from "../../src/tools/browsers.js";
import addTestTools from "../../src/tools/tests.js";
import addBuildTools from "../../src/tools/builds.js";
import addStorageTools from "../../src/tools/storage.js";
import addScreenshotTools from "../../src/tools/screenshots.js";
import addUserTools from "../../src/tools/user.js";
import addLiveTools from "../../src/tools/live.js";
import addTeamTools from "../../src/tools/team.js";
import addCdpTools from "../../src/tools/cdp.js";
import addTunnelTools from "../../src/tools/tunnels.js";
import addLogTools from "../../src/tools/logs.js";
import addVisualTools from "../../src/tools/visual.js";
import addAccessibilityTools from "../../src/tools/accessibility.js";
import addAiAnalysisTools from "../../src/tools/ai-analysis.js";
import addProjectTools from "../../src/tools/project.js";
import addMaestroTools from "../../src/tools/maestro.js";
import addAppAutomateTools from "../../src/tools/app-automate.js";
import addAuthTools from "../../src/tools/auth.js";

// Every name a local (stdio) tool has. Hosted text must not point the model at
// one of these unless hosted offers it too.
const host = { tool: (name: string) => ({ name }) };
const LOCAL_ONLY_EXTRA = [
  "tb_openBrowser",
  "tb_closeBrowser",
  "tb_listSessions",
  "tb_navigate",
  "tb_snapshot",
  "tb_click",
  "tb_type",
  "tb_screenshot",
  "tb_pressKey",
  "tb_login",
  "appium_session_management",
];
function localToolNames(): Set<string> {
  const names = new Set<string>(LOCAL_ONLY_EXTRA);
  const config = { "testingbot-key": "", "testingbot-secret": "" } as any;
  for (const add of [
    addBrowserTools,
    addTestTools,
    addBuildTools,
    addStorageTools,
    addScreenshotTools,
    addUserTools,
    addLiveTools,
    addTeamTools,
    addCdpTools,
    addTunnelTools,
    addLogTools,
    addVisualTools,
    addAccessibilityTools,
    addAiAnalysisTools,
    addProjectTools,
    addMaestroTools,
    addAppAutomateTools,
    addAuthTools,
  ] as any[]) {
    try {
      for (const t of Object.values(add(host, {}, config) ?? {}) as any[])
        if (t?.name) names.add(t.name);
    } catch {
      /* an adder that needs more of the host is covered by its own tests */
    }
  }
  return names;
}

export function foreignToolNames(textBlob: string, offered: Set<string>, all: Set<string>) {
  const found = new Set<string>();
  for (const m of textBlob.matchAll(/\b[A-Za-z_][A-Za-z0-9_]{3,}\b/g)) {
    const w = m[0];
    if ((all.has(w) || /^tb_[a-z]/.test(w)) && !offered.has(w)) found.add(w);
  }
  return [...found].sort();
}

describe("hosted tool text names only hosted tools", () => {
  for (const env of [{}, { MCP_HOSTED_DESTRUCTIVE_TOOLS: "1" }]) {
    it(`descriptions and schemas (${Object.keys(env).join(",") || "default"})`, () => {
      const policies = hostedToolPolicies(env as any);
      const tools = buildHostedTools(
        {},
        { "testingbot-key": "", "testingbot-secret": "" },
        policies,
        null,
        new SessionRegistry({})
      );
      const offered = new Set(Object.keys(tools));
      const all = localToolNames();
      const problems: Record<string, string[]> = {};
      for (const t of Object.values(tools)) {
        const blob = `${t.description}\n${JSON.stringify(toolInputSchema(t.schema))}`;
        const bad = foreignToolNames(blob, offered, all);
        if (bad.length) problems[t.name] = bad;
      }
      expect(problems).toEqual({});
    });
  }
});

describe("hosted tool outputs name only hosted tools", () => {
  const policies = hostedToolPolicies({});
  const api = {
    getTunnelList: async () => [],
    getBrowsers: async () => [{ name: "googlechrome", platform: "WIN11", version: "159" }],
    getDevices: async () => [{ id: 1, name: "Pixel 9", platform_name: "Android", version: "15" }],
  };
  const tools = buildHostedTools(
    api,
    { "testingbot-key": "", "testingbot-secret": "" },
    policies,
    null,
    new SessionRegistry({})
  );
  const offered = new Set(Object.keys(tools));
  for (const [name, args] of [
    ["getTunnelList", {}],
    ["getBrowsers", {}],
    ["getDevices", {}],
    ["maestroCheatSheet", {}],
  ] as const) {
    it(name, async () => {
      const out = await tools[name].handler(args);
      const text = out.content.map((c: any) => c.text ?? "").join("\n");
      expect(foreignToolNames(text, offered, localToolNames())).toEqual([]);
    });
  }
});
