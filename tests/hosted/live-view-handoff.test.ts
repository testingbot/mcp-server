import { describe, expect, it } from "vitest";
import sharp from "sharp";
import { SessionRegistry, addSessionTools } from "../../src/hosted/session-tools.js";
import { hostedToolPolicy } from "../../src/hosted/tool-policy.js";
import { PANEL_META_KEY } from "../../src/hosted/live-view-panel.js";

async function setup(lookup: (sid: string) => Promise<any> = async () => 777) {
  const shot = (
    await sharp({ create: { width: 200, height: 100, channels: 3, background: "#fff" } })
      .png()
      .toBuffer()
  ).toString("base64");
  const calls: { method: string; path: string }[] = [];
  let ended = false;
  const fetchImpl = (async (url: any, init: any) => {
    const path = String(url).replace("https://hub.test/wd/hub", "");
    calls.push({ method: init.method, path });
    const json = (value: unknown, status = 200) =>
      new Response(JSON.stringify({ value }), { status });
    if (path === "/session" && init.method === "POST")
      return json({ sessionId: "hub-secret-1", capabilities: {} });
    if (ended && path.startsWith("/session/hub-secret-1/"))
      return json(
        { error: "invalid session id", message: "Session is terminated or not started" },
        404
      );
    if (path.endsWith("/screenshot")) return json(shot);
    if (path.endsWith("/execute/sync")) return json(200);
    if (path.endsWith("/window/handles")) return json(["w1"]);
    return json(null);
  }) as unknown as typeof fetch;
  let now = 1_000_000;
  const reg = new SessionRegistry({ hubUrl: "https://hub.test/wd/hub", fetchImpl, now: () => now });
  const lookups: string[] = [];
  const tools = addSessionTools(
    reg,
    { sub: "42", auth: { bearer: "t" } },
    {
      // The API client's GET /v1/tests/:id.
      getTestDetails: async (sid: string) => {
        lookups.push(sid);
        const id = await lookup(sid);
        return id === undefined ? undefined : { id };
      },
    }
  );
  const r = await tools.startSession.handler({ platform: "WIN11" });
  const first = textOf(r);
  const sessionId = JSON.parse(first.split(" Screenshot")[0]).sessionId as string;
  return {
    tools,
    sessionId,
    first,
    calls,
    lookups,
    end: () => (ended = true),
    advance: (ms: number) => (now += ms),
  };
}
const textOf = (r: any) =>
  r.content
    .filter((c: any) => c.type === "text")
    .map((c: any) => c.text)
    .join("\n");

describe("live view and recording links", () => {
  it("startSession and getSessionStatus link to the dashboard by test id, never the hub session id", async () => {
    const s = await setup();
    const info = JSON.parse(s.first.split(" Screenshot")[0]);
    expect(info.liveView).toBe("https://testingbot.com/members/tests/777");
    expect(s.first).not.toContain("hub-secret-1");
    expect(s.lookups).toEqual(["hub-secret-1"]);
    const status = textOf(await s.tools.getSessionStatus.handler({ sessionId: s.sessionId }));
    expect(status).toContain("members/tests/777");
    // Looked up once, then remembered.
    expect(s.lookups).toHaveLength(1);
  });

  it("falls back to the dashboard while the test id is unknown, and keeps trying", async () => {
    let n = 0;
    const s = await setup(async () => (++n < 2 ? undefined : 31337));
    expect(JSON.parse(s.first.split(" Screenshot")[0]).liveView).toMatch(
      /^https:\/\/testingbot\.com\/members \(open the running test there\)$/
    );
    expect(textOf(await s.tools.getSessionStatus.handler({ sessionId: s.sessionId }))).toContain(
      "members/tests/31337"
    );
  });

  it("stopSession returns the recording link", async () => {
    const s = await setup();
    const r = await s.tools.stopSession.handler({ sessionId: s.sessionId });
    expect(textOf(r)).toBe(
      "Session stopped. Video and logs: https://testingbot.com/members/tests/777"
    );
    const st = JSON.parse(
      textOf(await s.tools.getSessionStatus.handler({ sessionId: s.sessionId }))
    );
    expect(st).toEqual({
      sessionId: s.sessionId,
      status: "stopped",
      recording: "https://testingbot.com/members/tests/777",
    });
  });

  it("a session the hub ended reports its recording", async () => {
    const s = await setup();
    s.end();
    const r = await s.tools.getSessionScreenshot.handler({ sessionId: s.sessionId });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toMatch(
      /has ended[\s\S]*Its recording: https:\/\/testingbot\.com\/members\/tests\/777/
    );
  });
});

