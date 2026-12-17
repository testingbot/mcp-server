import { describe, it, expect, vi, beforeEach } from "vitest";
import addBrowserTools, { collapseVersions } from "../../src/tools/browsers.js";

describe("Browser Tools", () => {
  let serverMock: any;
  let testingBotApiMock: any;
  let configMock: any;

  beforeEach(() => {
    vi.clearAllMocks();

    serverMock = {
      tool: vi.fn((name, desc, schema, handler) => {
        return { name, desc, schema, handler };
      }),
    };

    testingBotApiMock = {
      getBrowsers: vi.fn(),
      getDevices: vi.fn(),
    };

    configMock = {
      "testingbot-key": "test-key",
      "testingbot-secret": "test-secret",
    };
  });

  describe("getBrowsers", () => {
    it("should register getBrowsers tool", () => {
      const tools = addBrowserTools(serverMock, testingBotApiMock, configMock);

      expect(tools.getBrowsers).toBeDefined();
      expect(tools.getBrowsers.name).toBe("getBrowsers");
    });

    it("should fetch and format browser list", async () => {
      const mockBrowsers = [
        {
          browserName: "chrome",
          version: "120",
          platform: "WIN11",
        },
        {
          browserName: "firefox",
          version: "119",
          platform: "MAC",
        },
      ];

      testingBotApiMock.getBrowsers.mockResolvedValue(mockBrowsers);

      const tools = addBrowserTools(serverMock, testingBotApiMock, configMock);
      const result = await tools.getBrowsers.handler({});

      expect(testingBotApiMock.getBrowsers).toHaveBeenCalledWith();
      expect(result.content[0].text).toContain("chrome");
      expect(result.content[0].text).toContain("firefox");
      expect(result.content[0].text).toContain("WIN11");
    });

    it("filters web vs mobile locally (the API's own type is the protocol)", async () => {
      testingBotApiMock.getBrowsers.mockResolvedValue([
        { name: "chrome", platform: "WIN11", version: "140" },
        {
          name: "chrome",
          platform: "ANDROID",
          version: "14.0",
          deviceName: "Pixel 8",
          browser_id: 5466,
        },
      ]);
      const tools = addBrowserTools(serverMock, testingBotApiMock, configMock);

      const mobile = (await tools.getBrowsers.handler({ type: "mobile" })).content[0].text;
      expect(testingBotApiMock.getBrowsers).toHaveBeenCalledWith();
      expect(mobile).toContain("Pixel 8");
      // Browser IDs are in the detailed listing.
      const detailed = (await tools.getBrowsers.handler({ type: "mobile", format: "detailed" }))
        .content[0].text;
      expect(detailed).toContain("5466");
      expect(mobile).not.toContain("WIN11");

      const web = (await tools.getBrowsers.handler({ type: "web" })).content[0].text;
      expect(web).toContain("WIN11");
      expect(web).not.toContain("Pixel 8");
    });

    it("should handle errors gracefully", async () => {
      testingBotApiMock.getBrowsers.mockRejectedValue(new Error("API Error"));

      const tools = addBrowserTools(serverMock, testingBotApiMock, configMock);
      const result = await tools.getBrowsers.handler({});

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("Failed to get browsers");
    });
  });

  describe("getDevices", () => {
    it("should register getDevices tool", () => {
      const tools = addBrowserTools(serverMock, testingBotApiMock, configMock);

      expect(tools.getDevices).toBeDefined();
      expect(tools.getDevices.name).toBe("getDevices");
    });

    it("should fetch and format device list", async () => {
      const mockDevices = [
        {
          id: "device-1",
          name: "iPhone 14",
          platform: "iOS",
          version: "16.0",
          available: true,
        },
        {
          id: "device-2",
          name: "Samsung Galaxy S23",
          platform: "Android",
          version: "13.0",
          available: false,
        },
      ];

      testingBotApiMock.getDevices.mockResolvedValue(mockDevices);

      const tools = addBrowserTools(serverMock, testingBotApiMock, configMock);
      const result = await tools.getDevices.handler();

      expect(testingBotApiMock.getDevices).toHaveBeenCalled();
      expect(result.content[0].text).toContain("iPhone 14");
      expect(result.content[0].text).toContain("Samsung Galaxy S23");
      expect(result.content[0].text).toContain("iPhone 14 · iOS 16.0 · ID device-1 · available");
      expect(result.content[0].text).toContain(
        "Samsung Galaxy S23 · Android 13.0 · ID device-2 · in use"
      );
    });

    it("accepts the platform filter in any case, as startSession spells it", async () => {
      testingBotApiMock.getDevices.mockResolvedValue([
        { id: "d1", name: "iPhone 14", platform: "iOS", version: "16.0", available: true },
        { id: "d2", name: "Galaxy S23", platform: "Android", version: "13.0", available: true },
      ]);
      const tools = addBrowserTools(serverMock, testingBotApiMock, configMock);
      const { z } = await import("zod");
      const schema = z.object(tools.getDevices.schema);
      for (const platform of ["iOS", "ios", "IOS"]) {
        expect(schema.safeParse({ platform }).success).toBe(true);
        const text = (await tools.getDevices.handler({ platform })).content[0].text;
        expect(text).toContain("iPhone 14");
        expect(text).not.toContain("Galaxy S23");
      }
      expect(schema.safeParse({ platform: "windows" }).success).toBe(false);
    });

    it("should handle errors gracefully", async () => {
      testingBotApiMock.getDevices.mockRejectedValue(new Error("API Error"));

      const tools = addBrowserTools(serverMock, testingBotApiMock, configMock);
      const result = await tools.getDevices.handler();

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("Failed to get devices");
    });
  });
});

