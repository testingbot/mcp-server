import { z } from "zod";
import { IDLE_TIMEOUT_S, testUrl, type Entry } from "./session-tools.js";
import {
  featureData,
  registerSessionFeature,
  type SessionContext,
  type SessionToolDef,
} from "./session-extensions.js";
import { hostedToolPolicy, registerHostedTools } from "./tool-policy.js";
import { PANEL_META_KEY, registerPanelTools, type PanelData } from "./live-view-panel.js";

// Watching a session, handing it to the signed-in person, and its recording.
//
// The test's page in the user's dashboard (/members/tests/<id>) shows a
// running test live, with "Transfer to Live Session" to take it over with
// mouse and keyboard, and the recording once it is over. The link uses the
// dashboard's numeric test id: the hub session id drives the session and must
// stay out of the chat while it runs.

export const DASHBOARD_URL = "https://testingbot.com/members";

export function dashboardTestUrl(testId: string | number) {
  return `${DASHBOARD_URL}/tests/${encodeURIComponent(String(testId))}`;
}

const text = (t: string) => ({ content: [{ type: "text", text: t }] });
const fail = (t: string) => ({ content: [{ type: "text", text: t }], isError: true });

interface Handoff {
  reason: string;
  since: number;
}

// The dashboard's id of the session's test (GET /v1/tests/:sessionId with the
// caller's token), looked up once. The test row can lag the start a moment.
async function testId(e: Entry, ctx: SessionContext): Promise<string | undefined> {
  const data = featureData(e);
  if (data.testId) return data.testId;
  if (!e.hubSessionId || !ctx.api?.getTestDetails) return undefined;
  try {
    const id = (await ctx.api.getTestDetails(e.hubSessionId))?.id;
    if (id !== undefined && id !== null && /^\d+$/.test(String(id))) data.testId = String(id);
  } catch {
    /* not there yet */
  }
  return data.testId;
}

async function liveUrl(e: Entry, ctx: SessionContext) {
  const id = await testId(e, ctx);
  return id ? dashboardTestUrl(id) : undefined;
}

// A fresh signed link for the live-view panel (POST /v1/tests/:id/live_view_link
// or live_control_link, with the caller's token). Goes only into a result's
// _meta, which hosts give the panel and keep out of the model's context.
export async function panelData(
  e: Entry,
  ctx: SessionContext,
  mode: "view" | "control"
): Promise<PanelData> {
  const dashboardUrl = await liveUrl(e, ctx);
  const base: PanelData = { mode, viewable: false, sessionId: e.handle, dashboardUrl };
  if (!e.hubSessionId || !ctx.api?.request) {
    return { ...base, message: "The live view is not available for this session." };
  }
  const path = mode === "control" ? "live_control_link" : "live_view_link";
  try {
    const r = await ctx.api.request({
      method: "POST",
      url: `/tests/${encodeURIComponent(e.hubSessionId)}/${path}`,
    });
    const url =
      typeof r?.url === "string" && r.url.startsWith("https://testingbot.com/tests/")
        ? r.url
        : undefined;
    if (!url) return { ...base, message: "The live view is not available for this session." };
    if (mode === "view" && r.viewable === false && r.controllable === true) {
      const shown = await emulatorView(e, ctx, base, r);
      if (shown) return shown;
    }
    return {
      ...base,
      url,
      expiresAt: typeof r.expires_at === "string" ? r.expires_at : undefined,
      viewable: r.viewable !== false,
      message:
        r.viewable === false
          ? "This kind of session has no live picture that can be shown here."
          : undefined,
    };
  } catch (err: any) {
    const status = err?.statusCode;
    return {
      ...base,
      message:
        status === 404
          ? "The session is not running on TestingBot (yet). Try again in a few seconds."
          : status === 422
            ? "This session can't be controlled from here. Open it in the dashboard and use Transfer to Live Session."
            : "The live view could not be loaded.",
    };
  }
}

