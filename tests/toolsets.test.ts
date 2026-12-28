// Tool filtering for the stdio server: toolsets and read-only mode.
import { describe, expect, it, vi } from "vitest";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import * as automation from "@testingbot/automation-mcp";
import { TestingBotMcpServer } from "../src/server-factory.js";
import { TOOL_ANNOTATIONS } from "../src/lib/tool-annotations.js";
import { NO_FILTER, TOOLSET_NAMES, parseToolFilter, type ToolFilter } from "../src/lib/toolsets.js";

vi.mock("@testingbot/automation-mcp", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@testingbot/automation-mcp")>();
  return {
    ...actual,
    addAutomationTools: vi.fn(async (server: any) => ({
      tools: {
        tb_snapshot: {
          ...server.tool("tb_snapshot", "Read the page", {}, async () => ({
            content: [{ type: "text", text: "snapshot" }],
          })),
          annotations: actual.READ,
        },
        tb_click: {
          ...server.tool("tb_click", "Click", {}, async () => ({
            content: [{ type: "text", text: "clicked" }],
          })),
          annotations: actual.WRITE,
        },
      },
      shutdown: vi.fn().mockResolvedValue(undefined),
    })),
  };
});

const config = { "testingbot-key": "k", "testingbot-secret": "s" };
const api = { getUserInfo: vi.fn().mockResolvedValue({}), getBrowsers: vi.fn() };

async function start(filter: ToolFilter) {
  vi.mocked(automation.addAutomationTools).mockClear();
  const server = new TestingBotMcpServer(api, config, filter);
  await (server as any).registerAutomationTools();
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  server.serve(serverSide);
  const client = new Client({ name: "t", version: "1" });
  await client.connect(clientSide);
  const names = (await client.listTools()).tools.map((t) => t.name);
  return { server, client, names };
}

describe("parseToolFilter", () => {
  it("offers everything by default", () => {
    expect(parseToolFilter({}, [])).toEqual(NO_FILTER);
    expect(parseToolFilter({ TESTINGBOT_TOOLSETS: "all" }, [])).toEqual(NO_FILTER);
    expect(parseToolFilter({ TESTINGBOT_TOOLSETS: "  " }, [])).toEqual(NO_FILTER);
  });

  it("reads toolsets and read-only from the environment", () => {
    const f = parseToolFilter(
      { TESTINGBOT_TOOLSETS: "tests, Storage ,", TESTINGBOT_READ_ONLY: "true" },
      []
    );
    expect([...f.toolsets!]).toEqual(["tests", "storage"]);
    expect(f.readOnly).toBe(true);
  });

  it("reads them from the command line, which wins over the environment", () => {
    const f = parseToolFilter({ TESTINGBOT_TOOLSETS: "tests" }, [
      "--toolsets=tunnels",
      "--read-only",
    ]);
    expect([...f.toolsets!]).toEqual(["tunnels"]);
    expect(f.readOnly).toBe(true);
    expect([...parseToolFilter({}, ["--toolsets", "cdp,live"]).toolsets!]).toEqual(["cdp", "live"]);
  });

  it.each(["0", "false", "", "no"])("read-only is off for %j", (v) => {
    expect(parseToolFilter({ TESTINGBOT_READ_ONLY: v }, []).readOnly).toBe(false);
  });

  it("ignores an unfilled template from a bundle install", () => {
    expect(
      parseToolFilter(
        {
          TESTINGBOT_TOOLSETS: "${user_config.toolsets}",
          TESTINGBOT_READ_ONLY: "${user_config.read_only}",
        },
        []
      )
    ).toEqual(NO_FILTER);
  });

  it("refuses an unknown toolset and names the valid ones", () => {
    expect(() => parseToolFilter({ TESTINGBOT_TOOLSETS: "tests,tunels" }, [])).toThrow(
      /Unknown toolset: tunels\. Valid toolsets: .*tunnels/
    );
  });
});

describe("stdio tool filter", () => {
  it("puts every local tool in a toolset", () => {
    const server = new TestingBotMcpServer(api, config);
    const toolsetOf: Map<string, string> = (server as any).toolsetOf;
    for (const name of Object.keys(server.tools)) {
      expect(TOOLSET_NAMES, name).toContain(toolsetOf.get(name));
    }
  });

  it("offers everything without a filter", async () => {
    const { names, server } = await start(NO_FILTER);
    expect(names).toContain("deleteTest");
    expect(names).toContain("tb_click");
    expect(names.length).toBe(Object.values(server.tools).filter((t: any) => !t.hidden).length);
    await server.close();
  });

  it("offers only the chosen toolsets, plus tb_login", async () => {
    const { names, client, server } = await start({
      toolsets: new Set(["tests", "catalog"]),
      readOnly: false,
    });
    expect(names).toContain("tb_login");
    expect(names).toContain("getTests");
    expect(names).toContain("deleteTest");
    expect(names).toContain("getBrowsers");
    expect(names).not.toContain("getUserInfo");
    expect(names).not.toContain("startTunnel");
    expect(names).not.toContain("tb_click");

    const off: any = await client.callTool({ name: "startTunnel", arguments: {} });
    expect(off.isError).toBe(true);
    expect(off.content[0].text).toMatch(/tunnels toolset, which is turned off/);
    await server.close();
  });

  it("does not start the automation child when its toolset is off", async () => {
    const { server } = await start({ toolsets: new Set(["tests"]), readOnly: false });
    expect(automation.addAutomationTools).not.toHaveBeenCalled();
    await server.reinitializeAfterLogin();
    expect(automation.addAutomationTools).not.toHaveBeenCalled();
    await server.close();
  });

  it("read-only mode offers only tools annotated as read-only", async () => {
    const { names, client, server } = await start({ toolsets: null, readOnly: true });
    expect(names).toContain("tb_login");
    expect(names).toContain("getTests");
    expect(names).toContain("getFailureLogs");
    expect(names).toContain("tb_snapshot");
    expect(names).not.toContain("tb_click");
    for (const name of names.filter((n) => n !== "tb_login" && !n.startsWith("tb_"))) {
      expect(TOOL_ANNOTATIONS[name]?.readOnlyHint, name).toBe(true);
    }
    for (const gone of ["deleteTest", "updateTest", "startTunnel", "uploadFile", "stopTest"]) {
      expect(names, gone).not.toContain(gone);
    }

    const refused: any = await client.callTool({
      name: "deleteTest",
      arguments: { sessionId: "x" },
    });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toMatch(/read-only mode/);
    await server.close();
  });

  it("combines toolsets and read-only", async () => {
    const { names, server } = await start({ toolsets: new Set(["tests"]), readOnly: true });
    expect(names).toContain("getTests");
    expect(names).not.toContain("deleteTest");
    expect(names).not.toContain("getBrowsers");
    await server.close();
  });
});

describe("toolset documentation", () => {
  it("lists every toolset in the README and the bundle manifest", async () => {
    const fs = await import("node:fs");
    const readme = fs.readFileSync(new URL("../README.md", import.meta.url), "utf8");
    const manifest = JSON.parse(
      fs.readFileSync(new URL("../manifest.json", import.meta.url), "utf8")
    );
    for (const name of TOOLSET_NAMES) {
      expect(readme, name).toContain(`| \`${name}\` |`);
      expect(manifest.user_config.toolsets.description, name).toContain(name);
    }
  });
});
