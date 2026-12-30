import { describe, expect, it } from "vitest";
import sharp from "sharp";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { SessionRegistry, addSessionTools } from "../../src/hosted/session-tools.js";
import { createHostedMcpServer } from "../../src/hosted/hosted-server.js";
import { hostedToolPolicies } from "../../src/hosted/tool-policy.js";
import {
  LIVE_VIEW_PANEL_URI,
  MCP_APP_MIME_TYPE,
  PANEL_HTML,
  PANEL_META_KEY,
} from "../../src/hosted/live-view-panel.js";

const VIEW = "https://testingbot.com/tests/777/live?t=SIGNED-VIEW";
const CONTROL = "https://testingbot.com/tests/777/live?c=SIGNED-CONTROL";

type LinkReply = { status?: number; body?: any };

async function setup(reply: (path: string) => LinkReply = () => ({})) {
  const shot = (
    await sharp({ create: { width: 200, height: 100, channels: 3, background: "#fff" } })
      .png()
      .toBuffer()
  ).toString("base64");
  const fetchImpl = (async (url: any, init: any) => {
    const path = String(url).replace("https://hub.test/wd/hub", "");
    const json = (value: unknown, status = 200) =>
      new Response(JSON.stringify({ value }), { status });
    if (path === "/session" && init.method === "POST")
      return json({ sessionId: "hub-secret-1", capabilities: {} });
    if (path.endsWith("/screenshot")) return json(shot);
    if (path.endsWith("/window/handles")) return json(["w1"]);
    return json(null);
  }) as unknown as typeof fetch;
  const reg = new SessionRegistry({ hubUrl: "https://hub.test/wd/hub", fetchImpl });
  const requests: { method: string; url: string }[] = [];
  const api = {
    getTestDetails: async () => ({ id: 777 }),
    // testingbot-api's request(): POST /v1/tests/:id/live_*_link
    request: async (r: { method: string; url: string }) => {
      requests.push(r);
      const out = reply(r.url);
      if (out.status) {
        throw Object.assign(new Error(`HTTP ${out.status}`), { statusCode: out.status });
      }
      return (
        out.body ?? {
          url: r.url.endsWith("live_control_link") ? CONTROL : VIEW,
          expires_at: "2099-01-01T00:00:00Z",
          viewable: true,
        }
      );
    },
  };
  const tools = addSessionTools(reg, { sub: "42", auth: { bearer: "t" } }, api);
  const r = await tools.startSession.handler({ platform: "WIN11" });
  const first = r.content.find((c: any) => c.type === "text").text as string;
  const sessionId = JSON.parse(first.split(" Screenshot")[0]).sessionId as string;
  return { tools, sessionId, requests, reg, api };
}

const textOf = (r: any) =>
  r.content
    .filter((c: any) => c.type === "text")
    .map((c: any) => c.text)
    .join("\n");

