import { TestingBotConfig } from "./types.js";

// Tool descriptions and outputs are shared by the local (stdio) and the hosted
// (HTTP) server, which offer different tools. Text that points the model at
// another tool must name one that exists in the mode it is shown in: hosted has
// startSession instead of tb_openBrowser, and no startTunnel (it cannot run a
// process on the user's computer).

export const TUNNEL_DOCS_URL = "https://testingbot.com/support/other/tunnel";

export function isHosted(config?: Pick<TestingBotConfig, "hosted"> | null): boolean {
  return Boolean(config?.hosted);
}

// The tool an agent drives a browser with.
export function browserTool(config?: Pick<TestingBotConfig, "hosted"> | null): string {
  return isHosted(config) ? "startSession" : "tb_openBrowser";
}

// How to get a tunnel running, as a clause: "start a tunnel with startTunnel".
export function startTunnelHint(config?: Pick<TestingBotConfig, "hosted"> | null): string {
  return isHosted(config)
    ? `start the TestingBot Tunnel on the user's own computer (${TUNNEL_DOCS_URL})`
    : "start a tunnel with startTunnel";
}
