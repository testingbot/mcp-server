import { sleep as realSleep } from "./utils.js";
import type { DeviceCredentials } from "./credentials.js";

const SLOW_DOWN_INCREMENT_MS = 5_000;
const MIN_POLL_INTERVAL_MS = 1_000;
const DEFAULT_INTERVAL_MS = 5_000; // RFC 8628 §3.5 default when `interval` is omitted.
const DEFAULT_EXPIRES_IN_S = 900; // Fallback flow lifetime when `expires_in` is missing.

interface DeviceCodeResponse {
  device_code: string;
  user_code: string;
  verification_uri: string;
  verification_uri_complete?: string;
  expires_in: number;
  interval: number;
}

export interface ActiveFlow {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete: string;
  expiresAt: number; // epoch ms
  intervalMs: number;
}

export type PollResult =
  | { status: "approved"; creds: DeviceCredentials }
  | { status: "denied" }
  | { status: "expired" }
  | { status: "pending"; intervalMs: number };

export interface PollDeps {
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  fetchImpl?: typeof fetch;
}

// Poll POST /mcp/oauth/device/token until a terminal state or `deadline`.
// Polls at least once (so a re-call after the user has approved resolves
// immediately), then sleeps `interval` between polls, honoring `slow_down`.
export async function pollDeviceToken(
  baseUrl: string,
  deviceCode: string,
  deadline: number,
  intervalMs: number,
  deps: PollDeps = {}
): Promise<PollResult> {
  const sleep = deps.sleep ?? realSleep;
  const now = deps.now ?? Date.now;
  const doFetch = deps.fetchImpl ?? fetch;

  let interval = intervalMs;
  for (;;) {
    const res = await doFetch(`${baseUrl}/mcp/oauth/device/token`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ device_code: deviceCode }),
    });

    if (res.ok) {
      let creds: DeviceCredentials;
      try {
        creds = (await res.json()) as DeviceCredentials;
      } catch {
        throw new Error(
          "The login server returned an unreadable success response. Run tb_login again."
        );
      }
      if (!creds?.client_key || !creds?.client_secret || !creds?.user?.email) {
        throw new Error("The login response was missing credentials. Run tb_login again.");
      }
      return { status: "approved", creds };
    }

    const err = (await res.json().catch(() => ({ error: "unknown" }))) as { error?: string };
    switch (err.error) {
      case "authorization_pending":
        break;
      case "slow_down":
        interval += SLOW_DOWN_INCREMENT_MS;
        break;
      case "access_denied":
        return { status: "denied" };
      case "expired_token":
      case "invalid_grant":
        return { status: "expired" };
      default:
        throw new Error(
          `Unexpected response from device token endpoint: ${err.error ?? `HTTP ${res.status}`}`
        );
    }

    // A non-finite deadline (e.g. derived from a bad expires_in) must never spin.
    if (!Number.isFinite(deadline) || now() >= deadline) {
      return { status: "pending", intervalMs: interval };
    }
    await sleep(interval);
  }
}

function positiveNumber(value: unknown, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export async function startDeviceFlow(baseUrl: string): Promise<ActiveFlow> {
  const res = await fetch(`${baseUrl}/mcp/oauth/device/code`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_id: "testingbot-mcp" }),
  });
  if (!res.ok) {
    throw new Error(`Could not start login (device/code returned HTTP ${res.status}).`);
  }
  let code: DeviceCodeResponse;
  try {
    code = (await res.json()) as DeviceCodeResponse;
  } catch {
    throw new Error("The login server returned an unreadable response. Run tb_login again.");
  }
  if (!code?.device_code || !code?.user_code || !code?.verification_uri) {
    throw new Error("The login server returned an incomplete response. Run tb_login again.");
  }
  const expiresInS = positiveNumber(code.expires_in, DEFAULT_EXPIRES_IN_S);
  const intervalMs = Math.max(
    positiveNumber(code.interval, DEFAULT_INTERVAL_MS / 1000) * 1000,
    MIN_POLL_INTERVAL_MS
  );
  return {
    deviceCode: code.device_code,
    userCode: code.user_code,
    verificationUri: code.verification_uri,
    verificationUriComplete: code.verification_uri_complete ?? code.verification_uri,
    expiresAt: Date.now() + expiresInS * 1000,
    intervalMs,
  };
}

export function deviceInstructions(flow: ActiveFlow): string {
  return [
    `To finish signing in to TestingBot:`,
    ``,
    `1. Open ${flow.verificationUri} in your browser`,
    `2. Enter the code: ${flow.userCode}`,
    `   (or open ${flow.verificationUriComplete} to pre-fill it)`,
    `3. Sign in if needed, then click **Authorize**`,
    ``,
    `Once you've authorized in the browser, run \`tb_login\` again and I'll complete the sign-in. No API key or secret to copy.`,
  ].join("\n");
}
