// Live tier: the hosted server against the production TestingBot hub and real
// devices. Opt-in, uses real minutes and devices:
//
//   TB_LIVE=1 TB_KEY=... TB_SECRET=... npm run test:live
//
// Auth is the dev-only key:secret path (refused unless the resource URL is on
// localhost), because OAuth bearers need the hub change deployed. Devices can
// be overridden: TB_LIVE_ANDROID, TB_LIVE_ANDROID_APP_DEVICE, TB_LIVE_IOS,
// TB_LIVE_IOS_APP_DEVICE, TB_LIVE_IOS_VERSION. Most real iPhone models are a
// single phone that needs ~10 minutes of cleanup after a session (TB-1479),
// so the app case picks a currently free iPhone other than Safari's model. Only cases named in TB_LIVE_ONLY run when it is set
// (comma list of: desktop, android-browser, android-login, android-app, ios-browser, ios-app).
// TB_LIVE_PROTOCOL=2026-07-28 makes the client speak that revision; without it
// the client does the initialize handshake (2025-11-25).
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createHostedApp } from "../../src/hosted/http-app.js";
import { SessionRegistry } from "../../src/hosted/session-tools.js";
import { hostedToolPolicies } from "../../src/hosted/tool-policy.js";
import { fencedValue, handleOf, imageOf, textOf } from "../harness/harness.js";

const live = process.env.TB_LIVE === "1" && !!process.env.TB_KEY && !!process.env.TB_SECRET;
const only = (process.env.TB_LIVE_ONLY ?? "").split(",").filter(Boolean);
const want = (name: string) => live && (only.length === 0 || only.includes(name));
const SITE = "https://testingbot.com/";

let server: http.Server;
let call: (name: string, args?: Record<string, unknown>) => Promise<any>;
let client: Client;

beforeAll(async () => {
  if (!live) return;
  server = http.createServer();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const resourceUrl = `http://localhost:${(server.address() as AddressInfo).port}/mcp`;
  const app = createHostedApp({
    resourceUrl,
    issuer: "http://testingbot.test",
    apiBase: "https://api.testingbot.com",
    introspector: {
      introspect: async () => ({
        active: true,
        sub: "live",
        scope: "mcp:read mcp:write",
        aud: resourceUrl,
      }),
    },
    allowedHosts: ["localhost"],
    // The cases read pages with executeScript, which production offers only
    // with MCP_HOSTED_EXECUTE_SCRIPT=1.
    policies: hostedToolPolicies({ ...process.env, MCP_HOSTED_EXECUTE_SCRIPT: "1" }),
    devHubBasicAuth: `${process.env.TB_KEY}:${process.env.TB_SECRET}`,
    sessionRegistry: new SessionRegistry({ hubUrl: process.env.TB_HUB_URL, startWaitMs: 40_000 }),
  });
  server.on("request", app);
  const pin = process.env.TB_LIVE_PROTOCOL;
  client = new Client(
    { name: "live", version: "1" },
    pin ? { versionNegotiation: { mode: { pin } } } : {}
  );
  await client.connect(
    new StreamableHTTPClientTransport(new URL(resourceUrl), {
      requestInit: { headers: { Authorization: "Bearer live-dev" } },
    })
  );
  call = (name, args = {}) =>
    client.callTool({ name, arguments: args }, { timeout: 120_000 }) as Promise<any>;
});
afterAll(async () => {
  await client?.close();
  server?.closeAllConnections();
  server?.close();
});

