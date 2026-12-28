import { z } from "zod";
import { mobileOs as mobileOsSchema, normalizeMobileOs } from "../lib/mobile-os.js";
import { TestingBotConfig } from "../lib/types.js";
import { handleMCPError } from "../lib/utils.js";
import { browserTool, isHosted } from "../lib/mode-text.js";
import logger from "../lib/logger.js";

// The browser catalog has over 5,000 entries (every version on every
// platform); listed one by one it is ~400 KB, far too much for a chat. By
// default it is folded to one line per browser and platform (desktop) or per
// device and browser (mobile), with the versions collapsed, and capped.
export const MAX_LIST_CHARS = 16_000;

// The catalog's names for a browser, by the name a WebDriver session takes.
const BROWSER_ALIASES: Record<string, string[]> = {
  chrome: ["chrome", "googlechrome"],
  edge: ["microsoftedge", "edge"],
  microsoftedge: ["microsoftedge", "edge"],
  ie: ["iexplore", "internet explorer"],
  "internet explorer": ["iexplore", "internet explorer"],
  iexplore: ["iexplore", "internet explorer"],
};
const DISPLAY_NAME: Record<string, string> = {
  googlechrome: "chrome",
  iexplore: "internet explorer",
};

type CatalogEntry = {
  name?: string;
  browserName?: string;
  platform?: string;
  os?: string;
  platformName?: string;
  version?: string | number;
  browserVersion?: string;
  deviceName?: string;
  device?: string;
  browser_id?: number;
};

const browserOf = (b: CatalogEntry) => String(b.name || b.browserName || "").toLowerCase();
const displayBrowser = (b: CatalogEntry) => DISPLAY_NAME[browserOf(b)] ?? browserOf(b);
const platformOf = (b: CatalogEntry) => String(b.platform || b.os || "");
const versionOf = (b: CatalogEntry) => String(b.version ?? b.browserVersion ?? "");
const deviceOf = (b: CatalogEntry) => b.deviceName || b.device || "";

const isWindows = (code: string) => /^(WIN|VISTA|XP)/i.test(code);
const isLinux = (code: string) => /^LINUX/i.test(code);

// Does a catalog entry run on the platform the caller asked for? Accepts an OS
// code (WIN11, SEQUOIA), a family (windows, mac, linux) or a mobile OS.
export function matchesPlatform(b: CatalogEntry, wanted: string): boolean {
  const w = wanted.trim().toLowerCase();
  if (!w) return true;
  const code = platformOf(b);
  const mobileOs = String(b.platformName || "").toLowerCase();
  const mobile = Boolean(deviceOf(b));
  if (w === "android" || w === "ios" || w === "tvos") return mobileOs === w;
  if (w === "windows") return !mobile && isWindows(code);
  if (w === "linux") return !mobile && isLinux(code);
  if (w === "mac" || w === "macos" || w === "osx")
    return !mobile && !isWindows(code) && !isLinux(code);
  return code.toLowerCase() === w || (w.length >= 3 && code.toLowerCase().includes(w));
}

export function matchesBrowser(b: CatalogEntry, wanted: string): boolean {
  const w = wanted.trim().toLowerCase();
  if (!w) return true;
  const names = BROWSER_ALIASES[w] ?? [w];
  return names.includes(browserOf(b));
}

// Newest first; runs of consecutive whole versions fold into "36-159".
export function collapseVersions(versions: string[]): string {
  const uniq = [...new Set(versions.filter((v) => v !== ""))];
  const ints = uniq
    .filter((v) => /^\d+$/.test(v))
    .map(Number)
    .sort((a, b) => b - a);
  const named = uniq.filter((v) => !/^\d+$/.test(v));
  const dotted = named
    .filter((v) => /^\d+(\.\d+)+$/.test(v))
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  const words = named.filter((v) => !/^\d+(\.\d+)+$/.test(v)).sort();
  const runs: string[] = [];
  for (let i = 0; i < ints.length;) {
    let j = i;
    while (j + 1 < ints.length && ints[j + 1] === ints[j] - 1) j++;
    runs.push(j - i >= 2 ? `${ints[i]}-${ints[j]}` : ints.slice(i, j + 1).join(", "));
    i = j + 1;
  }
  return [...words, ...runs, ...dotted].join(", ");
}

// Keep a listing under `max` characters, saying what was left out and how to
// narrow it down.
export function capLines(lines: string[], max: number, narrowHint: string): string {
  const out: string[] = [];
  let size = 0;
  for (let i = 0; i < lines.length; i++) {
    if (size + lines[i].length + 1 > max) {
      out.push(`… ${lines.length - i} more lines not shown. ${narrowHint}`);
      break;
    }
    out.push(lines[i]);
    size += lines[i].length + 1;
  }
  return out.join("\n");
}

