import { AsyncLocalStorage } from "async_hooks";
import type { z } from "zod";
import type { ElementTarget, HubClient, SessionKind } from "../device/index.js";
import type { ToolCallExtra } from "../lib/types.js";
import type { Entry, Principal } from "./session-tools.js";

// Extension points of the interactive sessions (session-tools.ts). A feature
// in its own file (more actions, page reading, hand-over to the user, ...)
// registers here when it is loaded, so features can be added, merged and
// removed independently: none of them needs to know the others.

export type SessionToolDef = {
  name: string;
  description: string;
  schema: any;
  outputSchema?: any;
  handler: (args: any, extra?: ToolCallExtra) => Promise<any>;
};

export const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });
export const fail = (t: string) => ({
  content: [{ type: "text" as const, text: t }],
  isError: true as const,
});

// What session-tools.ts lends a feature's tools: the same handle checks,
// element targets and "answer with a fresh screenshot" as tap and typeText.
export interface SessionContext {
  ready(handle: string): Promise<{ e: Entry; hub: HubClient; id: string }>;
  resolveTarget(
    e: Entry,
    hub: HubClient,
    id: string,
    args: any,
    preferInput?: boolean
  ): Promise<ElementTarget>;
  afterAction(e: Entry, hub: HubClient, id: string, message: string, args: any): Promise<any>;
  pointer(hub: HubClient, id: string, kind: SessionKind, steps: any[]): Promise<void>;
  sessionIdArg: z.ZodTypeAny;
  screenshotArg: z.ZodTypeAny;
  // elementId / using / value / x / y, as tap takes them.
  targetArgs: Record<string, z.ZodTypeAny>;
  principal: Principal | null;
  // The caller's TestingBot API client (testingbot-api, OAuth bearer); absent
  // in some unit tests.
  api?: any;
  now(): number;
  sleep(ms: number): Promise<void>;
}

export interface SessionFeature {
  name: string;
  // Tools to add next to startSession, tap, ... (policies: registerHostedTools).
  tools?(ctx: SessionContext): Record<string, SessionToolDef>;
  // One short sentence for startSession's description.
  hint?: string;
  // Runs when a tool call gets hold of a ready session; throw to refuse it.
  beforeUse?(e: Entry, tool: string): void | Promise<void>;
  // Extra fields for getSessionStatus (and startSession) of a ready or a
  // stopped session.
  statusFields?(
    e: Entry,
    state: "ready" | "stopped",
    ctx: SessionContext
  ): Promise<Record<string, unknown>> | Record<string, unknown>;
  // The link to the session's recording, once it has stopped or ended.
  recordingUrl?(e: Entry, ctx: SessionContext): Promise<string | undefined>;
}

const features: SessionFeature[] = [];

// Returns a function that removes the feature again (tests).
export function registerSessionFeature(f: SessionFeature): () => void {
  if (features.some((x) => x.name === f.name))
    throw new Error(`Session feature ${f.name} is already registered`);
  features.push(f);
  return () => {
    const i = features.indexOf(f);
    if (i >= 0) features.splice(i, 1);
  };
}

export function sessionFeatures(): readonly SessionFeature[] {
  return features;
}

// Per-feature state of a session, kept with the handle (and in the shared
// store), e.g. featureData(e).tabs.
export function featureData(e: Entry): Record<string, any> {
  return (e.data ??= {});
}

// The tool a call is running in, for beforeUse.
const currentTool = new AsyncLocalStorage<string>();
export function runInTool<T>(tool: string, fn: () => Promise<T>): Promise<T> {
  return currentTool.run(tool, fn);
}
export function toolInUse(): string {
  return currentTool.getStore() ?? "";
}
