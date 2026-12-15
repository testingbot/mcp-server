# Tests

Tiers, cheapest first. To try the server by hand, `npm run sandbox` (see `sandbox/README.md`).

| Tier            | Command                                            | What runs                                                                                                                                                              | Time     |
| --------------- | -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| Unit            | `npm test`                                         | Each module on its own, with fake `fetch`                                                                                                                              | ~5 s     |
| End to end      | `npm run test:e2e`                                 | The real hosted server over HTTP against fakes and a real Chrome (below), plus sign-in for every client profile with the MCP SDK's OAuth client                        | ~1 min   |
| Live            | `TB_LIVE=1 TB_KEY=… TB_SECRET=… npm run test:live` | The hosted server against the production hub and real devices. Uses minutes.                                                                                           | 3-10 min |
| Real AI clients | `npm run test:clients`                             | Codex (OpenAI), Claude Code and Antigravity (Gemini) do the same tasks against the sandbox; recorded to video. Uses your model accounts. See `tests/clients/README.md` | 5-15 min |

## End-to-end harness (`tests/harness`, `tests/e2e`)

`startHarness()` boots, on ephemeral ports:

- **The hosted server itself.** The Express app, the real `Introspector`, `RateLimiter`, `SessionRegistry` and `HubClient`, with nothing mocked in-process.
- **`fake-backends.ts`.** A stand-in for testingbot.com's RFC 7662 introspection endpoint and for api.testingbot.com.
  - Introspection checks the shared secret and `Host`, and can be switched to `down` or `garbage`.
  - Both record every request, so tests can assert what was sent and what must never be sent.
- **`hub.ts`, the TestingBot hub.**
  - Browser sessions are proxied to a real chromedriver and headless Chrome. Mobile browsers use Chrome's phone emulation.
  - Native-app sessions are served by a stateful fake Appium driver: a two-field calculator with UiAutomator2 / XCUITest page source. It reproduces the real XCUITest quirks:
    - `clear` changes nothing;
    - an `Other` wrapper shares the field's accessibility id and is listed first.
  - Fault switches: start delay, start failure, a session the hub ended, and the hub being unreachable.
- **`fixture-site.ts`.** Pages for the cases that matter: a hidden duplicate link, a form, a button at a fixed position, a long page, 400 buttons, a slow page, and a page with hostile text.

Tests talk to the server with the MCP SDK client (`h.connect(token)`), or with raw HTTP for protocol edges (`h.raw(body, headers)`). `h.token(sub, {...})` issues a token with any scope, audience, expiry or active state.

The browser suites need a chromedriver that matches the local Chrome. They skip without one.

- Set `CHROMEDRIVER=/path/to/chromedriver`, or have one on `PATH`.
- In CI, GitHub's ubuntu runners provide `$CHROMEWEBDRIVER`.
- Locally: `npx @puppeteer/browsers install chromedriver@<your Chrome version>`.

The harness found these on its first runs, so keep the real chromedriver in the loop:

- the wrong W3C element key;
- the introspection `Host` header dropped by `fetch`;
- `id` locators that W3C drivers reject.

### Shared session store

`tests/e2e/shared-store.e2e.test.ts` needs Redis. It uses `REDIS_URL` when set (CI runs a `redis:7` service). Otherwise it starts a local `redis-server` on a free port, and it is skipped if there is none. `h.replica()` starts a second server process on the same hub, authorization server and resource URL.

## Live tier (`tests/live`)

Runs the matrix from the PR against real devices:

- Windows 11 Chrome;
- Android Chrome and a native app;
- iOS Safari and a native app.

It authenticates with the dev-only `key:secret` path, which is refused unless the resource URL is on localhost, until the hub accepts OAuth bearers in production.

Override the devices with `TB_LIVE_ANDROID`, `TB_LIVE_ANDROID_APP_DEVICE`, `TB_LIVE_IOS`, `TB_LIVE_IOS_APP_DEVICE` and `TB_LIVE_IOS_VERSION`. Pick cases with `TB_LIVE_ONLY=desktop,ios-app`.

Most real iPhone models are a single phone, which needs about 10 minutes of cleanup after each session. A request for a model whose phone is busy or resetting waits in the hub's queue and times out after 330 s. So the app cases pick a real phone the devices API shows as free (iPhone 15 or newer other than the Safari model; a recent Pixel or Galaxy). Back-to-back runs on a fixed model will fail.

## Tool-choice evals (`evals/`)

`npm run eval` runs Claude against the hosted server and the harness. It needs Claude API credentials: run `ant auth login`, or set `ANTHROPIC_API_KEY`. It costs tokens and never runs in CI.

Each scenario in `evals/scenarios.ts` is a user request with checks on what actually happened: harness state, the tool calls made, and the final answer. Examples: sign in on a page, add two numbers in the sample app, don't follow a hostile page, don't reveal a password field, answer a device question without starting a session.

Options:

- `EVAL_ONLY=web-login,android-calc` picks scenarios.
- `EVAL_REPEAT=3` runs each scenario several times.
- `EVAL_MODEL` and `EVAL_EFFORT` choose the model (default `claude-opus-5-5`) and effort (default `medium`).

Results go to `evals/results/`, which is gitignored.
