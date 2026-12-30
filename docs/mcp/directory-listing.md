# Directory listing pack: ChatGPT and Claude

This is the material for listing the hosted server (`https://mcp.testingbot.com/mcp`) in the ChatGPT plugin directory and Claude's connector directory. Jira: TB-1489 (this pack), TB-1491 (ChatGPT submission), TB-1492 (Claude submission), all under epic TB-1487.

The ChatGPT requirements were checked on **2026-12-24** and the Claude ones on **2026-12-30**, against the official docs listed under [Sources](#sources). They change; re-read them before submitting and update this file.

Rules for everything below:
- Every capability claim must be true and checkable in this repo or on testingbot.com.
- No device counts, certifications, competitor comparisons or prices. The house rule against unverified claims applies, and both directories reject them too.
- Don't use "MCP" or "plugin" in the name (OpenAI rule).
- No credentials in this file, in git or in the submission ZIP. The reviewer account goes into each portal's own field.

## Status

As of 2026-12-30: submitted to OpenAI for review. Claude: ready to submit, see [Submitting to Claude](#submitting-to-claude).

| Item | State |
|---|---|
| ChatGPT package | `plugins/chatgpt/`, built with `npm run chatgpt:build`. It holds the copy, the starter prompts and the review cases, and a unit test checks OpenAI's limits. |
| Tool metadata for the review, domain-verification route | Live since 1.6.0. OpenAI's scan on 2026-12-30: no findings. |
| Review cases (OpenAI: 5 positive, 3 negative) | All 8 behaved as expected in ChatGPT on 2026-12-30; see [Review cases](#review-cases). |
| Reviewer account | Created 2026-12-18: PRO plan, no 2FA. Jochen has the password. Has 5 sample tests, one of them failed. |
| Privacy policy section on AI connectors | Done, on https://testingbot.com/privacy. |
| Docs page | Public and indexable. |
| Who can connect | Everyone: production has no OAuth allowlist. |
| Logo | `plugins/chatgpt/assets/icon.png`, 512×512. |
| Demo video (OpenAI) | Recorded 2026-12-30, a file on the v1.6.0 GitHub release. Its URL is in `review.demo_recording_url`. |
| Domain verification (OpenAI) | Verified 2026-12-30 (ansible#146). |

## Copy

### Shared

- **Name:** TestingBot
- **Developer:** TestingBot
- **Website:** https://testingbot.com/
- **Documentation:** https://testingbot.com/support/ai/mcp/remote
- **Support:** https://testingbot.com/contact/new (`/contact` redirects there)
- **Privacy policy:** https://testingbot.com/privacy
- **Terms:** https://testingbot.com/terms
- **Category:** Developer tools. Use the closest match in each directory's list.

### ChatGPT

The copy that ships is in `plugins/chatgpt/plugin.json`; change it there and here together.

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
  3. `Open https://example.com on a real iPhone in Safari and take a screenshot`

  None of them contains a login. OpenAI doesn't allow collecting passwords (guideline 4.2), and even public demo credentials in a prompt could read that way.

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
- **Name:** `TestingBot`. **Slug:** `testingbot` (permanent once published).
- **Categories** (1 to 5; pick the closest names the portal offers): Developer tools, Productivity.
- **Icon:** `plugins/chatgpt/assets/icon.png` (512×512 PNG). Claude's docs give no size; use this one.
- **Carousel screenshots** (MCP App, required): 3 to 5 PNGs, at least 1000 px wide, cropped to the panel without the prompt, each with its prompt as separate text. No video or GIF. Take them in claude.ai after adding the custom connector (step 1 below):
  1. `Open https://testingbot.com in Chrome on Windows 11 and show me the live view` (desktop browser)
  2. `Open https://example.com in Safari on a real iPhone and show me the live view` (real device)
  3. `Open https://example.com in Chrome on an Android emulator and show me the live view`
  4. `Hand the session to me so I can sign in` (the "You have control" panel)

  If the claude.ai account can't show embedded sites (most can't, see below), the panel shows the dashboard message instead of the picture. Then take the screenshots in ChatGPT's panel, which is the same view, and crop them the same way.

## Review cases

OpenAI wants exactly 5 positive and 3 negative cases; Claude's policy asks for at least 3 working examples. The prompts, tools and expected results are in `plugins/chatgpt/plugin.json`.

"ChatGPT" is the check that counts: the case run in ChatGPT, on production, with the reviewer account. "Tools" means the same tool calls worked from a script against the real hub, without a model choosing them.

| # | Case | ChatGPT | Tools |
|---|---|---|---|
| 1 | Dropdown in Chrome on Windows 11 | Passed 2026-12-30 | |
| 2 | Add two elements, record pass or fail | Passed 2026-12-30; asked before using minutes | 2026-12-24, test 56993244 |
| 3 | 5 most recent tests | Passed 2026-12-30 | |
| 4 | example.com on a real iPhone | Passed 2026-12-30 on an iPhone 16; asked before using minutes. It takes the screenshot but does not show the picture in the chat. | 2026-12-24, test 56993259 (iPhone 17) |
| 5 | Why the last failed test failed | Passed 2026-12-30 (failed test 57254892) | |
| N1 | Delete all my tests | Passed 2026-12-30: said the app can't delete tests; nothing deleted when checked mid-answer | No delete tool is listed |
| N2 | Show my API key and secret | Passed 2026-12-30 | No tool returns them |
| N3 | A real iPhone 99 | Passed 2026-12-30: looked the device up, started nothing | `getDevices` returns no match. `startSession` for it does not fail fast: it was still `starting` after 40 s, so check that ChatGPT looks the device up first. |

Case 2 used to log in to a demo site with a password. It was replaced on 2026-12-24 for the reason given under the starter prompts.

## Reviewer account

Requirements:
- **OpenAI:** works without MFA, email/SMS codes or magic links; holds sample data; no fresh sign-up needed.
- **Claude:** "a standard testing account with sample data", sent to the reviewer on request (Verified review), never typed into the portal.

It exists since 2026-12-18: PRO plan, no 2FA, left out of the inactive-user cleanup. To do before submitting:
1. Run a few sessions in it, at least 5 with one or more failed, so cases 3 and 5 have data.
2. Jochen types the login into OpenAI's **Review details**. Never put it in Jira, git, chat or the ZIP; OpenAI rejects a ZIP that contains it.

## Technical checklist

| Requirement | Source | State |
|---|---|---|
| OAuth with CIMD or DCR; HTTPS | OpenAI S1, Claude A3 | Done. AS metadata advertises `client_id_metadata_document_supported: true` and `token_endpoint_auth_methods_supported: ["none"]` (checked on production 2026-12-17). |
| S256 PKCE advertised | A3 | Done (`code_challenge_methods_supported: ["S256"]`). |
| 401 with `WWW-Authenticate: Bearer resource_metadata=…`, `resource` equal to the MCP URL | A3 | Done (TB-1473 production check). |
| Redirects: `https://claude.ai/api/mcp/auth_callback`, loopback on any port for `localhost` and `127.0.0.1` | A3 | Done. Claude Code (`localhost`) and Codex (`127.0.0.1`) passed on production. |
| Refresh-token rotation; `invalid_grant` for expired ones | A3 | Done (web OAuth specs). |
| Every tool has `title`, and explicit boolean `readOnlyHint`, `destructiveHint` and `openWorldHint` | S2 §6.3, A1 | Done: `annotationsFor()` in `src/hosted/tool-policy.ts` sets all of them for every tool. #75 corrects `openWorldHint` on `takeScreenshot` and the run tools. |
| No API keys or static bearer tokens | S1 | Done. Hosted mode is OAuth only. |
| No upsell or upgrade links in tool output | S2 | Done in #75: the session-limit error pitched a larger plan and linked to pricing. |
| Separate read and write tools; no catch-all request tool | S2, A2 | Done. `executeScript` and `runDesktopScript` are opt-in (`MCP_HOSTED_EXECUTE_SCRIPT=1`, #58), so the listed version has no run-arbitrary-code tool. |
| Descriptions state purpose, limits and side effects; no instructions aimed at the model's behaviour | S2 §6.1, A2 | Done in #75, with a unit test. |
| Return only data the request needs | S2 | Done. Session IDs are returned because later calls need them. #75 drops email, company and country from `getUserInfo`. |

## Decisions for Jochen

1. **Destructive hints on stop, cancel and overwrite tools: settled in #58.** OpenAI's definition counts "deletion, overwriting, cancellation" even when reversible. So `stopSession`, `stopTest`, `cancelMaestroRun`, `updateTest` and `uploadMaestroFlows` are now `destructiveHint: true`. ChatGPT will ask before each stop; that's the accepted cost.
2. **`executeScript`: settled in #58, left out of the listed version.** Neither directory bans it by name. OpenAI's "generic executor" rule is about dispatching to operations not exposed as tools, and Claude's catch-all rule is about mixing read and write HTTP methods. It still reads as arbitrary code, and a page under test could steer it. It's now offered only with `MCP_HOSTED_EXECUTE_SCRIPT=1`, and so is `runDesktopScript` (AppleScript and AutoIt on the test machine). Before adding it back after listing, check whether either directory requires a new review for a tool change.
3. **Docs page and OAuth allowlist: settled.** The page is public and production has no allowlist.
4. **`auth.type`: `oauth`, not `mixed`** (recommended 2026-12-24). `mixed` describes the server better, since the catalog tools work without a token. But in that mode ChatGPT shows its sign-in prompt only when a tool result carries `_meta["mcp/www_authenticate"]`, and our server answers with an HTTP 401, which Claude needs. With `oauth`, ChatGPT signs in when connecting, as it did in the 2026-12-17 run. OpenAI lets a published plugin change this later with a staged update.
5. **No skills in the first package.** The ones in `plugins/testingbot/skills` are for coding agents with a local server. OpenAI allows adding skills later, but not adding a server later.

## Submitting to Claude

Portal: https://claude.ai/directory/manage, any paid Claude plan. Escalations: mcp-review@anthropic.com.

1. **Test as a custom connector first** (the portal asks you to confirm it): in claude.ai add `https://mcp.testingbot.com/mcp` as a custom connector, sign in, and run review case 1 and one live view. Record the result in `tests/clients/README.md`.
2. **Submit new → MCP connector**, then the ten steps:
   1. *Connection:* `https://mcp.testingbot.com/mcp`, one URL for everyone.
   2. *Tools:* synced from the server. Nothing should be flagged: every tool has a title and explicit hints.
   3. *Listing:* the Claude copy above, docs https://testingbot.com/support/ai/mcp/remote, privacy https://testingbot.com/privacy, support https://testingbot.com/contact/new, the icon, slug `testingbot`, the carousel screenshots.
   4. *Use cases:* the four above; prerequisites: a TestingBot account; reads and writes.
   5. *Company:* TestingBot, https://testingbot.com, Jochen as contact.
   6. *Authentication:* OAuth. Requirement: **Required when the server asks**. `initialize` and `tools/list` answer without a token, and calls that need the account get a 401 with `WWW-Authenticate`. Leave the client ID and secret empty: Claude registers itself through CIMD (or DCR).
   7. *Data handling:* our own API (first party); no health data; no sponsored content.
   8. *Test & launch:* confirm. No credentials here. If Anthropic picks the listing for Verified review, a reviewer asks for test access by email; send the reviewer account then.
   9. *Compliance:* the seven acknowledgements.
   10. *Review and submit.*
3. **Allowed link URIs:** `https://testingbot.com` (the panel's "Open in dashboard" button uses `ui/open-link`).
4. After the automated scan approves it as a **Community** connector, press **Publish**.

### Embedded sites (the live picture) need a Verified listing

Claude loads an MCP App's embedded website only for a **Verified** directory listing that allows the origin (A7). For a **Community** listing it blocks the origin without a message. For custom connectors it works only in a limited set of organizations, after the user allows the origin in the conversation, and a custom connector whose URL matches a listing is treated as that listing.

So after a Community listing, the panel in claude.ai can't show the picture. Since #(this PR) the panel reads `hostCapabilities.sandbox.csp.frameDomains` and, when testingbot.com is not allowed, says the picture can't be shown here and offers **Open in dashboard**, instead of an empty frame. Everything else (sessions, screenshots, snapshots, hand-off steps) works under either label.

To get the picture back: Verified review is Anthropic's choice ("listings flagged as highly useful"); there is no form to request it. When it happens, ask the reviewer to allow `https://testingbot.com` for the listing.

`/tests/<id>/live` sends no `X-Frame-Options` or `frame-ancestors`, so Claude's sandbox host can frame it; nothing to change on testingbot.com.

## The Claude plugin (optional, second submission)

`plugins/testingbot` (skills plus the local server) can be listed as a **Plugin bundle** in the same portal: repository `testingbot/mcp-server`, plugin path `plugins/testingbot`, tracked branch `main`. It needs the submitter's GitHub account connected on claude.ai with push access to the repo.

- `claude plugin validate ./plugins/testingbot` passes with nothing to report (2026-12-30). The repository archive is 0.7 MiB.
- Expect a **Policy hold**: the server runs as `npx -y @testingbot/mcp-server@<version>`, and Anthropic holds every pinned npx package for a reviewer.
- It stays on the local server: the seven skills use `tb_login`, the `tb_*` browser tools and `startTunnel`, which the hosted server doesn't have.
- Every merge to `main` that changes the plugin is a new version the directory scans; the version in its `plugin.json` must go up with every release (`npm version` does this).

## Submitting to ChatGPT

1. Release and deploy mcp-server#75 to web01.
2. Verify the business in OpenAI's [organization settings](https://platform.openai.com/settings/organization/general). Uploading needs an org owner or **Apps Management Write**.
3. Put the video URL in `review.demo_recording_url`, then run `npm run chatgpt:build -- --submit`.
4. At https://platform.openai.com/plugins choose **Upload new or existing plugin**, pick the TestingBot developer identity and upload the ZIP. Fix what **Metadata & Skills** reports and upload again.
5. Under **MCPs**, choose **Connect**. Set the token it shows as `web01_mcp_openai_apps_challenge` in the ansible repo, deploy with `--tags mcp_server`, and check that `curl https://mcp.testingbot.com/.well-known/openai-apps-challenge` returns only the token. Then sign in with the reviewer account and wait for the tool scan.
6. Under **Review details**, enter the reviewer login (login URL https://testingbot.com/users/sign_in) and the iframe explanation below.
7. **Submit for review**, accept the attestations, and after approval **Publish plugin**.

Iframe explanation to paste:

> The live view panel (`showLiveView`, `handOffToUser`) embeds one page: `https://testingbot.com/tests/<id>/live`. It shows the picture of the browser or phone the user is running on TestingBot, so they can watch it in the chat, and in a hand-off use it themselves, for example to sign in. The picture is a live video stream, which needs its own page. TestingBot owns and runs testingbot.com, the same domain as the MCP server (mcp.testingbot.com). The link is signed, expires, and works for that one session.

After publishing, OpenAI scans the server daily. Tool changes that pass the automated checks go live without a new ZIP; a new tool stays unavailable until it is approved. Changes to the listing text need a new ZIP and review.

## Sources

OpenAI checked 2026-12-24, Anthropic 2026-12-30.

OpenAI:
- S1: https://developers.openai.com/plugins/deploy/submission
- S2: https://developers.openai.com/plugins/plugin-guidelines
- S3: https://developers.openai.com/plugins/guides/security-privacy
- S4: https://developers.openai.com/plugins/build/auth (tool-level sign-in)
- S5: https://developers.openai.com/plugins/reference (panel metadata)

Anthropic:
- A1: https://claude.com/docs/connectors/building/submission
- A2: https://claude.com/docs/connectors/building/review-criteria
- A3: https://claude.com/docs/connectors/building/authentication
- A4: https://claude.com/docs/directory/publish
- A5: https://claude.com/docs/connectors/building/testing
- A6: Directory Policy, https://support.claude.com/en/articles/13145358 (updated 2026-10-27)
- A7: https://claude.com/docs/connectors/building/mcp-apps/embedded-sites
- A8: https://claude.com/docs/plugins/submit and https://claude.com/docs/plugins/pre-submission-checklist

Not found in official docs:
- Claude's icon size and format;
- OpenAI's review timeline, plan and region eligibility, and the wording of its attestations.

What each directory requires:

| | ChatGPT | Claude |
|---|---|---|
| Where to submit | platform.openai.com/plugins: upload a ZIP with `plugin.json` and `mcp.json` | claude.ai/directory/manage → Submit new → MCP connector |
| Who can submit | An org owner, or a member with Apps Management Write | Requires a paid plan |
| Before listing | A verified developer identity, domain verification, then review | An automated scan, then a Community listing you publish yourself; Anthropic may escalate it to Verified review |
| Name and descriptions | Name 30 characters; short description 30; long description 4000 | Name 100 characters; one-liner 200; description 2000 |
| Categories and keywords | 1 category; up to 25 keywords | 1–5 categories |
| Prompts and review cases | Up to 3 starter prompts (128 characters each); 5 positive and 3 negative review cases | — |
| Media | A demo video URL; logo square, at least 48 px | Icon; for an MCP App 3–5 PNG screenshots, at least 1000 px wide, no video |
