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

| Client | Identifies with | Redirect URI | Scope it requests |
|---|---|---|---|
| claude.ai, Claude Desktop | CIMD `https://claude.ai/oauth/mcp-oauth-client-metadata`, else DCR | `https://claude.ai/api/mcp/auth_callback` | From the 401's `WWW-Authenticate`, else PRM `scopes_supported` (adds `offline_access` if listed) |
| Claude Code | CIMD `…/claude-code-client-metadata`, else DCR | `http://localhost:<port>/callback` | Same as claude.ai |
| ChatGPT | CIMD `https://chatgpt.com/oauth/client.json` (prefers `private_key_jwt`, also offers `none`), else DCR | `https://chatgpt.com/connector_platform_oauth_redirect` | OIDC scopes if advertised. Needs refresh tokens. |
| Codex CLI | CIMD `https://chatgpt.com/oauth/codex/client.json` when the AS offers CIMD and `none`, else DCR | `http://127.0.0.1:<port>/callback` | Config, else `WWW-Authenticate`, else PRM. Sends `resource` only if configured. |
| Gemini CLI | DCR (`scope: ""`) | `http://localhost:<port>/oauth/callback` | Config, else AS `scopes_supported`. Checks `iss`. Refuses a `registration_endpoint` on another origin. |
| VS Code | CIMD `https://vscode.dev/oauth/client-metadata.json`, else DCR with 4 redirect URIs | `http://127.0.0.1:33418/`, `https://vscode.dev/redirect` | Adds `offline_access` if listed |
| Cursor | DCR | `http://localhost:8787/callback`; web `https://www.cursor.com/agents/mcp/oauth/callback`. Old builds used `cursor://…`, which we refuse (custom schemes can be claimed by any app). | `scopes_supported` |
| Perplexity | DCR | `https://www.perplexity.ai/rest/connections/oauth_callback` | |
| Mistral Le Chat | DCR | `https://callback.mistral.ai/v1/integrations_auth/oauth2_callback` (third-party source) | |
| Antigravity CLI (Google) | No MCP OAuth at all (1.5.30): headless and interactive both report `tools/call: Unauthorized` and never open a sign-in. Antigravity users need the local (stdio) server with an API key. | | |

Limits on tool names and schemas that the tests enforce:

- **Names:** Anthropic `^[a-zA-Z0-9_-]{1,128}$`. Claude Code and Codex prefix `mcp__<server>__`. Gemini prefixes `mcp_<server>__` and cuts names at 63 characters. VS Code allows `[a-z0-9_-]` only. OpenAI function names are at most 64 characters.
- **Tool count:** under 100 (`@google/genai` `mcpToTool`) and 128 (VS Code per request).
- **Schemas:** draft-07 object schemas with explicit `properties`, no `$ref`.
- **Capabilities:** the server must declare the `tools` capability, or Gemini CLI lists no tools.

## Findings from building this (2026-12-13)

1. **Read-only tokens for most clients (fixed).** The 401 challenge asked for `scope="mcp:read"`. Clients use that scope first (the spec says to, and the SDK, Claude, Codex and VS Code do), so they got read-only tokens and a second consent page at the first start, tap or type. The challenge now asks for `mcp:read mcp:write`. The web app still narrows a Viewer to read-only, and a Viewer calling a write tool now gets a clear tool error instead of a 403 that loops through consent.
2. **Clients that never sign in mid-session.** Antigravity sees our tools (`tools/list` needs no token), then fails the first call with "Unauthorized". It doesn't sign in when the connection needs a token either. `--auth-on-connect` (option `publicDiscovery: false`) is there to test which mode a client handles.
3. **`server/discover`.** Antigravity tries this newer method first and gets a 400, then falls back to `initialize`, which works.
4. **ChatGPT `private_key_jwt`.** Rails ignores a `client_assertion` that comes with a `client_id` (tested). The real ChatGPT connection on 2026-12-17 (below) exchanged its token fine, so this doesn't happen in practice.

## Production check (2026-12-17, https://mcp.testingbot.com/mcp)

Each client signed in with real OAuth against testingbot.com, then did the same task: start Chrome on Windows 11 at `https://the-internet.herokuapp.com/dropdown`, select "Option 2", read the selection back, stop the session. Results were checked on the test pages, not only in the model's answer.