describe("handOffToUser", () => {
  it("gives the person a link and steps, pauses actions, and resumes", async () => {
    const s = await setup();
    const h = await s.tools.handOffToUser.handler({
      sessionId: s.sessionId,
      action: "start",
      reason: "login",
      instructions: "Use the shared QA account.",
    });
    const t = textOf(h);
    expect(t).toMatch(/1\. Open https:\/\/testingbot\.com\/members\/tests\/777/);
    expect(t).toMatch(/Transfer to Live Session/);
    expect(t).toMatch(/3\. Sign in to the site\. Use the shared QA account\./);
    expect(t).toMatch(/Do not click "Stop test" or "Breakpoint\/Pause"/);
    // Live stop only detaches (web ManualSession#transferred_automation?), and
    // the hub holds the session while the live view is open (hub liveHold).
    expect(t).toMatch(/Live session's stop button: it only closes the live view/);
    expect(t).toMatch(/keeps the session open while that live view is open, for up to 30 minutes/);
    expect(t).not.toContain("hub-secret-1");

    // Actions wait; looking does not.
    const tap = await s.tools.tap.handler({ sessionId: s.sessionId, x: 1, y: 1 });
    expect(tap.isError).toBe(true);
    expect(textOf(tap)).toMatch(/user has control/);
    for (const [tool, args] of [
      ["typeText", { text: "x" }],
      ["openUrl", { url: "https://x.test" }],
      ["swipe", { direction: "up" }],
      ["executeScript", { script: "return 1" }],
    ] as const) {
      const r = await s.tools[tool].handler({ sessionId: s.sessionId, ...args });
      expect(textOf(r), tool).toMatch(/user has control/);
    }
    // Every tool that changes the device, also those other features add
    // (their policy is mcp:write), sends nothing to the hub meanwhile.
    const acting = Object.keys(s.tools).filter(
      (n) =>
        hostedToolPolicy(n)?.scope === "mcp:write" &&
        !["startSession", "stopSession", "handOffToUser"].includes(n)
    );
    expect(acting).toEqual(expect.arrayContaining(["tap", "pressButton", "executeScript"]));
    for (const tool of acting) {
      const before = s.calls.length;
      const r = await s.tools[tool].handler({
        sessionId: s.sessionId,
        text: "x",
        url: "https://x.test",
        script: "return 1",
        key: "Enter",
        action: "back",
        x: 1,
        y: 1,
      });
      expect(r.isError, tool).toBe(true);
      expect(s.calls.slice(before), tool).toEqual([]);
    }
    expect(
      (await s.tools.getSessionScreenshot.handler({ sessionId: s.sessionId })).isError
    ).toBeUndefined();
    const status = JSON.parse(
      textOf(await s.tools.getSessionStatus.handler({ sessionId: s.sessionId })).split(
        " Screenshot"
      )[0]
    );
    expect(status.userHasControl).toMatch(/since 0 min \(login\)/);

    s.advance(4 * 60_000);
    const back = await s.tools.handOffToUser.handler({ sessionId: s.sessionId, action: "resume" });
    expect(textOf(back)).toMatch(/You have control again \(the user had it for 4 min\)/);
    expect(back.content.some((c: any) => c.type === "image")).toBe(true);
    expect(textOf(await s.tools.tap.handler({ sessionId: s.sessionId, x: 1, y: 1 }))).not.toMatch(
      /user has control/
    );
    expect(
      textOf(await s.tools.handOffToUser.handler({ sessionId: s.sessionId, action: "resume" }))
    ).toMatch(/was not handed over/);
  });

  it("the panel's refresh renews the link without changing who has control", async () => {
    const s = await setup();
    const panelOf = (r: any) => r._meta[PANEL_META_KEY];
    const refresh = () =>
      s.tools.handOffToUser.handler({ sessionId: s.sessionId, action: "refresh" });
    const statusOf = async () =>
      JSON.parse(
        textOf(await s.tools.getSessionStatus.handler({ sessionId: s.sessionId })).split(
          " Screenshot"
        )[0]
      );

    await s.tools.handOffToUser.handler({
      sessionId: s.sessionId,
      action: "start",
      reason: "login",
    });
    s.advance(2 * 60_000);
    // During a handoff: still a control panel, same reason, clock not reset.
    expect(panelOf(await refresh()).mode).toBe("control");
    expect((await statusOf()).userHasControl).toMatch(/since 2 min \(login\)/);

    await s.tools.handOffToUser.handler({ sessionId: s.sessionId, action: "resume" });
    // After the agent resumed: a stale panel's Refresh must not hand over again.
    const after = await refresh();
    expect(panelOf(after).mode).toBe("view");
    expect(textOf(after)).toMatch(/not handed over/);
    expect((await statusOf()).userHasControl).toBeUndefined();
    expect(textOf(await s.tools.tap.handler({ sessionId: s.sessionId, x: 1, y: 1 }))).not.toMatch(
      /user has control/
    );
  });
});