// Tools that change the device wait while the user has control; looking does not.
// An emulator's picture and input share one gRPC channel, so web has no
// view-only link for it (viewable: false, controllable: true). The panel
// watches it through a take-control link opened with view=1: the page wires
// no input. Minting one needs the write scope and is audit-logged like any
// control link; a read-only grant keeps the "no live picture" message. The
// link must be opened within ten minutes but the stream it starts lasts
// (web's natter token: 2 h), so the panel keeps the view link's expiry.
async function emulatorView(
  e: Entry,
  ctx: SessionContext,
  base: PanelData,
  viewLink: any
): Promise<PanelData | undefined> {
  try {
    const r = await ctx.api.request({
      method: "POST",
      url: `/tests/${encodeURIComponent(e.hubSessionId!)}/live_control_link`,
    });
    if (typeof r?.url !== "string" || !r.url.startsWith("https://testingbot.com/tests/"))
      return undefined;
    const url = new URL(r.url);
    url.searchParams.set("view", "1");
    return {
      ...base,
      url: url.toString(),
      expiresAt: typeof viewLink.expires_at === "string" ? viewLink.expires_at : undefined,
      viewable: true,
    };
  } catch {
    return undefined;
  }
}

const ALWAYS_ALLOWED = new Set(["handOffToUser", "stopSession", "startSession"]);
function acts(tool: string) {
  return !ALWAYS_ALLOWED.has(tool) && hostedToolPolicy(tool)?.scope === "mcp:write";
}

const HANDOFF_STEP: Record<string, string> = {
  login: "Sign in to the site.",
  captcha: "Solve the CAPTCHA or bot check.",
  "2fa": "Enter the verification code (2FA / one-time code).",
  payment: "Enter the payment details and confirm the payment.",
  other: "Do the step described below.",
};

export function addLiveViewTools(ctx: SessionContext): Record<string, SessionToolDef> {
  return {
    showLiveView: {
      name: "showLiveView",
      description:
        "Show the running session live in the chat, for the user to watch (view-only; clients without app panels get a dashboard link). The panel keeps updating, so one call per session is enough.",
      schema: { sessionId: ctx.sessionIdArg },
      handler: async (args: any) => {
        const { e } = await ctx.ready(args.sessionId);
        const panel = await panelData(e, ctx, "view");
        const shown = panel.url && panel.viewable;
        const lines = [
          shown
            ? "The live view is shown to the user in the chat (if this client shows app panels)."
            : `No live picture in the chat: ${panel.message ?? "not available."}`,
          `The user can also watch at ${panel.dashboardUrl ?? `${DASHBOARD_URL} (open the running test there)`}.`,
        ];
        return {
          content: [{ type: "text", text: lines.join(" ") }],
          structuredContent: { shown: Boolean(shown), sessionId: e.handle },
          _meta: { [PANEL_META_KEY]: panel },
        };
      },
    },
    handOffToUser: {
      name: "handOffToUser",
      description:
        "Hand the session to the signed-in person for a step only they should do: signing in, a CAPTCHA, a 2FA code, a payment, a consent screen. They type passwords, codes and card numbers on the device itself, so none of it passes through the chat. action 'start' returns a dashboard link and the steps for the person, and pauses the tools that act on the session (screenshots and reading the screen keep working); action 'resume', once the person is done, gives control back. action 'refresh' is for the live-view panel's Refresh button: it renews the panel's link and never changes who has control.",
      schema: {
        sessionId: ctx.sessionIdArg,
        action: z.enum(["start", "resume", "refresh"]),
        reason: z
          .enum(["login", "captcha", "2fa", "payment", "other"])
          .optional()
          .describe("What the person needs to do (start)."),
        instructions: z
          .string()
          .max(300)
          .optional()
          .describe(
            "One or two sentences for the person, e.g. 'Sign in with your work account, then stop on the inbox page.'"
          ),
      },
      handler: async (args: any) => {
        const { e, hub, id } = await ctx.ready(args.sessionId);
        const data = featureData(e);
        if (args.action === "resume") {
          const h = data.handoff as Handoff | undefined;
          if (!h) return fail("The session was not handed over; carry on.");
          const mins = Math.max(0, Math.round((ctx.now() - h.since) / 60_000));
          delete data.handoff;
          return ctx.afterAction(
            e,
            hub,
            id,
            `You have control again (the user had it for ${mins} min). Check the screen before carrying on.`,
            {}
          );
        }
        // The panel's Refresh: a new link for the mode the session is in now.
        // It must not start a handoff (the model may have resumed since the
        // panel was drawn) nor reset the reason and time of a running one.
        if (args.action === "refresh") {
          const active = Boolean(data.handoff);
          const panel = await panelData(e, ctx, active ? "control" : "view");
          return {
            ...text(
              active
                ? "The live-view panel was refreshed. The user still has control."
                : "The live-view panel was refreshed (view-only). The session is not handed over."
            ),
            _meta: { [PANEL_META_KEY]: panel },
          };
        }
        const reason = HANDOFF_STEP[args.reason] ? String(args.reason) : "other";
        data.handoff = { reason, since: ctx.now() } satisfies Handoff;
        const url = await liveUrl(e, ctx);
        const where = url
          ? `Open ${url}`
          : `Open ${DASHBOARD_URL} and click the running test (it is at the top of the list)`;
        const idleMin = Math.round(IDLE_TIMEOUT_S / 60);
        const step = [
          HANDOFF_STEP[reason],
          args.instructions ? String(args.instructions).slice(0, 300) : "",
        ]
          .filter(Boolean)
          .join(" ");
        // Clients with app panels also show the session with mouse and keyboard
        // in the chat (a ten-minute take-control link, recorded in the team log).
        const panel = await panelData(e, ctx, "control");
        const result = text(
          [
            "Handed over. Pass these steps on to the user:",
            `1. ${where} (signed in to TestingBot). It shows this session live.`,
            '2. Click "Transfer to Live Session" to use the browser or device with your own mouse and keyboard.',
            `3. ${step}`,
            '4. When you are done, close that tab (or click the Live session\'s stop button: it only closes the live view) and say so here. Do not click "Stop test" or "Breakpoint/Pause" on the test page: the first ends the session, the second freezes it.',
            `TestingBot keeps the session open while that live view is open, for up to 30 minutes. Once it is closed, the session ends after about ${idleMin} minutes without commands from you.`,
            "When they say they are done, call handOffToUser with action 'resume'.",
            ...(panel.url && panel.viewable
              ? [
                  "If this client shows app panels, the user can also do it right here in the chat, in the live-view panel below.",
                ]
              : []),
          ].join("\n")
        );
        return { ...result, _meta: { [PANEL_META_KEY]: panel } };
      },
    },
  };
}

