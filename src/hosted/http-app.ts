import express, { type Express, NextFunction, Request, Response } from "express";
import crypto from "crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { createMcpHandler, isLegacyRequest } from "@modelcontextprotocol/server";
import {
  NodeStreamableHTTPServerTransport,
  toNodeHandler,
  toWebRequest,
} from "@modelcontextprotocol/node";
import logger from "../lib/logger.js";
import { createBearerApi } from "./bearer-api.js";
import { createHostedMcpServer, type HostedMcpServerOptions } from "./hosted-server.js";
import { Principal, SessionRegistry } from "./session-tools.js";
import { Introspector, TokenInfo, tokenDigest } from "./introspection.js";
import { TokenExchangeError, type TokenExchanger } from "./token-exchange.js";
import { sessionHash, type UsageReporter } from "./usage-reporter.js";
import { RateLimiter, type RateLimiterLike } from "./rate-limit.js";
import { HostedScope, HostedToolPolicy, hostedToolPolicies } from "./tool-policy.js";

// Hosted MCP resource server (HOSTED_MCP_PLAN.md, WP2).
//
//   POST /mcp      stateless Streamable HTTP, no Mcp-Session-Id. Answers are
//                  one JSON body, except a startSession / getSessionStatus
//                  call that asked for progress: that one is an SSE stream.
//                  GET/DELETE /mcp answer 405.
//                  Serves both protocol eras from one tool definition: 2025
//                  clients (initialize handshake) and 2026-07-28 clients
//                  (per-request envelope, no handshake).
//   GET  /.well-known/oauth-protected-resource[/mcp]   RFC 9728 metadata
//   GET  /.well-known/openai-apps-challenge   the token, when one is configured
//   GET  /healthz
//
// Auth runs BEFORE the SDK: Claude only starts sign-in on a transport-level
// 401, so a protected tools/call without a valid token is answered 401 with
// WWW-Authenticate pointing at the protected resource metadata, and a read-only
// token calling a write tool gets 403 insufficient_scope (step-up). initialize,
// ping, tools/list and the public catalog tools work without a token.
//
// The bearer is forwarded verbatim to the TestingBot API. This process never
// sees an API key or secret.

export interface HostedAppOptions {
  resourceUrl: string; // https://mcp.testingbot.com/mcp
  issuer: string; // https://testingbot.com
  apiBase: string; // https://api.testingbot.com
  introspector: Pick<Introspector, "introspect">;
  allowedHosts: string[]; // Host header allowlist (DNS rebinding)
  documentationUrl?: string;
  // The token OpenAI's plugin dashboard issues to prove we own this domain.
  openaiAppsChallenge?: string;
  rateLimiter?: RateLimiterLike;
  // Per client IP, before any token work: unauthenticated floods and random
  // bearers must not turn into introspection calls.
  ipRateLimiter?: RateLimiterLike;
  // Browser origins allowed to call the endpoint. Requests without Origin
  // (server-side clients: ChatGPT, Claude) are not affected.
  allowedOrigins?: string[];
  policies?: Record<string, HostedToolPolicy>;
  toolTimeoutMs?: number;
  // Test seam: build the API client for a token.
  apiFactory?: (token: string | null, apiBase: string) => any;
  // Interactive sessions (session-tools.ts); default: the process-wide one.
  sessionRegistry?: SessionRegistry;
  // Local development only: start hub sessions with these "key:secret"
  // credentials instead of the caller's bearer, for a hub that does not accept
  // OAuth tokens yet. Refused unless the resource URL is on localhost.
  devHubBasicAuth?: string;
  // RFC 8693: use a short-lived API token upstream instead of the client's.
  tokenExchanger?: Pick<TokenExchanger, "exchange">;
  // Usage numbers (no arguments) for the admin page.
  usage?: Pick<UsageReporter, "record">;
  // true: initialize, tools/list and the catalog tools answer without a token
  // (sign-in starts at the first protected tool call; ChatGPT can then show
  // public tools before linking). false: every request needs a token, so
  // sign-in starts at connect, which is when most clients look for it.
  publicDiscovery?: boolean;
  // Local tooling only (the sandbox inspector): sees every tool call with its
  // arguments and result. Production leaves it unset; never log what it gets.
  observer?: (e: ToolCallObservation) => void;
}

export interface ToolCallObservation {
  tool: string;
  ms: number;
  isError: boolean;
  args: Record<string, any>;
  result: any;
  user?: string;
  client?: string;
}

