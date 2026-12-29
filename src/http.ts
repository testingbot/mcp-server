import logger from "./lib/logger.js";
import { DEFAULT_ALLOWED_ORIGINS, createHostedApp } from "./hosted/http-app.js";
import { sessionRegistry } from "./hosted/session-tools.js";
import { RedisSessionStore } from "./hosted/session-store.js";
import { RedisRateLimiter } from "./hosted/rate-limit.js";
import { TokenExchanger } from "./hosted/token-exchange.js";
import { UsageReporter, startUsageEvent } from "./hosted/usage-reporter.js";
import { Introspector } from "./hosted/introspection.js";

// Hosted mode entry: `testingbot-mcp-server --http [--port 3100]`.
// Configuration comes from the environment (set by the systemd unit):
//   MCP_PUBLIC_URL         https://mcp.testingbot.com/mcp (the resource URL)
//   OAUTH_ISSUER           https://testingbot.com
//   TB_API_BASE            https://api.testingbot.com
//   OAUTH_INTROSPECT_URL   Puma's local bind, e.g. http://127.0.0.1:3000/oauth/introspect
//   OAUTH_INTROSPECT_HOST  Host header for that call (testingbot.com)
//   OAUTH_INTROSPECT_SECRET shared secret (oauth.introspect_secret in Rails)
//   MCP_ALLOWED_HOSTS      comma list, default: the host of MCP_PUBLIC_URL
//   MCP_HOSTED_DESTRUCTIVE_TOOLS=1  also offer the delete* tools
//   MCP_HOSTED_EXECUTE_SCRIPT=1     also offer executeScript and runDesktopScript (left out of the directory listings)
//   TB_HUB_URL             WebDriver hub for startSession (default https://hub.testingbot.com/wd/hub)
//   MCP_DEV_HUB_BASIC_AUTH key:secret for the hub, local development only (localhost resource URL)
//   MCP_ALLOWED_ORIGINS    extra browser origins allowed on /mcp (chatgpt.com, claude.ai and claude.com always are)
//   MCP_SESSION_STORE      redis://… to share device-session handles between processes and keep them
//                          across restarts (no credentials are stored); in memory when unset, and then a
//                          shutdown stops the open sessions
//   MCP_TOKEN_EXCHANGE=1   exchange each client token for a 5-minute API token (RFC 8693) and use only
//                          that upstream; needs the web app's token-exchange grant (TB-1478)
//   OAUTH_TOKEN_URL        token endpoint for the exchange (default: OAUTH_INTROSPECT_URL with /token)
//   MCP_USAGE_URL          where usage numbers go (default: OAUTH_INTROSPECT_URL with /mcp_usage);
//                          MCP_USAGE_DISABLED=1 turns them off
//   OPENAI_APPS_CHALLENGE  domain-verification token from OpenAI's plugin dashboard, served at
//                          /.well-known/openai-apps-challenge (404 when unset)
export function parseHttpPort(argv: string[], envPort: string | undefined): number {
  let raw: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--port") {
      raw = argv[i + 1];
      if (!raw || raw.startsWith("--")) {
        throw new Error("Invalid --port value: expected a port number between 1 and 65535.");
      }
      break;
    }
    if (argv[i].startsWith("--port=")) {
      raw = argv[i].slice("--port=".length);
      break;
    }
  }
  const source = raw ?? envPort ?? "3100";
  const port = Number(source);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid port "${source}": expected an integer between 1 and 65535.`);
  }
  return port;
}

export async function startHttp(argv: string[] = process.argv): Promise<void> {
  const port = parseHttpPort(argv, process.env.PORT);
  const bind = process.env.MCP_BIND ?? "127.0.0.1";

  const resourceUrl = process.env.MCP_PUBLIC_URL ?? "https://mcp.testingbot.com/mcp";
  const introspectUrl = process.env.OAUTH_INTROSPECT_URL;
  const introspectSecret = process.env.OAUTH_INTROSPECT_SECRET;
  if (!introspectUrl || !introspectSecret) {
    throw new Error(
      "OAUTH_INTROSPECT_URL and OAUTH_INTROSPECT_SECRET are required in --http mode."
    );
  }

  const hostHeader = process.env.OAUTH_INTROSPECT_HOST;
  const sibling = (path: string) => new URL(path, introspectUrl).toString();
  const tokenExchanger =
    process.env.MCP_TOKEN_EXCHANGE === "1"
      ? new TokenExchanger({
          url: process.env.OAUTH_TOKEN_URL ?? sibling("token"),
          secret: introspectSecret,
          hostHeader,
        })
      : undefined;
  const usage =
    process.env.MCP_USAGE_DISABLED === "1"
      ? undefined
      : new UsageReporter({
          url: process.env.MCP_USAGE_URL ?? sibling("mcp_usage"),
          secret: introspectSecret,
          hostHeader,
        });
  if (usage) {
    sessionRegistry().opts.onStart = (ev) => usage.record(startUsageEvent(ev));
  }

  const store = sessionRegistry().opts.store;
  const redisClient = store instanceof RedisSessionStore ? store.redis : undefined;

  const app = createHostedApp({
    tokenExchanger,
    usage,
    ...(redisClient
      ? {
          rateLimiter: new RedisRateLimiter(redisClient, 120, 60_000, "tbmcp:rl:grant:"),
          ipRateLimiter: new RedisRateLimiter(redisClient, 600, 60_000, "tbmcp:rl:ip:"),
        }
      : {}),
    resourceUrl,
    issuer: process.env.OAUTH_ISSUER ?? "https://testingbot.com",
    apiBase: process.env.TB_API_BASE ?? "https://api.testingbot.com",
    introspector: new Introspector({
      url: introspectUrl,
      secret: introspectSecret,
      hostHeader: process.env.OAUTH_INTROSPECT_HOST,
    }),
    allowedHosts: (process.env.MCP_ALLOWED_HOSTS ?? new URL(resourceUrl).hostname)
      .split(",")
      .map((h) => h.trim())
      .filter(Boolean),
    documentationUrl: "https://testingbot.com/support/ai/mcp/remote",
    openaiAppsChallenge: process.env.OPENAI_APPS_CHALLENGE,
    devHubBasicAuth: process.env.MCP_DEV_HUB_BASIC_AUTH,
    allowedOrigins: [
      ...DEFAULT_ALLOWED_ORIGINS,
      ...(process.env.MCP_ALLOWED_ORIGINS ?? "")
        .split(",")
        .map((o) => o.trim())
        .filter(Boolean),
    ],
  });

  const server = app.listen(port, bind, () => {
    logger.info({ port, bind, resourceUrl }, "TestingBot MCP Server listening (hosted HTTP mode)");
  });
  server.on("error", (err) => {
    logger.error({ err, port, bind }, "Hosted HTTP server failed to listen");
    process.exit(1);
  });

  // Drain on SIGTERM: stop accepting, let in-flight calls (max 60 s) finish.
  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, "Shutting down hosted MCP server");
    server.close(() => {
      void sessionRegistry()
        .stopAll()
        .then((n) => logger.info({ stopped: n }, "Stopped open device sessions"))
        .then(() => usage?.close())
        .catch((err) => logger.error({ err }, "Error during hosted server shutdown"))
        .finally(() => process.exit(0));
    });
    server.closeIdleConnections?.();
    setTimeout(() => process.exit(0), 65_000).unref();
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}
