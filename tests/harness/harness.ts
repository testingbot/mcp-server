// Boots the real hosted server (Express app, real Introspector, real
// SessionRegistry + HubClient over HTTP) against the fakes, on ephemeral
// ports, and connects real MCP SDK clients to it over Streamable HTTP.
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import { existsSync } from "node:fs";
import { execFileSync, spawn } from "node:child_process";
import {
  Client,
  StreamableHTTPClientTransport,
  type ClientOptions,
} from "@modelcontextprotocol/client";
import { createHostedApp } from "../../src/hosted/http-app.js";
import { hostedToolPolicies } from "../../src/hosted/tool-policy.js";

// The e2e suites read pages with executeScript, which production offers only
// with MCP_HOSTED_EXECUTE_SCRIPT=1.
const harnessPolicies = () =>
  hostedToolPolicies({ ...process.env, MCP_HOSTED_EXECUTE_SCRIPT: "1" });
import { Introspector } from "../../src/hosted/introspection.js";
import { RateLimiter } from "../../src/hosted/rate-limit.js";
import { TokenExchanger } from "../../src/hosted/token-exchange.js";
import { UsageReporter, startUsageEvent } from "../../src/hosted/usage-reporter.js";
import { SessionRegistry, type SessionToolsOptions } from "../../src/hosted/session-tools.js";
import { startFakeApi, startFakeAuthz, type FakeToken } from "./fake-backends.js";
import { startChromedriver, startHub } from "./hub.js";
import { startFixtureSite } from "./fixture-site.js";

export const INTROSPECT_SECRET = "harness-introspect-secret";
const AUTHZ_HOST = "testingbot.test";

// CHROMEDRIVER (path) wins; else chromedriver on PATH (GitHub's ubuntu runners
// have one matching their Chrome). Without it the browser suites skip.
export function findChromedriver(): string | null {
  if (process.env.CHROMEDRIVER && existsSync(process.env.CHROMEDRIVER))
    return process.env.CHROMEDRIVER;
  if (process.env.CHROMEWEBDRIVER && existsSync(`${process.env.CHROMEWEBDRIVER}/chromedriver`))
    return `${process.env.CHROMEWEBDRIVER}/chromedriver`;
  try {
    return execFileSync("which", ["chromedriver"], { encoding: "utf8" }).trim() || null;
  } catch {
    return null;
  }
}

export interface HarnessOptions {
  browsers?: boolean;
  registry?: Partial<SessionToolsOptions>;
  rateLimit?: { capacity: number; perMs: number };
  introspectTtlMs?: number;
  exchange?: boolean; // RFC 8693 token exchange against the fake authz
  usage?: boolean; // usage numbers to the fake authz (flushed every 50 ms)
}

