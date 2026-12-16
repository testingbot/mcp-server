import { describe, expect, it } from "vitest";
import sharp from "sharp";
import { SessionRegistry, addSessionTools } from "../../src/hosted/session-tools.js";
import { SNAPSHOT_MAX_CHARS } from "../../src/hosted/page-tools.js";

const EL = "element-6066-11e4-a52e-4f735466cecf";
type Route = (method: string, path: string, body: any) => unknown;
// A W3C hub whose answers a test scripts per request; unscripted requests get null.
async function harness(
  route: Route = () => undefined,
  start: Record<string, any> = { platform: "WIN11" }
) {
  const shot = (
    await sharp({ create: { width: 200, height: 100, channels: 3, background: "#fff" } })
      .png()
      .toBuffer()
  ).toString("base64");
  const calls: { method: string; path: string; body: any }[] = [];
  const fetchImpl = (async (url: any, init: any) => {
    const path = String(url).replace("https://hub.test/wd/hub", "").replace("/session/hub-1", "");
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method: init.method, path, body });
    const json = (value: unknown, status = 200) =>
      new Response(JSON.stringify({ value }), { status });
    if (path === "/session" && init.method === "POST")
      return json({ sessionId: "hub-1", capabilities: {} });
    const scripted = route(init.method, path, body);
    if (scripted instanceof Error) {
      const [error, message] = scripted.message.split("|");
      return json({ error, message: message ?? error }, 400);
    }
    if (scripted !== undefined) return json(scripted);
    if (path === "/screenshot") return json(shot);
    if (path === "/execute/sync") return json(200);
    if (path === "/window/handles") return json(["w1"]);
    return json(null);
  }) as unknown as typeof fetch;
  const reg = new SessionRegistry({ hubUrl: "https://hub.test/wd/hub", fetchImpl });
  const tools = addSessionTools(reg, { sub: "42", auth: { bearer: "t" } });
  const r = await tools.startSession.handler(start);
  const sessionId = JSON.parse(
    r.content.find((c: any) => c.type === "text").text.split(" Screenshot")[0]
  ).sessionId as string;
  calls.length = 0;
  return { tools, sessionId, calls };
}
const textOf = (r: any) =>
  r.content
    .filter((c: any) => c.type === "text")
    .map((c: any) => c.text)
    .join("\n");

const snapshot = (lines: string[], refs: [number, string, string][], truncated = false) => ({
  lines,
  refs: refs.map(([n, id, label]) => [n, { [EL]: id }, label]),
  truncated,
  title: "Shop",
  url: "https://x.test/",
});