describe("showLiveView", () => {
  it("puts the signed link in _meta for the panel, never in what the model reads", async () => {
    const s = await setup();
    const r = await s.tools.showLiveView.handler({ sessionId: s.sessionId });
    expect(s.requests).toEqual([{ method: "POST", url: "/tests/hub-secret-1/live_view_link" }]);
    expect(r._meta[PANEL_META_KEY]).toMatchObject({
      url: VIEW,
      mode: "view",
      viewable: true,
      sessionId: s.sessionId,
      dashboardUrl: "https://testingbot.com/members/tests/777",
      expiresAt: "2099-01-01T00:00:00Z",
    });
    // content and structuredContent reach the model: no link that opens the
    // session, and no hub session id.
    const modelSees = JSON.stringify({ c: r.content, s: r.structuredContent });
    expect(modelSees).not.toContain("SIGNED");
    expect(modelSees).not.toContain("/tests/777/live");
    expect(modelSees).not.toContain("hub-secret-1");
    expect(textOf(r)).toMatch(/shown to the user in the chat/);
    expect(textOf(r)).toContain("https://testingbot.com/members/tests/777");
    expect(r.structuredContent).toEqual({ shown: true, sessionId: s.sessionId });
  });

  it("fetches a fresh link on every call (they expire)", async () => {
    const s = await setup();
    await s.tools.showLiveView.handler({ sessionId: s.sessionId });
    await s.tools.showLiveView.handler({ sessionId: s.sessionId });
    expect(s.requests).toHaveLength(2);
  });

  it("watches an emulator through a view=1 take-control link", async () => {
    const s = await setup((path) =>
      path.endsWith("live_view_link")
        ? {
            body: {
              url: VIEW,
              expires_at: "2099-01-01T00:00:00Z",
              viewable: false,
              controllable: true,
            },
          }
        : {}
    );
    const r = await s.tools.showLiveView.handler({ sessionId: s.sessionId });
    const panel = r._meta[PANEL_META_KEY];
    expect(s.requests.map((q) => q.url)).toEqual([
      "/tests/hub-secret-1/live_view_link",
      "/tests/hub-secret-1/live_control_link",
    ]);
    expect(panel).toMatchObject({
      mode: "view",
      viewable: true,
      expiresAt: "2099-01-01T00:00:00Z",
    });
    expect(panel.url).toBe(`${CONTROL}&view=1`);
    expect(r.structuredContent.shown).toBe(true);
  });

  it("keeps the message when the control link is refused (read-only grant)", async () => {
    const s = await setup((path) =>
      path.endsWith("live_view_link")
        ? {
            body: {
              url: VIEW,
              expires_at: "2099-01-01T00:00:00Z",
              viewable: false,
              controllable: true,
            },
          }
        : { status: 403 }
    );
    const r = await s.tools.showLiveView.handler({ sessionId: s.sessionId });
    expect(r._meta[PANEL_META_KEY].viewable).toBe(false);
    expect(r.structuredContent.shown).toBe(false);
  });

  it("explains a session with no embeddable stream", async () => {
    const s = await setup(() => ({
      body: { url: VIEW, expires_at: "2099-01-01T00:00:00Z", viewable: false },
    }));
    const r = await s.tools.showLiveView.handler({ sessionId: s.sessionId });
    expect(r._meta[PANEL_META_KEY].viewable).toBe(false);
    expect(r._meta[PANEL_META_KEY].message).toMatch(/no live picture/);
    expect(r.structuredContent.shown).toBe(false);
    expect(textOf(r)).toMatch(/No live picture in the chat/);
  });

  it("refuses a link to anywhere but testingbot.com", async () => {
    const s = await setup(() => ({
      body: { url: "https://evil.test/x", expires_at: "2099-01-01T00:00:00Z", viewable: true },
    }));
    const r = await s.tools.showLiveView.handler({ sessionId: s.sessionId });
    expect(r._meta[PANEL_META_KEY].url).toBeUndefined();
    expect(r.structuredContent.shown).toBe(false);
  });

  it("an API error becomes a message, not a failed tool call", async () => {
    const s = await setup(() => ({ status: 404 }));
    const r = await s.tools.showLiveView.handler({ sessionId: s.sessionId });
    expect(r.isError).toBeUndefined();
    expect(r._meta[PANEL_META_KEY].message).toMatch(/not running on TestingBot/);
  });

  it("is a read tool", () => {
    expect(hostedToolPolicies().showLiveView).toMatchObject({ scope: "mcp:read" });
  });
});

