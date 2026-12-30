// The live-view panel: an MCP Apps view (spec 2026-01-26, also rendered by
// ChatGPT) that shows a running session inside the chat.
//
// showLiveView and handOffToUser declare it with _meta.ui.resourceUri. Their
// results carry the signed link (https://testingbot.com/tests/<id>/live?t=…,
// from POST /v1/tests/:id/live_view_link) in the result's _meta, which hosts
// hand to the view and keep out of the model's context. The text part stays
// the dashboard link, so clients without MCP Apps (Codex, Claude Code) work as
// before and the chat never holds a link that opens the session.
//
// The view frames testingbot.com (frame-src via _meta.ui.csp.frameDomains). It
// sends nothing anywhere itself: refreshing an expired link goes back through
// the host as a showLiveView call.

export const LIVE_VIEW_PANEL_URI = "ui://testingbot/live-view.html";
export const MCP_APP_MIME_TYPE = "text/html;profile=mcp-app";
export const LIVE_VIEW_FRAME_ORIGIN = "https://testingbot.com";

// What the view reads from a result's _meta.
export const PANEL_META_KEY = "testingbot/liveView";

export interface PanelData {
  // The signed link, or absent when there is nothing to show inline.
  url?: string;
  expiresAt?: string;
  mode: "view" | "control";
  // false: this kind of session has no stream that can be embedded.
  viewable: boolean;
  dashboardUrl?: string;
  sessionId: string;
  // Shown instead of the stream (not viewable, not running, no link).
  message?: string;
}

// The tools whose results the panel shows (registered by live-view.ts).
const panelTools = new Set<string>();
export function registerPanelTools(names: string[]) {
  for (const n of names) panelTools.add(n);
}
export function hasPanel(tool: string) {
  return panelTools.has(tool);
}

// For a tool's descriptor (tools/list): MCP Apps and the ChatGPT alias.
export function panelToolMeta() {
  return {
    ui: { resourceUri: LIVE_VIEW_PANEL_URI },
    "openai/outputTemplate": LIVE_VIEW_PANEL_URI,
  };
}

export function panelResource() {
  return {
    uri: LIVE_VIEW_PANEL_URI,
    name: "TestingBot live view",
    description: "Shows a running TestingBot session live inside the chat.",
    mimeType: MCP_APP_MIME_TYPE,
  };
}

const CSP = {
  ui: {
    csp: { frameDomains: [LIVE_VIEW_FRAME_ORIGIN], connectDomains: [], resourceDomains: [] },
    prefersBorder: true,
  },
  "openai/widgetCSP": {
    frame_domains: [LIVE_VIEW_FRAME_ORIGIN],
    connect_domains: [],
    resource_domains: [],
    // Where the "Open in dashboard" button goes (window.openai.openExternal).
    redirect_domains: [LIVE_VIEW_FRAME_ORIGIN],
  },
  // OpenAI requires the app's domain on a plugin with UI. Only the ChatGPT
  // alias is set: _meta.ui.domain is host-specific, and Claude expects its own
  // format there.
  "openai/widgetDomain": LIVE_VIEW_FRAME_ORIGIN,
  "openai/widgetPrefersBorder": true,
  "openai/widgetDescription":
    "A live picture of the running TestingBot session, which the user can watch here.",
};

export function panelResourceContents() {
  return {
    contents: [
      {
        uri: LIVE_VIEW_PANEL_URI,
        mimeType: MCP_APP_MIME_TYPE,
        text: PANEL_HTML,
        _meta: CSP,
      },
    ],
  };
}

