// The harness's TestingBot hub.
//
// - Browser sessions (desktop, or mobile with no `appium:app`) are proxied to a
//   real chromedriver + headless Chrome; mobile ones use Chrome's device
//   emulation (412x915 CSS px at DPR 2.625). TestingBot-only capabilities are
//   rewritten the way the real hub resolves them.
// - Native app sessions are served by a stateful fake Appium driver: a
//   two-field calculator with UiAutomator2 / XCUITest page source, including
//   XCUITest's real quirks (clear does nothing; an "Other" wrapper shares the
//   field's accessibility id and comes first).
// - Faults: start delay, start failure, a session the hub ended, hub outage.
//
// Every request is recorded with its Authorization header.
import http from "node:http";
import net from "node:net";
import { spawn, type ChildProcess } from "node:child_process";
import type { AddressInfo } from "node:net";
import crypto from "node:crypto";
import sharp from "sharp";

const EL = "element-6066-11e4-a52e-4f735466cecf";

export interface HubCall {
  method: string;
  path: string;
  auth?: string;
  body?: any;
}

export interface HubFaults {
  startDelayMs: number;
  failStart?: { status: number; message: string };
  down: boolean;
  ended: Set<string>;
}

// ---------- fake Appium (native calculator app) ----------
interface NativeEl {
  id: string;
  aid: string; // accessibility id / resource id suffix
  type: "field" | "label" | "button" | "wrapper";
  value: string;
  secure?: boolean;
  noId?: boolean; // no resource id / accessibility id (found by position only)
  bareId?: boolean; // Android: resource-id without "package:id/" (React Native testID)
  x: number;
  y: number;
  w: number;
  h: number;
}
class NativeApp {
  els: NativeEl[];
  activeId: string | null = null;
  orientation = "PORTRAIT";
  presses: string[] = [];
  shift = 0;
  // Like a real phone's soft keyboard: focusing a field pans everything up.
  panOnKeyboard = false;
  panned = false;
  focus(id: string) {
    this.activeId = id;
    if (this.panOnKeyboard && !this.panned) {
      this.panned = true;
      for (const e of this.els) e.y -= 120;
    }
  }
  // "More" changes the screen: Reset disappears and field A moves down.
  changeScreen() {
    this.els = this.els.filter((e) => e.id !== "reset");
    for (const e of this.els) if (e.aid === "inputA") e.y += this.shift;
  }
  constructor(public platform: "android" | "ios") {
    const W = platform === "ios" ? 390 : 1080;
    const s = platform === "ios" ? 1 : 2.75;
    const box = (y: number) => ({
      x: Math.round(20 * s),
      y: Math.round(y * s),
      w: W - Math.round(40 * s),
      h: Math.round(44 * s),
    });
    this.els = [
      // XCUITest lists the wrapper before the field; both answer to "inputA".
      ...(platform === "ios"
        ? [{ id: "wrapA", aid: "inputA", type: "wrapper" as const, value: "", ...box(100) }]
        : []),
      { id: "fieldA", aid: "inputA", type: "field", value: "", ...box(100) },
      {
        id: "fieldB",
        aid: "inputB",
        type: "field",
        value: "",
        bareId: platform === "android",
        ...box(160),
      },
      { id: "sum", aid: "sum", type: "label", value: "0", ...box(220) },
      { id: "reset", aid: "Reset", type: "button", value: "", ...box(300) },
      { id: "pin", aid: "pin", type: "field", value: "", secure: true, ...box(360) },
      { id: "more", aid: "More", type: "button", value: "", ...box(420) },
      { id: "note", aid: "note", type: "field", value: "", noId: true, ...box(480) },
    ];
    this.shift = Math.round(200 * s);
  }
  rid(e: NativeEl) {
    return e.bareId ? e.aid : `com.example:id/${e.aid}`;
  }
  get(id: string) {
    return this.els.find((e) => e.id === id);
  }
  recompute() {
    const n = (id: string) => Number(this.get(id)!.value) || 0;
    this.get("sum")!.value = String(n("fieldA") + n("fieldB"));
  }
  find(using: string, value: string): NativeEl[] {
    const v = value;
    switch (using) {
      case "accessibility id":
        return this.els.filter((e) => !e.noId && e.aid === v);
      case "id":
        if (this.platform === "ios") return this.els.filter((e) => !e.noId && e.aid === v);
        // UiAutomator2 prefixes a bare id with the app package, so a bare
        // resource-id (React Native testID) is never found this way.
        return this.els.filter(
          (e) => !e.noId && this.rid(e) === (v.includes(":id/") ? v : `com.example:id/${v}`)
        );
      case "-android uiautomator": {
        const m = /resourceId\("([^"]+)"\)|description\("([^"]+)"\)/.exec(v);
        if (!m) return [];
        if (m[2]) return this.els.filter((e) => !e.noId && e.aid === m[2]);
        return this.els.filter((e) => !e.noId && this.rid(e) === m[1]);
      }
      case "-ios class chain":
        // A SecureTextField is not an XCUIElementTypeTextField.
        return v.includes("TextField")
          ? this.els.filter((e) => e.type === "field" && !e.secure)
          : [];
      case "-ios predicate string": {
        const m = /name == '([^']+)'/.exec(v);
        return m ? this.els.filter((e) => e.aid === m[1] && e.type !== "wrapper") : [];
      }
      case "xpath":
        return v.includes("EditText") || v.includes("TextField")
          ? this.els.filter((e) => e.type === "field")
          : [];
      default:
        return [];
    }
  }
  tagName(e: NativeEl) {
    if (this.platform === "android")
      return {
        field: "android.widget.EditText",
        label: "android.widget.TextView",
        button: "android.widget.Button",
        wrapper: "android.view.View",
      }[e.type];
    if (e.secure) return "XCUIElementTypeSecureTextField";
    return {
      field: "XCUIElementTypeTextField",
      label: "XCUIElementTypeStaticText",
      button: "XCUIElementTypeButton",
      wrapper: "XCUIElementTypeOther",
    }[e.type];
  }
  source(): string {
    const esc = (s: string) =>
      s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
    if (this.platform === "android") {
      const nodes = this.els
        .map(
          (e) =>
            `<${this.tagName(e)} index="0" text="${esc(e.secure ? "\u2022".repeat(e.value.length) : e.value)}" password="${Boolean(e.secure)}" resource-id="${e.noId ? "" : this.rid(e)}" content-desc="${e.type === "button" ? e.aid : ""}" clickable="${e.type !== "label"}" displayed="true" bounds="[${e.x},${e.y}][${e.x + e.w},${e.y + e.h}]" />`
        )
        .join("");
      return `<?xml version="1.0" encoding="UTF-8"?><hierarchy rotation="0"><android.widget.FrameLayout bounds="[0,0][1080,2400]" clickable="false">${nodes}</android.widget.FrameLayout></hierarchy>`;
    }
    const nodes = this.els
      .map(
        (e) =>
          `<${this.tagName(e)} type="${this.tagName(e)}" name="${e.noId ? "" : e.aid}" label="${e.type === "label" ? esc(e.value) : e.aid}" value="${esc(e.secure ? "\u2022".repeat(e.value.length) : e.value)}" enabled="true" visible="true" x="${e.x}" y="${e.y}" width="${e.w}" height="${e.h}"/>`
      )
      .join("");
    return `<?xml version="1.0" encoding="UTF-8"?><AppiumAUT><XCUIElementTypeApplication type="XCUIElementTypeApplication" name="Calc" label="Calc" visible="true" x="0" y="0" width="390" height="844"><XCUIElementTypeWindow type="XCUIElementTypeWindow" visible="true" x="0" y="0" width="390" height="844">${nodes}</XCUIElementTypeWindow></XCUIElementTypeApplication></AppiumAUT>`;
  }
  hit(x: number, y: number) {
    return this.els.find(
      (e) => e.type !== "wrapper" && x >= e.x && x <= e.x + e.w && y >= e.y && y <= e.y + e.h
    );
  }
  tap(x: number, y: number) {
    const e = this.hit(x, y);
    if (!e) return;
    if (e.type === "field") this.focus(e.id);
    if (e.id === "more") this.changeScreen();
    if (e.id === "reset") {
      this.get("fieldA")!.value = "";
      this.get("fieldB")!.value = "";
      this.recompute();
    }
  }
  type(id: string, chars: string) {
    const e = this.get(id)!;
    for (const ch of chars) {
      if (ch === "") e.value = e.value.slice(0, -1);
      else if (ch !== "\n" && ch !== "") e.value += ch;
    }
    this.recompute();
  }
}

