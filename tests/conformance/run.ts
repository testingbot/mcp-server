// Runs the official MCP conformance suite against the hosted server, once per
// protocol revision we serve:
//
//   npm run test:conformance
//
// The suite cannot send a bearer token, so requests without one get a test
// token here: this checks the protocol, not authorization (the unit and e2e
// suites cover that). Scenarios that need the suite's own fixture tools and
// prompts are listed in the baseline files next to this script; a failure
// outside a baseline, or a baselined scenario that starts passing, fails the run.
import { spawn } from "node:child_process";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

process.env.LOG_LEVEL ??= "silent";
const { createHostedApp } = await import("../../src/hosted/http-app.js");

const here = path.dirname(fileURLToPath(import.meta.url));
const VERSIONS = ["2026-07-28", "2025-11-25"];

const server = http.createServer();
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const url = `http://localhost:${(server.address() as AddressInfo).port}/mcp`;
const app = createHostedApp({
  resourceUrl: url,
  issuer: "http://testingbot.test",
  apiBase: "http://testingbot.test",
  allowedHosts: ["localhost", "127.0.0.1"],
  introspector: {
    introspect: async () => ({
      active: true,
      sub: "conformance",
      client_id: "conformance",
      scope: "mcp:read mcp:write",
      aud: url,
    }),
  },
  apiFactory: () => ({
    getBrowsers: async () => [{ name: "chrome", version: "120", platform: "WIN11" }],
  }),
});
server.on("request", (req, res) => {
  req.headers.authorization ??= "Bearer conformance";
  app(req, res);
});

const out = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-conformance-"));
const bin = path.join(here, "../../node_modules/.bin/conformance");
let failed = false;
for (const version of VERSIONS) {
  console.log(`\n===== MCP conformance, spec ${version} =====`);
  const code = await new Promise<number>((resolve) => {
    const child = spawn(
      bin,
      [
        "server",
        "--url",
        url,
        "--spec-version",
        version,
        "--expected-failures",
        path.join(here, `baseline-${version}.yml`),
        "-o",
        path.join(out, version),
      ],
      { stdio: ["ignore", "pipe", "inherit"] }
    );
    // Only the summary: the per-scenario lines are in the results directory.
    let text = "";
    child.stdout.on("data", (c) => (text += c));
    child.on("close", (c) => {
      const at = text.indexOf("=== SUMMARY ===");
      console.log(at >= 0 ? text.slice(at) : text);
      resolve(c ?? 1);
    });
  });
  if (code !== 0) failed = true;
}
console.log(`\nResults: ${out}`);
server.closeAllConnections();
server.close();
process.exit(failed ? 1 : 0);
