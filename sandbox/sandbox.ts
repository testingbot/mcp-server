// The hosted MCP server, running locally with everything it talks to:
//   - a development OAuth server with the web app's rules (dev-authz.ts), or
//     the real Rails one (OAUTH_INTROSPECT_URL etc. set, see README)
//   - the fake TestingBot API, and the fake hub (real Chrome through
//     chromedriver when one is found; sample Android/iOS apps are simulated),
//     or TestingBot's real hub with --real
//   - a fixture website to test against (login form, links, a hostile page)
//   - the inspector at /__sandbox
// Used by `npm run sandbox` and by the client tests (tests/clients).
import express from "express";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import type { AddressInfo } from "node:net";
import type http from "node:http";
import { createHostedApp } from "../src/hosted/http-app.js";
import { Introspector } from "../src/hosted/introspection.js";
import { SessionRegistry } from "../src/hosted/session-tools.js";
import { TokenExchanger } from "../src/hosted/token-exchange.js";
import { UsageReporter, startUsageEvent } from "../src/hosted/usage-reporter.js";
import { startFakeApi } from "../tests/harness/fake-backends.js";
import { startChromedriver, startHub } from "../tests/harness/hub.js";
import { startFixtureSite } from "../tests/harness/fixture-site.js";
import { findChromedriver } from "../tests/harness/harness.js";
import { startDevAuthz, type AuthzEvent, type DevAuthz } from "./dev-authz.js";
import { createInspector } from "./inspector.js";

export interface SandboxOptions {
  port?: number; // MCP server; 0 = any (tests)
  authzPort?: number;
  real?: boolean; // TestingBot's real hub with your key (~/.testingbot or TESTINGBOT_KEY/SECRET)
  autoApprove?: boolean; // approve sign-ins as the first dev user without a page
  browsers?: boolean; // default: when chromedriver is found
  // Client ID Metadata Documents by URL, served instead of fetching (tests).
  cimdDocuments?: Record<string, unknown>;
  publicDiscovery?: boolean;
}

const SECRET = "sandbox-introspect-secret";
const SECRET_KEYS = /pass|secret|token|key|otp|pin/i;

function redactArgs(args: Record<string, unknown>) {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args ?? {}))
    out[k] =
      SECRET_KEYS.test(k) && typeof v !== "boolean"
        ? "•••"
        : typeof v === "string" && v.length > 120
          ? v.slice(0, 117) + "…"
          : v;
  return JSON.stringify(out);
}

function describeAuthz(e: AuthzEvent): { title: string; detail?: string; error?: boolean } | null {
  switch (e.type) {
    case "metadata":
      return { title: "Client read the authorization server metadata (RFC 8414)" };
    case "register":
      return {
        title: `Client registered itself (DCR): ${e.client.client_name ?? "unnamed"}`,
        detail: `redirect_uris: ${e.client.redirect_uris.join(", ")}`,
      };
    case "register_refused":
      return {
        title: `Registration refused: ${e.error}`,
        detail: `${e.description}\n${JSON.stringify(e.metadata)}`,
        error: true,
      };
    case "cimd":
      return {
        title: `Client identified by a metadata document (CIMD): ${e.client.client_name ?? e.client.client_id}`,
      };
    case "authorize":
      return {
        title: `Sign-in page opened for ${e.client.client_name ?? e.client.client_id}`,
        detail: `scopes asked: ${e.scopes.join(" ")}  redirect: ${e.redirect_uri}`,
      };
    case "authorize_refused":
      return { title: `Sign-in refused: ${e.error}`, detail: e.description, error: true };
    case "consent":
      return {
        title: e.approved ? `${e.user.name} approved` : `${e.user.name} cancelled`,
        detail: `scopes granted: ${e.scopes.join(" ")}`,
      };
    case "token":
      return e.error
        ? { title: `Token request (${e.grant}) refused: ${e.error}`, error: true }
        : { title: `Tokens issued (${e.grant})`, detail: `scope: ${e.scopes?.join(" ")}` };
    case "exchange":
      return e.error
        ? { title: `Token exchange refused: ${e.error}`, error: true }
        : { title: "Client token exchanged for a 5-minute API token (RFC 8693)" };
    case "introspect":
      return null; // every request; too noisy
    case "revoke":
      return { title: "Token revoked" };
    case "usage":
      return { title: `Usage numbers received: ${e.events} events` };
  }
}

function readKey(): string | null {
  if (process.env.TESTINGBOT_KEY && process.env.TESTINGBOT_SECRET)
    return `${process.env.TESTINGBOT_KEY}:${process.env.TESTINGBOT_SECRET}`;
  const f = `${homedir()}/.testingbot`;
  return existsSync(f) ? readFileSync(f, "utf8").trim() : null;
}

