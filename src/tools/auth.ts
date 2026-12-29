import { z } from "zod";
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { TestingBotConfig } from "../lib/types.js";
import { handleMCPError } from "../lib/utils.js";
import { writeCredentialsFile } from "../lib/credentials.js";
import {
  deviceInstructions,
  pollDeviceToken,
  startDeviceFlow,
  type ActiveFlow,
  type PollResult,
} from "../lib/auth-device.js";
import {
  openBrowser,
  openBrowserCommand,
  raceWithTimeout,
  startLoopback,
  type ActiveLoopback,
  type LoopbackHandle,
  type LoopbackResult,
} from "../lib/auth-loopback.js";
import logger from "../lib/logger.js";

export { openBrowserCommand, pollDeviceToken, startLoopback };
export type { LoopbackResult, PollResult };

// Browser-based authentication for the TestingBot MCP server. No API key or
// secret is ever copied or pasted; tb_login hands back the user's existing
// client_key/client_secret and writes them to ~/.testingbot/credentials.
//
// Two mechanisms, auto-selected:
//   1. LOOPBACK (default on a desktop): open the browser to /auth?port=...&
//      identifier=testingbot-mcp and capture the redirect to a localhost
//      listener (RFC 8252 style). Seamless — nothing to type.
//   2. DEVICE CODE (RFC 8628; used on headless/remote machines or via
//      mode:"device"): print a short URL + code; the user enters it in any
//      browser. Resumable across tb_login calls.
//
// Device endpoints (POST /mcp/oauth/device/{code,token}); loopback endpoint
// (GET /auth -> redirect to http://127.0.0.1:<port>/callback?key=&secret=).

function baseUrl(): string {
  return (process.env.TESTINGBOT_BASE_URL ?? "https://testingbot.com").replace(/\/+$/, "");
}

// How long a single `tb_login` call blocks waiting for the user before returning
// "still waiting" and asking the agent to call again. Kept under common MCP
// client tool-call timeouts. The underlying flow stays alive across calls, so a
// client timeout simply means the next call resumes and completes.
function pollWindowMs(): number {
  const fromEnv = Number(process.env.TESTINGBOT_DEVICE_POLL_WINDOW_MS);
  return Number.isFinite(fromEnv) && fromEnv >= 0 ? fromEnv : 25_000;
}

function loopbackWaitMs(): number {
  const fromEnv = Number(process.env.TESTINGBOT_LOOPBACK_WAIT_MS);
  return Number.isFinite(fromEnv) && fromEnv >= 0 ? fromEnv : 60_000;
}

// The loopback listener stays open this long (across multiple tb_login calls) so
// a slow user can still complete after an intermediate "still waiting" reply.
function loopbackLifetimeMs(): number {
  const fromEnv = Number(process.env.TESTINGBOT_LOOPBACK_LIFETIME_MS);
  return Number.isFinite(fromEnv) && fromEnv > 0 ? fromEnv : 900_000;
}

type AuthMode = "auto" | "loopback" | "device";

function resolveMode(arg?: string): AuthMode {
  const m = (arg ?? process.env.TESTINGBOT_AUTH_MODE ?? "auto").toLowerCase();
  return m === "loopback" || m === "device" ? m : "auto";
}

