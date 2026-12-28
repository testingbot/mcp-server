// MCP Tasks extension on the stdio server: analyzeTestFailure answers a client
// that supports tasks with a task to poll, and every other client as before.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Client, InMemoryTransport, type ClientOptions } from "@modelcontextprotocol/client";
import { TasksClientExtension } from "@modelcontextprotocol/client/ext/tasks";
import { TestingBotMcpServer } from "../src/server-factory.js";

vi.mock("@testingbot/automation-mcp", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@testingbot/automation-mcp")>()),
  addAutomationTools: vi.fn(async () => ({ tools: {}, shutdown: vi.fn() })),
}));
// The analysis poll interval is 3 s; make it a few milliseconds.
vi.mock("../src/lib/utils.js", async (orig) => ({
  ...(await orig<typeof import("../src/lib/utils.js")>()),
  sleep: vi.fn(() => new Promise((r) => setTimeout(r, 5))),
}));

const TASKS = "io.modelcontextprotocol/tasks";
const complete = {
  session_id: "abc123",
  status: "complete",
  category: "element_not_found",
  owner_class: "application",
  confidence: 86,
  confidence_band: "high",
  sections: { summary: "The Pay button never appeared." },
};
const api = { getUserInfo: vi.fn().mockResolvedValue({}), request: vi.fn() };

async function connect(options: ClientOptions, withTasks: boolean) {
  const server = new TestingBotMcpServer(api, { "testingbot-key": "k", "testingbot-secret": "s" });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  server.serve(serverSide);
  const tasks = new TasksClientExtension();
  const client = new Client(
    { name: "t", version: "1" },
    { ...options, ...(withTasks ? { extensions: [tasks] } : {}) }
  );
  await client.connect(clientSide);
  return { server, client, tasks };
}
const MODERN: ClientOptions = { versionNegotiation: { mode: "auto" } };
const call = { name: "analyzeTestFailure", arguments: { sessionId: "abc123" } };

describe("stdio tasks extension", () => {
  beforeEach(() => {
    api.request.mockReset();
  });

  it("advertises the extension", async () => {
    const { server, client } = await connect(MODERN, true);
    expect(client.getServerCapabilities()?.extensions).toHaveProperty([TASKS]);
    await server.close();
  });

  it("answers a tasks client with a task that completes with the analysis", async () => {
    api.request
      .mockResolvedValueOnce({ status: "pending" })
      .mockResolvedValueOnce({ status: "running" })
      .mockResolvedValue(complete);
    const { server, tasks } = await connect(MODERN, true);

    const started = await tasks.callTool(call);
    expect(started.kind).toBe("task");
    if (started.kind !== "task") throw new Error("unreachable");
    expect(started.task.status).toBe("working");

    const seen: string[] = [];
    const done = await tasks.waitFor(started.task.taskId, {
      pollIntervalMs: 2,
      onUpdate: (t) => void seen.push(`${t.status}:${t.statusMessage ?? ""}`),
    });
    expect(done.status).toBe("completed");
    if (done.status !== "completed") throw new Error("unreachable");
    const text = (done.result as any).content[0].text as string;
    expect(text).toContain("**Status**: complete");
    expect(text).toContain("The Pay button never appeared.");
    expect((done.result as any).isError).toBeFalsy();
    expect(seen.some((s) => s.startsWith("working:AI analysis"))).toBe(true);
    await server.close();
  });

  it("stops polling TestingBot when the client cancels the task", async () => {
    api.request.mockResolvedValue({ status: "running" });
    const { server, tasks } = await connect(MODERN, true);
    const started = await tasks.callTool(call);
    if (started.kind !== "task") throw new Error("expected a task");

    await tasks.cancel(started.task.taskId);
    const ended = await tasks.waitFor(started.task.taskId, { pollIntervalMs: 2 });
    expect(ended.status).toBe("cancelled");

    await new Promise((r) => setTimeout(r, 40));
    const calls = api.request.mock.calls.length;
    await new Promise((r) => setTimeout(r, 60));
    expect(api.request.mock.calls.length).toBe(calls);
    await server.close();
  });

  it("ends the task with a tool error when the work fails", async () => {
    api.request
      .mockResolvedValueOnce({ status: "pending" })
      .mockRejectedValue(new Error("API unreachable"));
    const { server, tasks } = await connect(MODERN, true);
    const started = await tasks.callTool(call);
    if (started.kind !== "task") throw new Error("expected a task");
    const done = await tasks.waitFor(started.task.taskId, { pollIntervalMs: 2 });
    expect(done.status).toBe("completed");
    if (done.status !== "completed") throw new Error("unreachable");
    expect((done.result as any).isError).toBe(true);
    expect((done.result as any).content[0].text).toContain("API unreachable");
    await server.close();
  });

  it("returns a plain result when the analysis is already there", async () => {
    api.request.mockResolvedValue(complete);
    const { server, tasks } = await connect(MODERN, true);
    const out = await tasks.callTool(call);
    expect(out.kind).toBe("result");
    await server.close();
  });

  it("returns a plain result when the caller does not want to wait", async () => {
    api.request.mockResolvedValue({ status: "pending" });
    const { server, tasks } = await connect(MODERN, true);
    const out = await tasks.callTool({
      name: "analyzeTestFailure",
      arguments: { sessionId: "abc123", waitSeconds: 0 },
    });
    expect(out.kind).toBe("result");
    await server.close();
  });

  it.each([
    ["a 2026-07-28 client without the extension", MODERN, false],
    ["a 2025-11-25 client", {}, false],
    ["a 2025-11-25 client that has the extension", {}, true],
  ])("waits in the call as before for %s", async (_label, options, withTasks) => {
    api.request
      .mockResolvedValueOnce({ status: "pending" })
      .mockResolvedValueOnce({ status: "running" })
      .mockResolvedValue(complete);
    const { server, client } = await connect(options as ClientOptions, withTasks as boolean);
    const result: any = await client.callTool(call);
    expect(result.resultType ?? "complete").toBe("complete");
    expect(result.content[0].text).toContain("**Status**: complete");
    await server.close();
  });

  it("other tools are unaffected for a tasks client", async () => {
    const { server, tasks } = await connect(MODERN, true);
    const out = await tasks.callTool({ name: "nope", arguments: {} }).catch((e) => e);
    expect(String(out?.message ?? out?.kind)).toMatch(/Tool not found|result/);
    await server.close();
  });
});