// The scope a 401 asks for. MCP clients request the challenge's scope first
// (spec 2025-11-25, Scope Selection; the SDK does), so asking for read only
// here gave every member a read-only token and a second consent page at the
// first start/tap/type. The web app still narrows a Viewer to mcp:read.
export const CHALLENGE_SCOPE = "mcp:read mcp:write";

const SCOPE_RANK: Record<HostedScope, number> = { public: 0, "mcp:read": 1, "mcp:write": 2 };
const BODY_LIMIT = "1mb";

type JsonRpcMessage = { jsonrpc?: string; id?: unknown; method?: string; params?: any };

// The tools that send progress while they wait (see session-tools.ts).
const PROGRESS_TOOLS = new Set(["startSession", "getSessionStatus"]);

// True for a single call of such a tool that carries a progress token. Only
// then is a 2025-era answer a stream; every other answer stays one JSON body.
export function asksForProgress(body: unknown): boolean {
  if (!body || typeof body !== "object" || Array.isArray(body)) return false;
  const m = body as JsonRpcMessage;
  return (
    m.method === "tools/call" &&
    PROGRESS_TOOLS.has(String(m.params?.name ?? "")) &&
    m.params?._meta?.progressToken !== undefined
  );
}

// The scope a JSON-RPC message (or batch) needs. Unknown tools need nothing
// here; the SDK answers them with an error.
export function requiredScope(
  body: unknown,
  policies: Record<string, HostedToolPolicy>
): HostedScope {
  const messages: JsonRpcMessage[] = Array.isArray(body) ? body : [body as JsonRpcMessage];
  let needed: HostedScope = "public";
  for (const m of messages) {
    if (!m || typeof m !== "object" || m.method !== "tools/call") continue;
    const policy = policies[String(m.params?.name ?? "")];
    if (policy && SCOPE_RANK[policy.scope] > SCOPE_RANK[needed]) needed = policy.scope;
  }
  return needed;
}

// Rate-limit weight of a request: the sum over its tool calls.
export function requestCost(body: unknown, policies: Record<string, HostedToolPolicy>): number {
  const messages: JsonRpcMessage[] = Array.isArray(body) ? body : [body as JsonRpcMessage];
  let cost = 0;
  for (const m of messages) {
    if (!m || typeof m !== "object" || m.method !== "tools/call") continue;
    cost += policies[String(m.params?.name ?? "")]?.cost ?? 1;
  }
  return Math.max(1, cost);
}

export const DEFAULT_ALLOWED_ORIGINS = [
  "https://chatgpt.com",
  "https://claude.ai",
  "https://claude.com",
];

export function protectedResourceMetadataUrl(resourceUrl: string): string {
  const u = new URL(resourceUrl);
  return `${u.origin}/.well-known/oauth-protected-resource${u.pathname === "/" ? "" : u.pathname}`;
}

