// Which tools the hosted (HTTP) server offers, the OAuth scope each needs and
// the MCP annotations clients use to decide when to ask for confirmation
// (ChatGPT and Claude treat a tool without readOnlyHint as a write).
//
// Anything not listed here is not offered in hosted mode: tools that read or
// write the local filesystem (tb_login, setupTestingBot, listTestFiles, every
// upload that takes a local path), local processes (startTunnel/stopTunnel),
// cloud CDP sessions (Basic auth only), and the stateful browser/Appium
// automation tools.

export type HostedScope = "public" | "mcp:read" | "mcp:write";

export interface HostedToolPolicy {
  scope: HostedScope;
  title: string;
  destructive?: boolean;
  idempotent?: boolean;
  // Reaches outside TestingBot: the open web, an app under test, a remote URL.
  // Results can carry third-party text, and clients ask more readily.
  openWorld?: boolean;
  // Rate-limit weight (default 1). Starting a device holds real hardware.
  cost?: number;
}

const read = (title: string): HostedToolPolicy => ({ scope: "mcp:read", title, idempotent: true });
const write = (title: string, extra: Partial<HostedToolPolicy> = {}): HostedToolPolicy => ({
  scope: "mcp:write",
  title,
  ...extra,
});

export const HOSTED_TOOLS: Record<string, HostedToolPolicy> = {
  // Catalog: usable before sign-in.
  getBrowsers: { scope: "public", title: "List browsers", idempotent: true },
  getDevices: { scope: "public", title: "List devices", idempotent: true },
  maestroCheatSheet: { scope: "public", title: "Maestro cheat sheet", idempotent: true },

  getTests: read("List tests"),
  getTestDetails: read("Get test details"),
  getFailureLogs: read("Get failure logs"),
  getBuilds: read("List builds"),
  getTestsForBuild: read("List tests in a build"),
  getScreenshotList: read("List screenshot jobs"),
  retrieveScreenshots: read("Get screenshots"),
  getStorageFiles: read("List stored files"),
  getUserInfo: read("Get account info"),
  getTunnelList: read("List tunnels"),
  // These only build a /members/manual/start link; nothing starts until the
  // user opens it in their own signed-in browser.
  startLiveSession: read("Live session link"),
  startDesktopLiveSession: read("Desktop live session link"),
  startMobileLiveSession: read("Mobile live session link"),
  listMaestroProjects: read("List Maestro projects"),
  listMaestroRuns: read("List Maestro runs"),
  getMaestroRunStatus: read("Maestro run status"),
  getMaestroRunResults: read("Maestro run results"),
  getMaestroFlowDetails: read("Maestro flow details"),
  getAppAutomateRunStatus: read("Espresso/XCUITest run status"),
  getAppAutomateRunResults: read("Espresso/XCUITest run results"),

  // destructiveHint follows OpenAI's definition: deleting, overwriting and
  // cancelling count, even when the effect can be undone.
  // updateTest overwrites a test's name and pass/fail status.
  updateTest: write("Update a test", { destructive: true, idempotent: true }),
  stopTest: write("Stop a test", { destructive: true, idempotent: true }),
  // Opens whatever URL it is given.
  takeScreenshot: write("Take screenshots", { openWorld: true }),
  uploadRemoteFile: write("Store an app from a URL", { openWorld: true }),
  // Runs drive an app that talks to its own backends, and can install
  // companion apps from any http(s) URL.
  runMaestroTest: write("Run Maestro flows", { openWorld: true }),
  cancelMaestroRun: write("Cancel a Maestro run", { destructive: true, idempotent: true }),
  retryMaestroRun: write("Retry a Maestro run", { openWorld: true }),
  // Replaces the project's previously uploaded flows.
  uploadMaestroFlows: write("Upload Maestro flows (inline)", { destructive: true }),
  runAppAutomateTest: write("Run Espresso/XCUITest", { openWorld: true }),

  // Interactive WebDriver/Appium sessions (session-tools.ts). Looking at a
  // session is a read; anything that starts it or acts on the device is a write.
  startSession: write("Start a browser or device session", { openWorld: true, cost: 10 }),
  getSessionStatus: { ...read("Session status"), openWorld: true },
  getSessionScreenshot: { ...read("Session screenshot"), openWorld: true },
  getSessionElements: { ...read("Elements on screen"), openWorld: true },
  findElements: { ...read("Find elements"), openWorld: true },
  tap: write("Tap", { openWorld: true }),
  typeText: write("Type text", { openWorld: true }),
  swipe: write("Swipe or scroll", { openWorld: true }),
  pressButton: write("Press a button", { openWorld: true }),
  openUrl: write("Open a URL", { openWorld: true }),
  // Ends the session; with passed set it also records the result.
  stopSession: write("Stop a session", { destructive: true, idempotent: true }),
};