registerHostedTools({
  handOffToUser: { scope: "mcp:write", title: "Hand the session to the user", idempotent: true },
  showLiveView: { scope: "mcp:read", title: "Show the session live", idempotent: true },
});
registerPanelTools(["showLiveView", "handOffToUser"]);

registerSessionFeature({
  name: "live-view",
  hint: "The user can watch at liveView; handOffToUser for logins, CAPTCHAs, payments.",
  tools: (ctx) => addLiveViewTools(ctx),
  beforeUse(e, tool) {
    if (featureData(e).handoff && acts(tool)) {
      throw new Error(
        "The user has control of this session (handOffToUser). Wait until they say they are done, then call handOffToUser with action 'resume'. Screenshots and reading the screen still work."
      );
    }
  },
  async statusFields(e, state, ctx) {
    if (state === "stopped") {
      // Over: the hub session id no longer drives anything.
      const url = (await liveUrl(e, ctx)) ?? (e.hubSessionId ? testUrl(e.hubSessionId) : undefined);
      return url ? { recording: url } : {};
    }
    const h = featureData(e).handoff as Handoff | undefined;
    return {
      // Where the signed-in user can watch it, and take over.
      liveView: (await liveUrl(e, ctx)) ?? `${DASHBOARD_URL} (open the running test there)`,
      ...(h
        ? {
            userHasControl: `since ${Math.round((ctx.now() - h.since) / 60_000)} min (${h.reason}); call handOffToUser with action 'resume' when they are done`,
          }
        : {}),
    };
  },
  recordingUrl: (e, ctx) => liveUrl(e, ctx),
});
