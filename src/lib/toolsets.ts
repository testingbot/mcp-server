// Tool filtering for the stdio server: which groups of tools to offer, and a
// read-only mode.
//
//   TESTINGBOT_TOOLSETS=tests,storage   or   --toolsets=tests,storage
//   TESTINGBOT_READ_ONLY=1              or   --read-only
//
// Fewer tools means a smaller tools/list for the model to read; read-only
// leaves out everything that starts, changes or deletes something. tb_login
// is always offered: without it a first run cannot sign in.

export const TOOLSETS = {
  account: "Account, team members and sub-accounts",
  catalog: "Browsers and devices that can be tested on",
  tests: "Test results, builds, logs and AI failure analysis",
  storage: "Uploaded apps and files",
  screenshots: "Cross-browser screenshots",
  live: "Live (manual) sessions",
  visual: "Visual testing review",
  accessibility: "Accessibility scans",
  tunnels: "Tunnels to localhost and private sites",
  project: "Reading and setting up the local test project",
  "app-automate": "Maestro, Espresso and XCUITest runs",
  cdp: "Chrome DevTools Protocol sessions",
  automation: "Driving a remote browser or device step by step (tb_* and appium tools)",
} as const;

export type Toolset = keyof typeof TOOLSETS;
export const TOOLSET_NAMES = Object.keys(TOOLSETS) as Toolset[];

export const ALWAYS_OFFERED = new Set(["tb_login"]);

export interface ToolFilter {
  // null: every toolset.
  toolsets: Set<Toolset> | null;
  readOnly: boolean;
}

export const NO_FILTER: ToolFilter = { toolsets: null, readOnly: false };

const truthy = (v: string | undefined) => /^(1|true|yes|on)$/i.test(v?.trim() ?? "");

// A value is unusable when it is an unsubstituted template such as
// `${user_config.toolsets}` (a .mcpb install whose optional field was left blank).
const usable = (v: string | undefined) => {
  const s = v?.trim() ?? "";
  return /^\$\{[^}]*\}$/.test(s) ? "" : s;
};

function flagValue(argv: string[], name: string): string | undefined {
  const i = argv.findIndex((a) => a === name || a.startsWith(`${name}=`));
  if (i < 0) return undefined;
  if (argv[i].includes("=")) return argv[i].slice(name.length + 1);
  const next = argv[i + 1];
  return next && !next.startsWith("--") ? next : undefined;
}

// Throws on an unknown toolset name: a typo must not silently hide tools.
export function parseToolFilter(
  env: Record<string, string | undefined> = process.env,
  argv: string[] = process.argv.slice(2)
): ToolFilter {
  const raw = usable(flagValue(argv, "--toolsets") ?? env.TESTINGBOT_TOOLSETS);
  let toolsets: Set<Toolset> | null = null;
  if (raw && raw.toLowerCase() !== "all") {
    const names = raw
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    const unknown = names.filter((n) => !Object.hasOwn(TOOLSETS, n));
    if (unknown.length > 0) {
      throw new Error(
        `Unknown toolset${unknown.length > 1 ? "s" : ""}: ${unknown.join(", ")}. Valid toolsets: ${TOOLSET_NAMES.join(", ")}, or all.`
      );
    }
    if (names.length > 0) toolsets = new Set(names as Toolset[]);
  }
  const readOnly = argv.includes("--read-only") || truthy(usable(env.TESTINGBOT_READ_ONLY));
  return { toolsets, readOnly };
}

// Why a tool is not offered, or null when it is.
export function whyFiltered(
  filter: ToolFilter,
  name: string,
  toolset: Toolset | undefined,
  readOnlyHint: boolean | undefined
): string | null {
  if (ALWAYS_OFFERED.has(name)) return null;
  if (filter.toolsets && (!toolset || !filter.toolsets.has(toolset))) {
    return `${name} is in the ${toolset ?? "unknown"} toolset, which is turned off for this server (toolsets: ${[...filter.toolsets].join(", ")}). The user can change TESTINGBOT_TOOLSETS or --toolsets in the MCP server configuration.`;
  }
  if (filter.readOnly && readOnlyHint !== true) {
    return `${name} is not available: this server runs in read-only mode (TESTINGBOT_READ_ONLY or --read-only), which only offers tools that read. The user can turn that off in the MCP server configuration.`;
  }
  return null;
}
