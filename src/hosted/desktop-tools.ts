import { z } from "zod";
import sharp from "sharp";
import type { HubClient } from "../device/index.js";
import { fenceUntrusted } from "../lib/untrusted.js";
import {
  fail,
  registerSessionFeature,
  text,
  type SessionContext,
  type SessionToolDef as ToolDef,
} from "./session-extensions.js";
import { registerHostedTools } from "./tool-policy.js";

// What a desktop session has beside its browser, through the test machine's
// own tb: commands:
//  - listSessionFiles / readSessionFile: files the browser downloaded (the
//    Downloads folder, and C:\test or /tmp), and nothing else on the disk.
//  - runDesktopScript: AppleScript on macOS, AutoIt on Windows. Arbitrary code,
//    so it is offered only together with executeScript (HOSTED_SCRIPT_TOOLS).

export const FILE_MAX_BYTES = 5 * 1024 * 1024;
export const FILE_TEXT_DEFAULT_CHARS = 8_000;
export const FILE_TEXT_MAX_CHARS = 30_000;
const LIST_MAX = 50;
const WAIT_MAX_S = 30;
const SCRIPT_MAX_S = 45; // tool calls are capped at 60 s
const OUTPUT_MAX_CHARS = 20_000;
const IMAGE_MAX_SIDE = 1000;

const DESKTOP_ONLY = "This only works in desktop browser sessions, not on phones or emulators.";

interface FileProperties {
  size: number;
  modified_time: number;
  md5: string;
}

const command = (hub: HubClient, id: string, script: string, arg?: unknown, timeoutMs?: number) =>
  hub.request(
    "POST",
    hub.s(id, "/execute/sync"),
    { script, args: arg === undefined ? [] : [arg] },
    timeoutMs
  );

const isoTime = (seconds: unknown) =>
  Number(seconds) > 0 ? new Date(Number(seconds) * 1000).toISOString() : "unknown";

// The text of a file, or null for a binary one.
export function decodeText(data: Buffer): string | null {
  try {
    if (data[0] === 0xff && data[1] === 0xfe)
      return new TextDecoder("utf-16le", { fatal: true }).decode(data);
    if (data[0] === 0xfe && data[1] === 0xff)
      return new TextDecoder("utf-16be", { fatal: true }).decode(data);
    if (data.includes(0)) return null;
    return new TextDecoder("utf-8", { fatal: true }).decode(data);
  } catch {
    return null;
  }
}

async function asImage(data: Buffer) {
  try {
    const img = sharp(data).rotate().resize({
      width: IMAGE_MAX_SIDE,
      height: IMAGE_MAX_SIDE,
      fit: "inside",
      withoutEnlargement: true,
    });
    return (await img.png().toBuffer()).toString("base64");
  } catch {
    return null;
  }
}

