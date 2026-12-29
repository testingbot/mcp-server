import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import { openBrowserCommand } from "../../src/tools/auth.js";
import {
  loadFromCredentialsFile,
  parseCredentialsIni,
  writeCredentialsFile,
} from "../../src/lib/credentials.js";
import { parseToolFilter } from "../../src/lib/toolsets.js";
import { TunnelManager, type TunnelProcessLike } from "../../src/lib/tunnel-manager.js";
import { TestingBotMcpServer } from "../../src/server-factory.js";

describe("openBrowserCommand (Windows & scheme hardening)", () => {
  it("uses rundll32 on win32 instead of cmd /c start so & query params are not executed", () => {
    const url = "https://testingbot.com/auth?port=1234&identifier=testingbot-mcp&state=abc";
    expect(openBrowserCommand(url, "win32")).toEqual({
      cmd: "rundll32",
      args: ["url.dll,FileProtocolHandler", url],
    });
    expect(openBrowserCommand(url, "darwin")).toEqual({ cmd: "open", args: [url] });
    expect(openBrowserCommand(url, "linux")).toEqual({ cmd: "xdg-open", args: [url] });
  });

  it("rejects non-http(s) URLs", () => {
    expect(openBrowserCommand("javascript:alert(1)", "win32")).toBeNull();
    expect(openBrowserCommand("file:///etc/passwd", "darwin")).toBeNull();
    expect(openBrowserCommand("not a url", "linux")).toBeNull();
  });
});

describe("credentials INI parsing & atomic write hardening", () => {
  let tmpDir: string;
  let origConfigDir: string | undefined;
  let origProfile: string | undefined;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "tb-creds-hardening-"));
    origConfigDir = process.env.TESTINGBOT_CONFIG_DIR;
    origProfile = process.env.TESTINGBOT_PROFILE;
    process.env.TESTINGBOT_CONFIG_DIR = tmpDir;
    delete process.env.TESTINGBOT_PROFILE;
  });

  afterEach(() => {
    if (origConfigDir === undefined) delete process.env.TESTINGBOT_CONFIG_DIR;
    else process.env.TESTINGBOT_CONFIG_DIR = origConfigDir;
    if (origProfile === undefined) delete process.env.TESTINGBOT_PROFILE;
    else process.env.TESTINGBOT_PROFILE = origProfile;
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("uses null-prototype maps and merges duplicate sections", () => {
    const parsed = parseCredentialsIni("[default]\nkey = k1\n[default]\nsecret = s1\n");
    expect(Object.getPrototypeOf(parsed)).toBeNull();
    expect(parsed.default).toEqual({ key: "k1", secret: "s1" });
    expect(parsed.constructor).toBeUndefined();
  });

  it("strips newlines to prevent INI injection and leaves no temp files", () => {
    const p = writeCredentialsFile({
      client_key: "key1\n[injected]\nkey = evil",
      client_secret: "sec1\r\n",
      user: { email: "user@example.com\n[evil]\nkey = bad" },
    });
    const raw = readFileSync(p, "utf8");
    expect(Object.keys(parseCredentialsIni(raw))).toEqual(["default"]);
    expect(raw).not.toMatch(/^\[injected\]/m);
    expect(raw).not.toMatch(/^\[evil\]/m);
    expect(readdirSync(tmpDir)).toEqual(["credentials"]);
    expect(loadFromCredentialsFile()).toEqual({
      key: "key1[injected]key = evil",
      secret: "sec1",
    });
  });
});

describe("parseToolFilter hardening", () => {
  it("rejects Object.prototype property names like constructor and __proto__", () => {
    expect(() => parseToolFilter({ TESTINGBOT_TOOLSETS: "constructor" }, [])).toThrow(
      /Unknown toolset/
    );
    expect(() => parseToolFilter({ TESTINGBOT_TOOLSETS: "__proto__" }, [])).toThrow(
      /Unknown toolset/
    );
  });

  it("does not consume --read-only as the value of --toolsets", () => {
    const f = parseToolFilter({}, ["--toolsets", "--read-only"]);
    expect(f.toolsets).toBeNull();
    expect(f.readOnly).toBe(true);
  });
});

describe("TestingBotMcpServer hardening", () => {
  it("throws ProtocolError(InvalidParams) for unknown tools and prototype keys", async () => {
    const server = new TestingBotMcpServer({}, { "testingbot-key": "k", "testingbot-secret": "s" });
    for (const bad of ["nonexistent_tool", "toString", "constructor"]) {
      await expect(server.handleToolCall(bad, {})).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof ProtocolError && err.code === ProtocolErrorCode.InvalidParams
      );
    }
  });

  it("allows local-only tools like maestroCheatSheet in degraded mode without credentials", async () => {
    const server = new TestingBotMcpServer({}, { "testingbot-key": "", "testingbot-secret": "" });
    const res = await server.handleToolCall("maestroCheatSheet", {});
    expect(res.isError).toBeUndefined();
    expect(res.content[0].text).toContain("Maestro");
  });
});

describe("TunnelManager shutdown hardening", () => {
  it("rejects new starts after stopAll() and handles synchronous throw from process.close()", async () => {
    const fakeProc: TunnelProcessLike = {
      exitCode: null,
      signalCode: null,
      close() {
        throw new Error("already dead");
      },
    };
    const tm = new TunnelManager(async () => ({
      downloadAndRunAsync: async () => fakeProc,
    }));
    await tm.start({ apiKey: "k", apiSecret: "s", tunnelIdentifier: "t1" });
    await expect(tm.stop("t1")).resolves.toBe(true);

    await tm.stopAll();
    await expect(tm.start({ apiKey: "k", apiSecret: "s", tunnelIdentifier: "t2" })).rejects.toThrow(
      /shutting down/i
    );
  });
});
