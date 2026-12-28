import { z } from "zod";
import { TestingBotConfig } from "../lib/types.js";
import { isHosted, TUNNEL_DOCS_URL } from "../lib/mode-text.js";
import { handleMCPError } from "../lib/utils.js";
import logger from "../lib/logger.js";
import { tunnelManager, TunnelManager } from "../lib/tunnel-manager.js";

// How to point each kind of run at a tunnel. TestingBot only routes WebDriver
// sessions through a tunnel that the session names; other run types pick it up
// as listed.
function usageText(identifier: string, tunnelId?: number | string): string {
  let out = `**Use it:**\n`;
  out += `- \`tb_openBrowser\`: pass \`tunnelIdentifier: "${identifier}"\` — required, sessions without it do not use the tunnel\n`;
  out += `- \`runMaestroTest\`: pass \`tunnelIdentifier: "${identifier}"\`\n`;
  if (tunnelId !== undefined) {
    out += `- \`startLiveSession\`: pass \`tunnelId: ${tunnelId}\`\n`;
  }
  out += `- Screenshots, Espresso and XCUITest runs use the account's newest running tunnel automatically\n`;
  return out;
}

export default function addTunnelTools(
  server: any,
  testingBotApi: any,
  config: TestingBotConfig,
  manager: TunnelManager = tunnelManager
) {
  const tools: Record<string, any> = {};
  const hosted = isHosted(config);

  tools.getTunnelList = server.tool(
    "getTunnelList",
    hosted
      ? "List the account's running TestingBot tunnels with their ID, identifier, status and IP. Read-only. Use it to find the tunnel for startSession's `tunnel`, startLiveSession's `tunnelId` or runMaestroTest's `tunnelIdentifier`, and to check whether a tunnel is running before testing a local URL. Tunnels run on the user's own computer; this server cannot start one."
      : "List the account's running TestingBot tunnels with their ID, identifier, status and IP, and mark the ones this server started. Read-only. Use it to find the numeric ID for startLiveSession's `tunnelId` or deleteTunnel, or the identifier for tb_openBrowser's `tunnelIdentifier`, and to check whether a tunnel is running before testing a local URL.",
    {},
    async () => {
      try {
        logger.info("Fetching tunnel list");

        const tunnels = await testingBotApi.getTunnelList();

        let formattedOutput = `## Active Tunnels\n\n`;

        if (Array.isArray(tunnels) && tunnels.length > 0) {
          tunnels.forEach((tunnel: any) => {
            formattedOutput += `### Tunnel ${tunnel.id}\n`;
            formattedOutput += `- **ID**: ${tunnel.id}\n`;

            if (tunnel.identifier) {
              formattedOutput += `- **Identifier**: \`${tunnel.identifier}\`${!hosted && manager.get(tunnel.identifier) ? " (started by this MCP server)" : ""}\n`;
            }
            const status = tunnel.status ?? tunnel.state;
            if (status) {
              formattedOutput += `- **Status**: ${status}\n`;
            }
            if (tunnel.version) {
              formattedOutput += `- **Version**: ${tunnel.version}\n`;
            }
            if (tunnel.created_at) {
              formattedOutput += `- **Created**: ${tunnel.created_at}\n`;
            }
            if (tunnel.ip) {
              formattedOutput += `- **IP Address**: ${tunnel.ip}\n`;
            }
            if (tunnel.last_heartbeat) {
              formattedOutput += `- **Last Heartbeat**: ${tunnel.last_heartbeat}\n`;
            }

            formattedOutput += "\n";
          });

          formattedOutput += `\n**Total**: ${tunnels.length} active tunnel${tunnels.length === 1 ? "" : "s"}\n`;
          if (hosted) {
            formattedOutput +=
              "\nTo test a local or private URL, pass the tunnel's identifier (or ID) as startSession's `tunnel`. A tunnel without an identifier works only with startLiveSession; for startSession the user restarts it with --tunnel-identifier <name>.\n";
          }
        } else {
          formattedOutput += "No active tunnels found.\n\n";
          formattedOutput += hosted
            ? "A tunnel runs on the user's own computer: ask them to download and start the TestingBot Tunnel (give it a name with --tunnel-identifier), then list the tunnels again:\n"
            : "Use `startTunnel` to start one from this MCP server, or download and run the TestingBot Tunnel yourself:\n";
          formattedOutput += `${TUNNEL_DOCS_URL}\n`;
        }

        return {
          content: [
            {
              type: "text",
              text: formattedOutput,
            },
          ],
          structuredContent: {
            tunnels: (Array.isArray(tunnels) ? tunnels : []).map((tunnel: any) => {
              const status = tunnel.status ?? tunnel.state;
              return {
                id: String(tunnel.id),
                ...(tunnel.identifier ? { identifier: String(tunnel.identifier) } : {}),
                ...(status ? { status: String(status) } : {}),
                ...(tunnel.version ? { version: String(tunnel.version) } : {}),
                ...(tunnel.ip ? { ip: String(tunnel.ip) } : {}),
                ...(tunnel.created_at ? { createdAt: String(tunnel.created_at) } : {}),
                ...(!hosted && tunnel.identifier
                  ? { startedByThisServer: Boolean(manager.get(tunnel.identifier)) }
                  : {}),
              };
            }),
          },
        };
      } catch (error) {
        return handleMCPError("getTunnelList", error);
      }
    }
  );
  // The same list as data, for clients that read structuredContent.
  tools.getTunnelList.outputSchema = {
    tunnels: z.array(
      z.object({
        id: z.string().describe("Numeric tunnel ID, as text."),
        identifier: z.string().optional().describe("The tunnel's --tunnel-identifier name."),
        status: z.string().optional(),
        version: z.string().optional(),
        ip: z.string().optional(),
        createdAt: z.string().optional(),
        startedByThisServer: z.boolean().optional(),
      })
    ),
  };

  tools.deleteTunnel = server.tool(
    "deleteTunnel",
    hosted
      ? "Shut down a running tunnel on TestingBot's side by its numeric ID, ending every session that goes through it. Only call it when the user asked to stop that tunnel. Get `tunnelId` from getTunnelList. Returns a confirmation, or an error if the ID is unknown."
      : "Shut down a running tunnel on TestingBot's side by its numeric ID, ending every session that goes through it. Use it for tunnels started outside this server (e.g. by a teammate or CI); for tunnels started with startTunnel use stopTunnel, which also stops the local process. Get `tunnelId` from getTunnelList. Returns a confirmation, or an error if the ID is unknown.",
    {
      tunnelId: z.union([z.number(), z.string()]).describe("The tunnel ID to delete"),
    },
    async (args: { tunnelId: number | string }) => {
      try {
        const tunnelId = args.tunnelId;
        const asStr = String(tunnelId).trim();
        if (!asStr || !/^[a-zA-Z0-9_-]+$/.test(asStr)) {
          throw new Error("Invalid tunnelId");
        }

        logger.info({ tunnelId }, "Deleting tunnel");

        await testingBotApi.deleteTunnel(tunnelId);

        return {
          content: [
            {
              type: "text",
              text: `Tunnel ${tunnelId} deleted successfully.`,
            },
          ],
        };
      } catch (error) {
        return handleMCPError("deleteTunnel", error);
      }
    }
  );

  tools.startTunnel = server.tool(
    "startTunnel",
    "Start a TestingBot Tunnel on this machine so remote browsers and devices can reach localhost, private-network and intranet URLs. Call this BEFORE testing any local or private URL. Waits until the tunnel is ready (can take up to a minute on first use, which downloads the tunnel) and returns its identifier — pass that as `tunnelIdentifier` to tb_openBrowser / runMaestroTest. Requires Java 17+ on this machine. The tunnel keeps running until stopTunnel is called or the MCP server exits.",
    {
      tunnelIdentifier: z
        .string()
        .regex(/^[A-Za-z0-9._-]{1,64}$/, "Use letters, digits, '.', '_' or '-' (max 64)")
        .optional()
        .describe(
          "Identifier for the tunnel. Optional — a unique one is generated. Starting again with an identifier this server already runs returns the running tunnel."
        ),
      shared: z
        .boolean()
        .optional()
        .describe("Share the tunnel with the other members of the TestingBot team"),
      noBump: z
        .boolean()
        .optional()
        .describe(
          "Do not re-sign HTTPS traffic in the tunnel. Use when the site uses certificate pinning or client certificates."
        ),
      noCache: z.boolean().optional().describe("Disable the tunnel's caching of static assets"),
    },
    async (args: {
      tunnelIdentifier?: string;
      shared?: boolean;
      noBump?: boolean;
      noCache?: boolean;
    }) => {
      try {
        const { tunnel, reused } = await manager.start({
          apiKey: config["testingbot-key"],
          apiSecret: config["testingbot-secret"],
          tunnelIdentifier: args.tunnelIdentifier,
          shared: args.shared,
          noBump: args.noBump,
          noCache: args.noCache,
        });

        // The numeric ID is what live sessions take; look it up best-effort.
        let tunnelId: number | string | undefined;
        try {
          const list = await testingBotApi.getTunnelList();
          if (Array.isArray(list)) {
            tunnelId = list.find((t: any) => t?.identifier === tunnel.identifier)?.id;
          }
        } catch (error) {
          logger.warn({ error }, "Could not look up the tunnel ID");
        }

        let text = reused ? `## Tunnel already running\n\n` : `## Tunnel started\n\n`;
        text += `- **Identifier**: \`${tunnel.identifier}\`\n`;
        if (tunnelId !== undefined) text += `- **Tunnel ID**: ${tunnelId}\n`;
        text += `- **Started**: ${tunnel.startedAt.toISOString()}\n\n`;
        text += usageText(tunnel.identifier, tunnelId);
        text += `\nCall \`stopTunnel\` when done.`;

        return { content: [{ type: "text", text }] };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const hint = /java/i.test(message)
          ? " TestingBot Tunnel needs Java 17 or newer on the machine running this MCP server (https://adoptium.net)."
          : "";
        return handleMCPError("startTunnel", new Error(`${message}${hint}`));
      }
    }
  );

  tools.stopTunnel = server.tool(
    "stopTunnel",
    "Stop a TestingBot Tunnel that was started with startTunnel. Without a tunnelIdentifier, stops the only one running (or all of them with all: true). For tunnels started outside this MCP server, use deleteTunnel.",
    {
      tunnelIdentifier: z.string().optional().describe("Identifier returned by startTunnel"),
      all: z.boolean().optional().describe("Stop every tunnel this MCP server started"),
    },
    async (args: { tunnelIdentifier?: string; all?: boolean }) => {
      try {
        const running = manager.list();

        let targets: string[];
        if (args.tunnelIdentifier) {
          targets = [args.tunnelIdentifier];
        } else if (args.all || running.length === 1) {
          targets = running.map((t) => t.identifier);
        } else if (running.length === 0) {
          return {
            content: [
              {
                type: "text",
                text: "This MCP server is not running any tunnels. Use getTunnelList and deleteTunnel for tunnels started elsewhere.",
              },
            ],
          };
        } else {
          return {
            content: [
              {
                type: "text",
                text: `Several tunnels are running: ${running.map((t) => `\`${t.identifier}\``).join(", ")}. Pass tunnelIdentifier, or all: true.`,
              },
            ],
            isError: true,
          };
        }

        const lines: string[] = [];
        for (const id of targets) {
          const stopped = await manager.stop(id);
          lines.push(
            stopped
              ? `Tunnel \`${id}\` stopped.`
              : `No tunnel \`${id}\` was started by this MCP server. Use getTunnelList and deleteTunnel for tunnels started elsewhere.`
          );
        }
        if (lines.length === 0) lines.push("No tunnels to stop.");

        return { content: [{ type: "text", text: lines.join("\n") }] };
      } catch (error) {
        return handleMCPError("stopTunnel", error);
      }
    }
  );

  return tools;
}
