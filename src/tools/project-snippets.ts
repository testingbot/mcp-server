export type Framework =
  | "playwright"
  | "cypress"
  | "webdriverio"
  | "selenium-js"
  | "selenium"
  | "nightwatch"
  | "puppeteer"
  | "jest"
  | "mocha"
  | "vitest"
  | "maestro"
  | "espresso"
  | "xcuitest"
  | "unknown";

export type Language =
  | "javascript"
  | "typescript"
  | "python"
  | "java"
  | "kotlin"
  | "swift"
  | "ruby"
  | "yaml"
  | "unknown";

export type PackageManager = "npm" | "yarn" | "pnpm" | "bun" | null;

export function configSnippet(framework: Framework, language: Language): string {
  if (framework === "playwright") {
    return [
      "```typescript",
      "// playwright.config.ts — TestingBot connection",
      "import { defineConfig } from '@playwright/test';",
      "",
      "const wsEndpoint = `wss://cloud.testingbot.com/playwright?` + new URLSearchParams({",
      "  key: process.env.TESTINGBOT_KEY!,",
      "  secret: process.env.TESTINGBOT_SECRET!,",
      "  browserName: 'chrome',",
      "  browserVersion: 'latest',",
      "  platform: 'WIN11',",
      "}).toString();",
      "",
      "export default defineConfig({",
      "  use: { connectOptions: { wsEndpoint } },",
      "});",
      "```",
    ].join("\n");
  }
  if (framework === "selenium-js") {
    return [
      "```" + (language === "typescript" ? "typescript" : "javascript"),
      "// selenium-webdriver — TestingBot remote driver",
      "const { Builder } = require('selenium-webdriver');",
      "",
      "const driver = await new Builder()",
      "  .usingServer(`https://${process.env.TESTINGBOT_KEY}:${process.env.TESTINGBOT_SECRET}@hub.testingbot.com/wd/hub`)",
      "  .withCapabilities({",
      "    browserName: 'chrome',",
      "    browserVersion: 'latest',",
      "    platformName: 'Windows 11',",
      "    'tb:options': { name: 'My Test', build: 'build-1' },",
      "  })",
      "  .build();",
      "```",
    ].join("\n");
  }
  if (framework === "webdriverio") {
    return [
      "```javascript",
      "// wdio.conf.js — TestingBot service",
      "exports.config = {",
      "  user: process.env.TESTINGBOT_KEY,",
      "  key: process.env.TESTINGBOT_SECRET,",
      "  hostname: 'hub.testingbot.com',",
      "  port: 443,",
      "  path: '/wd/hub',",
      "  protocol: 'https',",
      "  services: ['testingbot'],",
      "  capabilities: [{ browserName: 'chrome', browserVersion: 'latest', platformName: 'Windows 11' }],",
      "};",
      "```",
    ].join("\n");
  }
  if (framework === "selenium") {
    return [
      "Point your Selenium RemoteWebDriver at TestingBot's hub URL:",
      "```",
      "https://$TESTINGBOT_KEY:$TESTINGBOT_SECRET@hub.testingbot.com/wd/hub",
      "```",
      "See https://testingbot.com/support/getting-started/ for language-specific Selenium setup.",
    ].join("\n");
  }
  if (framework === "cypress") {
    return [
      "Cypress runs on TestingBot via the [Cypress add-on](https://testingbot.com/support/cypress).",
      "After running `npm install -g testingbot-cypress-cli`, kick off a run with:",
      "```bash",
      "testingbot-cypress run \\",
      "  --key $TESTINGBOT_KEY \\",
      "  --secret $TESTINGBOT_SECRET \\",
      "  --browser chrome",
      "```",
    ].join("\n");
  }
  if (framework === "puppeteer") {
    return [
      "```javascript",
      "// Puppeteer — connect to TestingBot",
      "const puppeteer = require('puppeteer-core');",
      "const browser = await puppeteer.connect({",
      "  browserWSEndpoint: `wss://cloud.testingbot.com/puppeteer?key=${process.env.TESTINGBOT_KEY}&secret=${process.env.TESTINGBOT_SECRET}&browserName=chrome&browserVersion=latest`,",
      "});",
      "```",
    ].join("\n");
  }
  if (framework === "nightwatch") {
    return [
      "```javascript",
      "// nightwatch.conf.js — TestingBot environment",
      "module.exports = {",
      "  test_settings: {",
      "    testingbot: {",
      "      selenium: { host: 'hub.testingbot.com', port: 443 },",
      "      username: process.env.TESTINGBOT_KEY,",
      "      access_key: process.env.TESTINGBOT_SECRET,",
      "      desiredCapabilities: { browserName: 'chrome', browserVersion: 'latest', platformName: 'Windows 11' },",
      "    },",
      "  },",
      "};",
      "```",
    ].join("\n");
  }
  if (framework === "maestro") {
    return [
      "Maestro flows run on TestingBot devices via the MCP tools on this server — no SDK config needed:",
      "",
      "1. `uploadMaestroApp` with your .apk/.ipa → returns a projectId (deduped by checksum)",
      "2. `uploadMaestroFlows` with your flows directory (or inline YAML)",
      "3. `runMaestroTest` with device capabilities (set `realDevice: true` for physical devices)",
      "4. Poll `getMaestroRunStatus`, then `getMaestroRunResults` / `getMaestroFlowDetails`",
      "",
      "Call `maestroCheatSheet` for a Maestro YAML syntax reference.",
      'From CI, the same runs via the CLI: `npx @testingbot/cli maestro app.apk ./flows --device "Pixel 8" --real-device --report junit`',
    ].join("\n");
  }
  if (framework === "espresso") {
    return [
      "Espresso suites run on TestingBot devices via the MCP tools on this server — no SDK config needed:",
      "",
      "1. `uploadAppAutomateApp` (framework: espresso) with your app .apk → returns a projectId",
      "2. `uploadAppAutomateTests` with the instrumented test .apk (from `./gradlew assembleAndroidTest`)",
      "3. `runAppAutomateTest` with device capabilities (class/package/annotation filters supported)",
      "4. Poll `getAppAutomateRunStatus`, then `getAppAutomateRunResults` for the JUnit report",
      "",
      'From CI: `npx @testingbot/cli espresso app.apk test.apk --device "Pixel 8" --real-device`',
    ].join("\n");
  }
  if (framework === "xcuitest") {
    return [
      "XCUITest suites run on TestingBot devices via the MCP tools on this server — no SDK config needed:",
      "",
      "1. `uploadAppAutomateApp` (framework: xcuitest) with your app .ipa → returns a projectId",
      "2. `uploadAppAutomateTests` with the zipped XCUITest runner bundle",
      "3. `runAppAutomateTest` with device capabilities (set `realDevice: true` for physical devices)",
      "4. Poll `getAppAutomateRunStatus`, then `getAppAutomateRunResults` for the JUnit report",
      "",
      'From CI: `npx @testingbot/cli xcuitest app.ipa tests.zip --device "iPhone 15" --real-device`',
    ].join("\n");
  }
  return [
    "No first-class TestingBot integration auto-detected.",
    "General pattern: point your driver at `https://hub.testingbot.com/wd/hub` (Selenium),",
    "or use the wss endpoints at `wss://cloud.testingbot.com/{playwright,puppeteer}` for browser-protocol clients.",
    "See https://testingbot.com/support for framework-specific guides.",
  ].join("\n");
}

export function installCommand(
  framework: Framework,
  packageManager: PackageManager
): string | null {
  const pm = packageManager || "npm";
  const installCmd =
    pm === "yarn" ? "yarn add --dev" : pm === "pnpm" ? "pnpm add -D" : "npm install --save-dev";
  if (framework === "webdriverio") return `${installCmd} @wdio/testingbot-service`;
  if (framework === "cypress") return `npm install -g testingbot-cypress-cli`;
  return null;
}
