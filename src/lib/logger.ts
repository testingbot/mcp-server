import pino from "pino";
import path from "path";
import os from "os";
import fs from "fs";
import { credentialsDir } from "./credentials.js";

// Check if debug logging is enabled via environment variable
const debugToFile = process.env.TESTINGBOT_DEBUG === "true";
const isDevMode = process.env.NODE_ENV === "development" || process.argv.includes("--dev");
// The hosted (--http) server logs one info line per tool call (tool, user,
// time; never arguments) to journald; the stdio server stays quiet.
const isHosted = process.argv.includes("--http");
const logLevel = process.env.LOG_LEVEL || (isDevMode || debugToFile || isHosted ? "info" : "error");

// Create logs directory in a user-writable location with restrictive permissions.
let logFilePath: string | undefined;
if (debugToFile) {
  // The fallback is a fresh folder with a random name: a fixed name under a
  // shared /tmp could have been created by someone else.
  const candidates: Array<() => string> = [
    () => {
      const dir = path.join(credentialsDir(), "logs");
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      return dir;
    },
    () => fs.mkdtempSync(path.join(os.tmpdir(), "testingbot-mcp-logs-")),
  ];
  for (const makeDir of candidates) {
    try {
      const logsDir = makeDir();
      try {
        fs.chmodSync(logsDir, 0o700);
      } catch {
        /* best effort */
      }
      logFilePath = path.join(logsDir, "debug.log");
      break;
    } catch {
      /* try next candidate */
    }
  }
}

// Redact known credential / sensitive fields from any logged object.
const redactPaths = [
  "*.api_key",
  "*.api_secret",
  "*.apiKey",
  "*.apiSecret",
  "*.client_secret",
  "*.secret",
  "*.token",
  "*.access_token",
  "*.password",
  "*.authorization",
  "*.Authorization",
  "options.api_key",
  "options.api_secret",
  "args.localFilePath",
  "args.remoteUrl",
  "args.extra",
  "args.env",
  "args.text",
  "args.value",
  "args.headers",
  "args.cookies",
  "args.script",
  "headers.authorization",
];

// MCP servers communicate over stdio — stdout is reserved for JSON-RPC framing.
// All log output MUST go to stderr (fd 2) or a file; never to stdout.
const logger = (() => {
  const base = { level: logLevel, redact: { paths: redactPaths, censor: "[redacted]" } };

  if (debugToFile && logFilePath) {
    return pino({
      ...base,
      transport: {
        target: "pino-pretty",
        options: {
          colorize: false,
          translateTime: "yyyy-mm-dd HH:MM:ss",
          ignore: "pid,hostname",
          destination: logFilePath,
          mkdir: true,
        },
      },
    });
  }

  if (isDevMode) {
    return pino({
      ...base,
      transport: {
        target: "pino-pretty",
        options: {
          colorize: true,
          translateTime: "HH:MM:ss Z",
          ignore: "pid,hostname",
          destination: 2,
        },
      },
    });
  }

  // Production: raw JSON straight to stderr — never stdout.
  return pino(base, pino.destination(2));
})();

if (debugToFile && logFilePath) {
  // Log to stderr so it appears in Claude Desktop logs
  console.error(`🐛 Debug logging enabled: ${logFilePath}`);
}

export default logger;
