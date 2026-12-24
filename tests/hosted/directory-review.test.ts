import { describe, expect, it, vi } from "vitest";
import {
  HOSTED_INSTRUCTIONS,
  buildHostedTools,
  listHostedTools,
} from "../../src/hosted/hosted-server.js";
import { panelResourceContents } from "../../src/hosted/live-view-panel.js";
import { hostedToolPolicies } from "../../src/hosted/tool-policy.js";

// What the ChatGPT and Claude directories check in the tool list. Published
// tools are rescanned daily, so a regression here can hold back an update.
const config = {} as any;
const policies = hostedToolPolicies({});
const listed = (api: any = {}) =>
  listHostedTools(buildHostedTools(api, config, policies), policies) as any[];

describe("directory review rules", () => {
  it.each(listed().map((t) => [t.name, t] as const))("%s has explicit annotations", (_n, t) => {
    expect(t.title).toBeTruthy();
    expect(t.description).toBeTruthy();
    for (const hint of ["readOnlyHint", "destructiveHint", "openWorldHint"])
      expect(typeof t.annotations[hint], hint).toBe("boolean");
    if (t.annotations.readOnlyHint) expect(t.annotations.destructiveHint).toBe(false);
  });

  it("marks tools that open arbitrary URLs or run apps as open world", () => {
    const by = Object.fromEntries(listed().map((t) => [t.name, t]));
    for (const n of [
      "takeScreenshot",
      "runMaestroTest",
      "retryMaestroRun",
      "runAppAutomateTest",
      "uploadRemoteFile",
      "startSession",
      "openUrl",
    ])
      expect(by[n].annotations.openWorldHint, n).toBe(true);
  });

  it("doesn't steer the model or sell anything in descriptions", () => {
    const texts = [
      HOSTED_INSTRUCTIONS,
      panelResourceContents().contents[0]._meta["openai/widgetDescription"],
      ...listed().map((t) => `${t.name}: ${t.description}`),
    ];
    for (const t of texts) {
      expect(t).not.toMatch(/\balways call\b|\byou must\b|do not describe|\bprefer this\b/i);
      expect(t).not.toMatch(/\bupgrade\b|larger plan|minute pack|testingbot\.com\/pricing/i);
    }
  });

  it("offers inline flows only: no path on the server's disk", () => {
    const { inputSchema } = listed().find((t) => t.name === "uploadMaestroFlows");
    expect(Object.keys(inputSchema.properties).sort()).toEqual(["flows", "projectId"]);
    expect([...inputSchema.required].sort()).toEqual(["flows", "projectId"]);
    expect(JSON.stringify(inputSchema)).not.toContain("flowsPath");
  });

  it("getUserInfo returns what its description promises, no contact details", async () => {
    const api = {
      getUserInfo: vi.fn().mockResolvedValue({
        first_name: "Ada",
        last_name: "Tester",
        email: "ada@example.com",
        company: "Example Ltd",
        country: "BE",
        plan: "PRO",
        seconds: 600,
        max_concurrent: 8,
        max_concurrent_mobile: 2,
      }),
    };
    const tools = buildHostedTools(api, config, policies);
    const text = (await tools.getUserInfo.handler({})).content[0].text;
    expect(text).toContain("Ada Tester");
    expect(text).toContain("PRO");
    expect(text).toContain("600");
    expect(text).not.toMatch(/ada@example\.com|Example Ltd|Country/);
  });
});