// The view. Plain JS, no build step and no external scripts (the host's CSP
// allows inline scripts and the frame origin only). It speaks the MCP Apps
// postMessage protocol to its parent and, on ChatGPT, also reads
// window.openai.toolResponseMetadata.
export const PANEL_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>TestingBot live view</title>
<style>
  :root { color-scheme: light dark; --fg:#1d2433; --muted:#5b6478; --bg:#fff; --line:#e3e6ee; --accent:#1e6fd9; --warn:#a15c00; }
  @media (prefers-color-scheme: dark) { :root { --fg:#e8ebf2; --muted:#9aa3b5; --bg:#16191f; --line:#2c313b; --accent:#6aa5ff; --warn:#f0b35a; } }
  html[data-theme="light"] { --fg:#1d2433; --muted:#5b6478; --bg:#fff; --line:#e3e6ee; --accent:#1e6fd9; --warn:#a15c00; }
  html[data-theme="dark"] { --fg:#e8ebf2; --muted:#9aa3b5; --bg:#16191f; --line:#2c313b; --accent:#6aa5ff; --warn:#f0b35a; }
  * { box-sizing: border-box; }
  body { margin:0; font:13px/1.4 system-ui,-apple-system,"Segoe UI",sans-serif; color:var(--fg); background:var(--bg); }
  header { display:flex; align-items:center; gap:8px; padding:8px 12px; border-bottom:1px solid var(--line); }
  .dot { width:8px; height:8px; border-radius:50%; background:#d93a3a; box-shadow:0 0 0 3px rgba(217,58,58,.18); flex:none; }
  .dot.off { background:var(--muted); box-shadow:none; }
  h1 { font-size:13px; font-weight:600; margin:0; }
  .tag { font-size:11px; color:var(--muted); border:1px solid var(--line); border-radius:999px; padding:1px 8px; }
  .tag.control { color:var(--warn); border-color:currentColor; }
  .grow { flex:1; }
  button, a.btn { font:inherit; color:var(--accent); background:none; border:1px solid var(--line); border-radius:6px; padding:3px 10px; cursor:pointer; text-decoration:none; }
  button:hover, a.btn:hover { border-color:var(--accent); }
  #stage { position:relative; height:var(--h, 620px); background:#0d0f13; }
  #stage iframe { border:0; width:100%; height:100%; display:block; }
  #note { display:none; padding:28px 20px; text-align:center; color:var(--muted); }
  #note p { margin:0 0 12px; max-width:460px; margin-inline:auto; }
  #note strong { color:var(--fg); }
  body.noting #note { display:block; }
  body.noting #stage { display:none; }
  footer { padding:6px 12px; color:var(--muted); font-size:11px; border-top:1px solid var(--line); }
</style>
</head>
<body class="noting">
<header>
  <span class="dot off" id="dot"></span>
  <h1>TestingBot live view</h1>
  <span class="tag" id="tag" hidden></span>
  <span class="grow"></span>
  <button id="refresh" type="button" hidden>Refresh</button>
  <button id="dash" type="button" hidden>Open in dashboard</button>
</header>
<div id="stage"></div>
<div id="note"><p id="msg"><strong>Waiting for the session…</strong></p></div>
<footer id="foot">View-only. The agent keeps control of the session.</footer>
<script>
(() => {
  const META = ${JSON.stringify(PANEL_META_KEY)};
  const ORIGIN = ${JSON.stringify(LIVE_VIEW_FRAME_ORIGIN)};
  const $ = (id) => document.getElementById(id);
  const safeUrl = (u) => {
    try { return typeof u === "string" && new URL(u).origin === ORIGIN ? u : ""; }
    catch { return ""; }
  };
  let nextId = 1, pending = new Map(), data = null, sessionId = null, expiryTimer = null, shown = "";
  // false when the host reports which sites the view may frame and
  // testingbot.com is not one of them (Claude blocks embedded sites for most
  // connectors). An empty frame would show nothing, so say so instead.
  let canFrame = true;
  const FRAME_ORIGIN = "https://testingbot.com";
  function framingFrom(caps) {
    const fd = caps && caps.sandbox && caps.sandbox.csp && caps.sandbox.csp.frameDomains;
    if (!Array.isArray(fd)) return true;
    return fd.some((e) => typeof e === "string" && (e === FRAME_ORIGIN || e === FRAME_ORIGIN + ":443"));
  }

  function rpc(method, params) {
    const id = nextId++;
    window.parent.postMessage({ jsonrpc: "2.0", id, method, params }, "*");
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      setTimeout(() => { if (pending.delete(id)) reject(new Error("timeout")); }, 30000);
    });
  }
  const notify = (method, params) => window.parent.postMessage({ jsonrpc: "2.0", method, params }, "*");

  function note(html) {
    $("msg").innerHTML = html;
    $("stage").replaceChildren();
    shown = "";
    document.body.classList.add("noting");
    $("dot").classList.add("off");
    size();
  }

  function render(d) {
    data = d;
    if (d.sessionId) sessionId = d.sessionId;
    clearTimeout(expiryTimer);
    const control = d.mode === "control";
    const safeStream = safeUrl(d.url);
    const safeDash = safeUrl(d.dashboardUrl);
    $("tag").hidden = !safeStream;
    $("tag").textContent = control ? "You have control" : "View-only";
    $("tag").className = "tag" + (control ? " control" : "");
    $("dash").hidden = !safeDash;
    $("refresh").hidden = !sessionId;
    $("foot").textContent = control
      ? "You are using the session with your mouse and keyboard. Tell the agent in the chat when you are done."
      : "View-only. The agent keeps control of the session.";
    if (!safeStream || d.viewable === false) {
      note("<strong>" + esc(d.message || "This session can't be shown here.") + "</strong>" +
        (safeDash ? "<br><br>It is visible in your TestingBot dashboard." : ""));
      return;
    }
    if (!canFrame) {
      $("tag").hidden = true;
      note("<strong>This chat can't show the live picture of the session.</strong>" +
        (safeDash ? "<br><br>Open it in your TestingBot dashboard to " + (control ? "use the session yourself." : "watch it.") : ""));
      return;
    }
    const exp = Date.parse(d.expiresAt || "");
    if (exp && exp <= Date.now()) return expired();
    if (exp) expiryTimer = setTimeout(expired, Math.min(exp - Date.now(), 2147483000));
    if (shown !== safeStream) {
      const f = document.createElement("iframe");
      f.src = safeStream;
      f.title = "Live view of the TestingBot session";
      f.allow = "autoplay; fullscreen; clipboard-write";
      f.referrerPolicy = "no-referrer";
      $("stage").replaceChildren(f);
      shown = safeStream;
    }
    document.body.classList.remove("noting");
    $("dot").classList.remove("off");
    size();
  }

  function ended() {
    clearTimeout(expiryTimer);
    $("tag").hidden = true;
    $("refresh").hidden = true;
    const safeDash = safeUrl(data && data.dashboardUrl);
    note("<strong>This session has ended.</strong>" +
      (safeDash ? "<br><br>Its video and logs are in your TestingBot dashboard." : ""));
    $("foot").textContent = "The session is over.";
  }

  function expired() {
    note("<strong>The link for this live view has expired.</strong><br><br>Refresh to get a new one while the session is running.");
  }

  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

  function fromResult(r) {
    const d = r && r._meta && r._meta[META];
    if (d && typeof d === "object") render(d);
    else if (r && r.isError) note("<strong>" + esc(textOf(r) || "The session is not available.") + "</strong>");
  }
  const textOf = (r) => ((r && r.content) || []).filter((c) => c.type === "text").map((c) => c.text).join(" ").slice(0, 300);

  async function refresh() {
    if (!sessionId) return;
    $("refresh").disabled = true;
    const isControl = data && data.mode === "control";
    const tool = isControl ? "handOffToUser" : "showLiveView";
    // "refresh" renews the link without starting a handoff: the agent may
    // have taken control back since this panel was drawn.
    const toolArgs = isControl ? { sessionId, action: "refresh" } : { sessionId };
    try {
      fromResult(await rpc("tools/call", { name: tool, arguments: toolArgs }));
    } catch (e) {
      if (window.openai && window.openai.callTool) {
        try { fromResult(await window.openai.callTool(tool, toolArgs)); } catch (e2) { note("<strong>Could not refresh the live view.</strong>"); }
      } else note("<strong>Could not refresh the live view.</strong>");
    } finally { $("refresh").disabled = false; }
  }

  async function openDashboard() {
    const url = safeUrl(data && data.dashboardUrl);
    if (!url) return;
    try { await rpc("ui/open-link", { url }); }
    catch (e) {
      if (window.openai && window.openai.openExternal) window.openai.openExternal({ href: url });
      else window.open(url, "_blank", "noopener");
    }
  }

  function size() {
    requestAnimationFrame(() => notify("ui/notifications/size-changed", {
      width: document.documentElement.scrollWidth,
      height: document.documentElement.scrollHeight,
    }));
  }

  function theme(ctx) {
    if (ctx && (ctx.theme === "light" || ctx.theme === "dark")) document.documentElement.dataset.theme = ctx.theme;
    const h = ctx && ctx.containerDimensions && (ctx.containerDimensions.maxHeight || ctx.containerDimensions.height);
    if (h && h > 200) document.documentElement.style.setProperty("--h", Math.min(720, h - 90) + "px");
  }

  window.addEventListener("message", (ev) => {
    // The framed live page says when its session has ended (web
    // src/live-public/ended.js); without this the picture froze on its last
    // frame, or showed the VM's empty desktop, after the agent stopped it.
    const frame = $("stage").querySelector("iframe");
    if (frame && ev.source === frame.contentWindow) {
      if (ev.origin === ORIGIN && ev.data && ev.data.type === "testingbot:live-ended") ended();
      return;
    }
    if (ev.source !== window.parent) return;
    const m = ev.data;
    if (!m || m.jsonrpc !== "2.0") return;
    if (m.id !== undefined && pending.has(m.id) && !m.method) {
      const p = pending.get(m.id); pending.delete(m.id);
      return m.error ? p.reject(new Error(m.error.message || "error")) : p.resolve(m.result);
    }
    switch (m.method) {
      case "ui/notifications/tool-input":
        if (m.params && m.params.arguments && m.params.arguments.sessionId) {
          sessionId = String(m.params.arguments.sessionId);
          $("refresh").hidden = false;
        }
        break;
      case "ui/notifications/tool-result": fromResult(m.params); break;
      case "ui/notifications/tool-cancelled": note("<strong>The tool call was cancelled.</strong>"); break;
      case "ui/notifications/host-context-changed": theme(m.params); break;
      case "ui/resource-teardown":
        clearTimeout(expiryTimer);
        shown = "";
        $("stage").replaceChildren();
        if (m.id !== undefined) window.parent.postMessage({ jsonrpc: "2.0", id: m.id, result: {} }, "*");
        break;
    }
  });

  $("refresh").onclick = refresh;
  $("dash").onclick = openDashboard;

  rpc("ui/initialize", {
    protocolVersion: "2026-01-26",
    appInfo: { name: "testingbot-live-view", version: "1" },
    appCapabilities: {},
  }).then((r) => {
    theme(r && r.hostContext);
    canFrame = framingFrom(r && r.hostCapabilities);
    if (!canFrame && data) render(data);
    notify("ui/notifications/initialized", {});
    size();
  }).catch(() => {});

  // ChatGPT also exposes the result directly.
  const oa = window.openai;
  if (oa && oa.toolResponseMetadata && oa.toolResponseMetadata[META]) {
    if (oa.toolInput && oa.toolInput.sessionId) sessionId = String(oa.toolInput.sessionId);
    render(oa.toolResponseMetadata[META]);
  }
  window.addEventListener("openai:set_globals", () => {
    const g = window.openai;
    if (g && g.toolResponseMetadata && g.toolResponseMetadata[META]) render(g.toolResponseMetadata[META]);
  });
})();
</script>
</body>
</html>
`;
