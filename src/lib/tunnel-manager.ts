import { randomUUID } from "crypto";
import logger from "./logger.js";

// Minimal shape of the testingbot-tunnel-launcher module we use. Typed locally so
// tests can inject a fake without pulling in the real (CommonJS, Java-spawning)
// launcher.
export interface TunnelProcessLike {
  pid?: number;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  close(callback?: () => void): void;
}

export interface TunnelLauncherLike {
  downloadAndRunAsync(options: Record<string, unknown>): Promise<TunnelProcessLike>;
}

export interface StartTunnelOptions {
  apiKey: string;
  apiSecret: string;
  tunnelIdentifier?: string;
  shared?: boolean;
  noBump?: boolean;
  noCache?: boolean;
  timeoutSeconds?: number;
}

export interface ManagedTunnel {
  identifier: string;
  startedAt: Date;
  process: TunnelProcessLike;
}

const CLOSE_TIMEOUT_MS = 15_000;
// At shutdown the process exits after 15 s whatever happens (src/index.ts), so
// waiting for starts and then stopping must fit well inside that.
const SHUTDOWN_STEP_MS = 5_000;

export function generateTunnelIdentifier(): string {
  return `mcp-${randomUUID().slice(0, 8)}`;
}

async function loadLauncher(): Promise<TunnelLauncherLike> {
  // Loaded lazily: the launcher is CommonJS and registers process exit hooks, and
  // most sessions never start a tunnel.
  const mod = (await import("testingbot-tunnel-launcher")) as {
    default?: TunnelLauncherLike;
  } & Partial<TunnelLauncherLike>;
  return (mod.default ?? mod) as TunnelLauncherLike;
}

function isRunning(proc: TunnelProcessLike): boolean {
  return proc.exitCode === null && proc.signalCode === null;
}

/**
 * Tracks the TestingBot Tunnels this MCP server process started, keyed by
 * tunnel identifier, so they can be stopped by name and are always torn down
 * when the server shuts down.
 */
export class TunnelManager {
  private tunnels = new Map<string, ManagedTunnel>();
  private starting = new Map<string, Promise<ManagedTunnel>>();
  private closing = false;

  constructor(private readonly load: () => Promise<TunnelLauncherLike> = loadLauncher) {}

  list(): ManagedTunnel[] {
    for (const [id, t] of this.tunnels) {
      if (!isRunning(t.process)) this.tunnels.delete(id);
    }
    return [...this.tunnels.values()];
  }

  get(identifier: string): ManagedTunnel | undefined {
    return this.list().find((t) => t.identifier === identifier);
  }

  /**
   * Start a tunnel, or return the one this process already runs under the same
   * identifier. Resolves once the tunnel reports ready.
   */
  async start(options: StartTunnelOptions): Promise<{ tunnel: ManagedTunnel; reused: boolean }> {
    if (this.closing) {
      throw new Error("Server is shutting down; cannot start a new tunnel.");
    }
    const identifier = options.tunnelIdentifier?.trim() || generateTunnelIdentifier();

    const existing = this.get(identifier);
    if (existing) return { tunnel: existing, reused: true };

    const pending = this.starting.get(identifier);
    if (pending) return { tunnel: await pending, reused: true };

    const launch = (async () => {
      const launcher = await this.load();
      const launcherOptions: Record<string, unknown> = {
        apiKey: options.apiKey,
        apiSecret: options.apiSecret,
        tunnelIdentifier: identifier,
      };
      if (options.shared) launcherOptions.shared = true;
      if (options.noBump) launcherOptions.noBump = true;
      if (options.noCache) launcherOptions.noCache = true;
      if (options.timeoutSeconds) launcherOptions.timeout = options.timeoutSeconds;

      logger.info({ identifier }, "Starting TestingBot Tunnel");
      const proc = await launcher.downloadAndRunAsync(launcherOptions);
      const tunnel: ManagedTunnel = { identifier, startedAt: new Date(), process: proc };
      if (this.closing) {
        this.tunnels.set(identifier, tunnel);
        await this.stop(identifier);
        throw new Error("Server is shutting down; tunnel stopped.");
      }
      this.tunnels.set(identifier, tunnel);
      logger.info({ identifier, pid: proc.pid }, "TestingBot Tunnel ready");
      return tunnel;
    })();

    this.starting.set(identifier, launch);
    try {
      return { tunnel: await launch, reused: false };
    } finally {
      this.starting.delete(identifier);
    }
  }

  /** Stop a tunnel this process started. Returns false if there is none by that identifier. */
  async stop(identifier: string, timeoutMs = CLOSE_TIMEOUT_MS): Promise<boolean> {
    let tunnel = this.tunnels.get(identifier);
    if (!tunnel && this.starting.has(identifier)) {
      await Promise.allSettled([this.starting.get(identifier)]);
      tunnel = this.tunnels.get(identifier);
    }
    if (!tunnel) return false;
    this.tunnels.delete(identifier);
    if (!isRunning(tunnel.process)) return true;

    logger.info({ identifier }, "Stopping TestingBot Tunnel");
    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        if (isRunning(tunnel.process) && typeof tunnel.process.pid === "number") {
          try {
            process.kill(tunnel.process.pid, "SIGKILL");
          } catch {
            /* process may have already exited */
          }
        }
        done();
      }, timeoutMs);
      timer.unref?.();
      try {
        tunnel.process.close(done);
      } catch {
        done();
      }
    });
    return true;
  }

  async stopAll(): Promise<void> {
    this.closing = true;
    // Wait briefly for in-flight starts so a tunnel that becomes ready during
    // shutdown is not left running, without hanging shutdown indefinitely.
    if (this.starting.size > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.allSettled([...this.starting.values()]),
          new Promise<void>((r) => {
            timer = setTimeout(r, SHUTDOWN_STEP_MS);
            timer.unref?.();
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    }
    await Promise.allSettled([...this.tunnels.keys()].map((id) => this.stop(id, SHUTDOWN_STEP_MS)));
  }
}

export const tunnelManager = new TunnelManager();
