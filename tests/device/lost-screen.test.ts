import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Device, HubClient } from "../../src/device/index.js";

// As seen on a Galaxy S26 and A57 (Android 16) the first time the soft keyboard
// opens: for some seconds the app is one empty view and every lookup finds
// nothing. Then it comes back by itself.
const APP = `<hierarchy class="hierarchy"><android.widget.FrameLayout bounds="[0,0][1080,2340]"><android.widget.EditText content-desc="inputA" text="5" clickable="true" bounds="[0,400][1000,500]"/><android.widget.EditText content-desc="inputB" text="0" clickable="true" bounds="[0,600][1000,700]"/></android.widget.FrameLayout></hierarchy>`;
const LOST = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?><hierarchy class="hierarchy"><android.widget.FrameLayout package="com.sampleapp" bounds="[0,0][1080,2340]" /></hierarchy>`;

function phone(platform: "android" | "ios" = "android") {
  let backAt = 0;
  const calls: string[] = [];
  const fetchImpl = (async (url: string, init: any) => {
    const path = String(url).replace(/^.*\/session\/S1/, "");
    const body = init.body ? JSON.parse(init.body) : {};
    calls.push(path);
    const lost = Date.now() < backAt;
    let value: unknown = null;
    if (path === "/source") value = lost ? LOST : APP;
    else if (path === "/elements")
      value = !lost && body.value === "inputB" ? [{ ELEMENT: "b" }] : [];
    else if (path === "/element/b/rect") value = { x: 0, y: 600, width: 1000, height: 100 };
    else if (path === "/element/b/text") value = "0";
    return new Response(JSON.stringify({ value }), { status: 200 });
  }) as unknown as typeof fetch;
  const hub = new HubClient({ hubUrl: "http://hub", auth: { basic: "k:s" }, fetchImpl });
  const device = new Device(hub, "S1", { kind: "native", platform, elements: new Map() });
  const reads = () => calls.filter((c) => c === "/source").length;
  return { device, reads, lose: (ms: number) => (backAt = Date.now() + ms) };
}

// Runs the clock until the call settles; says how long it took.
async function timed<T>(work: Promise<T>): Promise<{ value: T; ms: number }> {
  const start = Date.now();
  let ms = -1;
  const done = work.finally(() => (ms = Date.now() - start));
  done.catch(() => undefined);
  while (ms < 0) await vi.advanceTimersByTimeAsync(100);
  return { value: await done, ms };
}

describe("an Android screen that went missing", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("is waited for when listing elements", async () => {
    const p = phone();
    p.lose(7000);
    const { value } = await timed(p.device.elements());
    expect(value.elements.map((e) => e.label)).toEqual(["5", "0"]);
  });

  it("does not make a listed element look gone", async () => {
    const p = phone();
    const b = (await timed(p.device.elements())).value.elements[1].id;
    p.lose(7000);
    const { value } = await timed(p.device.tap({ elementId: b }));
    expect(value).toMatchObject({ x: 500, y: 650 });
  });

  it("does not make a locator miss", async () => {
    const p = phone();
    p.lose(7000);
    expect((await timed(p.device.find("accessibility id", "inputB"))).value.total).toBe(1);
  });

  it("costs a healthy screen no wait, also when nothing matches", async () => {
    const p = phone();
    const { value, ms } = await timed(p.device.find("accessibility id", "nope"));
    expect(value.total).toBe(0);
    expect(ms).toBeLessThan(200);
    expect(p.reads()).toBe(1);
  });

  it("waits once, at most 10 s, for an app that really is a single view", async () => {
    const p = phone();
    p.lose(3_600_000);
    const first = await timed(p.device.elements());
    expect(first.value.elements).toEqual([]);
    expect(first.ms).toBeGreaterThanOrEqual(10_000);
    expect(first.ms).toBeLessThan(11_000);
    expect((await timed(p.device.elements())).ms).toBeLessThan(200);
  });

  it("does not wait on iOS", async () => {
    const p = phone("ios");
    p.lose(3_600_000);
    expect((await timed(p.device.elements())).ms).toBeLessThan(200);
  });
});
