// npm run sandbox [-- --real] [--auto-approve] [--port 3100] [--no-browsers]
// Runs the hosted MCP server locally with everything it needs, and prints
// how to connect each MCP client to it. See sandbox/README.md.
import { startSandbox } from "./sandbox.js";

const argv = process.argv.slice(2);
const flag = (f: string) => argv.includes(f);
const val = (f: string) => (argv.includes(f) ? argv[argv.indexOf(f) + 1] : undefined);

if (flag("--help") || flag("-h")) {
  console.log(`npm run sandbox -- [options]
  --port N         MCP server port (default 3100; the OAuth server uses N+1)
  --real           start sessions on TestingBot's real hub with your key
                   (~/.testingbot or TESTINGBOT_KEY/TESTINGBOT_SECRET)
  --auto-approve   approve sign-ins as the dev user without showing the page
  --no-browsers    don't start Chrome (browser sessions then fail)
  --token          print a ready-made Bearer token and exit after Ctrl-C
Set OAUTH_INTROSPECT_URL, OAUTH_INTROSPECT_SECRET, OAUTH_ISSUER (and
OAUTH_INTROSPECT_HOST) to use the web app's real OAuth server instead.`);
  process.exit(0);
}

const sb = await startSandbox({
  port: Number(val("--port") ?? 3100),
  real: flag("--real"),
  autoApprove: flag("--auto-approve"),
  browsers: flag("--no-browsers") ? false : undefined,
  publicDiscovery: flag("--auth-on-connect") ? false : flag("--public-discovery") ? true : undefined,
});

const url = sb.resourceUrl;
const b = (s: string) => `\x1b[1m${s}\x1b[0m`;
const dim = (s: string) => `\x1b[2m${s}\x1b[0m`;
const token = sb.authz ? sb.token() : null;

console.log(`
${b("TestingBot MCP sandbox")}
  MCP endpoint   ${b(url)}
  Inspector      ${b(sb.inspectorUrl)}   ${dim("(open it: OAuth, requests, tool calls, screens, live)")}
  OAuth server   ${sb.issuer}${sb.authz ? dim("  development server, Rails rules; sign in as a dev user") : dim("  the web app's")}
  Sessions       ${sb.real ? "TestingBot's real hub (your key)" : sb.browsers ? "local Chrome + simulated Android/iOS sample apps" : "simulated apps only (no chromedriver found)"}
  Test website   ${sb.siteUrl}   ${dim("(/login, /links, /hostile, /many …)")}

${b("Connect a client")} ${dim("(each signs in through the browser the first time)")}
  Claude Code    claude mcp add --transport http testingbot-sandbox ${url}
  Codex CLI      codex mcp add testingbot-sandbox --url ${url} && codex mcp login testingbot-sandbox
  Gemini CLI     gemini mcp add --transport http testingbot-sandbox ${url}
  VS Code        .vscode/mcp.json  {"servers":{"testingbot-sandbox":{"type":"http","url":"${url}"}}}
  Cursor         ~/.cursor/mcp.json  {"mcpServers":{"testingbot-sandbox":{"url":"${url}"}}}
  MCP Inspector  npx @modelcontextprotocol/inspector  ${dim("→ Streamable HTTP, URL above")}
${
  token
    ? `
${b("Or skip sign-in")} with a ready-made token (user 1001, read + write, 1 hour):
  Authorization: Bearer ${token}
  ${dim(`curl -s ${url} -H 'Authorization: Bearer …' -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'`)}
`
    : ""
}
${dim("ChatGPT and claude.ai connectors need a public https URL: they can't reach localhost.")}
${dim("Ctrl-C stops everything, including open sessions.")}
`);

const stop = async () => {
  console.log("\nStopping…");
  await sb.close().catch(() => null);
  process.exit(0);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
