import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { spawn } from "node:child_process";
import { timingSafeEqual } from "node:crypto";

export type LoopbackResult =
  | { status: "success"; clientKey: string; clientSecret: string }
  | { status: "denied"; message: string }
  | { status: "timeout" };

export interface LoopbackHandle {
  port: number;
  result: Promise<LoopbackResult>;
  close: () => void;
}

export interface ActiveLoopback {
  authUrl: string;
  result: Promise<LoopbackResult>;
  settled: { value: LoopbackResult | null };
  close: () => void;
  expiresAt: number;
}

export function openBrowserCommand(
  url: string,
  platform: NodeJS.Platform = process.platform
): { cmd: string; args: string[] } | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  const safeUrl = parsed.toString();
  if (platform === "darwin") return { cmd: "open", args: [safeUrl] };
  if (platform === "win32") {
    // Avoid `cmd /c start`: cmd.exe splits on `&` in query strings (breaking
    // loopback URLs and risking command injection).
    return { cmd: "rundll32", args: ["url.dll,FileProtocolHandler", safeUrl] };
  }
  return { cmd: "xdg-open", args: [safeUrl] };
}

// Open the user's default browser. Best-effort and non-fatal — the URL is always
// printed too, so a failure to spawn just means the user clicks the link.
export function openBrowser(url: string): void {
  try {
    const spec = openBrowserCommand(url);
    if (!spec) return;
    const child = spawn(spec.cmd, spec.args, { stdio: "ignore", detached: true });
    child.on("error", () => {
      /* command missing — ignore, the URL is shown to the user */
    });
    child.unref();
  } catch {
    /* ignore */
  }
}

// Race a promise against a timeout WITHOUT leaving a dangling timer: if the
// promise wins, the timer is cleared so it can't keep the Node event loop alive.
export function raceWithTimeout<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
  });
  return Promise.race([
    promise.then((value) => {
      clearTimeout(timer);
      return value;
    }),
    timeout,
  ]);
}

function constantTimeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

function callbackHtml(ok: boolean): string {
  const heading = ok ? "✓ Connected" : "Authorization failed";
  const body = ok
    ? "You're connected. Return to your terminal — you can close this tab."
    : "Authorization didn't complete. Return to your terminal and try again.";
  return `<!doctype html><html><head><meta charset="utf-8"><title>TestingBot</title></head><body style="font-family:system-ui,sans-serif;text-align:center;padding:3rem;color:#111"><h1>${heading}</h1><p>${body}</p></body></html>`;
}

// Bind a localhost listener for the loopback callback. Resolves to a handle on
// success, or null if a port can't be bound (caller falls back to device flow).
export function startLoopback(
  lifetimeMs: number,
  expectedState: string,
  createServerImpl: typeof createServer = createServer
): Promise<LoopbackHandle | null> {
  return new Promise((resolveStart) => {
    let resolveResult!: (r: LoopbackResult) => void;
    const result = new Promise<LoopbackResult>((r) => {
      resolveResult = r;
    });
    let done = false;
    let timer: ReturnType<typeof setTimeout>;

    const finish = (r: LoopbackResult) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        server.close();
      } catch {
        /* ignore */
      }
      resolveResult(r);
    };

    const server = createServerImpl((req: IncomingMessage, res: ServerResponse) => {
      let parsed: URL;
      try {
        parsed = new URL(req.url ?? "/", "http://127.0.0.1");
      } catch {
        res.statusCode = 400;
        res.end("Bad request");
        return;
      }
      if (req.method !== "GET") {
        res.statusCode = 405;
        res.end("Method Not Allowed");
        return;
      }
      if (parsed.pathname !== "/callback") {
        res.statusCode = 404;
        res.end("Not found");
        return;
      }
      const state = parsed.searchParams.get("state");
      if (!state || !constantTimeEqual(state, expectedState)) {
        res.statusCode = 400;
        res.end("Invalid or missing state");
        return;
      }
      const key = parsed.searchParams.get("key");
      const secret = parsed.searchParams.get("secret");
      const error = parsed.searchParams.get("error");
      const ok = !error && !!key && !!secret;
      res.statusCode = 200;
      res.setHeader("content-type", "text/html; charset=utf-8");
      res.end(callbackHtml(ok));
      if (error) finish({ status: "denied", message: error });
      else if (ok)
        finish({ status: "success", clientKey: key as string, clientSecret: secret as string });
      else finish({ status: "denied", message: "Malformed callback" });
    });

    server.once("error", () => {
      if (done) return;
      done = true;
      try {
        server.close();
      } catch {
        /* ignore */
      }
      resolveStart(null);
    });

    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = addr && typeof addr === "object" ? addr.port : 0;
      if (!port) {
        finish({ status: "timeout" });
        resolveStart(null);
        return;
      }
      timer = setTimeout(() => finish({ status: "timeout" }), lifetimeMs);
      timer.unref?.();
      resolveStart({ port, result, close: () => finish({ status: "timeout" }) });
    });
  });
}
