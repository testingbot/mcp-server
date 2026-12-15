# Client compatibility

This page records what each MCP client expects from us, and where each test checks it. The facts were checked on 2026-12-13 against each client's documentation and, where the client is open source, its code. Anything marked unverified could not be confirmed.

## Tests

- `tests/e2e/client-compat.e2e.test.ts`
  - `tools/list` fits every client's limits.
  - Every client profile below signs in with the MCP SDK's OAuth client and gets one consent, write access and a working tool call.
- `tests/e2e/client-oauth.e2e.test.ts` covers the cases a user lives through:
  - one consent before a device session;
  - silent refresh;
  - signing in again after revoking access;
  - a Viewer gets a clear error, not a loop.
- The web app runs the same profiles against the real Rails server: `testingbot/web` `spec/requests/oauth/client_compatibility_spec.rb`.
- `run-real-clients.ts` (`npm run test:clients`) runs real AI clients against the sandbox and records the run to video.
- `cimd/*.json` are the clients' real Client ID Metadata Documents, fetched from their `client_id` URLs. Refresh them when a client changes:

  ```sh
  for p in claude-ai:https://claude.ai/oauth/mcp-oauth-client-metadata claude-code:https://claude.ai/oauth/claude-code-client-metadata chatgpt:https://chatgpt.com/oauth/client.json codex:https://chatgpt.com/oauth/codex/client.json vscode:https://vscode.dev/oauth/client-metadata.json; do curl -s "${p#*:}" -o "tests/clients/cimd/${p%%:*}.json"; done
  ```

## What each client does

| Client                    | Identifies with                                                                                        | Redirect URI                                                                                                                                                                        | Scope it requests                                                                                      |
| ------------------------- | ------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| claude.ai, Claude Desktop | CIMD `https://claude.ai/oauth/mcp-oauth-client-metadata`, else DCR                                     | `https://claude.ai/api/mcp/auth_callback`                                                                                                                                           | From the 401's `WWW-Authenticate`, else PRM `scopes_supported` (adds `offline_access` if listed)       |
| Claude Code               | CIMD `…/claude-code-client-metadata`, else DCR                                                         | `http://localhost:<port>/callback`                                                                                                                                                  | Same as claude.ai                                                                                      |
| ChatGPT                   | CIMD `https://chatgpt.com/oauth/client.json` (prefers `private_key_jwt`, also offers `none`), else DCR | `https://chatgpt.com/connector_platform_oauth_redirect`                                                                                                                             | OIDC scopes if advertised. Needs refresh tokens.                                                       |
| Codex CLI                 | CIMD `https://chatgpt.com/oauth/codex/client.json` when the AS offers CIMD and `none`, else DCR        | `http://127.0.0.1:<port>/callback`                                                                                                                                                  | Config, else `WWW-Authenticate`, else PRM. Sends `resource` only if configured.                        |
| Gemini CLI                | DCR (`scope: ""`)                                                                                      | `http://localhost:<port>/oauth/callback`                                                                                                                                            | Config, else AS `scopes_supported`. Checks `iss`. Refuses a `registration_endpoint` on another origin. |
| VS Code                   | CIMD `https://vscode.dev/oauth/client-metadata.json`, else DCR with 4 redirect URIs                    | `http://127.0.0.1:33418/`, `https://vscode.dev/redirect`                                                                                                                            | Adds `offline_access` if listed                                                                        |
| Cursor                    | DCR                                                                                                    | `http://localhost:8787/callback`; web `https://www.cursor.com/agents/mcp/oauth/callback`. Old builds used `cursor://…`, which we refuse (custom schemes can be claimed by any app). | `scopes_supported`                                                                                     |
| Perplexity                | DCR                                                                                                    | `https://www.perplexity.ai/rest/connections/oauth_callback`                                                                                                                         |                                                                                                        |
| Mistral Le Chat           | DCR                                                                                                    | `https://callback.mistral.ai/v1/integrations_auth/oauth2_callback` (third-party source)                                                                                             |                                                                                                        |
| Antigravity CLI (Google)  | No sign-in when headless: `agy -p` reports Unauthorized (we observed this)                             |                                                                                                                                                                                     |                                                                                                        |

Limits on tool names and schemas that the tests enforce:

- **Names:** Anthropic `^[a-zA-Z0-9_-]{1,128}$`. Claude Code and Codex prefix `mcp__<server>__`. Gemini prefixes `mcp_<server>__` and cuts names at 63 characters. VS Code allows `[a-z0-9_-]` only. OpenAI function names are at most 64 characters.
- **Tool count:** under 100 (`@google/genai` `mcpToTool`) and 128 (VS Code per request).
- **Schemas:** draft-07 object schemas with explicit `properties`, no `$ref`.
- **Capabilities:** the server must declare the `tools` capability, or Gemini CLI lists no tools.

## Findings from building this (2026-12-13)

1. **Read-only tokens for most clients (fixed).** The 401 challenge asked for `scope="mcp:read"`. Clients use that scope first (the spec says to, and the SDK, Claude, Codex and VS Code do), so they got read-only tokens and a second consent page at the first start, tap or type. The challenge now asks for `mcp:read mcp:write`. The web app still narrows a Viewer to read-only, and a Viewer calling a write tool now gets a clear tool error instead of a 403 that loops through consent.
2. **Clients that never sign in mid-session.** Antigravity sees our tools (`tools/list` needs no token), then fails the first call with "Unauthorized". It doesn't sign in when the connection needs a token either. `--auth-on-connect` (option `publicDiscovery: false`) is there to test which mode a client handles.
3. **`server/discover`.** Antigravity tries this newer method first and gets a 400, then falls back to `initialize`, which works.
4. **ChatGPT `private_key_jwt`.** Rails ignores a `client_assertion` that comes with a `client_id` (tested). If ChatGPT ever sends an assertion _without_ `client_id`, Rails answers `invalid_client`. Unverified until a real ChatGPT connection.

## Sources

- **Claude:**
  - https://claude.com/docs/connectors/building/authentication
  - https://code.claude.com/docs/en/mcp
  - https://platform.claude.com/docs/en/agents-and-tools/mcp-connector
- **ChatGPT:**
  - https://developers.openai.com/apps-sdk/build/auth
  - https://help.openai.com/en/articles/12584461
- **Codex:**
  - github.com/openai/codex `codex-rs/rmcp-client/src/perform_oauth_login.rs`
  - https://learn.chatgpt.com/docs/extend/mcp?surface=cli
- **Gemini CLI:** github.com/google-gemini/gemini-cli `packages/core/src/mcp/oauth-provider.ts`, `tools/mcp-tool.ts`
- **@google/genai:** github.com/googleapis/js-genai `src/mcp/_mcp.ts`
- **VS Code:**
  - github.com/microsoft/vscode `src/vs/base/common/oauth.ts`
  - https://github.com/microsoft/vscode/issues/294055
- **Cursor:**
  - https://docs.grok.com/build/agents-window/mcp
  - https://forum.cursor.com/t/cursor-cli-robinhood-mcp-oauth-fails/162865
- **Perplexity:** https://www.perplexity.ai/help-center/en/articles/13915507-adding-custom-remote-connectors
- **Mistral:** https://docs.mistral.ai/le-chat/knowledge-integrations/connectors/mcp-connectors
- **Copilot Studio:** https://learn.microsoft.com/en-us/microsoft-copilot-studio/mcp-add-existing-server-to-agent