export async function startSandbox(opts: SandboxOptions = {}) {
  const inspector = createInspector("TestingBot MCP");
  const site = await startFixtureSite();
  const api = await startFakeApi();

  let chromedriver: Awaited<ReturnType<typeof startChromedriver>> | null = null;
  let hubUrl = "https://hub.testingbot.com/wd/hub";
  let hub: Awaited<ReturnType<typeof startHub>> | null = null;
  let devHubBasicAuth: string | undefined;
  if (opts.real) {
    const key = readKey();
    if (!key)
      throw new Error(
        "--real needs your TestingBot key: ~/.testingbot (key:secret) or TESTINGBOT_KEY/TESTINGBOT_SECRET"
      );
    devHubBasicAuth = key;
  } else {
    const bin = opts.browsers === false ? null : findChromedriver();
    if (bin) chromedriver = await startChromedriver(bin);
    hub = await startHub({ chromedriverUrl: chromedriver?.url });
    hubUrl = hub.url;
  }

  // The MCP server listens first, so the resource URL is known.
  const outer = express();
  const server: http.Server = await new Promise((r) => {
    const s = outer.listen(opts.port ?? 3100, "127.0.0.1", () => r(s));
  });
  const port = (server.address() as AddressInfo).port;
  const resourceUrl = `http://localhost:${port}/mcp`;

  const railsAuthz = process.env.OAUTH_INTROSPECT_URL && process.env.OAUTH_INTROSPECT_SECRET;
  let authz: DevAuthz | null = null;
  let issuer: string;
  let introspectUrl: string;
  let secret = SECRET;
  let hostHeader: string | undefined;
  if (railsAuthz) {
    issuer = process.env.OAUTH_ISSUER ?? "http://testingbot.test:3457";
    introspectUrl = process.env.OAUTH_INTROSPECT_URL!;
    secret = process.env.OAUTH_INTROSPECT_SECRET!;
    hostHeader = process.env.OAUTH_INTROSPECT_HOST;
  } else {
    authz = await startDevAuthz({
      resourceUrl,
      secret: SECRET,
      port: opts.authzPort ?? (opts.port === 0 ? 0 : port + 1),
      autoApprove: opts.autoApprove ? "1001" : undefined,
      fetchDocument: opts.cimdDocuments
        ? async (u) => {
            if (u in opts.cimdDocuments!) return opts.cimdDocuments![u];
            throw new Error(`no fixture for ${u}`);
          }
        : undefined,
      onEvent: (e) => {
        const d = describeAuthz(e);
        if (d)
          inspector.push({ kind: d.error ? "error" : "oauth", title: d.title, detail: d.detail });
      },
    });
    issuer = authz.issuer;
    introspectUrl = authz.introspectUrl;
  }
  const sibling = (p: string) => introspectUrl.replace(/\/introspect\/?$/, `/${p}`);

  const registry = new SessionRegistry({ hubUrl });
  const usage = new UsageReporter({ url: sibling("mcp_usage"), secret, hostHeader, flushMs: 2000 });
  registry.opts.onStart = (ev) => usage.record(startUsageEvent(ev));

  const app = createHostedApp({
    resourceUrl,
    issuer,
    apiBase: api.url,
    introspector: new Introspector({ url: introspectUrl, secret, hostHeader, ttlMs: 5_000 }),
    allowedHosts: ["localhost", "127.0.0.1"],
    sessionRegistry: registry,
    devHubBasicAuth,
    tokenExchanger: devHubBasicAuth
      ? undefined
      : new TokenExchanger({ url: sibling("token"), secret, hostHeader }),
    usage,
    publicDiscovery: opts.publicDiscovery,
    observer: (o) => {
      const parts = Array.isArray(o.result?.content) ? o.result.content : [];
      const text = parts
        .filter((p: any) => p.type === "text")
        .map((p: any) => p.text)
        .join(" ")
        .replace(/\s+/g, " ");
      const img = parts.find((p: any) => p.type === "image");
      inspector.push({
        kind: o.isError ? "error" : "tool",
        title: `${o.tool}  ${o.isError ? "failed" : "ok"}  ${o.ms} ms`,
        detail: `${redactArgs(o.args)}\n→ ${text.slice(0, 280)}${text.length > 280 ? "…" : ""}`,
        image: img ? `data:${img.mimeType};base64,${img.data}` : undefined,
      });
    },
  });

  outer.disable("x-powered-by");
  outer.use("/__sandbox", inspector.router);
  outer.get("/", (_req, res) => res.redirect("/__sandbox/"));
  outer.use((req, res, next) => {
    const started = Date.now();
    res.on("finish", () => {
      if (req.path.startsWith("/__sandbox")) return;
      const body: any = (req as any).body;
      const rpc = body && !Array.isArray(body) ? body.method : undefined;
      const tool = rpc === "tools/call" ? ` ${body.params?.name}` : "";
      const auth = req.headers.authorization ? "with token" : "no token";
      // 405 on GET /mcp: the server is stateless and has no event stream; normal.
      const isErr = res.statusCode >= 400 && !(req.method === "GET" && res.statusCode === 405);
      // 401 on the first request is how sign-in starts: worth showing, not an error.
      inspector.push({
        kind: isErr && res.statusCode !== 401 ? "error" : "http",
        title: `${req.method} ${req.path}${rpc ? `  ${rpc}${tool}` : ""}  → ${res.statusCode}  (${auth}, ${Date.now() - started} ms)`,
        detail:
          res.statusCode === 401
            ? `WWW-Authenticate: ${res.getHeader("WWW-Authenticate") ?? ""}`
            : res.statusCode === 403
              ? `WWW-Authenticate: ${res.getHeader("WWW-Authenticate") ?? ""}`
              : undefined,
      });
    });
    next();
  });
  outer.use(app);

  return {
    resourceUrl,
    inspectorUrl: `http://localhost:${port}/__sandbox/`,
    issuer,
    siteUrl: site.url,
    authz,
    hub,
    api,
    registry,
    inspector,
    usage,
    real: !!opts.real,
    browsers: !!chromedriver || !!opts.real,
    token: (userId = "1001", scopes?: string[]) => {
      if (!authz) throw new Error("Static tokens need the development authorization server");
      return authz.issueToken(userId, scopes);
    },
    async close() {
      await registry.stopAll().catch(() => 0);
      await usage.close();
      await new Promise<void>((r) => server.close(() => r()));
      server.closeAllConnections?.();
      await authz?.close();
      await hub?.close?.();
      chromedriver?.proc.kill();
      await site.close?.();
      await api.close?.();
    },
  };
}
export type Sandbox = Awaited<ReturnType<typeof startSandbox>>;