export function formatBrowserCatalog(
  entries: CatalogEntry[],
  format: "compact" | "detailed",
  narrowHint: string
): string {
  const desktop = entries.filter((b) => !deviceOf(b));
  const mobile = entries.filter((b) => deviceOf(b));
  const lines: string[] = [];
  if (format === "detailed") {
    for (const b of desktop) {
      lines.push(
        `- ${displayBrowser(b)} ${versionOf(b)} · ${platformOf(b)}${b.browser_id ? ` · browser ID ${b.browser_id}` : ""}`
      );
    }
    for (const b of mobile) {
      lines.push(
        `- ${deviceOf(b)} · ${b.platformName || platformOf(b)} ${versionOf(b)} · ${displayBrowser(b)}${/^REAL_/i.test(platformOf(b)) ? " · real device" : ""}${b.browser_id ? ` · browser ID ${b.browser_id}` : ""}`
      );
    }
    return capLines(lines, MAX_LIST_CHARS, narrowHint);
  }
  if (desktop.length) {
    lines.push("Desktop (platform code: browser: versions, newest first):");
    const groups = new Map<string, string[]>();
    for (const b of desktop) {
      const key = `${platformOf(b)}\u0000${displayBrowser(b)}`;
      groups.set(key, [...(groups.get(key) ?? []), versionOf(b)]);
    }
    for (const [key, versions] of [...groups].sort(([a], [b]) => a.localeCompare(b))) {
      const [platform, browser] = key.split("\u0000");
      lines.push(`- ${platform}: ${browser} ${collapseVersions(versions)}`);
    }
  }
  if (mobile.length) {
    if (lines.length) lines.push("");
    lines.push("Mobile emulators/simulators (device: OS versions · browser):");
    const groups = new Map<string, string[]>();
    for (const b of mobile) {
      const real = /^REAL_/i.test(platformOf(b)) ? " (real device)" : "";
      const key = `${deviceOf(b)}\u0000${b.platformName || platformOf(b)}\u0000${displayBrowser(b)}${real}`;
      groups.set(key, [...(groups.get(key) ?? []), versionOf(b)]);
    }
    for (const [key, versions] of groups) {
      const [device, os, browser] = key.split("\u0000");
      lines.push(`- ${device}: ${os} ${collapseVersions(versions)} · ${browser}`);
    }
  }
  return capLines(lines, MAX_LIST_CHARS, narrowHint);
}