| Client | How it signed in | Tool calls | Result |
|---|---|---|---|
| ChatGPT (Plus, Plugins → Add → Add custom MCP server) | CIMD `chatgpt.com/oauth/client.json`; it discovered all of this itself and asked for `mcp:read mcp:write offline_access` | startSession, getPageSnapshot, selectOption, getPageSnapshot, stopSession | PASS (56 s) |
| Codex CLI | CIMD, loopback `127.0.0.1` | startSession, getPageSnapshot, selectOption, getPageSnapshot, stopSession | PASS |
| Claude Code | CIMD, loopback `localhost`, `prompt=consent`, via `/mcp` → Authenticate | startSession, selectOption, executeScript, stopSession | PASS |
| Antigravity CLI 1.5.30 | Never starts a sign-in (see the table above) | | Not supported |
| Gemini CLI 0.58 | Not run: the free tier refuses this account, and Vertex AI needs `aiplatform.endpoints.predict` on the GCP project. In an `expect` session its terminal UI stalls after the splash screen. | | Not run |

Notes:
- **Custom MCP servers on ChatGPT** need no Business workspace (Plus, December 2026).
- **Claude Code before sign-in:** it lists all 55 tools as connected, because tool listing is public. The first write tool then fails with "needs you to sign in again (run /mcp to re-authenticate)", and `/mcp` → tbprod shows "Auth: not signed in" with an Authenticate option. Headless (`claude -p`) passes that message on to the user, which is clear enough.
- **Connected apps:** all three clients appear under Settings → Security & credentials → Connected apps, named from their metadata documents, and Revoke works.
- **claude.ai web connector:** not checked here, because browser automation may not open claude.ai's settings. It uses the same CIMD flow as Claude Code (`claude.ai/oauth/mcp-oauth-client-metadata`, covered in the e2e tests).

## Production check after v1.5.0 (2026-12-18)

Re-run after v1.5.0 went live on web01 and the consent-page CSRF fix (web#1314) was deployed. Before that fix, Allow failed on production with "Invalid authenticity token", because the page's `no-referrer` policy made the browser send `Origin: null`.

Task: start Chrome on Windows, open `https://the-internet.herokuapp.com/login`, sign in as `tomsmith`, check for "You logged into a secure area!", stop the session. The prompt does not mention pass/fail. Results were checked in the test records and `mcp_usage_events`, not only in the model's answer.

| Client | Tool calls (from `mcp_usage_events`) | Test | Result |
|---|---|---|---|
| Codex CLI | startSession, getPageSnapshot, typeText ×2, tap, getPageText, stopSession | 56725719 "Heroku login success check" | PASS, marked passed with its own reason |
| Claude Code | startSession, typeText ×2, waitFor, stopSession | 56725917 "Login check - the-internet" | PASS, marked passed with its own reason |

Notes:
- **stopSession passed/reason (#56):** both clients set the result without being asked, so neither test shows "Unknown".
- **executeScript hidden on hosted:** Claude Code used it on 2026-12-17. Here it was not offered, and the client did the task with typeText and waitFor.
- **Codex `--no-browser` sign-in waits about 5 minutes** for the callback, then exits. An Allow clicked after that ends on "connection refused" at `127.0.0.1:<port>/callback`, and that code can't be reused. Start a new `codex mcp login`.
- **Claude Code grants from the day before were no longer accepted.** `/mcp` showed tbprod as connected with 54 tools (listing is public), and the first tool call asked for sign-in again. Authenticate from the tbprod entry fixed it.
- Both grants were revoked after the run.

### Real devices, web and app (2026-12-18)

The same two clients each ran four tasks on real devices: the Heroku login in the phone browser, and the sample app (`sample.apk` / `sample.ipa`) with 10 + 5 = 15, on Android and on iPhone. The prompts named no device and no tool. All 8 tests show `success=1` with a reason written by the client, and every `session_start` event shows `start_real=true` and `start_ok=true`.

| Task | Codex CLI | Claude Code |
|---|---|---|
| Android web | 56726910, Galaxy S24 / Android 14, Chrome | 56726943, Galaxy S23 / Android 13, Chrome |
| iPhone web | 56726979, iPhone 14 / iOS 17.6, Safari | 56726901, iPhone 16 / iOS 26.5, Safari |
| Android app | 56727012, Galaxy S24 / Android 14 | 56726919, Pixel 9 / Android 16 |
| iPhone app | 56726952, iPhone 13 / iOS 18.5 | 56726973, iPhone 16 / iOS 26.5 |

- Both clients called `getDevices` first to pick a free device. For the apps, Codex used `uploadRemoteFile` and Claude Code had the server fetch the URL into storage. Either way, startSession got a `tb://` id.
- Time from start to ready: 10.8–28 s.
- 78 tool calls in total, none failed.
- **Real Android Chrome: the first Login `tap` after `typeText` did nothing** for both clients. The tool said "Tapped", but the form was not sent. Codex retried the same tap after `waitFor`. Claude Code tapped by coordinates. Both then passed. iOS Safari was not affected. Most likely the first click lands while the soft keyboard is closing and the layout is moving.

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
