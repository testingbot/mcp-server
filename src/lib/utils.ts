import logger from "./logger.js";

export function sanitizeSessionId(sessionId: string): string {
  return sessionId.replace(/[^a-zA-Z0-9-_]/g, "");
}

export function formatError(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

export function handleMCPError(
  toolName: string,
  error: unknown
): {
  content: Array<{ type: "text"; text: string }>;
  isError: boolean;
} {
  const errorMessage = formatError(error);
  logger.error({ tool: toolName, error: errorMessage }, "Tool execution failed");

  const readableToolName = toolName
    .replace(/([A-Z])/g, " $1")
    .toLowerCase()
    .trim();

  return {
    content: [
      {
        type: "text",
        text: `Failed to ${readableToolName}: ${errorMessage}. Please check your credentials and try again.`,
      },
    ],
    isError: true,
  };
}

export function validateUrl(url: string): boolean {
  try {
    new URL(url);
    return true;
  } catch {
    return false;
  }
}

export function validateHttpUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function isPrivateIpv4(a: number, b: number): boolean {
  return (
    a === 10 ||
    a === 127 ||
    a === 0 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254) ||
    (a === 100 && b >= 64 && b <= 127)
  );
}

// True when a URL points somewhere TestingBot's cloud cannot reach directly:
// localhost, loopback, private/link-local IPv4 ranges, IPv6 loopback/ULA/link-local,
// IPv4-mapped IPv6, mDNS/intranet-style suffixes and single-label hostnames.
export function isPrivateUrl(url: string): boolean {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return false;
  }
  host = host.replace(/^\[|\]$/g, "").replace(/\.$/, "");

  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (/\.(local|internal|lan|home|corp|intranet|test)$/.test(host)) return true;

  const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    return isPrivateIpv4(Number(v4[1]), Number(v4[2]));
  }

  if (host.includes(":")) {
    if (host === "::" || host === "::1" || /^f[cd]/.test(host) || /^fe[89ab]/.test(host)) {
      return true;
    }
    // IPv4-mapped IPv6: Node normalizes `[::ffff:127.0.0.1]` to `::ffff:7f00:1`.
    const mappedHex = host.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (mappedHex) {
      const hi = parseInt(mappedHex[1], 16);
      return isPrivateIpv4((hi >> 8) & 0xff, hi & 0xff);
    }
    const mappedDec = host.match(/^::ffff:(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (mappedDec) {
      return isPrivateIpv4(Number(mappedDec[1]), Number(mappedDec[2]));
    }
    return false;
  }

  // Single-label names ("intranet", "devbox") only resolve on a local network.
  return !host.includes(".");
}

export const PRIVATE_URL_HINT =
  "This URL is on localhost or a private network, which TestingBot's cloud can only reach through a TestingBot Tunnel. Start one with startTunnel (or check getTunnelList).";

// The same, for the hosted server, which cannot start a tunnel itself.
export const HOSTED_PRIVATE_URL_HINT =
  "This URL is on localhost or a private network, which TestingBot's cloud can only reach through a TestingBot Tunnel. The user starts one on their own computer (https://testingbot.com/support/other/tunnel); check getTunnelList.";

export function privateUrlHint(config?: { hosted?: boolean } | null): string {
  return config?.hosted ? HOSTED_PRIVATE_URL_HINT : PRIVATE_URL_HINT;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// A value is unusable when it is empty or an unsubstituted template such as
// `${user_config.testingbot-key}` (a .mcpb install whose optional fields were
// left blank) or `${input:TESTINGBOT_KEY}`.
export function usable(value: string | undefined): string {
  const v = value?.trim() ?? "";
  return /^\$\{[^}]*\}$/.test(v) ? "" : v;
}