describe("handOffToUser with the panel", () => {
  it("mints a take-control link for the panel and keeps it out of the text", async () => {
    const s = await setup();
    const h = await s.tools.handOffToUser.handler({
      sessionId: s.sessionId,
      action: "start",
      reason: "captcha",
    });
    expect(s.requests).toEqual([{ method: "POST", url: "/tests/hub-secret-1/live_control_link" }]);
    expect(h._meta[PANEL_META_KEY]).toMatchObject({ url: CONTROL, mode: "control" });
    expect(textOf(h)).not.toContain("SIGNED");
    expect(textOf(h)).toMatch(/1\. Open https:\/\/testingbot\.com\/members\/tests\/777/);
    expect(textOf(h)).toMatch(/right here in the chat/);
  });

  it("falls back to the dashboard steps when the session can't be controlled from a link", async () => {
    const s = await setup(() => ({ status: 422 }));
    const h = await s.tools.handOffToUser.handler({
      sessionId: s.sessionId,
      action: "start",
      reason: "login",
    });
    expect(h.isError).toBeUndefined();
    expect(textOf(h)).toMatch(/Transfer to Live Session/);
    expect(textOf(h)).not.toMatch(/right here in the chat/);
    expect(h._meta[PANEL_META_KEY].message).toMatch(/can't be controlled from here/);
  });
});

describe("the panel over MCP", () => {
  async function connect() {
    const s = await setup();
    const server = createHostedMcpServer({
      api: s.api,
      config: { "testingbot-key": "", "testingbot-secret": "" },
      policies: hostedToolPolicies(),
      principal: { sub: "42", auth: { bearer: "t" } },
      registry: s.reg,
    });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    const client = new Client({ name: "host", version: "1" });
    await client.connect(ct);
    return { client, s };
  }

  it("lists the tools with ui.resourceUri and the ChatGPT template", async () => {
    const { client } = await connect();
    const { tools } = await client.listTools();
    for (const name of ["showLiveView", "handOffToUser"]) {
      const t = tools.find((x) => x.name === name)!;
      expect(t._meta).toMatchObject({
        ui: { resourceUri: LIVE_VIEW_PANEL_URI },
        "openai/outputTemplate": LIVE_VIEW_PANEL_URI,
      });
      expect((t._meta as any).securitySchemes).toBeDefined();
    }
    expect(tools.find((x) => x.name === "tap")!._meta).not.toHaveProperty("ui");
    await client.close();
  });

  it("serves the panel with a CSP that frames testingbot.com only", async () => {
    const { client } = await connect();
    const { resources } = await client.listResources();
    expect(resources).toEqual([
      expect.objectContaining({ uri: LIVE_VIEW_PANEL_URI, mimeType: MCP_APP_MIME_TYPE }),
    ]);
    const r = await client.readResource({ uri: LIVE_VIEW_PANEL_URI });
    const c: any = r.contents[0];
    expect(c.mimeType).toBe(MCP_APP_MIME_TYPE);
    expect(c.text).toBe(PANEL_HTML);
    expect(c._meta.ui).toEqual({
      csp: { frameDomains: ["https://testingbot.com"], connectDomains: [], resourceDomains: [] },
      prefersBorder: true,
    });
    expect(c._meta["openai/widgetCSP"].frame_domains).toEqual(["https://testingbot.com"]);
    // The dashboard button (openExternal) needs its destination declared.
    expect(c._meta["openai/widgetCSP"].redirect_domains).toEqual(["https://testingbot.com"]);
    // OpenAI refuses a plugin with UI that names no domain.
    expect(c._meta["openai/widgetDomain"]).toBe("https://testingbot.com");
    await expect(client.readResource({ uri: "ui://testingbot/other.html" })).rejects.toThrow(
      /Unknown resource/
    );
    await client.close();
  });

  it("passes the result's _meta through tools/call", async () => {
    const { client, s } = await connect();
    const r: any = await client.callTool({
      name: "showLiveView",
      arguments: { sessionId: s.sessionId },
    });
    expect(r._meta[PANEL_META_KEY].url).toBe(VIEW);
    await client.close();
  });
});

describe("the panel HTML", () => {
  it("loads nothing from elsewhere and speaks the MCP Apps protocol", () => {
    expect(PANEL_HTML).not.toMatch(/<script[^>]+src=/);
    expect(PANEL_HTML).not.toMatch(/<link[^>]+href=/);
    expect(PANEL_HTML).not.toMatch(/fetch\(/);
    for (const m of [
      "ui/initialize",
      "ui/notifications/initialized",
      "ui/notifications/tool-result",
      "ui/notifications/size-changed",
      "ui/open-link",
    ])
      expect(PANEL_HTML).toContain(m);
    expect(PANEL_HTML).toContain(JSON.stringify(PANEL_META_KEY));
  });

  it("says the picture can't be shown when the host does not let it frame testingbot.com", () => {
    // Claude reports the sites a view may frame in hostCapabilities.sandbox.csp.frameDomains
    // and blocks the rest without a message (Community listings, most custom connectors).
    expect(PANEL_HTML).toContain("hostCapabilities");
    expect(PANEL_HTML).toContain("frameDomains");
    expect(PANEL_HTML).toContain("This chat can't show the live picture of the session.");
  });

  it("says the session ended when its framed live page reports it, from testingbot.com only", () => {
    // web src/live-public/ended.js posts this once the test is no longer running.
    expect(PANEL_HTML).toContain('"testingbot:live-ended"');
    expect(PANEL_HTML).toContain("ev.source === frame.contentWindow");
    expect(PANEL_HTML).toContain("ev.origin === ORIGIN");
    expect(PANEL_HTML).toContain("This session has ended.");
  });
});
