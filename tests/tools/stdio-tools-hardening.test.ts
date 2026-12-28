import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { unzipSync } from "fflate";
import { isPrivateUrl, validateHttpUrl } from "../../src/lib/utils.js";
import { AppAutomateClient } from "../../src/lib/app-automate-client.js";
import { matchesAnyGlob } from "../../src/tools/project.js";
import { compareVersions } from "../../src/tools/live.js";
import addMaestroTools from "../../src/tools/maestro.js";
import addStorageTools from "../../src/tools/storage.js";
import addTestTools from "../../src/tools/tests.js";
import addTunnelTools from "../../src/tools/tunnels.js";
import addBrowserTools from "../../src/tools/browsers.js";
import addUserTools from "../../src/tools/user.js";
import addCdpTools from "../../src/tools/cdp.js";
import addLiveTools from "../../src/tools/live.js";

const host = {
  tool: (name: string, description: string, schema: any, handler: any) => ({
    name,
    description,
    schema,
    handler,
  }),
};
const cfg = { "testingbot-key": "k", "testingbot-secret": "s" };

describe("validateHttpUrl & isPrivateUrl SSRF hardening", () => {
  it("restricts validateHttpUrl to http/https schemes", () => {
    expect(validateHttpUrl("https://example.com")).toBe(true);
    expect(validateHttpUrl("http://localhost:3000")).toBe(true);
    expect(validateHttpUrl("javascript:alert(1)")).toBe(false);
    expect(validateHttpUrl("file:///etc/passwd")).toBe(false);
    expect(validateHttpUrl("data:text/html,hi")).toBe(false);
  });

  it("detects ::, IPv4-mapped IPv6, trailing-dot localhost, and CGNAT", () => {
    expect(isPrivateUrl("http://[::]/")).toBe(true);
    expect(isPrivateUrl("http://[::ffff:127.0.0.1]/")).toBe(true);
    expect(isPrivateUrl("http://[::ffff:169.254.169.254]/")).toBe(true);
    expect(isPrivateUrl("http://localhost./")).toBe(true);
    expect(isPrivateUrl("http://app.local./")).toBe(true);
    expect(isPrivateUrl("http://100.64.0.1/")).toBe(true);
    expect(isPrivateUrl("https://example.com/")).toBe(false);
  });

  it("uploadRemoteFile blocks IPv4-mapped IPv6 metadata URLs", async () => {
    const tools = addStorageTools(host, { uploadRemoteFile: vi.fn() }, cfg);
    const res = await tools.uploadRemoteFile.handler({
      remoteUrl: "http://[::ffff:169.254.169.254]/latest/meta-data/",
    });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/not allowed/i);
  });
});

describe("AppAutomateClient.submitForm & findRunsByBuildName", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("throws HTTP status error when submitForm gets a non-2xx response", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tb-aa-"));
    const apk = join(dir, "app.apk");
    writeFileSync(apk, "fake-apk");
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("<html>502 Bad Gateway</html>", { status: 502 })
    );
    try {
      const client = new AppAutomateClient(cfg);
      await expect(client.uploadApp(apk)).rejects.toThrow(/HTTP 502/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects empty or path-traversal build names", async () => {
    const client = new AppAutomateClient(cfg);
    await expect(client.findRunsByBuildName("..")).rejects.toThrow(/Invalid buildName/);
    await expect(client.findRunsByBuildName(".")).rejects.toThrow(/Invalid buildName/);
    await expect(client.findRunsByBuildName("   ")).rejects.toThrow(/Invalid buildName/);
  });
});

describe("project.ts glob matching & live.ts version comparison & aliases", () => {
  it("matchesAnyGlob matches direct children for **/ globs", () => {
    expect(matchesAnyGlob(".maestro/login.yaml", [".maestro/**/*.yaml"])).toBe(true);
    expect(matchesAnyGlob(".maestro/sub/login.yaml", [".maestro/**/*.yaml"])).toBe(true);
    expect(matchesAnyGlob("login.spec.ts", ["**/*.spec.ts"])).toBe(true);
    expect(matchesAnyGlob("e2e/login.spec.ts", ["**/*.spec.ts"])).toBe(true);
  });

  it("compareVersions does not coerce non-numeric strings to 0", () => {
    expect(compareVersions("16.0", "16")).toBe(0);
    expect(compareVersions("16.1", "16.0")).toBeGreaterThan(0);
    expect(Number.isNaN(compareVersions("beta", "foo"))).toBe(true);
    expect(Number.isNaN(compareVersions("0", "invalid"))).toBe(true);
  });

  it("assigns readOnlyHint annotations to hidden live-session aliases", () => {
    const tools = addLiveTools(host, {}, cfg);
    expect(tools.startDesktopLiveSession.hidden).toBe(true);
    expect(tools.startDesktopLiveSession.annotations?.readOnlyHint).toBe(true);
    expect(tools.startMobileLiveSession.hidden).toBe(true);
    expect(tools.startMobileLiveSession.annotations?.readOnlyHint).toBe(true);
  });
});

