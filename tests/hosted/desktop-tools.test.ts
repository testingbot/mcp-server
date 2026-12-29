import { describe, expect, it } from "vitest";
import sharp from "sharp";
import { SessionRegistry, addSessionTools } from "../../src/hosted/session-tools.js";
import { FILE_MAX_BYTES, decodeText } from "../../src/hosted/desktop-tools.js";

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

// A test machine with these files; other commands as scripted.
const machine =
  (files: Record<string, Buffer>, other: (script: string, arg: any) => unknown = () => null) =>
  (_m: string, path: string, body: any) => {
    if (path !== "/execute/sync" || !String(body.script).startsWith("tb:")) return undefined;
    const arg = body.args[0];
    const data = files[arg?.fileName];
    if (body.script === "tb:fileProperties")
      return data
        ? { size: data.length, md5: "abc", modified_time: 1_790_000_000 }
        : "Error: File x does not exist in any directory";
    if (body.script === "tb:fileContent") return data.toString("base64");
    return other(body.script, arg);
  };

describe("listSessionFiles", () => {
  it("lists names, sizes and times, fenced", async () => {
    const { tools, sessionId } = await harness(
      machine({}, () => [
        { name: "a.csv", folder: "/tmp", size: 5, created_time: 1, modified_time: 1_790_000_000 },
      ])
    );
    const t = textOf(await tools.listSessionFiles.handler({ sessionId }));
    expect(t).toMatch(/^1 file\./);
    expect(t).toContain("a.csv (/tmp, 5 bytes, 2026-09-21T");
    expect(t).toContain("<untrusted-content");
  });

  it("says so when the machine does not know the command", async () => {
    const { tools, sessionId } = await harness(machine({}));
    const r = await tools.listSessionFiles.handler({ sessionId });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("readSessionFile");
  });

  it("refuses phones", async () => {
    const { tools, sessionId, calls } = await harness(undefined, {
      platform: "ANDROID",
      deviceName: "Pixel 8",
      browserName: "chrome",
    });
    for (const [name, args] of [
      ["listSessionFiles", {}],
      ["readSessionFile", { fileName: "a" }],
      ["runDesktopScript", { language: "autoit", script: "x" }],
    ] as const) {
      expect((await tools[name].handler({ sessionId, ...args })).isError).toBe(true);
    }
    expect(calls.filter((c) => c.path === "/execute/sync")).toEqual([]);
  });
});

describe("readSessionFile", () => {
  it("reads text in pages, fenced", async () => {
    const { tools, sessionId } = await harness(
      machine({ "a.txt": Buffer.from("x".repeat(600) + "END") })
    );
    const first = textOf(
      await tools.readSessionFile.handler({ sessionId, fileName: "a.txt", maxChars: 500 })
    );
    expect(first).toContain("603 bytes, MD5 abc");
    expect(first).toContain("Characters 0-500 of 603. Use startAt 500 to read on.");
    expect(first).not.toContain("END");
    const rest = textOf(
      await tools.readSessionFile.handler({ sessionId, fileName: "a.txt", startAt: 500 })
    );
    expect(rest).toContain("END\n</untrusted-content");
  });

  it("returns an image as a picture, and describes other binaries", async () => {
    const png = await sharp({
      create: { width: 2000, height: 10, channels: 3, background: "#f00" },
    })
      .png()
      .toBuffer();
    const { tools, sessionId } = await harness(
      machine({ "a.png": png, "a.zip": Buffer.from([0x50, 0x4b, 3, 4, 0, 0]) })
    );
    const r = await tools.readSessionFile.handler({ sessionId, fileName: "a.png" });
    const image = r.content.find((c: any) => c.type === "image");
    expect((await sharp(Buffer.from(image.data, "base64")).metadata()).width).toBe(1000);
    const zip = await tools.readSessionFile.handler({ sessionId, fileName: "a.zip" });
    expect(textOf(zip)).toContain("binary file");
  });

  it("does not fetch a file that is too large", async () => {
    const { tools, sessionId, calls } = await harness(
      machine({ big: Buffer.alloc(FILE_MAX_BYTES + 1) })
    );
    expect(textOf(await tools.readSessionFile.handler({ sessionId, fileName: "big" }))).toContain(
      "Too large"
    );
    expect(calls.some((c) => c.body?.script === "tb:fileContent")).toBe(false);
  });

  it("waits for a download, and gives up on a missing file", async () => {
    const files: Record<string, Buffer> = {};
    const { tools, sessionId } = await harness(machine(files));
    setTimeout(() => (files["late.txt"] = Buffer.from("done")), 300);
    const r = await tools.readSessionFile.handler({
      sessionId,
      fileName: "late.txt",
      waitSeconds: 5,
    });
    expect(textOf(r)).toContain("done");
    expect((await tools.readSessionFile.handler({ sessionId, fileName: "no" })).isError).toBe(true);
  });

  it("refuses a path", async () => {
    const { tools, sessionId, calls } = await harness(machine({}));
    const r = await tools.readSessionFile.handler({ sessionId, fileName: "../etc/passwd" });
    expect(r.isError).toBe(true);
    expect(calls).toEqual([]);
  });

  it("decodes UTF-16 and rejects bytes that are no text", () => {
    expect(decodeText(Buffer.from("\ufeffhé", "utf16le"))).toBe("hé");
    expect(decodeText(Buffer.from([0xc3, 0x28]))).toBeNull();
  });
});

describe("runDesktopScript", () => {
  it("returns exit code and output, and an error for a failed script", async () => {
    let sent: any;
    let answer: unknown = { exitCode: 0, stdout: "14.5", stderr: "" };
    const { tools, sessionId } = await harness(
      machine({}, (script, arg) => {
        sent = { script, ...arg };
        return answer;
      })
    );
    const run = (language: string) =>
      tools.runDesktopScript.handler({ sessionId, language, script: "x", timeoutSeconds: 10 });
    const ok = await run("applescript");
    expect(sent).toEqual({ script: "x", timeout: 10, details: true });
    expect(ok.isError).toBeUndefined();
    expect(textOf(ok)).toMatch(/^Exit code 0\.[\s\S]*14\.5/);
    answer = { exitCode: 1, stdout: "", stderr: "syntax error" };
    const bad = await run("autoit");
    expect(bad.isError).toBe(true);
    expect(textOf(bad)).toContain("syntax error");
    answer = "Error: Can only run AutoIT on Windows";
    expect(textOf(await run("autoit"))).toContain("Can only run AutoIT on Windows");
  });
});