describe("browser catalog size and filters", () => {
  // The real catalog: every version of every browser on every platform.
  const catalog: any[] = [];
  for (const platform of ["WIN11", "WIN10", "SEQUOIA", "SONOMA", "LINUX", "VISTA"]) {
    for (const name of ["googlechrome", "firefox", "microsoftedge", "opera"]) {
      for (let v = 40; v <= 159; v++)
        catalog.push({ name, platform, version: String(v), browser_id: 10000 + v });
      catalog.push({ name, platform, version: "beta", browser_id: 1 });
    }
  }
  for (let i = 0; i < 120; i++) {
    catalog.push({
      name: "safari",
      platform: "SONOMA",
      platformName: "iOS",
      deviceName: `iPhone ${i}`,
      version: "18.0",
      browser_id: 20000 + i,
    });
    catalog.push({
      name: "chrome",
      platform: "ANDROID",
      platformName: "Android",
      deviceName: `Pixel ${i}`,
      version: "15.0",
      browser_id: 30000 + i,
    });
  }
  const tools = () =>
    addBrowserTools(
      {
        tool: (name: string, desc: string, schema: any, handler: any) => ({ name, desc, handler }),
      },
      { getBrowsers: async () => catalog },
      { "testingbot-key": "", "testingbot-secret": "", hosted: true }
    );
  const run = async (args: any) => (await tools().getBrowsers.handler(args)).content[0].text;

  it("folds versions into ranges and stays small by default", async () => {
    const all = await run({});
    expect(all.length).toBeLessThan(20_000);
    expect(all).toContain("- WIN11: chrome beta, 159-40");
    // Hosted text points at startSession, never a local-only tool.
    expect(all).toContain("startSession");
    expect(all).not.toMatch(/tb_openBrowser|createCdpSession/);
  });

  it("filters by platform family, OS code, browser alias and device", async () => {
    const mac = await run({ platform: "mac", browserName: "edge" });
    expect(mac).toContain("SEQUOIA: microsoftedge");
    expect(mac).not.toContain("WIN11");
    expect(mac).not.toContain("iPhone");
    const win = await run({ platform: "windows", browserName: "chrome" });
    expect(win).toContain("VISTA: chrome");
    expect(win).not.toContain("firefox");
    expect(await run({ platform: "ios", deviceName: "iPhone 12" })).toMatch(/iPhone 12: iOS 18\.0/);
    expect(await run({ platform: "nope" })).toMatch(/Nothing matches/);
  });

  it("caps the detailed listing and says how to narrow it", async () => {
    const detailed = await run({ format: "detailed" });
    expect(detailed.length).toBeLessThan(20_000);
    expect(detailed).toMatch(/more lines not shown\. Narrow/);
    expect(await run({ format: "detailed", platform: "WIN11", browserName: "firefox" })).toContain(
      "browser ID 10159"
    );
  });

  it("collapses versions newest first", () => {
    expect(collapseVersions(["1", "2", "3", "5", "beta", "17.0", "16.4", "16.10"])).toBe(
      "beta, 5, 3-1, 17.0, 16.10, 16.4"
    );
  });
});