// Start, then poll until ready (real devices can take minutes).
// A real device that is free right now (not `avoid`), newest name first. Most
// models are one phone, so a fixed model is often busy or resetting (TB-1479).
async function freeDevice(
  platform: "ios" | "android",
  name: RegExp,
  avoid?: string
): Promise<string> {
  const auth = Buffer.from(`${process.env.TB_KEY}:${process.env.TB_SECRET}`).toString("base64");
  const res = await fetch("https://api.testingbot.com/v1/devices/available", {
    headers: { Authorization: `Basic ${auth}` },
  });
  const list = ((await res.json()) as any[]).filter(
    (d) =>
      d.available &&
      String(d.platform_name).toLowerCase() === platform &&
      name.test(String(d.name)) &&
      d.name !== avoid
  );
  list.sort((a, b) => String(b.name).localeCompare(String(a.name), "en", { numeric: true }));
  if (!list.length) throw new Error(`No free real ${platform} device matching ${name} right now`);
  return String(list[0].name);
}

async function startReady(args: Record<string, unknown>) {
  let r = await call("startSession", {
    name: `Hosted MCP live: ${args.deviceName ?? args.platform}`,
    ...args,
  });
  expect(r.isError, textOf(r)).toBeFalsy();
  const sid = handleOf(r);
  for (let i = 0; i < 16 && /"status":"starting"/.test(textOf(r)); i++) {
    r = await call("getSessionStatus", { sessionId: sid });
  }
  expect(textOf(r), "session never became ready").toMatch(/"status":"ready"/);
  expect(imageOf(r)).toBeTruthy();
  return sid;
}
const js = async (sid: string, script: string) =>
  fencedValue(await call("executeScript", { sessionId: sid, script }));