export function addDesktopTools(ctx: SessionContext): Record<string, ToolDef> {
  const tools: Record<string, ToolDef> = {};

  tools.listSessionFiles = {
    name: "listSessionFiles",
    description:
      "List the files a desktop browser session has downloaded: name, folder, size and time, newest first. Covers the Downloads folder, plus C:\\test on Windows and /tmp on macOS and Linux; other folders are not visible. Read one with readSessionFile.",
    schema: { sessionId: ctx.sessionIdArg },
    handler: async (args: any) => {
      const { e, hub, id } = await ctx.ready(args.sessionId);
      if (e.kind !== "desktop") return fail(DESKTOP_ONLY);
      const files = await command(hub, id, "tb:listFiles");
      // A machine that does not know the command yet answers null.
      if (!Array.isArray(files))
        return fail(
          "This session's machine cannot list files yet. readSessionFile works when the file name is known."
        );
      if (!files.length) return text("No files yet.");
      const lines = files
        .slice(0, LIST_MAX)
        .map((f: any) => `${f.name} (${f.folder}, ${f.size} bytes, ${isoTime(f.modified_time)})`);
      const more = files.length > LIST_MAX ? ` The newest ${LIST_MAX} are listed.` : "";
      return text(
        `${files.length} file${files.length === 1 ? "" : "s"}.${more}\n${fenceUntrusted(lines.join("\n"), "page")}`
      );
    },
  };

  tools.readSessionFile = {
    name: "readSessionFile",
    description: `Read a file a desktop browser session has downloaded. Text files (CSV, JSON, HTML, ...) come back as text, at most maxChars characters from startAt; images as a picture; other files, such as PDF and ZIP, as size and MD5 checksum only. Covers the Downloads folder, plus C:\\test on Windows and /tmp on macOS and Linux. Files over ${FILE_MAX_BYTES / 1024 / 1024} MB are described, not read. With waitSeconds it waits for a download to finish.`,
    schema: {
      sessionId: ctx.sessionIdArg,
      fileName: z.string().min(1).describe("File name without folder, e.g. report.csv."),
      waitSeconds: z
        .number()
        .min(0)
        .max(WAIT_MAX_S)
        .optional()
        .describe(`Wait up to this long for the file to appear (default 0, max ${WAIT_MAX_S}).`),
      maxChars: z
        .number()
        .int()
        .min(500)
        .max(FILE_TEXT_MAX_CHARS)
        .optional()
        .describe(
          `Most characters of text to return (default ${FILE_TEXT_DEFAULT_CHARS}, max ${FILE_TEXT_MAX_CHARS}).`
        ),
      startAt: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe("Character offset to start from, to read on."),
    },
    handler: async (args: any) => {
      const { e, hub, id } = await ctx.ready(args.sessionId);
      if (e.kind !== "desktop") return fail(DESKTOP_ONLY);
      const fileName = String(args.fileName);
      if (/[/\\]/.test(fileName)) return fail("Pass the file name only, without a folder.");

      const wait = Math.min(WAIT_MAX_S, Math.max(0, Number(args.waitSeconds) || 0)) * 1000;
      const deadline = ctx.now() + wait;
      let props: FileProperties | null = null;
      for (;;) {
        // The answer for a missing file is a string that says so.
        const r = await command(hub, id, "tb:fileProperties", { fileName });
        if (r && typeof r === "object") props = r as FileProperties;
        if (props || ctx.now() >= deadline) break;
        await ctx.sleep(1000);
      }
      if (!props)
        return fail(
          `There is no file with that name${wait ? ` after ${wait / 1000} s` : ""}. listSessionFiles shows the files there are.`
        );

      const about = `${props.size} bytes, MD5 ${props.md5}, modified ${isoTime(props.modified_time)}.`;
      if (props.size > FILE_MAX_BYTES) return text(`${about} Too large to read here.`);
      if (props.size === 0) return text(`${about} The file is empty.`);

      const content = await command(hub, id, "tb:fileContent", { fileName });
      const data = Buffer.from(String(content ?? ""), "base64");
      // Also catches an error text in place of the content.
      if (data.length !== props.size)
        return fail("The file changed while it was read. Try again when the download is complete.");

      const full = decodeText(data);
      if (full === null) {
        const image = await asImage(data);
        if (!image) return text(`${about} A binary file: its content is not shown.`);
        return {
          content: [
            { type: "image", data: image, mimeType: "image/png" },
            { type: "text", text: about },
          ],
        };
      }
      const max = Math.min(
        FILE_TEXT_MAX_CHARS,
        Math.max(500, Number(args.maxChars) || FILE_TEXT_DEFAULT_CHARS)
      );
      const start = Math.min(full.length, Math.max(0, Number(args.startAt) || 0));
      const end = Math.min(full.length, start + max);
      const range =
        start > 0 || end < full.length
          ? ` Characters ${start}-${end} of ${full.length}.${end < full.length ? ` Use startAt ${end} to read on.` : ""}`
          : "";
      return text(`${about}${range}\n${fenceUntrusted(full.slice(start, end), "page")}`);
    },
  };

  tools.runDesktopScript = {
    name: "runDesktopScript",
    description:
      "Run a script on the desktop of a session's machine, outside the web page: AppleScript on macOS, AutoIt on Windows. For native dialogs, other applications and browser windows. Waits for the script to end and returns its exit code and output: AppleScript prints the result of its last statement, AutoIt what it writes with ConsoleWrite.",
    schema: {
      sessionId: ctx.sessionIdArg,
      language: z
        .enum(["applescript", "autoit"])
        .describe("applescript for macOS, autoit for Windows."),
      script: z.string().min(1).describe("The source code of the script."),
      timeoutSeconds: z
        .number()
        .min(1)
        .max(SCRIPT_MAX_S)
        .optional()
        .describe(`Stop the script after this long (default 30, max ${SCRIPT_MAX_S}).`),
    },
    handler: async (args: any) => {
      const { e, hub, id } = await ctx.ready(args.sessionId);
      if (e.kind !== "desktop") return fail(DESKTOP_ONLY);
      const timeout = Math.min(SCRIPT_MAX_S, Math.max(1, Number(args.timeoutSeconds) || 30));
      const r = await command(
        hub,
        id,
        args.language === "autoit" ? "tb:autoit" : "tb:osascript",
        { script: String(args.script), timeout, details: true },
        (timeout + 8) * 1000
      );
      // Anything but the details is a refusal, e.g. AutoIt on macOS.
      if (!r || typeof r !== "object")
        return fail(
          r ? `The script did not run: ${r}` : "The script ran, but its result is not available."
        );
      const output = [r.stdout, r.stderr && `[stderr]\n${r.stderr}`].filter(Boolean).join("\n");
      const shown =
        output.length > OUTPUT_MAX_CHARS
          ? `${output.slice(0, OUTPUT_MAX_CHARS)}… (truncated)`
          : output;
      const result = `Exit code ${r.exitCode}.${shown ? `\n${fenceUntrusted(shown, "script")}` : " No output."}`;
      return r.exitCode === 0 ? text(result) : fail(result);
    },
  };

  return tools;
}

registerHostedTools({
  listSessionFiles: {
    scope: "mcp:read",
    title: "List downloaded files",
    idempotent: true,
    openWorld: true,
  },
  readSessionFile: {
    scope: "mcp:read",
    title: "Read a downloaded file",
    idempotent: true,
    openWorld: true,
  },
});
registerSessionFeature({
  name: "desktop",
  hint: "readSessionFile reads downloads.",
  tools: (ctx) => addDesktopTools(ctx),
});
