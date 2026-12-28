// Tools that declare an outputSchema must return structuredContent that fits
// it (the MCP client rejects the call otherwise), next to the same data as text.
import { describe, expect, it, vi } from "vitest";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { TestingBotMcpServer } from "../src/server-factory.js";
import { buildHostedTools, listHostedTools } from "../src/hosted/hosted-server.js";
import { hostedToolPolicies } from "../src/hosted/tool-policy.js";

vi.mock("@testingbot/automation-mcp", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@testingbot/automation-mcp")>()),
  addAutomationTools: vi.fn(async () => ({ tools: {}, shutdown: vi.fn() })),
}));

const api = {
  getUserInfo: vi.fn().mockResolvedValue({}),
  getDevices: vi.fn().mockResolvedValue([
    { id: 12, name: "Pixel 10", platform_name: "Android", version: "16.0", available: true },
    { id: 13, name: "iPhone 16", platform_name: "iOS", version: 26.5, available: false },
  ]),
  getBuilds: vi.fn().mockResolvedValue({
    data: [
      { id: 7, name: "nightly", tests: 3, created_at: "2026-12-01T10:00:00Z" },
      { id: 8, tests: null },
    ],
  }),
  getTests: vi.fn().mockResolvedValue({
    meta: { total: 41 },
    data: [
      {
        session_id: "abc",
        name: "Login",
        status_id: 0,
        browser: "chrome",
        browser_version: 131,
        os: "WIN11",
        duration: 12,
        created_at: "2026-12-01T10:00:00Z",
        build: "nightly",
      },
      { session_id: "def", status_id: 9 },
    ],
  }),
};

async function connect() {
  const server = new TestingBotMcpServer(api, { "testingbot-key": "k", "testingbot-secret": "s" });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  server.serve(serverSide);
  const client = new Client({ name: "t", version: "1" });
  await client.connect(clientSide);
  // The client validates structuredContent against the listed outputSchema.
  const tools = (await client.listTools()).tools;
  return { server, client, tools };
}

describe("structured output", () => {
  it("lists an object outputSchema for the list tools", async () => {
    const { server, tools } = await connect();
    for (const name of ["getDevices", "getBuilds", "getTests"]) {
      const tool = tools.find((t) => t.name === name)!;
      expect(tool.outputSchema, name).toMatchObject({ type: "object" });
    }
    expect(tools.find((t) => t.name === "getUserInfo")!.outputSchema).toBeUndefined();
    await server.close();
  });

  it("getDevices returns the filtered devices as data and as text", async () => {
    const { server, client } = await connect();
    const r: any = await client.callTool({
      name: "getDevices",
      arguments: { platform: "android" },
    });
    expect(r.structuredContent).toEqual({
      total: 2,
      devices: [
        { id: "12", name: "Pixel 10", platform: "Android", version: "16.0", available: true },
      ],
    });
    expect(r.content[0].text).toContain("Pixel 10");
    await server.close();
  });

  it("getBuilds returns builds, leaving out fields the API did not send", async () => {
    const { server, client } = await connect();
    const r: any = await client.callTool({ name: "getBuilds", arguments: {} });
    expect(r.structuredContent).toEqual({
      offset: 0,
      limit: 10,
      builds: [
        { id: "7", name: "nightly", tests: 3, createdAt: "2026-12-01T10:00:00Z" },
        { id: "8", tests: 0 },
      ],
    });
    await server.close();
  });

  it("getTests returns tests, including one with almost no fields", async () => {
    const { server, client } = await connect();
    const r: any = await client.callTool({ name: "getTests", arguments: { limit: 2 } });
    expect(r.structuredContent).toEqual({
      offset: 0,
      limit: 2,
      total: 41,
      tests: [
        {
          sessionId: "abc",
          name: "Login",
          status: "Failed",
          browser: "chrome 131",
          platform: "WIN11",
          durationSeconds: 12,
          createdAt: "2026-12-01T10:00:00Z",
          build: "nightly",
          url: "https://testingbot.com/members/tests/abc",
        },
        { sessionId: "def", url: "https://testingbot.com/members/tests/def" },
      ],
    });
    await server.close();
  });

  it("an unexpected API answer still fits the schema", async () => {
    const { server, client } = await connect();
    api.getDevices.mockResolvedValueOnce({ error: "maintenance" });
    api.getTests.mockResolvedValueOnce(undefined);
    api.getBuilds.mockResolvedValueOnce({});
    const devices: any = await client.callTool({ name: "getDevices", arguments: {} });
    expect(devices.structuredContent).toEqual({ total: 0, devices: [] });
    const tests: any = await client.callTool({ name: "getTests", arguments: {} });
    expect(tests.structuredContent).toEqual({ offset: 0, limit: 10, tests: [] });
    const builds: any = await client.callTool({ name: "getBuilds", arguments: {} });
    expect(builds.structuredContent).toEqual({ offset: 0, limit: 10, builds: [] });
    await server.close();
  });

  it("a failing call is an error result, which needs no structured content", async () => {
    const { server, client } = await connect();
    api.getBuilds.mockRejectedValueOnce(new Error("API Error"));
    const r: any = await client.callTool({ name: "getBuilds", arguments: {} });
    expect(r.isError).toBe(true);
    expect(r.structuredContent).toBeUndefined();
    await server.close();
  });

  it("the hosted server lists the same output schemas", () => {
    const policies = hostedToolPolicies();
    const listed = listHostedTools(buildHostedTools(api, {} as any, policies), policies);
    for (const name of ["getDevices", "getBuilds", "getTests"]) {
      expect(listed.find((t) => t.name === name)!.outputSchema, name).toMatchObject({
        type: "object",
      });
    }
  });
});