describe.skipIf(!live)("live: real hub and devices", () => {
  it.skipIf(!want("desktop"))(
    "desktop Chrome on Windows 11 (W3C WebDriver)",
    async () => {
      const sid = await startReady({ platform: "WIN11", browserName: "chrome", url: SITE });
      expect(textOf(await call("getSessionElements", { sessionId: sid }))).toMatch(/e\d+ a/);
      expect(await js(sid, "return location.hostname")).toBe("testingbot.com");
      // W3C locators the server rewrites (id -> CSS) must work on a real Selenium 4 node.
      const found = await call("findElements", { sessionId: sid, using: "tag name", value: "a" });
      expect(textOf(found)).toMatch(/\d+ found/);
      const tap = await call("tap", {
        sessionId: sid,
        using: "partial link text",
        value: "Pricing",
      });
      expect(tap.isError, textOf(tap)).toBeFalsy();
      expect(imageOf(tap)).toBeTruthy();
      expect(textOf(await call("stopSession", { sessionId: sid }))).toMatch(/Session stopped/);
    },
    600_000
  );

  it.skipIf(!want("android-browser"))(
    "Chrome on a real Android phone",
    async () => {
      const sid = await startReady({
        platform: "Android",
        deviceName: process.env.TB_LIVE_ANDROID ?? "Galaxy S24",
        url: SITE,
      });
      expect(await js(sid, "return location.hostname")).toBe("testingbot.com");
      const swipe = await call("swipe", { sessionId: sid, direction: "up" });
      expect(swipe.isError, textOf(swipe)).toBeFalsy();
      expect(Number(await js(sid, "return window.scrollY"))).toBeGreaterThan(0);
      await call("stopSession", { sessionId: sid });
    },
    600_000
  );

  // Regression for the soft keyboard eating the first element tap after
  // typeText on real Android Chrome (2026-12-18 client runs, both clients).
  it.skipIf(!want("android-login"))(
    "a form submits with one tap after typing on a real Android phone",
    async () => {
      const sid = await startReady({
        platform: "Android",
        deviceName: process.env.TB_LIVE_ANDROID ?? "Galaxy S24",
        url: "https://the-internet.herokuapp.com/login",
      });
      for (const [css, value] of [
        ["#username", "tomsmith"],
        ["#password", "SuperSecretPassword!"],
      ]) {
        const typed = await call("typeText", {
          sessionId: sid,
          using: "css selector",
          value: css,
          text: value,
          screenshot: false,
        });
        expect(typed.isError, textOf(typed)).toBeFalsy();
      }
      const tap = await call("tap", {
        sessionId: sid,
        using: "css selector",
        value: "button[type=submit]",
        screenshot: false,
      });
      expect(tap.isError, textOf(tap)).toBeFalsy();
      let page = "";
      for (let i = 0; i < 10 && !page.includes("secure area"); i++) {
        await new Promise((r) => setTimeout(r, 500));
        page = textOf(await call("getPageText", { sessionId: sid }));
      }
      expect(page).toContain("You logged into a secure area!");
      await call("stopSession", { sessionId: sid });
    },
    600_000
  );

  it.skipIf(!want("android-app"))(
    "native Android app (UiAutomator2)",
    async () => {
      const sid = await startReady({
        platform: "Android",
        deviceName:
          process.env.TB_LIVE_ANDROID_APP_DEVICE ??
          (await freeDevice(
            "android",
            /^(Pixel (8|9|10)|Galaxy S2[3-6])/,
            process.env.TB_LIVE_ANDROID
          )),
        app: "https://testingbot.com/appium/sample.apk",
      });
      // The sample app pre-fills both fields with 0: type into the listed
      // EditTexts by element id, replacing what is there.
      const list = textOf(await call("getSessionElements", { sessionId: sid }));
      const fields = [...list.matchAll(/^(e\d+) EditText/gm)].map((m) => m[1]);
      expect(fields.length).toBeGreaterThanOrEqual(2);
      for (const [i, v] of ["5", "7"].entries()) {
        const r = await call("typeText", {
          sessionId: sid,
          elementId: fields[i],
          text: v,
          clear: true,
          screenshot: false,
        });
        expect(r.isError, textOf(r)).toBeFalsy();
      }
      expect(textOf(await call("getSessionElements", { sessionId: sid }))).toMatch(/\b12\b/);
      await call("stopSession", { sessionId: sid });
    },
    600_000
  );

  it.skipIf(!want("ios-browser"))(
    "Safari on a real iPhone",
    async () => {
      const sid = await startReady({
        platform: "iOS",
        deviceName: process.env.TB_LIVE_IOS ?? "iPhone 17 Pro",
        platformVersion: process.env.TB_LIVE_IOS_VERSION,
        url: SITE,
      });
      expect(await js(sid, "return location.hostname")).toBe("testingbot.com");
      await call("stopSession", { sessionId: sid });
    },
    600_000
  );

  it.skipIf(!want("ios-app"))(
    "native iOS app (XCUITest), clear and retype",
    async () => {
      const sid = await startReady({
        platform: "iOS",
        deviceName:
          process.env.TB_LIVE_IOS_APP_DEVICE ??
          (await freeDevice("ios", /^iPhone 1[5-9]/, process.env.TB_LIVE_IOS ?? "iPhone 17 Pro")),
        platformVersion: process.env.TB_LIVE_IOS_VERSION,
        app: "https://testingbot.com/appium/sample.ipa",
      });
      for (const [field, first, second] of [
        ["inputA", "200", "20"],
        ["inputB", "220", "22"],
      ]) {
        await call("typeText", {
          sessionId: sid,
          using: "accessibility id",
          value: field,
          text: first,
          screenshot: false,
        });
        const r = await call("typeText", {
          sessionId: sid,
          using: "accessibility id",
          value: field,
          text: second,
          clear: true,
          screenshot: false,
        });
        expect(r.isError, textOf(r)).toBeFalsy();
      }
      const f = textOf(
        await call("findElements", {
          sessionId: sid,
          using: "-ios class chain",
          value: "**/XCUIElementTypeTextField",
        })
      );
      expect(f).toMatch(/: 20\b/);
      expect(f).toMatch(/: 22\b/);
      expect(textOf(await call("getSessionElements", { sessionId: sid }))).toMatch(/\b42\b/);
      await call("stopSession", { sessionId: sid });
    },
    600_000
  );
});
