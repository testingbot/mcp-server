# Sandbox: the hosted MCP server on your machine

```sh
npm run sandbox
```

This starts everything the hosted server (`--http` mode) talks to, so you can work on it, or connect an MCP client to it, without the Rails app, Redis or TestingBot credentials:

| Part | What it is |
|---|---|
| `http://localhost:3100/mcp` | The real hosted server code (`src/hosted/*`) |
| `http://localhost:3100/__sandbox/` | **Inspector**: OAuth steps, every MCP request, tool calls with their results, the latest device or browser screen, and the client's transcript, live |
| `http://localhost:3101` | Development OAuth server with the web app's rules (`dev-authz.ts`): DCR, CIMD, PKCE S256, refresh rotation, token exchange, introspection. Its sign-in page lets you pick a dev user: a member, or a Viewer (read only) |
| Fake hub and API | Browser sessions run in your local Chrome (through chromedriver). Android and iOS sessions run a simulated sample app. |
| Test website | A login form, links, a page with 400 buttons, and a page that tries prompt injection |

## Connect a client

The sandbox prints a setup line for each client. Each one signs in through the browser the first time.

| Client | Command or config |
|---|---|
| Claude Code | `claude mcp add --transport http testingbot-sandbox http://localhost:3100/mcp` |
| Codex CLI | `codex mcp add testingbot-sandbox --url http://localhost:3100/mcp`, then `codex mcp login testingbot-sandbox` |
| VS Code | `.vscode/mcp.json`: `{"servers":{"testingbot-sandbox":{"type":"http","url":"http://localhost:3100/mcp"}}}` |
| Cursor | `~/.cursor/mcp.json`: `{"mcpServers":{"testingbot-sandbox":{"url":"http://localhost:3100/mcp"}}}` |
| MCP Inspector | `npx @modelcontextprotocol/inspector`, then Streamable HTTP and the URL above |
| curl, scripts | Use the ready-made `Authorization: Bearer …` token it prints |

ChatGPT and claude.ai can't reach localhost. Their sign-in is still tested, with their real client metadata documents, in `tests/e2e/client-compat.e2e.test.ts`.

## Options

```
npm run sandbox -- --real             sessions on TestingBot's real hub, using your key (~/.testingbot)
npm run sandbox -- --auto-approve     skip the sign-in page (signs in as the member)
npm run sandbox -- --auth-on-connect  require a token for initialize too, not only for tool calls
npm run sandbox -- --port 3200        the OAuth server then uses 3201
```

To run against the web app's real OAuth server instead, start the Rails sandbox and set `OAUTH_ISSUER`, `OAUTH_INTROSPECT_URL`, `OAUTH_INTROSPECT_SECRET` and `OAUTH_INTROSPECT_HOST`. Rails's `MCP_RESOURCE_URL` must be the sandbox's `/mcp` URL.

## Test commands

| Command | What it runs | Time |
|---|---|---|
| `npm test` | Unit tests | about 5 s |
| `npm run test:e2e` | The hosted server against the fakes, including real sign-in with the MCP SDK's OAuth client for every client profile | about 1 min |
| `npm run test:clients` | **Real AI clients**: Codex (OpenAI), Claude Code (Anthropic) and Antigravity (Google Gemini) get the same tasks against the sandbox, recorded to a video in `test-results/clients/` | 10–15 min; uses your own model accounts |
| `npm run test:live` | Real TestingBot devices | minutes; uses your key |
| `npm run eval` | Claude through 11 scenarios, scored on what happened | needs Claude API credentials |
| `npm run typecheck` | `src` plus tests, sandbox and evals | |

`npm run test:clients -- --only codex --scenario login --no-video` runs a quick subset.
