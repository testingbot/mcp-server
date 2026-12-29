import { DeviceError } from "./errors.js";
import type { Platform, SessionKind } from "./elements.js";

export interface TargetOptions {
  platform?: string; // "Android", "iOS" or a desktop OS code such as "WIN11"
  deviceName?: string;
  platformVersion?: string;
  realDevice?: boolean; // default true for Android and iOS
  browserName?: string;
  browserVersion?: string;
  app?: string; // tb:// id or https URL: makes it a native app session
  screenResolution?: string;
  tunnelIdentifier?: string;
}

// How the session shows up on TestingBot and when the hub ends it.
export interface SessionLabels {
  name: string;
  build?: string;
  idleTimeoutS: number;
  maxDurationS: number;
}

export interface SessionTarget {
  caps: Record<string, unknown> & { "tb:options": Record<string, unknown> };
  kind: SessionKind;
  platform: Platform;
}

export function buildCapabilities(args: TargetOptions, labels: SessionLabels): SessionTarget {
  const isMobile = Boolean(args.deviceName) || /^(android|ios)$/i.test(String(args.platform ?? ""));
  const platformLower = String(args.platform ?? "").toLowerCase();
  const tb: Record<string, unknown> = {
    name: labels.name,
    ...(labels.build ? { build: labels.build } : {}),
    idletimeout: labels.idleTimeoutS,
    maxduration: labels.maxDurationS,
  };
  if (args.tunnelIdentifier) tb.tunnelIdentifier = String(args.tunnelIdentifier);
  if (!isMobile) {
    if (args.app)
      throw new DeviceError(
        "invalid",
        "`app` needs a mobile `platform` (Android or iOS) and a `deviceName`."
      );
    if (args.screenResolution) tb["screen-resolution"] = args.screenResolution;
    return {
      kind: "desktop",
      platform: "desktop",
      caps: {
        browserName: args.browserName || "chrome",
        // Leave alert/confirm/prompt open for handleDialog; the default
        // ("dismiss and notify") would answer them before the model sees them.
        unhandledPromptBehavior: "ignore",
        ...(args.browserVersion ? { browserVersion: args.browserVersion } : {}),
        platformName: args.platform || "WIN11",
        "tb:options": tb,
      },
    };
  }
  if (platformLower !== "android" && platformLower !== "ios") {
    throw new DeviceError("invalid", "For a device set `platform` to 'Android' or 'iOS'.");
  }
  if (!args.deviceName)
    throw new DeviceError("no-device-name", "Set `deviceName` for a mobile session.");
  if (args.realDevice !== false) tb.realDevice = true;
  const ios = platformLower === "ios";
  const caps: Record<string, unknown> & { "tb:options": Record<string, unknown> } = {
    platformName: ios ? "iOS" : "Android",
    "appium:deviceName": args.deviceName,
    ...(args.platformVersion ? { "appium:platformVersion": String(args.platformVersion) } : {}),
    "appium:automationName": ios ? "XCUITest" : "UiAutomator2",
    "tb:options": tb,
  };
  if (args.app) {
    if (!/^(tb:\/\/|https:\/\/)/.test(String(args.app))) {
      throw new DeviceError("bad-app", "`app` must be a tb:// id or an https URL.");
    }
    caps["appium:app"] = args.app;
    return { kind: "native", platform: ios ? "ios" : "android", caps };
  }
  caps.browserName = args.browserName || (ios ? "safari" : "chrome");
  return { kind: "mobile-browser", platform: ios ? "ios" : "android", caps };
}
