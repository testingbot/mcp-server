import { z } from "zod";
import { TestingBotConfig } from "../lib/types.js";
import { isHosted } from "../lib/mode-text.js";
import { handleMCPError } from "../lib/utils.js";
import logger from "../lib/logger.js";

export default function addUserTools(server: any, testingBotApi: any, config: TestingBotConfig) {
  const tools: Record<string, any> = {};
  const hosted = isHosted(config);

  tools.getUserInfo = server.tool(
    "getUserInfo",
    hosted
      ? "Show the connected TestingBot account: name, plan, testing time left (seconds available) and concurrency limits for VMs and mobile devices. Read-only. Use it to check which account is connected and whether enough minutes are left before starting tests."
      : "Show your own TestingBot account: name, email, company, plan, testing time left (seconds available) and concurrency limits for VMs and mobile devices. Read-only. Use it to check credentials work and whether enough minutes are left before starting tests. For other team members use getUsersInTeam; for team-wide concurrency use getTeam.",
    {},
    async () => {
      try {
        logger.info("Fetching user info");

        const userInfo = await testingBotApi.getUserInfo();

        // The /v1/user endpoint returns first_name/last_name, plan, company,
        // country, seconds, and concurrency limits. It does NOT return an email
        // field. Guard every line so absent fields are omitted rather than
        // rendered as "undefined".
        const name = [userInfo.first_name, userInfo.last_name].filter(Boolean).join(" ");

        let formattedOutput = "## User Information\n\n";
        if (name) {
          formattedOutput += `- **Name**: ${name}\n`;
        }
        // The hosted server returns only what its description promises: chat
        // directories ask for no more personal data than the task needs.
        if (userInfo.email && !hosted) {
          formattedOutput += `- **Email**: ${userInfo.email}\n`;
        }
        if (userInfo.company && !hosted) {
          formattedOutput += `- **Company**: ${userInfo.company}\n`;
        }
        if (userInfo.country && !hosted) {
          formattedOutput += `- **Country**: ${userInfo.country}\n`;
        }
        if (userInfo.plan !== undefined) {
          formattedOutput += `- **Plan**: ${userInfo.plan}\n`;
        }
        if (userInfo.seconds !== undefined) {
          formattedOutput += `- **Seconds Available**: ${userInfo.seconds}\n`;
        }
        if (userInfo.max_concurrent !== undefined) {
          formattedOutput += `- **Max Concurrency**: ${userInfo.max_concurrent}\n`;
        }
        if (userInfo.max_concurrent_mobile !== undefined) {
          formattedOutput += `- **Max Mobile Concurrency**: ${userInfo.max_concurrent_mobile}\n`;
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
        return handleMCPError("getUserInfo", error);
      }
    }
  );

  tools.updateUserInfo = server.tool(
    "updateUserInfo",
    "Change your own TestingBot account's first name, last name or email. Only the fields you pass are changed; changing the email changes where TestingBot sends account mail. Only call it when the user asked for the change. Team members' accounts can't be edited with this tool. Returns a confirmation, or the API's error for an invalid or taken email.",
    {
      firstName: z.string().optional().describe("First name"),
      lastName: z.string().optional().describe("Last name"),
      email: z.string().email().optional().describe("Email address"),
    },
    async (args: { firstName?: string; lastName?: string; email?: string }) => {
      try {
        logger.info({ updates: args }, "Updating user info");

        const updateData: any = {};
        if (args.firstName) updateData.first_name = args.firstName;
        if (args.lastName) updateData.last_name = args.lastName;
        if (args.email) updateData.email = args.email;
        if (Object.keys(updateData).length === 0) {
          throw new Error("Provide at least one field to update: firstName, lastName, or email");
        }

        await testingBotApi.updateUserInfo(updateData);

        return {
          content: [
            {
              type: "text",
              text: "User information updated successfully.",
            },
          ],
        };
      } catch (error) {
        return handleMCPError("updateUserInfo", error);
      }
    }
  );

  return tools;
}
