// Will this server work in ChatGPT, Claude, Gemini, Codex, VS Code, Cursor,
// Perplexity, Mistral…? Two halves:
//  1. what every client sees in tools/list fits its limits (names, schemas,
//     tool count, capabilities);
//  2. each client's sign-in, as that client does it (its real Client ID
//     Metadata Document, or the DCR metadata and redirect URI it sends),
//     through the MCP SDK's OAuth client: one consent, write access, a
//     working tool call.
// Profiles and sources: tests/clients/profiles.ts and tests/clients/README.md.
import { Ajv } from "ajv";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { startSandbox, type Sandbox } from "../../sandbox/sandbox.js";
import { connectWithOAuth } from "../clients/sdk-client.js";
import { CIMD_DOCUMENTS, PROFILES, TOOL_NAME_RULES } from "../clients/profiles.js";

let sb: Sandbox;
let tools: any[] = [];
let capabilities: any;
beforeAll(async () => {
  sb = await startSandbox({ port: 0, browsers: false, cimdDocuments: CIMD_DOCUMENTS });
  const client = new Client({ name: "compat", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(sb.resourceUrl), {
      requestInit: { headers: { Authorization: `Bearer ${sb.token()}` } },
    })
  );
  tools = (await client.listTools()).tools;
  capabilities = client.getServerCapabilities();
  await client.close();
});
afterAll(async () => sb?.close());

const findKeys = (node: any, keys: string[], path = "$"): string[] =>
  node && typeof node === "object"
    ? Object.entries(node).flatMap(([k, v]) => [
        ...(keys.includes(k) ? [`${path}.${k}`] : []),
        ...findKeys(v, keys, `${path}.${k}`),
      ])
    : [];

describe("tools/list fits every client", () => {
  it("declares the tools capability (Gemini CLI lists no tools otherwise)", () => {
    expect(capabilities?.tools).toBeDefined();
  });

  it("stays under the tool-count limits (Gemini mcpToTool 100, VS Code 128 per request)", () => {
    expect(tools.length).toBeGreaterThan(20);
    expect(tools.length).toBeLessThan(100);
  });

  it.each(TOOL_NAME_RULES.map((r) => [r.client, r] as const))(
    "every tool name is valid in %s",
    (_c, rule) => {
      const bad = tools.map((t) => rule.full(t.name)).filter((n) => !rule.re.test(n));
      expect(bad).toEqual([]);
    }
  );

  it("names stay unique after Gemini's 63-character truncation", () => {
    const cut = tools.map((t) => `mcp_testingbot__${t.name}`.slice(0, 63));
    expect(new Set(cut).size).toBe(tools.length);
  });

  it("every tool has a description and annotations clients use for confirmation", () => {
    for (const t of tools) {
      expect(t.description?.trim().length, t.name).toBeGreaterThan(10);
      expect(typeof t.annotations?.readOnlyHint, t.name).toBe("boolean");
    }
  });

  it("every input schema is a plain draft-07 object schema (VS Code validates; Gemini, OpenAI convert)", () => {
    const ajv = new Ajv({ strict: false });
    for (const t of tools) {
      const s = t.inputSchema;
      expect(s.type, t.name).toBe("object");
      expect(typeof s.properties, `${t.name}: explicit properties`).toBe("object");
      expect(findKeys(s, ["$ref", "$defs", "definitions"]), t.name).toEqual([]);
      expect(() => ajv.compile(s), t.name).not.toThrow();
    }
  });
});

describe("sign-in, client by client", () => {
  it.each(PROFILES.map((p) => [p.name, p] as const))("%s", async (_n, profile) => {
    if (profile.accepted && profile.accepted !== true) {
      const c = await connectWithOAuth(sb.resourceUrl, profile);
      await expect(c.call("getUserInfo")).rejects.toThrow(profile.accepted.refused);
      return;
    }
    const c = await connectWithOAuth(sb.resourceUrl, profile);
    const r = await c.call("getUserInfo");
    expect(r.isError, JSON.stringify(r).slice(0, 300)).toBeFalsy();
    expect(c.log.consents).toBe(1);
    expect(c.log.scopesGranted).toEqual(expect.arrayContaining(["mcp:read", "mcp:write"]));
    const first = c.log.authorizeUrls[0];
    if (profile.cimdUrl) expect(first.searchParams.get("client_id")).toBe(profile.cimdUrl);
    else expect(first.searchParams.get("client_id")).toMatch(/^tbc_/);
    expect(first.searchParams.get("code_challenge_method")).toBe("S256");
  });

  it("the authorization server advertises what these clients look for", async () => {
    const m = await (await fetch(`${sb.issuer}/.well-known/oauth-authorization-server`)).json();
    // Claude and Codex only use their metadata documents when both are present.
    expect(m.client_id_metadata_document_supported).toBe(true);
    expect(m.token_endpoint_auth_methods_supported).toContain("none");
    expect(m.code_challenge_methods_supported).toEqual(["S256"]);
    // Gemini CLI, Codex and ChatGPT check iss on the redirect (RFC 9207).
    expect(m.authorization_response_iss_parameter_supported).toBe(true);
    // Gemini CLI refuses a registration endpoint on another origin.
    expect(new URL(m.registration_endpoint).origin).toBe(new URL(m.issuer).origin);
    // claude.ai, VS Code and Codex ask for offline_access only when it's listed.
    expect(m.scopes_supported).toContain("offline_access");
  });

  it("the protected resource metadata names the exact URL and the authorization server", async () => {
    const r = await fetch(sb.resourceUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "getUserInfo", arguments: {} },
      }),
    });
    expect(r.status).toBe(401);
    const www = r.headers.get("www-authenticate") ?? "";
    expect(www).toMatch(/scope="mcp:read mcp:write"/);
    const prmUrl = /resource_metadata="([^"]+)"/.exec(www)![1];
    const prm = await (await fetch(prmUrl)).json();
    expect(prm.resource).toBe(sb.resourceUrl);
    expect(prm.authorization_servers[0]).toBe(sb.issuer);
  });
});
