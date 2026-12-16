// Live-view and recording links and the hand-over to the user, through the
// whole stack: the dashboard test id comes from the API with the caller's
// token, and the hub session id never reaches the chat while the session runs.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  findChromedriver,
  handleOf,
  startHarness,
  textOf,
  type Harness,
} from "../harness/harness.js";

const haveChrome = Boolean(findChromedriver());
let h: Harness;
beforeAll(async () => {
  if (haveChrome) h = await startHarness({ browsers: true });
}, 60_000);
afterAll(async () => h?.close());

describe.skipIf(!haveChrome)("live view, hand-over and recording", () => {
  it("links to the dashboard, hands over and back, and links the recording", async () => {
    const tok = h.token("8301");
    const { call } = await h.connect(tok);
    const r = await call("startSession", { platform: "WIN11", url: `${h.site.url}/` });
    const sid = handleOf(r);
    const hubId = h.hub.created.at(-1)!.id;
    expect(textOf(r)).toContain('"liveView":"https://testingbot.com/members/tests/4242"');
    expect(textOf(r)).not.toContain(hubId);
    const lookup = h.api.calls.find((c) => c.path.startsWith(`/v1/tests/${hubId}`));
    expect(lookup?.auth).toMatch(/^Bearer /);

    const handed = await call("handOffToUser", {
      sessionId: sid,
      action: "start",
      reason: "captcha",
    });
    expect(textOf(handed)).toMatch(/Open https:\/\/testingbot\.com\/members\/tests\/4242/);
    expect(textOf(handed)).not.toContain(hubId);
    const blocked = await call("tap", { sessionId: sid, using: "id", value: "menu-btn" });
    expect(textOf(blocked)).toMatch(/user has control/);
    expect((await call("getSessionElements", { sessionId: sid })).isError).toBeFalsy();
    const back = await call("handOffToUser", { sessionId: sid, action: "resume" });
    expect(back.isError, textOf(back)).toBeFalsy();
    const tap = await call("tap", {
      sessionId: sid,
      using: "id",
      value: "menu-btn",
      screenshot: false,
    });
    expect(tap.isError, textOf(tap)).toBeFalsy();

    const stop = await call("stopSession", { sessionId: sid });
    expect(textOf(stop)).toBe(
      "Session stopped. Video and logs: https://testingbot.com/members/tests/4242"
    );
  });
});