let shotCache: Record<string, string> = {};
async function solidPng(w: number, h: number) {
  const key = `${w}x${h}`;
  shotCache[key] ??= (
    await sharp({
      create: { width: w, height: h, channels: 3, background: { r: 30, g: 120, b: 200 } },
    })
      .png()
      .toBuffer()
  ).toString("base64");
  return shotCache[key];
}

// ---------- chromedriver ----------
async function freePort() {
  const s = net.createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const p = (s.address() as AddressInfo).port;
  await new Promise<void>((r) => s.close(() => r()));
  return p;
}

export async function startChromedriver(bin: string): Promise<{ url: string; proc: ChildProcess }> {
  const port = await freePort();
  const proc = spawn(bin, [`--port=${port}`, "--allowed-ips=127.0.0.1"], { stdio: "ignore" });
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(`${url}/status`);
      if (r.ok && (await r.json()).value?.ready) return { url, proc };
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  proc.kill();
  throw new Error("chromedriver did not start");
}

function chromeCaps(alwaysMatch: any) {
  const mobile = Boolean(alwaysMatch["appium:deviceName"]);
  const args = [
    "--headless=new",
    "--no-sandbox",
    "--disable-gpu",
    "--hide-scrollbars",
    "--window-size=1280,900",
    "--disable-dev-shm-usage",
  ];
  return {
    capabilities: {
      alwaysMatch: {
        browserName: "chrome",
        // Standard W3C capabilities reach the browser's driver as sent.
        ...(alwaysMatch.unhandledPromptBehavior && {
          unhandledPromptBehavior: alwaysMatch.unhandledPromptBehavior,
        }),
        "goog:chromeOptions": {
          args,
          ...(process.env.CHROME_BIN && { binary: process.env.CHROME_BIN }),
          ...(mobile && {
            mobileEmulation: {
              deviceMetrics: { width: 412, height: 915, pixelRatio: 2.625 },
              userAgent: "Mozilla/5.0 (Linux; Android 14; Pixel 8) Mobile",
            },
          }),
        },
      },
    },
  };
}