// Running arbitrary code, in the page or on the desktop, is off by default, so the version
// reviewed for the ChatGPT and Claude directories doesn't offer it.
// MCP_HOSTED_EXECUTE_SCRIPT=1 adds them.
export const HOSTED_SCRIPT_TOOLS: Record<string, HostedToolPolicy> = {
  executeScript: write("Run JavaScript in the page", { openWorld: true, cost: 2 }),
  runDesktopScript: write("Run a script on the desktop", {
    destructive: true,
    openWorld: true,
    cost: 2,
  }),
};

// Deleting tests, builds, stored files and tunnels is held back in early
// access. MCP_HOSTED_DESTRUCTIVE_TOOLS=1 adds them (with destructiveHint).
export const HOSTED_DESTRUCTIVE_TOOLS: Record<string, HostedToolPolicy> = {
  deleteTest: write("Delete a test", { destructive: true, idempotent: true }),
  deleteBuild: write("Delete a build", { destructive: true, idempotent: true }),
  deleteStorageFile: write("Delete a stored file", { destructive: true, idempotent: true }),
  deleteTunnel: write("Stop and delete a tunnel", { destructive: true, idempotent: true }),
};

// Session features in their own files (session-extensions.ts) add their tools'
// policies when they are loaded.
export function registerHostedTools(policies: Record<string, HostedToolPolicy>) {
  for (const [name, policy] of Object.entries(policies)) {
    if (
      Object.hasOwn(HOSTED_TOOLS, name) ||
      Object.hasOwn(HOSTED_DESTRUCTIVE_TOOLS, name) ||
      Object.hasOwn(HOSTED_SCRIPT_TOOLS, name)
    )
      throw new Error(`Tool policy for ${name} exists already`);
    HOSTED_TOOLS[name] = policy;
  }
}

// A tool's policy whether or not its flag is on, for checks that must also
// cover the opt-in tools (the live-view pause).
export function hostedToolPolicy(name: string): HostedToolPolicy | undefined {
  if (Object.hasOwn(HOSTED_TOOLS, name)) return HOSTED_TOOLS[name];
  if (Object.hasOwn(HOSTED_DESTRUCTIVE_TOOLS, name)) return HOSTED_DESTRUCTIVE_TOOLS[name];
  if (Object.hasOwn(HOSTED_SCRIPT_TOOLS, name)) return HOSTED_SCRIPT_TOOLS[name];
  return undefined;
}

export function hostedToolPolicies(
  env: NodeJS.ProcessEnv = process.env
): Record<string, HostedToolPolicy> {
  return {
    ...HOSTED_TOOLS,
    ...(env.MCP_HOSTED_DESTRUCTIVE_TOOLS === "1" ? HOSTED_DESTRUCTIVE_TOOLS : {}),
    ...(env.MCP_HOSTED_EXECUTE_SCRIPT === "1" ? HOSTED_SCRIPT_TOOLS : {}),
  };
}

export function annotationsFor(policy: HostedToolPolicy) {
  const readOnly = policy.scope !== "mcp:write";
  return {
    title: policy.title,
    readOnlyHint: readOnly,
    destructiveHint: readOnly ? false : Boolean(policy.destructive),
    idempotentHint: Boolean(policy.idempotent),
    openWorldHint: Boolean(policy.openWorld),
  };
}

// OpenAI Apps SDK per-tool auth declaration (_meta.securitySchemes): ChatGPT
// shows public tools before linking and asks to link for the rest.
export function securitySchemesFor(policy: HostedToolPolicy) {
  if (policy.scope === "public")
    return [{ type: "noauth" }, { type: "oauth2", scopes: ["mcp:read"] }];
  return [{ type: "oauth2", scopes: [policy.scope] }];
}
