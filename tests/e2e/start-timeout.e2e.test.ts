// The hub holds a session request until a matching device is free. When none
// frees up in time (TB-1479: one phone per model, ~10 min reset between
// sessions) the user hears why and what to do, not just "no answer".
import { afterAll, beforeAll, expect, it } from "vitest";
import { startHarness, textOf, type Harness } from "../harness/harness.js";

let h: Harness;
beforeAll(async () => {
  h = await startHarness({ registry: { startWaitMs: 2000, sessionStartTimeoutMs: 300 } });
});
afterAll(async () => h?.close());

it("explains a start that times out in the hub's queue", async () => {
  h.hub.faults.startDelayMs = 1500;
  const { call } = await h.connect(h.token("7301"));
  const r = await call("startSession", {
    platform: "iOS",
    deviceName: "iPhone 17 Pro",
    realDevice: true,
    app: "tb://calc",
  });
  const t = textOf(r);
  expect(t).toMatch(/did not answer within/);
  // Both causes: the hub does not say which one it was.
  expect(t).toMatch(/account's sessions were all in use/);
  expect(t).toMatch(/every matching device was in use or being reset/);
  expect(t).toMatch(/getDevices/);
});
