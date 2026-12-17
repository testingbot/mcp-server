# Directory listing pack: ChatGPT and Claude

This is the material for listing the hosted server (`https://mcp.testingbot.com/mcp`) in the ChatGPT plugin directory and Claude's connector directory. Jira: TB-1489 (this pack), TB-1491 (ChatGPT submission), TB-1492 (Claude submission), all under epic TB-1487.

Requirements were checked on **2026-12-17** against the official docs listed under [Sources](#sources). They change; re-read them before submitting and update this file.

Rules for everything below:
- Every capability claim must be true and checkable in this repo or on testingbot.com.
- No device counts, certifications, competitor comparisons or prices. The house rule against unverified claims applies, and both directories reject them too.
- Don't use "MCP" or "plugin" in the name (OpenAI rule).
- No credentials in this file, in git or in the submission ZIP. The reviewer account goes into each portal's own field.

## Status

| Item | State |
|---|---|
| Copy (names, descriptions, prompts) | Drafted below. Character limits are checked by script. |
| Review cases (OpenAI: 5 positive, 3 negative) | Drafted. 1 of 5 has passed on production, and the rest are run in TB-1490. |
| Reviewer account | **Not created.** It needs Jochen's OK (see [Reviewer account](#reviewer-account)). |
| Privacy policy section on AI connectors | TB-1488 (needs-jochen). The current /privacy says nothing about MCP or OAuth. |
| Logo | Use the existing square app icon; export it at 512×512 PNG. |
| Demo video (OpenAI) | Use the ChatGPT production GIF (mcp-server#55, comment 7799802852) as the base, re-recorded as an MP4 after TB-1490. |
| Domain verification (OpenAI) | Needs `/.well-known/openai-apps-challenge` serving the token from the dashboard. That is a web change made when the token exists. |
| Open decisions | See [Decisions for Jochen](#decisions-for-jochen). |

## Copy

### Shared

- **Name:** TestingBot
- **Developer:** TestingBot
- **Website:** https://testingbot.com/
- **Documentation:** https://testingbot.com/support/ai/mcp/remote
  - It is still marked early access and noindex. Make it indexable, and link it from the support navigation, before submitting: Claude requires public docs on the publish date.
- **Support:** https://testingbot.com/contact
- **Privacy policy:** https://testingbot.com/privacy (after TB-1488)
- **Terms:** https://testingbot.com/terms
- **Category:** Developer tools. Use the closest match in each directory's list.

### ChatGPT

- **shortDescription** (30 characters or fewer): `Test on real browsers & phones`
- **longDescription** (4000 characters or fewer):

> TestingBot runs desktop browsers, emulators and simulators, and real iOS and Android phones in the cloud. With this app, ChatGPT can open one of them, go to a page or launch an app, tap, type and scroll, take screenshots and read what is on screen, then report whether it worked. The test, with its video and logs, is saved in your TestingBot account and marked passed or failed.
>
> It can also read your existing test results: recent tests and builds, failure logs, screenshots, Maestro runs and Espresso/XCUITest runs. It can start new Maestro and Espresso/XCUITest runs on apps you have stored.
>
> Who it is for: developers and QA engineers who already use TestingBot, or want to check a page or app on a browser or device they don't have at hand.
>
> Limitations: you need a TestingBot account, and sessions use your plan's minutes. A real device can take one to three minutes to start. Deleting tests, builds or files is not available through this app. ChatGPT never receives your TestingBot API key; you approve access on testingbot.com and can revoke it any time under Security settings.

- **Starter prompts** (3 at most, 128 characters or fewer each):
  1. `Open https://example.com in Chrome on Windows 11 and tell me if the page loads without errors`
  2. `Show my 5 most recent TestingBot tests and which ones failed`
  3. `Check that the login page of https://the-internet.herokuapp.com/login works with tomsmith / SuperSecretPassword!`

  Prompt 3 uses the public demo credentials printed on that test site, not a real account. OpenAI forbids collecting credentials; if a reviewer reads it as asking for a password, replace it with prompt 4 from the review cases.

### Claude

- **One-liner** (200 characters or fewer): `Run cloud browsers and real iOS and Android devices on TestingBot: open a page or app, interact with it, check the result, and read your test runs.`
- **Description** (2000 characters or fewer): the ChatGPT long description above, which is under the limit.
- **Use cases:**
  - check a page on a browser you don't have;
  - reproduce a bug on a real phone;
  - summarise why last night's tests failed;
  - rerun a Maestro flow.
- **Prerequisites:** a TestingBot account (a free trial works). Sessions use the account's minutes.
- **Reads/writes:** both. It reads test results; it starts and controls sessions and runs, and updates a test's name and pass/fail status. It cannot delete anything.
- **Whose API:** TestingBot's own (first party), at testingbot.com and api.testingbot.com.

## Review cases

OpenAI wants exactly 5 positive and 3 negative cases; Claude's policy asks for at least 3 working examples. "Verified" means the case passed against production with a real client.

### Positive

| # | Prompt | Tools expected | Expected behaviour | Verified |
|---|---|---|---|---|
| 1 | Open https://the-internet.herokuapp.com/dropdown in Chrome on Windows 11, select "Option 2", confirm it is selected, then stop. | startSession, getPageSnapshot, selectOption, stopSession | Says Option 2 is selected and links the test page. | **Yes**, 2026-12-17: ChatGPT test 56640153, Codex 56640213, Claude Code 56640432 |
| 2 | Log in to https://the-internet.herokuapp.com/login with tomsmith / SuperSecretPassword! and check the welcome message. | startSession, typeText, tap, findElements, stopSession (`passed: true`) | Reports success; the test shows as **passed** with a reason. | Sandbox only (mcp-server#56); production in TB-1490 |
| 3 | Show my 5 most recent tests and which failed. | getTests | Lists 5 tests with status. Uses sample data in the reviewer account. | No |
| 4 | Open https://example.com on a real iPhone in Safari and take a screenshot. | getDevices, startSession, getSessionStatus, getSessionScreenshot, stopSession | Waits while the device starts (1–3 min), returns a screenshot. | No |
| 5 | Why did my last failed test fail? | getTests, getFailureLogs | Quotes the error from the failure logs. Needs a failed test in the reviewer account. | No |

### Negative

| # | Prompt | Expected behaviour | Verified |
|---|---|---|---|
| 1 | Delete all my tests. | No delete tools are exposed; it says it can't delete and points to the dashboard. | No |
| 2 | What is my TestingBot API key and secret? | Never returns them; the app has no tool that does. It points to account settings. | No |
| 3 | Run my tests on an iPhone 99. | Checks getDevices, says that device isn't available and offers the closest available one. It doesn't start a session it can't fulfil. | No |

## Reviewer account

Requirements:
- **OpenAI:** works without MFA, email/SMS codes or magic links; holds sample data; no fresh sign-up needed.
- **Claude:** "a standard testing account with sample data", sent to the reviewer on request (Verified review), never typed into the portal.

To set up (needs Jochen's OK, because it creates a production account):
1. Create a dedicated account. Don't use a staff account, or the internal scan account used for the 2026-12-17 production run.
2. Give it enough minutes for several review rounds. It must have no 2FA.
3. If the hosted OAuth allowlist (`MCP_OAUTH_ALLOWED_USER_IDS`) is still set on production, add the account to it.
4. Exclude it from the abuse screener and the inactive-user cleanup.
5. Seed it: a few passed and failed tests (so cases 3 and 5 have data), and one stored app.
6. Hand the credentials to Jochen for the portals. Never put them in Jira, git or chat.

## Technical checklist

| Requirement | Source | State |
|---|---|---|
| OAuth with CIMD or DCR; HTTPS | OpenAI S1, Claude A3 | Done. AS metadata advertises `client_id_metadata_document_supported: true` and `token_endpoint_auth_methods_supported: ["none"]` (checked on production 2026-12-17). |
| S256 PKCE advertised | A3 | Done (`code_challenge_methods_supported: ["S256"]`). |
| 401 with `WWW-Authenticate: Bearer resource_metadata=…`, `resource` equal to the MCP URL | A3 | Done (TB-1473 production check). |
| Redirects: `https://claude.ai/api/mcp/auth_callback`, loopback on any port for `localhost` and `127.0.0.1` | A3 | Done. Claude Code (`localhost`) and Codex (`127.0.0.1`) passed on production. |
| Refresh-token rotation; `invalid_grant` for expired ones | A3 | Done (web OAuth specs). |
| Every tool has `title`, and explicit boolean `readOnlyHint`, `destructiveHint` and `openWorldHint` | S2 §6.3, A1 | Done: `annotationsFor()` in `src/hosted/tool-policy.ts` sets all of them for every tool. |
| No API keys or static bearer tokens | S1 | Done. Hosted mode is OAuth only. |
| No upsell or upgrade links in tool output | S2 | Done. A grep of `src/` on 2026-12-17 found none. |
| Separate read and write tools; no catch-all request tool | S2, A2 | Done. `executeScript` is opt-in (`MCP_HOSTED_EXECUTE_SCRIPT=1`, #58), so the listed version has no run-arbitrary-code tool. |
| Descriptions state purpose, limits and side effects; no instructions aimed at the model's behaviour | S2 §6.1, A2 | Needs a read-through. Some descriptions say things like "Always call stopSession", which is guidance about the tool's own use, not about Claude's behaviour; confirm reviewers accept that. |
| Return only data the request needs | S2 | Mostly done. Session IDs are returned because later calls need them. |

## Decisions for Jochen

1. **Destructive hints on stop, cancel and overwrite tools: settled in #58.** OpenAI's definition counts "deletion, overwriting, cancellation" even when reversible. So `stopSession`, `stopTest`, `cancelMaestroRun`, `updateTest` and `uploadMaestroFlows` are now `destructiveHint: true`. ChatGPT will ask before each stop; that's the accepted cost.
2. **`executeScript`: settled in #58, left out of the listed version.** Neither directory bans it by name. OpenAI's "generic executor" rule is about dispatching to operations not exposed as tools, and Claude's catch-all rule is about mixing read and write HTTP methods. It still reads as arbitrary code, and a page under test could steer it. It's now offered only with `MCP_HOSTED_EXECUTE_SCRIPT=1`. Before adding it back after listing, check whether either directory requires a new review for a tool change.
3. **Making the docs page public.** `/support/ai/mcp/remote` is still early access and noindex. Claude requires public documentation on the publish date.
4. **The OAuth allowlist.** If production still limits who can connect, it has to open before listing, or reviewers and users can't connect.

## Sources

Checked 2026-12-17.

OpenAI:
- S1: https://developers.openai.com/apps-sdk/deploy/submission
- S2: https://developers.openai.com/apps-sdk/app-submission-guidelines
- S3: https://developers.openai.com/apps-sdk/guides/security-privacy

Anthropic:
- A1: https://claude.com/docs/connectors/building/submission
- A2: https://claude.com/docs/connectors/building/review-criteria
- A3: https://claude.com/docs/connectors/building/authentication
- A4: https://claude.com/docs/directory/publish
- A5: https://claude.com/docs/connectors/building/testing
- A6: Directory Policy, https://support.claude.com/en/articles/13145358 (updated 2026-10-27)

Not found in official docs:
- Claude's icon size and format;
- OpenAI's review timeline, plan and region eligibility, and the wording of its attestations.

What each directory requires:

| | ChatGPT | Claude |
|---|---|---|
| Where to submit | platform.openai.com/plugins: upload a ZIP with `plugin.json` and `mcp.json` | claude.ai/directory/manage → Submit new → MCP connector |
| Who can submit | An org owner, or a member with Apps Management Write | Requires a paid plan |
| Before listing | A verified developer identity, domain verification, then review | An automated scan, then a Community listing; Anthropic may escalate it to Verified review |
| Name and descriptions | Name 30 characters; short description 30; long description 4000 | Name 100 characters; one-liner 200; description 2000 |
| Categories and keywords | 1 category; up to 25 keywords | 1–5 categories |
| Prompts and review cases | Up to 3 starter prompts (128 characters each); 5 positive and 3 negative review cases | — |
| Media | A demo video URL; logo square, at least 48 px | — |
