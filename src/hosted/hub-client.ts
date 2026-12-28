// Minimal W3C WebDriver / Appium client for the hosted server.
//
// The hosted server is stateless per HTTP request, so it cannot keep a
// webdriverio client per session. Each tool call sends the few HTTP requests
// it needs straight to the hub, authenticated with the caller's OAuth bearer
// (the hub resolves it to the same user as their key and secret).

import { Agent, fetch as undiciFetch } from "undici";

export const DEFAULT_HUB_URL = "https://hub.testingbot.com/wd/hub";

// Node's built-in fetch gives up waiting for response headers after 300 s,
// and a real device can take up to the hub's own limit (about 315 s) to start.
// Our own AbortController decides how long a request may take instead.
const hubAgent = new Agent({ headersTimeout: 400_000, bodyTimeout: 400_000 });
const hubFetch = ((url: any, init: any) =>
  undiciFetch(url, { ...init, dispatcher: hubAgent })) as unknown as typeof fetch;

export type HubAuth = { bearer: string } | { basic: string };

export class HubError extends Error {
  constructor(
    message: string,
    public status: number,
    public error?: string
  ) {
    super(message);
  }
}

export interface HubClientOptions {
  hubUrl?: string;
  auth: HubAuth;
  fetchImpl?: typeof fetch;
}

export class HubClient {
  private base: string;
  private auth: HubAuth;
  private fetchImpl: typeof fetch;

  constructor(opts: HubClientOptions) {
    this.base = (opts.hubUrl ?? DEFAULT_HUB_URL).replace(/\/+$/, "");
    this.auth = opts.auth;
    this.fetchImpl = opts.fetchImpl ?? hubFetch;
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = { "Content-Type": "application/json; charset=utf-8" };
    if ("bearer" in this.auth) h.Authorization = `Bearer ${this.auth.bearer}`;
    else h.Authorization = `Basic ${Buffer.from(this.auth.basic).toString("base64")}`;
    return h;
  }

  async request(
    method: "GET" | "POST" | "DELETE",
    path: string,
    body?: unknown,
    timeoutMs = 45_000
  ): Promise<any> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    let res: Response;
    let text: string;
    try {
      res = await this.fetchImpl(this.base + path, {
        method,
        headers: this.headers(),
        body: body === undefined ? (method === "POST" ? "{}" : undefined) : JSON.stringify(body),
        signal: ctrl.signal,
      });
      text = await res.text();
    } catch (err: any) {
      if (err?.name === "AbortError") {
        throw new HubError(
          `The device did not answer within ${Math.round(timeoutMs / 1000)} s.`,
          504
        );
      }
      throw new HubError(`Could not reach the TestingBot hub: ${err?.message ?? err}`, 502);
    } finally {
      clearTimeout(timer);
    }
    let json: any = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      // The hub answers auth failures with plain text.
    }
    const value = json && typeof json === "object" && "value" in json ? json.value : json;
    if (!res.ok || (value && typeof value === "object" && typeof value.error === "string")) {
      const message =
        (value && (value.message || value.error)) || text.slice(0, 300) || `HTTP ${res.status}`;
      throw new HubError(String(message).split("\n")[0], res.status, value?.error);
    }
    return value;
  }

  // POST /session. Real devices can take minutes; the caller decides how long
  // to wait (the hub itself gives up after about 315 s).
  async newSession(capabilities: Record<string, unknown>, timeoutMs: number) {
    const value = await this.request(
      "POST",
      "/session",
      { capabilities: { alwaysMatch: capabilities, firstMatch: [{}] } },
      timeoutMs
    );
    const sessionId = value?.sessionId;
    if (!sessionId) throw new HubError("The hub did not return a session id.", 502);
    return { sessionId: String(sessionId), capabilities: value.capabilities ?? {} };
  }

  s(sessionId: string, path = ""): string {
    return `/session/${encodeURIComponent(sessionId)}${path}`;
  }
}

// W3C web element identifier (WebDriver spec §12.1), plus the legacy JSONWP
// "ELEMENT" key that Appium also returns. A wrong constant here still "works"
// on Appium through the legacy key and breaks every element on plain W3C
// drivers (desktop browsers), so tests/e2e checks it against real chromedriver.
const ELEMENT_KEY = "element-6066-11e4-a52e-4f735466cecf";
export function elementId(found: any): string | null {
  if (!found || typeof found !== "object") return null;
  return found[ELEMENT_KEY] ?? found.ELEMENT ?? null;
}
export function elementRef(id: string) {
  return { [ELEMENT_KEY]: id, ELEMENT: id };
}
