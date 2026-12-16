// Agent-length sessions and tunnels through the whole stack: the hub gets
// maxMinutes and the tunnel's identifier, looked up by ID with the caller's
// token.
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

describe.skipIf(!haveChrome)("agent-length sessions and tunnels", () => {
  it("asks the hub for maxMinutes and the tunnel's identifier, looked up by ID", async () => {
    const { call } = await h.connect(h.token("8302"));
    const r = await call("startSession", { platform: "WIN11", tunnel: "7", maxMinutes: 90 });
    expect(r.isError, textOf(r)).toBeFalsy();
    expect(h.hub.created.at(-1)!.caps["tb:options"]).toMatchObject({
      idletimeout: 900,
      maxduration: 5400,
      tunnelIdentifier: "harness-laptop",
    });
    expect(h.api.calls.find((c) => c.path.startsWith("/v1/tunnel/list"))?.auth).toMatch(/^Bearer /);
    await call("stopSession", { sessionId: handleOf(r) });
  });

  it("refuses an unknown tunnel ID before starting anything", async () => {
    const { call } = await h.connect(h.token("8303"));
    const before = h.hub.created.length;
    const r = await call("startSession", { platform: "WIN11", tunnel: "99" });
    expect(textOf(r)).toMatch(/No running tunnel has ID 99/);
    expect(h.hub.created.length).toBe(before);
  });
});