// ---------- the hub ----------
export async function startHub(opts: { chromedriverUrl?: string } = {}) {
  const calls: HubCall[] = [];
  const faults: HubFaults = { startDelayMs: 0, down: false, ended: new Set() };
  const native = new Map<string, NativeApp>();
  const browser = new Set<string>();
  const deleted: string[] = [];
  const created: { id: string; caps: any; auth?: string }[] = [];

  const send = (res: http.ServerResponse, status: number, value: unknown) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ value }));
  };
  const err = (res: http.ServerResponse, status: number, error: string, message: string) =>
    send(res, status, { error, message, stacktrace: "" });

  async function proxy(method: string, path: string, body: any) {
    const r = await fetch(opts.chromedriverUrl + path, {
      method,
      headers: { "Content-Type": "application/json" },
      body: method === "POST" ? JSON.stringify(body ?? {}) : undefined,
    });
    return { status: r.status, json: await r.json() };
  }

  const server = http.createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    const body = raw ? JSON.parse(raw) : undefined;
    const path = (req.url ?? "").replace(/^\/wd\/hub/, "");
    calls.push({ method: req.method ?? "", path, auth: req.headers.authorization, body });

    if (faults.down) {
      req.socket.destroy();
      return;
    }
    if (!req.headers.authorization) {
      res.writeHead(401, { "Content-Type": "text/plain" }).end("Unauthorized");
      return;
    }

    try {
      if (req.method === "POST" && path === "/session") {
        if (faults.startDelayMs) await new Promise((r) => setTimeout(r, faults.startDelayMs));
        if (faults.failStart) {
          const f = faults.failStart;
          return err(res, f.status, "session not created", f.message);
        }
        const caps = body?.capabilities?.alwaysMatch ?? {};
        if (caps["appium:app"]) {
          const id = `native-${crypto.randomUUID()}`;
          native.set(
            id,
            new NativeApp(String(caps.platformName).toLowerCase() === "ios" ? "ios" : "android")
          );
          created.push({ id, caps, auth: req.headers.authorization });
          return send(res, 200, { sessionId: id, capabilities: caps });
        }
        if (!opts.chromedriverUrl)
          return err(res, 500, "session not created", "No browsers in this harness run");
        const r = await proxy("POST", "/session", chromeCaps(caps));
        if (r.json.value?.sessionId) {
          browser.add(r.json.value.sessionId);
          created.push({ id: r.json.value.sessionId, caps, auth: req.headers.authorization });
        }
        res.writeHead(r.status, { "Content-Type": "application/json" }).end(JSON.stringify(r.json));
        return;
      }

      const m = /^\/session\/([^/]+)(\/.*)?$/.exec(path);
      if (!m) return err(res, 404, "unknown command", `Unknown ${req.method} ${path}`);
      const id = decodeURIComponent(m[1]);
      const rest = m[2] ?? "";
      if (faults.ended.has(id))
        return err(res, 404, "invalid session id", "Session is terminated or not started");

      if (req.method === "DELETE" && rest === "") {
        deleted.push(id);
        faults.ended.add(id);
        // The app stays readable for tests and eval scorers; `ended` refuses
        // further commands on the session.
        if (native.has(id)) return send(res, 200, null);
        browser.delete(id);
        await proxy("DELETE", path, undefined);
        return send(res, 200, null);
      }

      const app = native.get(id);
      if (app) return handleNative(app, req.method ?? "", rest, body, res);
      if (!browser.has(id)) return err(res, 404, "invalid session id", "No such session");

      // Appium-only endpoints on a mobile browser: answer like Appium would.
      if (rest === "/orientation" || rest === "/appium/device/press_keycode")
        return send(res, 200, null);
      const r = await proxy(req.method ?? "GET", path, body);
      res.writeHead(r.status, { "Content-Type": "application/json" }).end(JSON.stringify(r.json));
    } catch (e: any) {
      // The detail stays in this process; the response gets a fixed message.
      console.error("fake hub:", req.method, req.url, e);
      err(res, 500, "unknown error", "The fake hub failed to handle this command");
    }
  });

  async function handleNative(
    app: NativeApp,
    method: string,
    rest: string,
    body: any,
    res: http.ServerResponse
  ) {
    const ios = app.platform === "ios";
    const elm = /^\/element\/([^/]+)\/(.+)$/.exec(rest);
    if (rest === "/screenshot")
      return send(res, 200, await solidPng(ios ? 1170 : 1080, ios ? 2532 : 2400));
    if (rest === "/window/rect")
      return send(res, 200, { x: 0, y: 0, width: ios ? 390 : 1080, height: ios ? 844 : 2400 });
    if (rest === "/source") return send(res, 200, app.source());
    if (rest === "/orientation") {
      app.orientation = body?.orientation;
      return send(res, 200, null);
    }
    if (rest === "/appium/device/press_keycode") {
      app.presses.push(`keycode:${body?.keycode}`);
      return send(res, 200, null);
    }
    if (rest === "/execute/sync") {
      if (String(body?.script).startsWith("mobile:")) {
        app.presses.push(`${body.script}:${JSON.stringify(body.args?.[0] ?? {})}`);
        return send(res, 200, null);
      }
      return err(res, 405, "unsupported operation", "Method is not implemented");
    }
    if (rest === "/url" && method === "POST") {
      app.presses.push(`url:${body?.url}`);
      return send(res, 200, null);
    }
    if (rest === "/back") {
      app.presses.push("back");
      return send(res, 200, null);
    }
    if (rest === "/element/active") {
      return app.activeId
        ? send(res, 200, { [EL]: app.activeId })
        : err(res, 404, "no such element", "No focused element");
    }
    if (rest === "/elements" || rest === "/element") {
      const found = app.find(body?.using, body?.value);
      if (rest === "/elements")
        return send(
          res,
          200,
          found.map((e) => ({ [EL]: e.id }))
        );
      return found[0]
        ? send(res, 200, { [EL]: found[0].id })
        : err(res, 404, "no such element", "An element could not be located");
    }
    if (rest === "/actions") {
      if (method === "DELETE") return send(res, 200, null);
      for (const src of body?.actions ?? []) {
        if (src.type !== "pointer") continue;
        let x = 0,
          y = 0;
        for (const a of src.actions) {
          if (a.type === "pointerMove") {
            x = a.x;
            y = a.y;
          }
          if (a.type === "pointerUp") app.tap(x, y);
        }
      }
      return send(res, 200, null);
    }
    if (elm) {
      const e = app.get(decodeURIComponent(elm[1]));
      if (!e) return err(res, 404, "stale element reference", "Element is no longer attached");
      switch (elm[2]) {
        case "displayed":
          return send(res, 200, true);
        case "rect":
          return send(res, 200, { x: e.x, y: e.y, width: e.w, height: e.h });
        case "name":
          return send(res, 200, app.tagName(e));
        case "text":
          // XCUITest returns the label; the wrapper's label is the field's name.
          return send(
            res,
            200,
            ios
              ? e.type === "field"
                ? e.value || e.aid
                : e.type === "label"
                  ? e.value
                  : e.aid
              : e.value
          );
        case "attribute/value":
          return send(res, 200, e.type === "wrapper" ? null : e.value);
        case "click":
          app.tap(e.x + 1, e.y + 1);
          if (e.type === "field") app.focus(e.id);
          return send(res, 200, null);
        case "clear":
          // XCUITest number pads: clear succeeds and changes nothing.
          if (!ios) {
            e.value = "";
            app.recompute();
          }
          return send(res, 200, null);
        case "value":
          if (e.type !== "field")
            return err(res, 400, "element not interactable", "Element is not a text field");
          app.type(e.id, (body?.value ?? [...String(body?.text ?? "")]).join(""));
          app.activeId = e.id;
          return send(res, 200, null);
      }
    }
    return err(
      res,
      404,
      "unknown command",
      `Not implemented in the fake driver: ${method} ${rest}`
    );
  }

  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/wd/hub`;
  return {
    url,
    calls,
    faults,
    native,
    created,
    deleted,
    openBrowserSessions: () => [...browser],
    close: async () => {
      for (const id of browser)
        await proxy("DELETE", `/session/${id}`, undefined).catch(() => null);
      shotCache = {};
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}
