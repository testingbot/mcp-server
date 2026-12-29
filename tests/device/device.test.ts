import sharp from "sharp";
import { describe, expect, it } from "vitest";
import {
  Device,
  HubClient,
  buildCapabilities,
  formatElements,
  type DeviceState,
} from "../../src/device/index.js";

// The core used directly, as a CLI or script would: no MCP, no registry.

const SOURCE = `<hierarchy><android.widget.LinearLayout content-desc="Row 1" clickable="true" bounds="[0,100][1000,300]"><android.widget.Button text="Delete" clickable="true" enabled="false" bounds="[800,120][980,280]"/></android.widget.LinearLayout><android.widget.EditText resource-id="com.x:id/mail" text="a@b.c" clickable="true" bounds="[0,400][1000,500]"/></hierarchy>`;

async function hub(source = SOURCE) {
  const png = (
    await sharp({ create: { width: 1000, height: 2000, channels: 3, background: "#fff" } })
      .png()
      .toBuffer()
  ).toString("base64");
  const calls: { method: string; path: string; body: any; auth: string }[] = [];
  const screen = { source };
  const fetchImpl = (async (url: string, init: any) => {
    const path = String(url).replace("http://hub/wd/hub", "");
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method: init.method, path, body, auth: init.headers.Authorization });
    let value: unknown = null;
    if (path === "/session") value = { sessionId: "S1", capabilities: {} };
    else if (path.endsWith("/screenshot")) value = png;
    else if (path.endsWith("/window/rect")) value = { width: 1000, height: 2000 };
    else if (path.endsWith("/source")) value = screen.source;
    else if (path.endsWith("/elements")) value = [];
    return new Response(JSON.stringify({ value }), { status: 200 });
  }) as unknown as typeof fetch;
  const client = new HubClient({
    hubUrl: "http://hub/wd/hub",
    auth: { basic: "key:secret" },
    fetchImpl,
  });
  return { client, calls, screen };
}

const target = () =>
  buildCapabilities(
    { platform: "Android", deviceName: "Pixel 9", app: "tb://abc" },
    { name: "demo", idleTimeoutS: 90, maxDurationS: 600 }
  );
const taps = (calls: any[]) =>
  calls
    .filter((c) => c.method === "POST" && c.path.endsWith("/actions"))
    .map((c) => c.body.actions[0].actions[0]);

describe("Device", () => {
  it("starts, taps a point of the screenshot, and stops, with a key and secret", async () => {
    const { client, calls } = await hub();
    const device = await Device.start(client, target());
    expect(calls[0].auth).toBe(`Basic ${Buffer.from("key:secret").toString("base64")}`);
    expect(calls[0].body.capabilities.alwaysMatch["tb:options"]).toEqual({
      name: "demo",
      idletimeout: 90,
      maxduration: 600,
      realDevice: true,
    });

    const shot = await device.screenshot();
    expect([shot.width, shot.height, shot.mimeType]).toEqual([500, 1000, "image/jpeg"]);
    // The image is half the size of the screen, so the tap is doubled.
    await device.tap({ x: 250, y: 400 });
    expect(taps(calls)).toEqual([expect.objectContaining({ x: 500, y: 800 })]);

    await device.stop();
    expect(calls.at(-1)).toMatchObject({ method: "DELETE", path: "/session/S1" });
  });

  it("returns elements as data, and as lines", async () => {
    const { client } = await hub();
    const list = await (await Device.start(client, target())).elements();
    expect(list.elements.map((e) => [e.id, e.label, e.depth, e.state, e.tappable])).toEqual([
      ["e1", "Row 1", 0, [], true],
      ["e2", "Delete", 1, ["disabled"], true],
      ["e3", "a@b.c", 0, [], true],
    ]);
    expect(formatElements(list)).toEqual([
      "e1 LinearLayout: Row 1",
      "  e2 Button: Delete (disabled)",
      "e3 EditText: a@b.c",
    ]);
  });

  it("carries on from stored state in another process", async () => {
    const { client, calls } = await hub();
    const first = await Device.start(client, target());
    await first.elements();
    await first.screenshot();
    const stored = JSON.stringify({ ...first.state, elements: [...first.state.elements] });

    const parsed = JSON.parse(stored);
    const state: DeviceState = { ...parsed, elements: new Map(parsed.elements) };
    const second = new Device(client, first.sessionId, state);
    await second.tap({ elementId: "e2" });
    await second.tap({ x: 10, y: 20 });
    expect(taps(calls)).toEqual([
      expect.objectContaining({ x: 890, y: 200 }),
      expect.objectContaining({ x: 20, y: 40 }),
    ]);
  });

  it("says what is wrong with a code, and does nothing", async () => {
    const { client, calls, screen } = await hub();
    const device = await Device.start(client, target());
    await expect(device.tap({ x: 1, y: 1 })).rejects.toMatchObject({ code: "no-screenshot" });
    await expect(device.tap({ elementId: "e9" })).rejects.toMatchObject({
      code: "unknown-element",
      details: { elementId: "e9" },
    });
    await device.elements();
    screen.source = "<hierarchy></hierarchy>";
    await expect(device.tap({ elementId: "e1" })).rejects.toMatchObject({ code: "stale-element" });
    await expect(device.openUrl("file:///etc/passwd")).rejects.toMatchObject({ code: "invalid" });
    await expect(device.swipe({ fromX: 1 })).rejects.toMatchObject({ code: "invalid" });
    expect(taps(calls)).toEqual([]);
    expect(calls.some((c) => c.path.endsWith("/url"))).toBe(false);
  });
});
