import { describe, expect, it } from "vitest";
// @ts-expect-error plain JS build script
import { checkPackage, loadPackage, packageFiles } from "../scripts/build-chatgpt-plugin.mjs";
import "../src/hosted/hosted-server.js"; // registers the session features' tools
import { hostedToolPolicies } from "../src/hosted/tool-policy.js";

const { plugin, mcp, readAsset } = loadPackage();
const check = (p = plugin, m = mcp) => checkPackage(p, m, readAsset).errors as string[];
const edit = (source: any, change: (copy: any) => void) => {
  const copy = structuredClone(source);
  change(copy);
  return copy;
};
const openai = (p: any) => p.extensions["com.openai"];

describe("ChatGPT directory package", () => {
  it("meets OpenAI's upload and listing limits", () => {
    expect(check()).toEqual([]);
  });

  it("packs only the manifests and the icon", () => {
    expect(packageFiles()).toEqual(["assets/icon.png", "mcp.json", "plugin.json"]);
  });

  it("names only tools the hosted server offers by default", () => {
    const offered = Object.keys(hostedToolPolicies({}));
    for (const c of openai(plugin).review.test_cases.positive)
      for (const tool of c.tools_triggered.split(", ")) expect(offered, c.prompt).toContain(tool);
  });

  it("has no review case or prompt that types a password", () => {
    const { interface: ui, review } = openai(plugin);
    const prompts = [
      ...ui.defaultPrompt,
      ...review.test_cases.positive.map((c: any) => c.prompt),
    ].join("\n");
    expect(prompts).not.toMatch(/password|log ?in|sign in/i);
  });

  it("refuses credentials, headers, long text and a wrong number of cases", () => {
    expect(
      check(edit(plugin, (p) => (openai(p).review.test_credentials = { user: "x" })))
    ).toContainEqual(expect.stringContaining("test_credentials is not allowed"));
    expect(
      check(
        plugin,
        edit(mcp, (m) => (m.mcpServers.testingbot.headers = { Authorization: "x" }))
      )
    ).toContainEqual(expect.stringContaining("headers is not allowed"));
    expect(
      check(edit(plugin, (p) => (openai(p).interface.shortDescription = "x".repeat(31))))
    ).toContainEqual(expect.stringContaining("shortDescription"));
    expect(check(edit(plugin, (p) => openai(p).review.test_cases.positive.pop()))).toContainEqual(
      expect.stringContaining("5 positive cases")
    );
    expect(
      check(edit(plugin, (p) => (openai(p).interface.logo = "./assets/none.png")))
    ).toContainEqual(expect.stringContaining("not in the package"));
    expect(check(edit(plugin, (p) => (openai(p).interface.logo = "./../icon.png")))).toContainEqual(
      expect.stringContaining("./assets/<name>.png")
    );
    expect(
      check(edit(plugin, (p) => (openai(p).interface.composerIcon = "./assets/sub/icon.png")))
    ).toContainEqual(expect.stringContaining("./assets/<name>.png"));
  });
});