describe("maestro.ts outcomes & bounded flow collection", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("does not misreport WAITING/CANCELLED Maestro runs or flows as FAILED", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      const u = String(url);
      if (u.endsWith("/junit_report")) return new Response("<testsuite/>", { status: 200 });
      if (u.includes("/flow/")) {
        return new Response(
          JSON.stringify({ id: 9, name: "login.yaml", status: "WAITING", success: 0 }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ id: 7, status: "CANCELLED", success: 0, flows: [] }), {
        status: 200,
      });
    });
    const tools = addMaestroTools(host, {}, cfg);
    const runRes = await tools.getMaestroRunResults.handler({ projectId: 1, runId: 7 });
    expect(runRes.content[0].text).toContain("CANCELLED");
    expect(runRes.content[0].text).not.toContain("FAILED ❌");
    expect(runRes.content[0].text).toContain('<untrusted-content source="log"');

    const flowRes = await tools.getMaestroFlowDetails.handler({
      projectId: 1,
      runId: 7,
      flowId: 9,
    });
    expect(flowRes.content[0].text).toContain("WAITING");
    expect(flowRes.content[0].text).not.toContain("FAILED ❌");
  });

  it("skips node_modules and .git when collecting YAML flows", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tb-maestro-dir-"));
    mkdirSync(join(dir, ".git"), { recursive: true });
    mkdirSync(join(dir, "node_modules/pkg"), { recursive: true });
    writeFileSync(join(dir, ".git/bad.yaml"), "appId: evil");
    writeFileSync(join(dir, "node_modules/pkg/bad.yaml"), "appId: evil");
    writeFileSync(join(dir, "login.yaml"), "appId: com.example");
    // A folder called build or dist can hold flows: those are uploaded.
    mkdirSync(join(dir, "build"), { recursive: true });
    writeFileSync(join(dir, "build/checkout.yaml"), "appId: com.example");

    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(JSON.stringify({ id: 12 }), { status: 200 }));
    try {
      const tools = addMaestroTools(host, {}, cfg);
      const res = await tools.uploadMaestroFlows.handler({ projectId: 1, flowsPath: dir });
      expect(res.isError).toBeUndefined();
      const form = fetchMock.mock.calls.at(-1)![1]!.body as FormData;
      const zip = [...form.values()].find((v) => typeof v !== "string") as Blob;
      const names = Object.keys(unzipSync(new Uint8Array(await zip.arrayBuffer()))).sort();
      expect(names).toEqual(["build/checkout.yaml", "login.yaml"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("tests, tunnels, browsers, user, cdp validation & guards", () => {
  it("rejects empty sanitized sessionId and handles non-string step.response / invalid step.time", async () => {
    const api = {
      getTestDetails: vi.fn().mockResolvedValue({
        session_id: "s1",
        status_message: "assert failed",
        logs: { appium: "https://logs/appium.log" },
        steps: [{ command: "click", response: { ok: true }, time: "not-a-date" }],
      }),
      deleteTest: vi.fn(),
    };
    const tools = addTestTools(host, api, cfg);
    const emptyDel = await tools.deleteTest.handler({ sessionId: "///" });
    expect(emptyDel.isError).toBe(true);
    expect(api.deleteTest).not.toHaveBeenCalled();

    const details = await tools.getTestDetails.handler({ sessionId: "s1" });
    expect(details.isError).toBeUndefined();
    expect(details.content[0].text).toContain("Appium Log");
    expect(details.content[0].text).toContain('{"ok":true}');
    expect(details.content[0].text).toContain('<untrusted-content source="log"');
  });

  it("rejects invalid tunnelId, empty updateUserInfo, missing cdp_url, and undefined catalog", async () => {
    const tunnelTools = addTunnelTools(host, { deleteTunnel: vi.fn() }, cfg);
    const badTunnel = await tunnelTools.deleteTunnel.handler({ tunnelId: "../user" });
    expect(badTunnel.isError).toBe(true);

    const browserTools = addBrowserTools(
      host,
      { getBrowsers: async () => undefined, getDevices: async () => undefined },
      cfg
    );
    expect((await browserTools.getBrowsers.handler({})).isError).toBeUndefined();
    expect((await browserTools.getDevices.handler({})).isError).toBeUndefined();

    const userTools = addUserTools(host, { updateUserInfo: vi.fn() }, cfg);
    expect((await userTools.updateUserInfo.handler({})).isError).toBe(true);

    const cdpTools = addCdpTools(host, { createSession: async () => ({ session_id: "x" }) }, cfg);
    const cdpRes = await cdpTools.createCdpSession.handler({
      browserName: "chrome",
      platform: "WIN11",
    });
    expect(cdpRes.isError).toBe(true);
    expect(cdpRes.content[0].text).toMatch(/CDP URL for session x\. Stop it with stopTest/);
  });
});
