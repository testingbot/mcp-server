import { z } from "zod";
import { TestingBotConfig } from "../lib/types.js";
import {
  handleMCPError,
  isPrivateUrl,
  privateUrlHint,
  sanitizeSessionId,
  validateHttpUrl,
} from "../lib/utils.js";
import { startTunnelHint } from "../lib/mode-text.js";
import logger from "../lib/logger.js";

export default function addScreenshotTools(
  server: any,
  testingBotApi: any,
  config: TestingBotConfig
) {
  const tools: Record<string, any> = {};

  tools.takeScreenshot = server.tool(
    "takeScreenshot",
    `Capture screenshots of one URL in several browsers and platforms at once, for a quick visual cross-browser check. Starts an asynchronous job on TestingBot and returns its screenshot ID right away; fetch the images with retrieveScreenshots after about a minute. Pick browsers with getBrowsers. localhost / private-network URLs go through the account's newest running tunnel; ${startTunnelHint(config)} first, or the call is refused.`,
    {
      url: z.string().url().describe("The URL to screenshot"),
      browsers: z
        .array(
          z.object({
            browserName: z.string().describe("Browser name (chrome, firefox, safari, etc.)"),
            version: z.string().optional().describe("Browser version (or 'latest')"),
            os: z.string().describe("Operating system (WIN11, MAC, etc.)"),
          })
        )
        .min(1)
        .describe("Array of browser configurations"),
      resolution: z
        .string()
        .optional()
        .default("1920x1080")
        .describe("Screen resolution (e.g., '1920x1080')"),
      waitTime: z
        .union([z.number(), z.string().transform(Number)])
        .pipe(z.number().min(0).max(60))
        .optional()
        .default(5)
        .describe("Time to wait before taking screenshot (in seconds, max 60)"),
      fullPage: z
        .union([z.boolean(), z.string().transform((s) => s === "true")])
        .pipe(z.boolean())
        .optional()
        .default(false)
        .describe("Capture full page or just viewport"),
    },
    async (args: {
      url: string;
      browsers: Array<{ browserName: string; version?: string; os: string }>;
      resolution?: string;
      waitTime?: number;
      fullPage?: boolean;
    }) => {
      try {
        if (!validateHttpUrl(args.url)) {
          throw new Error("Invalid URL provided (must be http:// or https://)");
        }

        // Screenshots of a local URL go through the account's newest running
        // tunnel. Without one every browser would just render an error page, so
        // fail early with a hint instead of burning a batch.
        if (isPrivateUrl(args.url)) {
          let tunnels: unknown;
          try {
            tunnels = await testingBotApi.getTunnelList();
          } catch (error) {
            logger.warn({ error }, "Could not check for a running tunnel");
            tunnels = undefined;
          }
          if (Array.isArray(tunnels) && tunnels.length === 0) {
            return {
              content: [{ type: "text", text: `No screenshots taken. ${privateUrlHint(config)}` }],
              isError: true,
            };
          }
        }

        logger.info({ url: args.url, browsers: args.browsers.length }, "Taking screenshots");

        const result = await testingBotApi.takeScreenshot(
          args.url,
          args.browsers,
          args.resolution,
          args.waitTime,
          args.fullPage
        );

        return {
          content: [
            {
              type: "text",
              text: `Screenshot job created successfully!\n\n**Screenshot ID**: ${result.id}\n\nUse the \`retrieveScreenshots\` tool with this ID to get the results once processing is complete.`,
            },
          ],
        };
      } catch (error) {
        return handleMCPError("takeScreenshot", error);
      }
    }
  );

  tools.retrieveScreenshots = server.tool(
    "retrieveScreenshots",
    "Get the results of a takeScreenshot job: each browser's status and links to its screenshot and thumbnail. Read-only. Pass the ID that takeScreenshot returned. If some screenshots are still being taken, call it again after 15-30 seconds. To find older jobs use getScreenshotList.",
    {
      screenshotId: z.string().min(1).describe("The screenshot ID from takeScreenshot"),
    },
    async (args: { screenshotId: string }) => {
      try {
        const screenshotId = sanitizeSessionId(args.screenshotId);
        if (!screenshotId) throw new Error("Screenshot ID is empty after sanitization");
        logger.info({ screenshotId }, "Retrieving screenshots");

        const result = await testingBotApi.retrieveScreenshots(screenshotId);

        let formattedOutput = `## Screenshots for ${result.url}\n\n`;
        formattedOutput += `**Status**: ${result.state || "processing"}\n\n`;

        if (result.screenshots && Array.isArray(result.screenshots)) {
          result.screenshots.forEach((screenshot: any) => {
            formattedOutput += `### ${screenshot.browser} ${screenshot.version} on ${screenshot.os}\n`;
            formattedOutput += `- **Screenshot**: ${screenshot.image_url}\n`;
            formattedOutput += `- **Thumbnail**: ${screenshot.thumb_url}\n`;
            formattedOutput += "\n";
          });
        } else {
          formattedOutput += "Screenshots are still processing. Please try again in a moment.\n";
        }

        return {
          content: [
            {
              type: "text",
              text: formattedOutput,
            },
          ],
        };
      } catch (error) {
        return handleMCPError("retrieveScreenshots", error);
      }
    }
  );

  tools.getScreenshotList = server.tool(
    "getScreenshotList",
    "List the account's earlier screenshot jobs (from takeScreenshot), newest first, with each job's ID, state and creation time. Read-only. Use it to find an ID for retrieveScreenshots. Paginate with `offset` / `limit` (default 10, max 100).",
    {
      offset: z
        .union([z.number(), z.string().transform(Number)])
        .pipe(z.number().min(0))
        .optional()
        .default(0)
        .describe("Offset for pagination (default: 0)"),
      limit: z
        .union([z.number(), z.string().transform(Number)])
        .pipe(z.number().min(1).max(100))
        .optional()
        .default(10)
        .describe("Number of screenshot jobs to retrieve (default: 10, max: 100)"),
    },
    async (args: { offset?: number; limit?: number }) => {
      try {
        const offset = Number(args.offset ?? 0);
        const limit = Number(args.limit ?? 10);

        logger.info({ offset, limit }, "Fetching screenshot list");

        const response = await testingBotApi.getScreenshotList(offset, limit);
        const screenshots = response?.data || [];

        let formattedOutput = `## Screenshot Jobs (showing ${limit} from offset ${offset})\n\n`;

        if (screenshots.length > 0) {
          screenshots.forEach((screenshot: any) => {
            formattedOutput += `### ${screenshot.url}\n`;
            formattedOutput += `- **ID**: ${screenshot.id}\n`;
            formattedOutput += `- **Status**: ${screenshot.state || "processing"}\n`;
            formattedOutput += `- **Created**: ${screenshot.created_at}\n`;
            formattedOutput += "\n";
          });
        } else {
          formattedOutput += "No screenshot jobs found.\n";
        }

        return {
          content: [
            {
              type: "text",
              text: formattedOutput,
            },
          ],
          structuredContent: {
            offset,
            limit,
            jobs: screenshots.map((screenshot: any) => ({
              id: String(screenshot.id),
              ...(screenshot.url ? { url: String(screenshot.url) } : {}),
              state: String(screenshot.state || "processing"),
              ...(screenshot.created_at ? { createdAt: String(screenshot.created_at) } : {}),
            })),
          },
        };
      } catch (error) {
        return handleMCPError("getScreenshotList", error);
      }
    }
  );
  // The same list as data, for clients that read structuredContent.
  tools.getScreenshotList.outputSchema = {
    offset: z.number(),
    limit: z.number(),
    jobs: z.array(
      z.object({
        id: z.string().describe("Screenshot job ID, for retrieveScreenshots."),
        url: z.string().optional().describe("The page that was captured."),
        state: z.string(),
        createdAt: z.string().optional(),
      })
    ),
  };

  return tools;
}