export default function addBrowserTools(server: any, testingBotApi: any, config: TestingBotConfig) {
  const tools: Record<string, any> = {};
  const hosted = isHosted(config);
  const users = hosted
    ? "startSession or takeScreenshot"
    : "tb_openBrowser, createCdpSession or takeScreenshot";

  tools.getBrowsers = server.tool(
    "getBrowsers",
    `List the browsers, versions and platforms (and mobile emulators/simulators) TestingBot can run tests on. Read-only. Use it to pick \`browserName\` / \`platform\` / \`version\` values for ${users}. Folded to one line per browser and platform with versions collapsed (e.g. "WIN11: chrome 100-159"). Narrow with \`platform\` (an OS code like WIN11 or SEQUOIA, or windows, mac, linux, android, ios), \`browserName\`, \`deviceName\`, or \`type\` (web or mobile). \`format: "detailed"\` lists each entry with its browser ID. Physical devices: getDevices.`,
    {
      type: z
        .enum(["web", "mobile"])
        .optional()
        .describe("Desktop browsers only (web) or emulators/simulators only (mobile)"),
      platform: z
        .string()
        .optional()
        .describe(
          "Only this platform: an OS code from this list (e.g. WIN11, WIN10, SEQUOIA, SONOMA, LINUX), or windows, mac, linux, android, ios. Case-insensitive."
        ),
      browserName: z
        .string()
        .optional()
        .describe("Only this browser: chrome, firefox, edge, safari, opera, ie."),
      deviceName: z
        .string()
        .optional()
        .describe(
          "Only emulators/simulators whose name contains this, e.g. 'iPhone 16' or 'Pixel'."
        ),
      format: z
        .enum(["compact", "detailed"])
        .optional()
        .describe(
          "compact (default): one line per browser and platform, versions collapsed. detailed: one line per entry with its browser ID, capped; combine with filters."
        ),
    },
    async (args: {
      type?: "web" | "mobile";
      platform?: string;
      browserName?: string;
      deviceName?: string;
      format?: "compact" | "detailed";
    }) => {
      try {
        logger.info({ ...args }, "Fetching browsers");

        // The API's own `type` parameter is the automation protocol
        // (webdriver / rc), not web vs mobile, and rejects these values. Fetch
        // the WebDriver catalog and filter here: mobile entries name a device.
        const catalog = await testingBotApi.getBrowsers();
        if (!Array.isArray(catalog)) {
          return {
            content: [
              {
                type: "text",
                text: (JSON.stringify(catalog, null, 2) ?? String(catalog)).slice(
                  0,
                  MAX_LIST_CHARS
                ),
              },
            ],
          };
        }
        const device = args.deviceName?.trim().toLowerCase();
        const browsers = (catalog as CatalogEntry[]).filter(
          (b) =>
            (!args.type || Boolean(deviceOf(b)) === (args.type === "mobile")) &&
            (!args.platform || matchesPlatform(b, args.platform)) &&
            (!args.browserName || matchesBrowser(b, args.browserName)) &&
            (!device || deviceOf(b).toLowerCase().includes(device))
        );
        const filtered = Boolean(args.type || args.platform || args.browserName || device);
        const hint =
          "Narrow the list with platform (e.g. WIN11, mac, android), browserName or deviceName.";
        let text = `## Available Browsers\n\n${browsers.length} of ${catalog.length} catalog entries${filtered ? " match" : ""}.\n\n`;
        if (browsers.length === 0) {
          text += `Nothing matches these filters. Call getBrowsers with fewer filters (platform accepts an OS code such as WIN11, or windows, mac, linux, android, ios).`;
        } else {
          text += formatBrowserCatalog(browsers, args.format ?? "compact", hint);
          if (!filtered) text += `\n\n${hint}`;
          text += `\n\nStart a session with ${browserTool(config)}: desktop takes platform + browserName (+ version); an emulator/simulator takes platform Android or iOS, deviceName and its OS version.`;
        }
        return { content: [{ type: "text", text }] };
      } catch (error) {
        return handleMCPError("getBrowsers", error);
      }
    }
  );

  tools.getDevices = server.tool(
    "getDevices",
    `List TestingBot's physical (real) mobile devices, one line each: name, platform, OS version, ID and whether it is available right now. Read-only. Use it before requesting a real device (e.g. \`realDevice: true\` in ${browserTool(config)} or runMaestroTest) to choose a device that exists and is free. Filter with \`platform\` (android or ios), \`deviceName\` and \`availableOnly\`. Emulators and simulators are listed by getBrowsers.`,
    {
      platform: mobileOsSchema()
        .optional()
        .describe("Only Android or only iOS devices (any case)."),
      deviceName: z
        .string()
        .optional()
        .describe("Only devices whose name contains this, e.g. 'Galaxy' or 'iPhone 15'."),
      availableOnly: z.boolean().optional().describe("Only devices that are free right now."),
    },
    async (
      args: { platform?: "android" | "ios"; deviceName?: string; availableOnly?: boolean } = {}
    ) => {
      try {
        logger.info({ ...args }, "Fetching devices");

        const devices = await testingBotApi.getDevices();
        if (!Array.isArray(devices)) {
          return {
            content: [
              {
                type: "text",
                text: (JSON.stringify(devices, null, 2) ?? String(devices)).slice(
                  0,
                  MAX_LIST_CHARS
                ),
              },
            ],
            structuredContent: { total: 0, devices: [] },
          };
        }
        const name = args.deviceName?.trim().toLowerCase();
        // The /v1/devices endpoint returns `platform_name` (not `platform`).
        const os = (d: any) => String(d.platform_name || d.platform || "");
        const shown = devices.filter(
          (d: any) =>
            (!args.platform || os(d).toLowerCase() === normalizeMobileOs(args.platform)) &&
            (!name ||
              String(d.name ?? "")
                .toLowerCase()
                .includes(name)) &&
            (!args.availableOnly || d.available)
        );
        const lines = shown.map(
          (d: any) =>
            `- ${d.name} · ${os(d)} ${d.version} · ID ${d.id} · ${d.available ? "available" : "in use"}`
        );
        let text = `## Available Devices\n\n${shown.length} of ${devices.length} devices.\n\n`;
        text += lines.length
          ? capLines(lines, MAX_LIST_CHARS, "Narrow with platform, deviceName or availableOnly.")
          : "No device matches these filters.";
        return {
          content: [{ type: "text", text }],
          structuredContent: {
            total: devices.length,
            devices: shown.map((d: any) => ({
              id: String(d.id),
              name: String(d.name ?? ""),
              platform: os(d),
              version: String(d.version ?? ""),
              available: Boolean(d.available),
            })),
          },
        };
      } catch (error) {
        return handleMCPError("getDevices", error);
      }
    }
  );
  // The same list as data, for clients that read structuredContent.
  tools.getDevices.outputSchema = {
    total: z.number().describe("Number of real devices before filtering."),
    devices: z
      .array(
        z.object({
          id: z.string().describe("Device ID, as used in capabilities."),
          name: z.string(),
          platform: z.string().describe("Android or iOS."),
          version: z.string().describe("OS version."),
          available: z.boolean().describe("Free right now."),
        })
      )
      .describe("The devices that match the filters."),
  };

  return tools;
}