describe("getPageSnapshot", () => {
  it("fences the outline and turns its refs into element ids for actions", async () => {
    const { tools, sessionId, calls } = await harness((m, p, body) =>
      p === "/execute/sync" && String(body.script).includes("__tbmcpSeq")
        ? snapshot(
            ['- button "Buy" [ref=s7]', '- textbox "Email" [ref=s9]'],
            [
              [7, "web-7", "Buy"],
              [9, "web-9", "Email"],
            ]
          )
        : undefined
    );
    const r = await tools.getPageSnapshot.handler({ sessionId });
    expect(textOf(r)).toMatch(
      /<untrusted-content source="page"[^>]*>\nPage: Shop https:\/\/x\.test\/\n- button "Buy" \[ref=s7\]/
    );
    // "@s7", "ref=s7" and "s7" all name the same element.
    for (const elementId of ["s7", "@s7", "ref=s7", "[ref=s7]"]) {
      calls.length = 0;
      const tap = await tools.tap.handler({ sessionId, elementId, screenshot: false });
      expect(tap.isError, elementId).toBeUndefined();
      expect(calls.some((c) => c.path === "/element/web-7/click")).toBe(true);
    }
    await tools.typeText.handler({ sessionId, elementId: "s9", text: "a@b.c", screenshot: false });
    expect(calls.find((c) => c.path === "/element/web-9/value")!.body.text).toBe("a@b.c");
  });

  it("replaces the previous snapshot's refs but keeps getSessionElements ids", async () => {
    let round = 0;
    const { tools, sessionId } = await harness((m, p, body) => {
      if (p === "/execute/sync" && String(body.script).includes("__tbmcpSeq"))
        return ++round === 1
          ? snapshot(["- a"], [[1, "w1", "a"]])
          : snapshot(["- b"], [[2, "w2", "b"]]);
      if (p === "/execute/sync" && String(body.script).includes("data-tbmcp"))
        return { elements: [{ n: 1, tag: "a", label: "Home", x: 1, y: 1 }], title: "", url: "" };
      if (p === "/element") return { [EL]: "home-1" };
    });
    await tools.getPageSnapshot.handler({ sessionId });
    await tools.getSessionElements.handler({ sessionId });
    expect(
      (await tools.tap.handler({ sessionId, elementId: "s1", screenshot: false })).isError
    ).toBeUndefined();
    await tools.getPageSnapshot.handler({ sessionId });
    const old = await tools.tap.handler({ sessionId, elementId: "s1" });
    expect(textOf(old)).toMatch(/Unknown elementId s1/);
    expect(
      (await tools.tap.handler({ sessionId, elementId: "e1", screenshot: false })).isError
    ).toBeUndefined();
  });

  it("says when the outline was cut short", async () => {
    const long = Array.from({ length: 2000 }, (_, i) => `- text: "line ${i} ${"x".repeat(20)}"`);
    const { tools, sessionId } = await harness((m, p, body) =>
      p === "/execute/sync" && String(body.script).includes("__tbmcpSeq")
        ? snapshot(long, [])
        : undefined
    );
    const t = textOf(await tools.getPageSnapshot.handler({ sessionId }));
    expect(t.length).toBeLessThan(SNAPSHOT_MAX_CHARS + 1500);
    expect(t).toMatch(/cut short\. Scope it/);
  });

  it("is for browser sessions", async () => {
    const { tools, sessionId } = await harness(undefined, {
      platform: "Android",
      deviceName: "Pixel 9",
      app: "tb://app",
    });
    expect(textOf(await tools.getPageSnapshot.handler({ sessionId }))).toMatch(
      /getSessionElements/
    );
  });
});

describe("getPageText", () => {
  it("pages through long text", async () => {
    const body = "word ".repeat(4000);
    const { tools, sessionId } = await harness((m, p, b) =>
      p === "/execute/sync" && String(b.script).includes("withLinks")
        ? { text: body, title: "T", url: "https://x.test/" }
        : undefined
    );
    const first = textOf(await tools.getPageText.handler({ sessionId, maxChars: 1000 }));
    expect(first).toMatch(
      /^Showing characters 0-1000 of 20000\. Call getPageText with startAt 1000/
    );
    const last = textOf(await tools.getPageText.handler({ sessionId, startAt: 19500 }));
    expect(last).toMatch(/^Showing characters 19500-20000 of 20000 \(the end\)/);
  });

  it("reads an app's screen from its page source, without password fields", async () => {
    const source = `<hierarchy><android.widget.TextView text="Total: 12" bounds="[0,0][100,50]" displayed="true"/>
      <android.widget.EditText text="secret" password="true" clickable="true" bounds="[0,60][100,110]" displayed="true"/>
      <android.widget.EditText text="Ada" clickable="true" resource-id="com.x:id/name" bounds="[0,120][100,170]" displayed="true"/></hierarchy>`;
    const { tools, sessionId } = await harness((m, p) => (p === "/source" ? source : undefined), {
      platform: "Android",
      deviceName: "Pixel 9",
      app: "tb://app",
    });
    const t = textOf(await tools.getPageText.handler({ sessionId }));
    expect(t).toMatch(/<untrusted-content source="app"[\s\S]*Total: 12[\s\S]*Ada/);
    expect(t).not.toContain("secret");
  });
});