export async function startHarness(opts: HarnessOptions = {}) {
  const site = await startFixtureSite();
  const authz = await startFakeAuthz(INTROSPECT_SECRET, AUTHZ_HOST);
  const api = await startFakeApi();
  let chromedriver: Awaited<ReturnType<typeof startChromedriver>> | null = null;
  if (opts.browsers) {
    const bin = findChromedriver();
    if (!bin) throw new Error("No chromedriver: set CHROMEDRIVER");
    chromedriver = await startChromedriver(bin);
  }
  const hub = await startHub({ chromedriverUrl: chromedriver?.url });

  const server = http.createServer();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  const resourceUrl = `http://localhost:${port}/mcp`;

  const registry = new SessionRegistry({ hubUrl: hub.url, ...opts.registry });
  const introspectorFor = () =>
    new Introspector({
      url: authz.url,
      secret: INTROSPECT_SECRET,
      hostHeader: AUTHZ_HOST,
      ttlMs: opts.introspectTtlMs ?? 60_000,
    });
  const introspector = introspectorFor();
  const tokenExchanger = opts.exchange
    ? new TokenExchanger({ url: authz.tokenUrl, secret: INTROSPECT_SECRET, hostHeader: AUTHZ_HOST })
    : undefined;
  const usage = opts.usage
    ? new UsageReporter({
        url: authz.usageUrl,
        secret: INTROSPECT_SECRET,
        hostHeader: AUTHZ_HOST,
        flushMs: 50,
      })
    : undefined;
  if (usage) {
    registry.opts.onStart = (ev) => usage.record(startUsageEvent(ev));
  }
  const app = createHostedApp({
    resourceUrl,
    issuer: "http://testingbot.test",
    apiBase: api.url,
    introspector,
    allowedHosts: ["localhost", "127.0.0.1"],
    policies: harnessPolicies(),
    sessionRegistry: registry,
    rateLimiter: opts.rateLimit
      ? new RateLimiter(opts.rateLimit.capacity, opts.rateLimit.perMs)
      : undefined,
    tokenExchanger,
    usage,
  });
  server.on("request", app);

  let n = 0;
  // A fresh token for a user, registered with the fake authorization server.
  function token(sub: string, extra: Partial<FakeToken> = {}) {
    const t = `tbo_at_harness_${sub}_${++n}_${Math.random().toString(36).slice(2)}`;
    authz.tokens.set(t, { sub, aud: resourceUrl, ...extra });
    return t;
  }

  const clients: Client[] = [];
  const extraServers: http.Server[] = [];
  // `clientOptions` picks the protocol era, e.g.
  // { versionNegotiation: { mode: { pin: "2026-07-28" } } }; default: 2025.
  async function connect(tok: string | null, url = resourceUrl, clientOptions: ClientOptions = {}) {
    const transport = new StreamableHTTPClientTransport(new URL(url), {
      requestInit: tok ? { headers: { Authorization: `Bearer ${tok}` } } : {},
    });
    const client = new Client({ name: "harness", version: "1.0.0" }, clientOptions);
    await client.connect(transport);
    clients.push(client);
    const call = (name: string, args: Record<string, unknown> = {}) =>
      client.callTool({ name, arguments: args }, { timeout: 120_000 }) as Promise<any>;
    return { client, call };
  }

  // Raw JSON-RPC over HTTP, for the protocol and auth edges the SDK hides.
  async function raw(body: unknown, headers: Record<string, string> = {}, init: RequestInit = {}) {
    const res = await fetch(resourceUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        ...headers,
      },
      body: typeof body === "string" ? body : JSON.stringify(body),
      ...init,
    });
    const text = await res.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* not JSON */
    }
    return { status: res.status, headers: res.headers, json, text };
  }

  // Another server process: same hub, authorization server, resource URL and
  // registry options (so the same shared store), its own registry and port.
  async function replica(registryOpts: Partial<SessionToolsOptions> = {}) {
    const srv = http.createServer();
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const url = `http://localhost:${(srv.address() as AddressInfo).port}/mcp`;
    const reg = new SessionRegistry({ hubUrl: hub.url, ...opts.registry, ...registryOpts });
    srv.on(
      "request",
      createHostedApp({
        resourceUrl,
        issuer: "http://testingbot.test",
        apiBase: api.url,
        introspector: introspectorFor(),
        allowedHosts: ["localhost", "127.0.0.1"],
        policies: harnessPolicies(),
        sessionRegistry: reg,
      })
    );
    extraServers.push(srv);
    return {
      url,
      registry: reg,
      connect: (tok: string | null) => connect(tok, url),
      async close() {
        srv.closeAllConnections();
        await new Promise<void>((r) => srv.close(() => r()));
      },
    };
  }

  return {
    resourceUrl,
    replica,
    baseUrl: `http://localhost:${port}`,
    site,
    authz,
    api,
    hub,
    registry,
    tokenExchanger,
    usage,
    token,
    connect,
    raw,
    async close() {
      for (const c of clients) await c.close().catch(() => null);
      await usage?.close();
      for (const srv of extraServers) {
        srv.closeAllConnections();
        srv.close();
      }
      await hub.close();
      chromedriver?.proc.kill();
      await site.close();
      await authz.close();
      await api.close();
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

export type Harness = Awaited<ReturnType<typeof startHarness>>;

export const textOf = (r: any): string =>
  (r?.content ?? [])
    .filter((c: any) => c.type === "text")
    .map((c: any) => c.text)
    .join("\n");
export const imageOf = (r: any) => (r?.content ?? []).find((c: any) => c.type === "image");
export function handleOf(r: any): string {
  const m = /"sessionId":"([^"]+)"/.exec(textOf(r));
  if (!m) throw new Error(`no sessionId in: ${textOf(r).slice(0, 200)}`);
  return m[1];
}

// The JSON inside an untrusted-content fence (executeScript results).
export function fencedValue(r: any): any {
  const m = /<untrusted-content [^>]*>\n([\s\S]*)\n<\/untrusted-content/.exec(textOf(r));
  if (!m) throw new Error(`no fenced value in: ${textOf(r).slice(0, 200)}`);
  return JSON.parse(m[1]);
}

// A throwaway redis-server for the shared-store tests: REDIS_URL when set (CI
// service), else a local redis-server binary on a free port, else null.
export async function startRedis(): Promise<{ url: string; close(): Promise<void> } | null> {
  if (process.env.REDIS_URL) return { url: process.env.REDIS_URL, close: async () => {} };
  const bin = [
    "/opt/homebrew/bin/redis-server",
    "/usr/local/bin/redis-server",
    "/usr/bin/redis-server",
  ]
    .concat((process.env.PATH ?? "").split(":").map((d) => `${d}/redis-server`))
    .find((p) => existsSync(p));
  if (!bin) return null;
  const s = net.createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const port = (s.address() as AddressInfo).port;
  await new Promise<void>((r) => s.close(() => r()));
  const proc = spawn(
    bin,
    ["--port", String(port), "--bind", "127.0.0.1", "--save", "", "--appendonly", "no"],
    {
      stdio: "ignore",
    }
  );
  for (let i = 0; i < 100; i++) {
    const ok = await new Promise<boolean>((r) => {
      const c = net.connect(port, "127.0.0.1", () => {
        c.end();
        r(true);
      });
      c.on("error", () => r(false));
    });
    if (ok) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  return {
    url: `redis://127.0.0.1:${port}/0`,
    async close() {
      proc.kill();
    },
  };
}
