import { HubError } from "./hub-client.js";

// What went wrong, for callers that word it their own way (an MCP server names
// its tools, a CLI its commands). The message stands on its own as well.
export type DeviceErrorCode =
  | "unknown-element" // details.elementId was never listed, or was replaced
  | "stale-element" // it was listed, and is no longer on screen
  | "no-screenshot" // x/y need a screenshot first; details.what names them
  | "not-cleared" // details.left is what the field (in details.kind) still holds
  | "no-device-name"
  | "bad-app"
  | "invalid"; // anything else about the call itself

export class DeviceError extends Error {
  constructor(
    public code: DeviceErrorCode,
    message: string,
    public details: Record<string, string> = {}
  ) {
    super(message);
  }
}

// The hub no longer knows the session: stopped, timed out, or never there.
export function isEndedSession(err: unknown): boolean {
  return (
    err instanceof HubError &&
    (err.error === "invalid session id" ||
      /terminated or not started|session .*not found|invalid session id/i.test(err.message))
  );
}

export function errorMessage(err: unknown): string {
  if (err instanceof HubError) {
    if (err.status === 401 || err.status === 403) {
      return "TestingBot refused the session for this account. Check the plan includes this device or browser.";
    }
    return err.message;
  }
  return err instanceof Error ? err.message : String(err);
}
