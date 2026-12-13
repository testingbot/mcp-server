// Real sign-in, the way MCP clients do it: the MCP SDK's own OAuth client
// (Claude Code, VS Code, Cursor, MCP Inspector and others use it) against
// the sandbox: hosted server + development OAuth server with the web app's
// rules. What a user sees is what we assert: how many consent pages, which
// scopes, whether tools work afterwards, and what happens on expiry and
// revocation.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startSandbox, type Sandbox } from "../../sandbox/sandbox.js";
import { connectWithOAuth } from "../clients/sdk-client.js";

let sb: Sandbox;
beforeAll(async () => {
  sb = await startSandbox({ port: 0, browsers: false });
});
afterAll(async () => sb?.close());

const loopback = (name: string) => ({ name, redirectUri: "http://127.0.0.1:47123/callback" });
const ANDROID = { platform: "Android", deviceName: "Pixel 9", app: "tb://calc" };
const text = (r: any) =>
  (r?.content ?? [])
    .filter((p: any) => p.type === "text")
    .map((p: any) => p.text)
    .join(" ");

describe("sign-in with the MCP SDK's OAuth client", () => {
  it("signs in once and can start a device session (no second consent)", async () => {
    const c = await connectWithOAuth(sb.resourceUrl, loopback("SDK client"));
    expect(c.log.consents).toBe(0); // initialize and tools/list need no token
    const tools = await c.client().listTools();
    expect(tools.tools.length).toBeGreaterThan(20);
    const started = await c.call("startSession", ANDROID);
    expect(started.isError, text(started)).toBeFalsy();
    expect(c.log.consents).toBe(1); // a second consent page (step-up) is a failure here
    expect(c.log.scopesGranted).toContain("mcp:write");
    const sid = /"sessionId":\s*"([^"]+)"/.exec(text(started))?.[1];
    await c.call("stopSession", { sessionId: sid });
  });

  it("asks for the scopes it needs in the first authorization request", async () => {
    const c = await connectWithOAuth(sb.resourceUrl, loopback("SDK client 2"));
    await c.call("getUserInfo"); // sign-in starts at the first tool call
    const first = c.log.authorizeUrls[0];
    expect(first.searchParams.get("code_challenge_method")).toBe("S256");
    expect(first.searchParams.get("resource")).toBe(sb.resourceUrl);
    expect(first.searchParams.get("scope")?.split(" ")).toEqual(
      expect.arrayContaining(["mcp:read", "mcp:write"])
    );
  });

  it("refreshes an expired access token without bothering the user", async () => {
    const c = await connectWithOAuth(sb.resourceUrl, loopback("SDK refresh"));
    await c.call("getUserInfo");
    const before = c.provider.saved!.access_token;
    c.provider.saved = { ...c.provider.saved!, access_token: "tbo_at_expired" };
    // The next request carries the dead token: 401, then the SDK refreshes.
    const r = await c.call("getUserInfo");
    expect(r.isError, text(r)).toBeFalsy();
    expect(c.provider.saved!.access_token).not.toBe(before);
    expect(c.log.consents).toBe(1);
  });

  it("asks the user again after they disconnect the app (grant revoked)", async () => {
    const c = await connectWithOAuth(sb.resourceUrl, loopback("SDK revoked"));
    expect((await c.call("getUserInfo")).isError).toBeFalsy();
    sb.authz!.revokeUser("1001");
    await new Promise((r) => setTimeout(r, 5_100)); // the server caches introspection for 5 s here
    const r = await c.call("getUserInfo");
    expect(r.isError, text(r)).toBeFalsy();
    expect(c.log.consents).toBe(2);
  });

  it("a read-only user (Viewer) gets a clear tool error, not a sign-in loop", async () => {
    const c = await connectWithOAuth(sb.resourceUrl, loopback("SDK viewer"), "1002");
    await c.call("getUserInfo");
    expect(c.log.scopesGranted).not.toContain("mcp:write");
    let message = "";
    try {
      const r = await c.call("startSession", ANDROID);
      message = text(r);
      expect(r.isError).toBe(true);
    } catch (e) {
      message = String(e);
    }
    expect(c.log.consents).toBe(1);
    expect(message).toMatch(/read|permission|role|scope/i);
  });
});
