// How each MCP client identifies itself and where it wants the browser sent
// back after sign-in. Sources (checked 2026-12-13) are in tests/clients/README.md;
// the cimd/*.json files are the clients' real metadata documents, fetched
// from the URLs in their client_id (refresh with `npm run clients:refresh-cimd`).
import { readFileSync } from "node:fs";
import type { ClientProfile } from "./sdk-client.js";

const doc = (name: string) =>
  JSON.parse(readFileSync(new URL(`./cimd/${name}.json`, import.meta.url), "utf8"));

export const CIMD_DOCUMENTS: Record<string, unknown> = Object.fromEntries(
  ["claude-ai", "claude-code", "chatgpt", "codex", "vscode"].map((n) => {
    const d = doc(n);
    return [d.client_id, d];
  })
);

export interface Profile extends ClientProfile {
  // false: the sign-in is expected to be refused (and why).
  accepted?: true | { refused: string };
}

export const PROFILES: Profile[] = [
  // Client ID Metadata Documents: the client_id is the document URL.
  {
    name: "claude.ai / Claude Desktop (CIMD)",
    cimdUrl: "https://claude.ai/oauth/mcp-oauth-client-metadata",
    redirectUri: "https://claude.ai/api/mcp/auth_callback",
  },
  {
    name: "Claude Code (CIMD)",
    cimdUrl: "https://claude.ai/oauth/claude-code-client-metadata",
    redirectUri: "http://localhost:53682/callback", // ephemeral port; registered without one
  },
  {
    name: "ChatGPT (CIMD)",
    cimdUrl: "https://chatgpt.com/oauth/client.json",
    redirectUri: "https://chatgpt.com/connector_platform_oauth_redirect",
  },
  {
    name: "Codex CLI (CIMD)",
    cimdUrl: "https://chatgpt.com/oauth/codex/client.json",
    redirectUri: "http://127.0.0.1:41999/callback",
  },
  {
    name: "VS Code (CIMD)",
    cimdUrl: "https://vscode.dev/oauth/client-metadata.json",
    redirectUri: "http://127.0.0.1:33418/",
  },
  // Dynamic Client Registration, with the metadata each client sends.
  {
    name: "claude.ai (DCR fallback)",
    redirectUri: "https://claude.ai/api/mcp/auth_callback",
    metadata: { client_name: "Claude" },
  },
  {
    name: "ChatGPT (DCR)",
    redirectUri: "https://chatgpt.com/connector_platform_oauth_redirect",
    metadata: { client_name: "ChatGPT" },
  },
  {
    name: "Codex CLI (DCR)",
    redirectUri: "http://127.0.0.1:41999/callback",
    metadata: { client_name: "Codex" },
  },
  {
    name: "Gemini CLI (DCR)",
    redirectUri: "http://localhost:38123/oauth/callback",
    metadata: { client_name: "Gemini CLI MCP Client", scope: "" },
  },
  {
    name: "VS Code (DCR)",
    redirectUri: "https://vscode.dev/redirect",
    metadata: {
      client_name: "Visual Studio Code",
      redirect_uris: [
        "https://insiders.vscode.dev/redirect",
        "https://vscode.dev/redirect",
        "http://127.0.0.1/",
        "http://127.0.0.1:33418/",
      ],
      application_type: "native",
    } as any,
  },
  {
    name: "Cursor desktop (DCR)",
    redirectUri: "http://localhost:8787/callback",
    metadata: { client_name: "Cursor" },
  },
  {
    name: "Cursor on the web (DCR)",
    redirectUri: "https://www.cursor.com/agents/mcp/oauth/callback",
    metadata: { client_name: "Cursor" },
  },
  {
    name: "Perplexity (DCR)",
    redirectUri: "https://www.perplexity.ai/rest/connections/oauth_callback",
    metadata: { client_name: "Perplexity" },
  },
  {
    name: "Mistral Le Chat (DCR)",
    redirectUri: "https://callback.mistral.ai/v1/integrations_auth/oauth2_callback",
    metadata: { client_name: "Mistral" },
  },
  {
    name: "MCP Inspector (DCR)",
    redirectUri: "http://localhost:6274/oauth/callback",
    metadata: { client_name: "MCP Inspector" },
  },
  // Refused by design: a custom scheme can be claimed by any app on the
  // machine (RFC 8252 8.4 prefers loopback). Old Cursor builds used this one;
  // current Cursor uses http://localhost:8787/callback.
  {
    name: "Cursor (legacy custom scheme)",
    redirectUri: "cursor://anysphere.cursor-mcp/oauth/callback",
    metadata: { client_name: "Cursor" },
    accepted: { refused: "Each redirect_uri must be https, or http on a loopback address" },
  },
];

// The names clients give our tools, and their limits.
export const TOOL_NAME_RULES: { client: string; full: (n: string) => string; re: RegExp }[] = [
  { client: "Anthropic API / claude.ai", full: (n) => n, re: /^[a-zA-Z0-9_-]{1,128}$/ },
  { client: "Claude Code", full: (n) => `mcp__testingbot__${n}`, re: /^[a-zA-Z0-9_-]{1,128}$/ },
  { client: "Codex CLI", full: (n) => `mcp__testingbot__${n}`, re: /^[a-zA-Z0-9_-]{1,128}$/ },
  // Gemini truncates past 63 characters, which can make names collide.
  {
    client: "Gemini CLI",
    full: (n) => `mcp_testingbot__${n}`,
    re: /^[a-zA-Z_][a-zA-Z0-9_\-.:]{0,63}$/,
  },
  { client: "VS Code", full: (n) => n, re: /^[a-z0-9_-]+$/i },
  { client: "OpenAI function calling", full: (n) => n, re: /^[a-zA-Z0-9_-]{1,64}$/ },
];
