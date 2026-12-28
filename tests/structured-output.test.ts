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
  getStorageFiles: vi.fn().mockResolvedValue({
    data: [
      {
        app_url: "tb://app1",
        filename: "shop.apk",
        type: "android",
        version: 4,
        sim_only: false,
        created_at: "2026-12-01T10:00:00Z",
      },
      { app_url: "tb://app2" },
    ],
  }),
  getScreenshotList: vi.fn().mockResolvedValue({
    data: [
      { id: 31, url: "https://example.com", state: "done", created_at: "2026-12-01T10:00:00Z" },
      { id: 32 },
    ],
  }),
  getTunnelList: vi
    .fn()
    .mockResolvedValue([
      { id: 5, identifier: "ci", state: "READY", version: "4.9", ip: "10.0.0.1" },
      { id: 6 },
    ]),
  getUsersInTeam: vi.fn().mockResolvedValue({
    data: [
      {
        id: 9,
        first_name: "Ada",
        last_name: "Lovelace",
        email: "ada@example.com",
        plan: "team",
        roles: ["ROLE_ADMIN"],
        read_only: 0,
        max_concurrent: "5",
        max_concurrent_mobile: null,
      },
      { id: 10 },
    ],
  }),
  getTestsForBuild: vi.fn().mockResolvedValue({
    data: [
      {
        session_id: "abc",
        status: "FAILED",
        browser: "chrome",
        version: 131,
        platform: "WIN11",
        duration: 12,
      },
      { session_id: "def", status: null, duration: null },
    ],
  }),
};

const LIST_TOOLS = [
  "getDevices",
  "getBuilds",
  "getTests",
  "getStorageFiles",
  "getScreenshotList",
  "getTunnelList",
  "getUsersInTeam",
  "getTestsForBuild",
];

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
    for (const name of LIST_TOOLS) {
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

  it("the other list tools return their rows as data", async () => {
    const { server, client } = await connect();
    const call = async (name: string, args: Record<string, unknown> = {}) =>
      ((await client.callTool({ name, arguments: args })) as any).structuredContent;

    expect(await call("getStorageFiles")).toEqual({
      offset: 0,
      limit: 10,
      files: [
        {
          appUrl: "tb://app1",
          filename: "shop.apk",
          type: "android",
          version: "4",
          simulatorOnly: false,
          uploadedAt: "2026-12-01T10:00:00Z",
        },
        { appUrl: "tb://app2" },
      ],
    });
    expect(await call("getScreenshotList")).toEqual({
      offset: 0,
      limit: 10,
      jobs: [
        {
          id: "31",
          url: "https://example.com",
          state: "done",
          createdAt: "2026-12-01T10:00:00Z",
        },
        { id: "32", state: "processing" },
      ],
    });
    expect(await call("getTunnelList")).toEqual({
      tunnels: [
        {
          id: "5",
          identifier: "ci",
          status: "READY",
          version: "4.9",
          ip: "10.0.0.1",
          startedByThisServer: false,
        },
        { id: "6" },
      ],
    });
    expect(await call("getUsersInTeam")).toEqual({
      users: [
        {
          id: "9",
          name: "Ada Lovelace",
          email: "ada@example.com",
          plan: "team",
          roles: ["ROLE_ADMIN"],
          readOnly: false,
          maxConcurrent: 5,
        },
        { id: "10" },
      ],
    });
    expect(await call("getTestsForBuild", { buildId: 7 })).toEqual({
      buildId: 7,
      tests: [
        {
          sessionId: "abc",
          status: "FAILED",
          browser: "chrome 131",
          platform: "WIN11",
          durationSeconds: 12,
        },
        { sessionId: "def" },
      ],
    });
    await server.close();
  });

  it("empty answers from the other list tools still fit the schema", async () => {
    const { server, client } = await connect();
    api.getStorageFiles.mockResolvedValueOnce(undefined);
    api.getScreenshotList.mockResolvedValueOnce({});
    api.getTunnelList.mockResolvedValueOnce({ error: "x" });
    api.getUsersInTeam.mockResolvedValueOnce(undefined);
    api.getTestsForBuild.mockResolvedValueOnce({});
    const call = async (name: string, args: Record<string, unknown> = {}) =>
      ((await client.callTool({ name, arguments: args })) as any).structuredContent;
    expect(await call("getStorageFiles")).toEqual({ offset: 0, limit: 10, files: [] });
    expect(await call("getScreenshotList")).toEqual({ offset: 0, limit: 10, jobs: [] });
    expect(await call("getTunnelList")).toEqual({ tunnels: [] });
    expect(await call("getUsersInTeam")).toEqual({ users: [] });
    expect(await call("getTestsForBuild", { buildId: 7 })).toEqual({ buildId: 7, tests: [] });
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
    for (const name of LIST_TOOLS.filter((n) => listed.some((t) => t.name === n))) {
      expect(listed.find((t) => t.name === name)!.outputSchema, name).toMatchObject({
        type: "object",
      });
    }
  });
});