// Best-effort detection of environments where a local browser/loopback can't
// work (SSH, dev containers, headless Linux). Used only to pick the default
// mechanism in "auto"; the user can always override with mode.
function looksHeadless(): boolean {
  if (process.env.SSH_CONNECTION || process.env.SSH_TTY) return true;
  if (process.env.CODESPACES || process.env.REMOTE_CONTAINERS || process.env.GITPOD_WORKSPACE_ID) {
    return true;
  }
  if (process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
    return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Shared completion + response helpers
// ---------------------------------------------------------------------------

function textResult(text: string, isError = false) {
  return { content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) };
}

async function reinitializeCredentialDependentTools(server: any): Promise<void> {
  try {
    await server?.reinitializeAfterLogin?.();
  } catch (error) {
    logger.warn(
      { err: error instanceof Error ? error.message : String(error) },
      "Could not refresh credential-dependent tools after login; automation tools may need a client restart"
    );
  }
}

// Persist creds + update the live session so subsequent tool calls work without
// a restart (the testingbot-api client reads api_key/api_secret from `options`
// per request; tools reading the shared config see the mutated values too).
// Automation tools are refreshed separately (they freeze creds at registration).
// `email` is known from the device-token response; for the loopback callback
// (which carries only key+secret) we look it up to confirm the creds and label
// the saved file.
async function completeLogin(
  server: any,
  testingBotApi: any,
  config: TestingBotConfig,
  creds: { clientKey: string; clientSecret: string; email?: string }
) {
  config["testingbot-key"] = creds.clientKey;
  config["testingbot-secret"] = creds.clientSecret;
  if (testingBotApi && typeof testingBotApi === "object") {
    testingBotApi.options = testingBotApi.options || {};
    testingBotApi.options.api_key = creds.clientKey;
    testingBotApi.options.api_secret = creds.clientSecret;
  }

  let email = creds.email;
  if (!email && testingBotApi?.getUserInfo) {
    try {
      const info = await testingBotApi.getUserInfo();
      email = info?.email;
    } catch {
      /* best effort — credentials are written regardless */
    }
  }

  const path = writeCredentialsFile({
    client_key: creds.clientKey,
    client_secret: creds.clientSecret,
    user: { email: email ?? "unknown" },
  });

  // Wait briefly for automation tools to re-register so immediate follow-up
  // tool calls see the updated credentials, without hanging login indefinitely.
  await raceWithTimeout(reinitializeCredentialDependentTools(server), 10_000);
  logger.info({ email }, "TestingBot login succeeded");

  return textResult(
    [
      email ? `✓ Logged in as ${email}.` : `✓ Logged in to TestingBot.`,
      ``,
      `Credentials saved to ${path}.`,
      `They're used automatically from now on — no restart needed.`,
    ].join("\n")
  );
}

interface AuthDeps {
  openBrowser?: (url: string) => void;
  createServer?: typeof createServer;
}

const loginSchema = {
  mode: z
    .enum(["auto", "loopback", "device"])
    .optional()
    .describe(
      'How to authenticate. "auto" (default): open the browser and capture the callback on a local port; ' +
        'falls back to a copy-paste code on headless/remote machines. "loopback": force the browser flow. ' +
        '"device": force the copy-paste code flow (use this on SSH/remote/dev-container/web setups where the ' +
        "browser can't reach this machine)."
    ),
};

export default function addAuthTools(
  server: any,
  testingBotApi: any,
  config: TestingBotConfig,
  deps: AuthDeps = {}
) {
  const tools: Record<string, any> = {};
  const openBrowserFn = deps.openBrowser ?? openBrowser;
  const createServerImpl = deps.createServer ?? createServer;

  // Resumable state for this server instance.
  let activeFlow: ActiveFlow | null = null; // device-code flow
  let activeLoopback: ActiveLoopback | null = null; // loopback flow
  // Synchronous sentinels: set before async binds/starts so concurrent calls
  // can't race and leak listeners or duplicate flows.
  let loopbackStarting = false;
  let deviceStarting = false;
  // Set synchronously while a login success is being finalized so a concurrent
  // re-call can't double-complete or start a stray fresh flow.
  let loginInProgress = false;

  async function finishLoopback(result: LoopbackResult) {
    activeLoopback = null;
    if (result.status === "success") {
      loginInProgress = true;
      try {
        return await completeLogin(server, testingBotApi, config, {
          clientKey: result.clientKey,
          clientSecret: result.clientSecret,
        });
      } finally {
        loginInProgress = false;
      }
    }
    if (result.status === "denied") {
      return textResult(
        "Authorization was denied or failed in the browser. Run `tb_login` again to retry.",
        true
      );
    }
    return textResult(
      "The login window expired before you authorized. Run `tb_login` again to reopen the browser, " +
        'or run it with mode "device" to use a copy-paste code instead.',
      true
    );
  }

  function loopbackPending(authUrl: string) {
    return textResult(
      [
        `Opened your browser to authorize TestingBot.`,
        ``,
        `If it didn't open, visit:`,
        authUrl,
        ``,
        `Sign in if needed, then click **Authorize**. After you authorize, run \`tb_login\` again to finish.`,
        ``,
        `On a remote / SSH / dev-container / web setup where the browser can't reach this machine, run \`tb_login\` with mode "device" for a copy-paste code instead.`,
      ].join("\n")
    );
  }

  async function beginLoopback() {
    if (loopbackStarting) {
      return textResult("A browser login is already starting — run `tb_login` again in a moment.");
    }

    // Per-flow CSRF token. testingbot.com echoes it back on the callback; we only
    // accept a callback whose state matches, so the open port is not the sole
    // secret. Generated before the sentinel so a (rare) entropy failure here can't
    // wedge loopbackStarting in the true state.
    const state = randomBytes(32).toString("base64url");

    loopbackStarting = true;

    let handle: LoopbackHandle | null;
    try {
      handle = await startLoopback(loopbackLifetimeMs(), state, createServerImpl);
    } catch (error) {
      loopbackStarting = false;
      throw error;
    }

    if (!handle) {
      loopbackStarting = false;
      logger.warn("Loopback listener unavailable; falling back to the device-code flow");
      return await beginDevice(
        "Couldn't open a local listener for the browser flow, so here's a copy-paste code instead.\n\n"
      );
    }

    const authUrl =
      `${baseUrl()}/auth?port=${handle.port}` +
      `&identifier=testingbot-mcp&state=${encodeURIComponent(state)}`;
    const settled: { value: LoopbackResult | null } = { value: null };
    handle.result.then((r) => {
      settled.value = r;
    });
    activeLoopback = {
      authUrl,
      result: handle.result,
      settled,
      close: handle.close,
      expiresAt: Date.now() + loopbackLifetimeMs(),
    };
    // Tracked now — further re-calls hit the resume path, not a second bind.
    loopbackStarting = false;

    openBrowserFn(authUrl);
    logger.info({ port: handle.port }, "Opened browser for loopback login");

    const raced = await raceWithTimeout(handle.result, loopbackWaitMs());
    if (raced) return await finishLoopback(raced);
    return loopbackPending(authUrl);
  }

  async function resumeLoopback() {
    const lb = activeLoopback as ActiveLoopback;
    if (lb.settled.value) return await finishLoopback(lb.settled.value);
    const raced = await raceWithTimeout(lb.result, loopbackWaitMs());
    if (raced) return await finishLoopback(raced);
    return loopbackPending(lb.authUrl);
  }

  async function beginDevice(prefix = "") {
    if (deviceStarting) {
      return textResult("A device login is already starting — run `tb_login` again in a moment.");
    }
    deviceStarting = true;
    try {
      logger.info("Starting TestingBot device-authorization flow");
      activeFlow = await startDeviceFlow(baseUrl());
      return textResult(prefix + deviceInstructions(activeFlow));
    } finally {
      deviceStarting = false;
    }
  }

  async function resumeDevice() {
    // Capture into a local so a concurrent call clearing activeFlow can't redirect
    // this poll mid-flight.
    const flow = activeFlow as ActiveFlow;
    logger.info("Polling TestingBot device-authorization status");
    const deadline = Math.min(flow.expiresAt, Date.now() + pollWindowMs());
    const result = await pollDeviceToken(baseUrl(), flow.deviceCode, deadline, flow.intervalMs);

    switch (result.status) {
      case "approved":
        activeFlow = null;
        loginInProgress = true;
        try {
          return await completeLogin(server, testingBotApi, config, {
            clientKey: result.creds.client_key,
            clientSecret: result.creds.client_secret,
            email: result.creds.user.email,
          });
        } finally {
          loginInProgress = false;
        }
      case "denied":
        activeFlow = null;
        return textResult(
          "Authorization was denied in the browser. Run `tb_login` again to retry.",
          true
        );
      case "expired":
        activeFlow = null;
        return textResult(
          "The login code expired (codes last 15 minutes). Run `tb_login` again to start over.",
          true
        );
      case "pending":
      default:
        if (result.status === "pending") {
          flow.intervalMs = result.intervalMs; // persist slow_down backoff across re-calls
        }
        return textResult(
          [`Still waiting for you to authorize in the browser.`, ``, deviceInstructions(flow)].join(
            "\n"
          )
        );
    }
  }

  tools.tb_login = server.tool(
    "tb_login",
    "Authenticate with TestingBot — no API key or secret to copy or paste. By default it opens your browser, you " +
      "click Authorize, and the credentials are captured automatically and saved to ~/.testingbot/credentials " +
      "(used by every later tool call this session — no restart). If your browser can't reach this machine " +
      "(SSH / remote / dev container / web), it falls back to a short URL + code you enter in any browser; pass " +
      'mode:"device" to force that. After authorizing in the browser, call tb_login again to finish. Call this ' +
      "whenever credentials are missing.",
    loginSchema,
    async (args: { mode?: AuthMode }) => {
      try {
        // A loopback success is being finalized by a concurrent call — don't
        // start a stray flow or double-complete; let that one finish.
        if (loginInProgress) {
          return textResult("Finishing your sign-in — one moment, then you're all set.");
        }

        const mode = resolveMode(args?.mode);

        // An explicit mode that differs from an in-flight flow abandons it and
        // starts the requested mechanism — otherwise the resume below would trap
        // a user (e.g. on SSH) who asked for mode:"device" inside a live loopback.
        // But if the loopback already succeeded (callback arrived), complete that
        // login rather than discarding a valid authorization the user just granted.
        if (mode === "device" && activeLoopback) {
          if (activeLoopback.settled.value?.status === "success") {
            return await resumeLoopback();
          }
          activeLoopback.close();
          activeLoopback = null;
        }
        if (mode === "loopback" && activeFlow) {
          activeFlow = null;
        }

        // Resume an in-flight flow first so re-calls complete it.
        if (activeLoopback && Date.now() < activeLoopback.expiresAt) {
          return await resumeLoopback();
        }
        activeLoopback?.close();
        activeLoopback = null;

        if (activeFlow && Date.now() < activeFlow.expiresAt) {
          return await resumeDevice();
        }
        activeFlow = null;

        // Start fresh: device flow when forced, or in auto on a headless box.
        if (mode === "device" || (mode === "auto" && looksHeadless())) {
          return await beginDevice();
        }
        return await beginLoopback();
      } catch (error) {
        return handleMCPError("tb_login", error);
      }
    }
  );

  return tools;
}