export function createHostedApp(opts: HostedAppOptions): Express {
  const app = express();
  const policies = opts.policies ?? hostedToolPolicies();
  const limiter = opts.rateLimiter ?? new RateLimiter();
  const ipLimiter = opts.ipRateLimiter ?? new RateLimiter(600, 60_000);
  const allowedOrigins = new Set(
    [...(opts.allowedOrigins ?? DEFAULT_ALLOWED_ORIGINS), new URL(opts.resourceUrl).origin].map(
      (o) => o.toLowerCase().replace(/\/+$/, "")
    )
  );
  const devHubAuth = opts.devHubBasicAuth || undefined;
  if (
    devHubAuth &&
    !/^(localhost|127\.0\.0\.1|\[::1\])$/.test(new URL(opts.resourceUrl).hostname)
  ) {
    throw new Error("devHubBasicAuth is for local development only (resource URL on localhost).");
  }
  const apiFactory = opts.apiFactory ?? createBearerApi;
  const prmUrl = protectedResourceMetadataUrl(opts.resourceUrl);
  const allowedHosts = new Set(opts.allowedHosts.map((h) => h.toLowerCase()));

  app.disable("x-powered-by");
  // nginx on the same host sets X-Forwarded-*; it is the only proxy hop we trust.
  app.set("trust proxy", "loopback");

  app.use((req, res, next) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader(
      "Access-Control-Allow-Headers",
      "Authorization, Content-Type, Mcp-Session-Id, MCP-Protocol-Version, Mcp-Method, Mcp-Name, Last-Event-ID"
    );
    res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id, WWW-Authenticate");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    if (req.method === "OPTIONS") {
      res.status(204).end();
      return;
    }
    next();
  });

  app.get("/healthz", (_req, res) => {
    res.json({ ok: true });
  });

  // Host allowlist: a browser tricked by DNS rebinding sends its own Host.
  app.use((req, res, next) => {
    const host = String(req.headers.host ?? "")
      .toLowerCase()
      .replace(/:\d+$/, "");
    if (allowedHosts.size > 0 && !allowedHosts.has(host)) {
      res.status(421).json({ error: "misdirected_request" });
      return;
    }
    next();
  });

  const prm = (_req: Request, res: Response) => {
    res.setHeader("Cache-Control", "public, max-age=3600");
    res.json({
      resource: opts.resourceUrl,
      authorization_servers: [opts.issuer],
      // No offline_access: refresh tokens are the authorization server's
      // business, not a requirement of this resource (MCP authorization spec).
      scopes_supported: ["mcp:read", "mcp:write"],
      bearer_methods_supported: ["header"],
      resource_name: "TestingBot",
      ...(opts.documentationUrl && { resource_documentation: opts.documentationUrl }),
    });
  };
  app.get("/.well-known/oauth-protected-resource", prm);
  app.get(`/.well-known/oauth-protected-resource${new URL(opts.resourceUrl).pathname}`, prm);

  // OpenAI plugin directory, domain verification: exactly the token as plain
  // text. Without a token the path stays a 404.
  const challenge = opts.openaiAppsChallenge?.trim();
  if (challenge) {
    app.get("/.well-known/openai-apps-challenge", (_req, res) => {
      res.setHeader("Cache-Control", "no-store");
      res.type("text/plain").send(challenge);
    });
  }

  const mcpPath = new URL(opts.resourceUrl).pathname || "/mcp";

  // Origin check (MCP transport spec): a page in someone's browser must not
  // reach the endpoint, whatever it holds.
  app.use(mcpPath, async (req, res, next) => {
    const origin = req.headers.origin;
    if (origin && !allowedOrigins.has(String(origin).toLowerCase())) {
      logger.warn({ origin: String(origin).slice(0, 100) }, "origin refused");
      res.status(403).json({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32000, message: "Origin not allowed." },
      });
      return;
    }
    if (req.method === "POST" && !(await ipLimiter.take(`ip:${req.ip}`))) {
      res.setHeader("Retry-After", "30");
      res
        .status(429)
        .json({ jsonrpc: "2.0", id: null, error: { code: -32029, message: "Too many requests." } });
      return;
    }
    next();
  });

  app.get(mcpPath, methodNotAllowed);
  app.delete(mcpPath, methodNotAllowed);

  // 2026-07-28 requests. The handler builds one server per request from the
  // options the route below puts in `modernRequest`, after its auth checks.
  // 2025-era requests never reach it (`legacy: "reject"`): the route serves
  // those itself, exactly as before.
  const modernRequest = new AsyncLocalStorage<HostedMcpServerOptions>();
  const modern = createMcpHandler(
    () => {
      const serverOptions = modernRequest.getStore();
      if (!serverOptions) throw new Error("No request context for the MCP server factory");
      return createHostedMcpServer(serverOptions);
    },
    {
      legacy: "reject",
      // One JSON body, unless a tool sends progress (it does so only when the
      // call carried a progressToken): then the answer is a stream.
      responseMode: "auto",
      onerror: (error) => logger.warn({ error: error.message }, "mcp handler"),
      // The SDK's own diagnostics, through our logger instead of the console.
      logger: {
        debug: (...args) => logger.debug({ sdk: args.map(String).join(" ") }, "mcp sdk"),
        warn: (...args) => logger.warn({ sdk: args.map(String).join(" ") }, "mcp sdk"),
      },
    }
  );
  const serveModern = toNodeHandler(modern, {
    onerror: (error) => logger.error({ error: error.message }, "mcp request failed"),
  });

  const MAX_BATCH_SIZE = 20;
  app.post(mcpPath, express.json({ limit: BODY_LIMIT }), async (req: Request, res: Response) => {
    const requestId = crypto.randomUUID();
    if (Array.isArray(req.body)) {
      if (req.body.length > MAX_BATCH_SIZE) {
        res
          .status(400)
          .json(rpcError(req.body, -32600, `Batch size exceeds limit of ${MAX_BATCH_SIZE}.`));
        return;
      }
      if (req.body.length > 1 && !(await ipLimiter.take(`ip:${req.ip}`, req.body.length - 1))) {
        res.setHeader("Retry-After", "30");
        res.status(429).json(rpcError(req.body, -32029, "Too many requests."));
        return;
      }
    }
    // The SDK's own routing decision: true for a 2025-era request (no
    // per-request envelope), false for everything the 2026-07-28 path answers.
    // If it cannot tell, the request takes the 2025 path, as it always did.
    const legacy = await toWebRequest(req, req.body)
      .then((webRequest) => isLegacyRequest(webRequest, req.body))
      .catch(() => true);
    const needed: HostedScope =
      opts.publicDiscovery === false && !req.headers.authorization
        ? "mcp:read"
        : requiredScope(req.body, policies);
    const header = String(req.headers.authorization ?? "");
    const bearerMatch = /^Bearer\s+(\S.*)$/i.exec(header);
    const token = bearerMatch ? bearerMatch[1].trim() : null;

    let info: TokenInfo | null = null;
    if (token) {
      try {
        info = await opts.introspector.introspect(token);
      } catch (error) {
        logger.error(
          { requestId, error: error instanceof Error ? error.message : String(error) },
          "introspection failed"
        );
        res.status(503).json(rpcError(req.body, -32603, "Authorization server unavailable"));
        return;
      }
      // A token that is dead or meant for another resource is a 401 even for
      // public calls, so the client refreshes instead of carrying it around.
      if (!info.active || info.aud !== opts.resourceUrl) {
        unauthorized(res, "invalid_token", "The access token is invalid or expired.");
        return;
      }
    } else if (header) {
      unauthorized(res, "invalid_request", "Use a Bearer token.");
      return;
    }

    if (needed !== "public") {
      if (!info) {
        unauthorized(res, "invalid_token", "Sign in to TestingBot to use this tool.");
        return;
      }
      const scopes = String(info.scope ?? "").split(/\s+/);
      // A Viewer's grant is narrowed to read by the web app whatever they
      // approve, so signing in again (step-up) cannot help: say so as a tool
      // error instead of a 403 that sends the client round the consent page.
      const single = req.body && !Array.isArray(req.body) && req.body.id !== undefined;
      if (!scopes.includes(needed) && info.tb_user_role === "viewer" && single) {
        res.status(200).json({
          jsonrpc: "2.0",
          id: req.body.id,
          result: {
            // Required on a 2026-07-28 result; a 2025 result has no such field.
            ...(legacy ? {} : { resultType: "complete" }),
            isError: true,
            content: [
              {
                type: "text",
                text:
                  "Your TestingBot role is Viewer: you can look at devices, tests and builds, but not start or " +
                  "control browsers and devices. A team admin can change your role (Team settings on testingbot.com). " +
                  "Read-only tools keep working.",
              },
            ],
          },
        });
        return;
      }
      if (!scopes.includes(needed)) {
        res.setHeader(
          "WWW-Authenticate",
          `Bearer error="insufficient_scope", scope="mcp:read mcp:write", resource_metadata="${prmUrl}"`
        );
        res
          .status(403)
          .json(rpcError(req.body, -32003, "This tool needs write access (mcp:write)."));
        return;
      }
    }

    // The client's token is for this server only. Calls that reach the API or
    // hub use a token exchanged for them (when the exchange is on).
    let upstream = token;
    const callsTools = (Array.isArray(req.body) ? req.body : [req.body]).some(
      (m: JsonRpcMessage) => m?.method === "tools/call"
    );
    if (info && token && opts.tokenExchanger && callsTools && !devHubAuth) {
      try {
        upstream = await opts.tokenExchanger.exchange(token);
      } catch (error: any) {
        if (error instanceof TokenExchangeError && error.status === 401) {
          unauthorized(res, "invalid_token", "The access token is invalid or expired.");
          return;
        }
        logger.error(
          { requestId, error: error?.message ?? String(error) },
          "token exchange failed"
        );
        res.status(503).json(rpcError(req.body, -32603, "Authorization server unavailable"));
        return;
      }
    }

    const tokenPrefix = token ? tokenDigest(token).slice(0, 12) : null;
    if (info && needed !== "public") {
      const bucket = `${info.sub}:${info.client_id}`;
      if (!(await limiter.take(bucket, requestCost(req.body, policies)))) {
        res.setHeader("Retry-After", "30");
        res.status(429).json(rpcError(req.body, -32029, "Too many tool calls; slow down."));
        return;
      }
    }

    const api = apiFactory(info ? upstream : null, opts.apiBase);
    const principal: Principal | null =
      info?.sub && upstream
        ? {
            sub: String(info.sub),
            auth: devHubAuth ? { basic: devHubAuth } : { bearer: upstream },
            client: String(info.client_id ?? ""),
          }
        : null;
    const serverOptions: HostedMcpServerOptions = {
      api,
      config: {
        "testingbot-key": "",
        "testingbot-secret": "",
        "testingbot-bearer": info ? (upstream ?? undefined) : undefined,
        "api-base": opts.apiBase,
      },
      policies,
      principal,
      registry: opts.sessionRegistry,
      timeoutMs: opts.toolTimeoutMs,
      onToolCall: (tool, ms, isError, args, result) => {
        try {
          opts.observer?.({
            tool,
            ms,
            isError,
            args,
            result,
            user: info?.sub,
            client: info?.client_id ? String(info.client_id) : undefined,
          });
        } catch {
          /* an observer must not break a tool call */
        }
        if (info?.sub)
          opts.usage?.record({
            user_id: Number(info.sub),
            client: String(info.client_id ?? ""),
            tool,
            ok: !isError,
            ms,
            session: tool === "startSession" ? undefined : sessionHash(args?.sessionId),
          });
        logger.info(
          {
            requestId,
            tool,
            ms,
            isError,
            token: tokenPrefix,
            user: info?.sub,
            client: info?.client_id,
          },
          "tool call"
        );
      },
    };

    const first = (Array.isArray(req.body) ? req.body[0] : req.body) as JsonRpcMessage | undefined;
    if (first?.method === "initialize" || first?.method === "server/discover") {
      const meta = first.params?._meta ?? {};
      const clientInfo =
        first.params?.clientInfo ?? meta["io.modelcontextprotocol/clientInfo"] ?? {};
      logger.info(
        {
          requestId,
          client: String(clientInfo.name ?? "").slice(0, 80),
          clientVersion: String(clientInfo.version ?? "").slice(0, 40),
          protocolVersion: String(
            first.params?.protocolVersion ?? meta["io.modelcontextprotocol/protocolVersion"] ?? ""
          ).slice(0, 20),
        },
        first.method === "initialize" ? "initialize" : "discover"
      );
    }

    if (!legacy) {
      try {
        await modernRequest.run(serverOptions, () => serveModern(req, res, req.body));
      } catch (error) {
        logger.error(
          { requestId, error: error instanceof Error ? error.message : String(error) },
          "mcp request failed"
        );
        if (!res.headersSent) res.status(500).json(rpcError(req.body, -32603, "Internal error"));
      }
      return;
    }

    const server = createHostedMcpServer(serverOptions);
    const transport = new NodeStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      // A stream only for a tool call that asked for progress; JSON otherwise.
      enableJsonResponse: !asksForProgress(req.body),
    });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });

    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      logger.error(
        { requestId, error: error instanceof Error ? error.message : String(error) },
        "mcp request failed"
      );
      if (!res.headersSent) res.status(500).json(rpcError(req.body, -32603, "Internal error"));
    }
  });

  // Malformed JSON from express.json.
  app.use((err: any, req: Request, res: Response, next: NextFunction) => {
    if (err?.type === "entity.parse.failed") {
      res
        .status(400)
        .json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      return;
    }
    if (err?.type === "entity.too.large") {
      res
        .status(413)
        .json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Request too large" } });
      return;
    }
    next(err);
  });

  function unauthorized(res: Response, error: string, description: string) {
    res.setHeader(
      "WWW-Authenticate",
      `Bearer error="${error}", error_description="${description}", resource_metadata="${prmUrl}", scope="${CHALLENGE_SCOPE}"`
    );
    res.status(401).json({ error, error_description: description });
  }

  return app;
}

function methodNotAllowed(_req: Request, res: Response) {
  res.setHeader("Allow", "POST, OPTIONS");
  res
    .status(405)
    .json({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "Method not allowed." } });
}

function rpcError(body: unknown, code: number, message: string) {
  const id =
    !Array.isArray(body) && body && typeof body === "object" ? ((body as any).id ?? null) : null;
  return { jsonrpc: "2.0", id, error: { code, message } };
}
