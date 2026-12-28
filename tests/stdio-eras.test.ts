// The stdio entry point serves two protocol eras from one tool definition: a
// 2025 client opens with `initialize`, a 2026-07-28 client sends no handshake
// and puts its protocol version in every request. Both must see the same
// server.
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { Client, InMemoryTransport, type ClientOptions } from "@modelcontextprotocol/client";
import { TestingBotMcpServer } from "../src/server-factory.js";

// tb_login re-registers the automation tools; the real ones start appium-mcp.
vi.mock("@testingbot/automation-mcp", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@testingbot/automation-mcp")>()),
  addAutomationTools: vi.fn(async (server: any) => ({
    tools: {
      tb_after_login: server.tool("tb_after_login", "Added after login", {}, async () => ({
        content: [{ type: "text", text: "ok" }],
      })),
    },
    shutdown: vi.fn().mockResolvedValue(undefined),
  })),
}));

const ERAS: Array<[string, ClientOptions, string]> = [
  ["2025 (initialize handshake)", {}, "legacy"],
  ["2026-07-28 (pinned)", { versionNegotiation: { mode: { pin: "2026-07-28" } } }, "modern"],
  ["negotiated (auto)", { versionNegotiation: { mode: "auto" } }, "modern"],
];

const open: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const close of open.splice(0)) await close().catch(() => null);
});

async function connect(options: ClientOptions, config: Record<string, string> = {}) {
  const api = { getBrowsers: vi.fn().mockResolvedValue([]) };
  const server = new TestingBotMcpServer(api, {
    "testingbot-key": "",
    "testingbot-secret": "",
    ...config,
  } as any);
  server.tools.echo = server.tool("echo", "Echo", { text: z.string() }, async (args) => ({
    content: [{ type: "text", text: `echo: ${args.text}` }],
  }));
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  server.serve(serverSide);
  const client = new Client({ name: "test", version: "1" }, options);
  await client.connect(clientSide);
  open.push(
    () => client.close(),
    () => server.close()
  );
  return { client, server };
}

describe.each(ERAS)("stdio server, protocol era %s", (_label, options, era) => {
  it("connects in the expected era and identifies itself", async () => {
    const { client } = await connect(options);
    expect(client.getProtocolEra()).toBe(era);
    expect(client.getNegotiatedProtocolVersion()).toBe(
      era === "modern" ? "2026-07-28" : "2025-11-25"
    );
    expect(client.getServerVersion()?.name).toBe("@testingbot/mcp-server");
    expect(client.getServerVersion()).toMatchObject({
      title: "TestingBot",
      icons: [{ mimeType: "image/png", sizes: ["512x512"] }],
    });
    expect(client.getServerCapabilities()).toMatchObject({
      tools: { listChanged: true },
      prompts: {},
      resources: {},
    });
    expect(client.getInstructions()).toContain("call tb_login");
  });

  it("lists tools with JSON Schema inputs, prompts and resources", async () => {
    const { client } = await connect(options);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(expect.arrayContaining(["tb_login", "getBrowsers"]));
    for (const tool of tools) expect(tool.inputSchema.type).toBe("object");
    expect(tools.find((t) => t.name === "echo")?.inputSchema.properties).toHaveProperty("text");
    expect((await client.listPrompts()).prompts.length).toBeGreaterThan(0);
    expect((await client.listResources()).resources.length).toBeGreaterThan(0);
    expect((await client.listResourceTemplates()).resourceTemplates.length).toBeGreaterThan(0);
  });

  it("tells a client without credentials to sign in", async () => {
    const { client } = await connect(options);
    const result: any = await client.callTool({ name: "getBrowsers", arguments: {} });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("tb_login");
    await expect(client.readResource({ uri: "testingbot://tests" })).rejects.toThrow(/tb_login/);
  });

  it("runs a tool, checks its arguments and rejects an unknown tool", async () => {
    const { client } = await connect(options, { "testingbot-key": "k", "testingbot-secret": "s" });
    const ok: any = await client.callTool({ name: "echo", arguments: { text: "hi" } });
    expect(ok.isError).toBeFalsy();
    expect(ok.content[0].text).toBe("echo: hi");
    const bad: any = await client.callTool({ name: "echo", arguments: { text: 5 } });
    expect(bad.isError).toBe(true);
    await expect(client.callTool({ name: "nope", arguments: {} })).rejects.toThrow(
      /Tool not found: nope/
    );
    expect(client.getInstructions()).not.toContain("tb_login");
  });

  it("announces the tools added by tb_login", async () => {
    const changed = vi.fn();
    const { client, server } = await connect({
      ...options,
      listChanged: { tools: { onChanged: changed } },
    });
    const before = (await client.listTools()).tools.map((t) => t.name);
    expect(before).not.toContain("tb_after_login");

    await server.reinitializeAfterLogin();
    await vi.waitFor(() => expect(changed).toHaveBeenCalled());
    const after = (await client.listTools()).tools.map((t) => t.name);
    expect(after).toContain("tb_after_login");
  });

  it("keeps no protocol instance after the connection closes", async () => {
    const { client, server } = await connect(options);
    await client.listTools();
    expect((server as any).servers.size).toBe(1);
    await client.close();
    await server.close();
    expect((server as any).servers.size).toBe(0);
  });
});

// Progress notifications reach the client in both eras, and only when asked for.
describe.each(ERAS)("stdio tool progress, %s", (_label, options) => {
  it("sends progress for a call that asks for it, and none otherwise", async () => {
    const api = { getUserInfo: vi.fn().mockResolvedValue({}) };
    const server = new TestingBotMcpServer(api, {
      "testingbot-key": "k",
      "testingbot-secret": "s",
    });
    server.tools.slowEcho = server.tool(
      "slowEcho",
      "Reports progress",
      {},
      async (_args, extra) => {
        await extra!.progress({ progress: 1, total: 2, message: "half" });
        await extra!.progress({ progress: 2, total: 2, message: "done" });
        return { content: [{ type: "text", text: "ok" }] };
      }
    );
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    server.serve(serverSide);
    const client = new Client({ name: "t", version: "1" }, options);
    await client.connect(clientSide);

    const seen: any[] = [];
    const withProgress: any = await client.callTool(
      { name: "slowEcho", arguments: {} },
      { onprogress: (p) => seen.push(p) }
    );
    expect(withProgress.content[0].text).toBe("ok");
    expect(seen).toEqual([
      { progress: 1, total: 2, message: "half" },
      { progress: 2, total: 2, message: "done" },
    ]);

    const without: any = await client.callTool({ name: "slowEcho", arguments: {} });
    expect(without.content[0].text).toBe("ok");
    expect(seen).toHaveLength(2);
    await server.close();
  });
});
