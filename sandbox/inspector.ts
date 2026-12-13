// The sandbox inspector: one page that shows, live, what an MCP client does
// against the sandbox: the OAuth steps, every MCP request, every tool call
// with its result, the latest screen of the session, and (when a client test
// drives a CLI) that client's own transcript. Served at /__sandbox.
import express, { type Response } from "express";

export type InspectorEvent = {
  id: number;
  t: number;
  kind: "oauth" | "http" | "tool" | "client" | "info" | "error";
  title: string;
  detail?: string;
  image?: string; // data URL (latest screenshot of a tool result)
};

export function createInspector(title: string) {
  const events: InspectorEvent[] = [];
  const subscribers = new Set<Response>();
  let seq = 0;

  function push(e: Omit<InspectorEvent, "id" | "t">) {
    const ev: InspectorEvent = { id: ++seq, t: Date.now(), ...e };
    events.push(ev);
    if (events.length > 2000) events.splice(0, events.length - 2000);
    const line = `data: ${JSON.stringify(ev)}\n\n`;
    for (const s of subscribers) s.write(line);
    return ev;
  }

  const router = express.Router();
  router.get("/", (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.type("html").send(PAGE.replaceAll("__TITLE__", escapeHtml(title)));
  });
  router.get("/events", (req, res) => {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-store",
      Connection: "keep-alive",
    });
    for (const e of events) res.write(`data: ${JSON.stringify(e)}\n\n`);
    subscribers.add(res);
    const ping = setInterval(() => res.write(": ping\n\n"), 15_000);
    req.on("close", () => {
      clearInterval(ping);
      subscribers.delete(res);
    });
  });
  router.get("/events.json", (_req, res) => res.json(events));
  // A client test posts the CLI's own output here, line by line.
  router.post("/client", express.json({ limit: "256kb" }), (req, res) => {
    const lines = Array.isArray(req.body?.lines) ? req.body.lines : [String(req.body?.line ?? "")];
    for (const l of lines) if (String(l).trim()) push({ kind: "client", title: String(l).slice(0, 2000) });
    res.status(204).end();
  });
  router.post("/banner", express.json(), (req, res) => {
    push({ kind: "info", title: String(req.body?.title ?? ""), detail: req.body?.detail });
    res.status(204).end();
  });
  return { router, push, events };
}

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>__TITLE__</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
:root{--ink:#14213d;--mute:#5c677d;--line:#e3e8ef;--bg:#f7f9fc;--orange:#ff6a00}
*{box-sizing:border-box}body{margin:0;font:13px/1.45 ui-sans-serif,system-ui,sans-serif;color:var(--ink);background:var(--bg);height:100vh;display:flex;flex-direction:column}
header{display:flex;align-items:center;gap:12px;padding:10px 16px;background:#fff;border-bottom:1px solid var(--line)}
header b{font-size:15px}header .pill{background:#fff3e8;color:#b34a00;border-radius:99px;padding:2px 10px;font-weight:600}
header #banner{margin-left:auto;font-weight:600}
main{flex:1;display:grid;grid-template-columns:1fr 1.15fr 1fr;gap:12px;padding:12px;min-height:0}
section{background:#fff;border:1px solid var(--line);border-radius:10px;display:flex;flex-direction:column;min-height:0}
section h2{margin:0;padding:8px 12px;font-size:12px;letter-spacing:.04em;text-transform:uppercase;color:var(--mute);border-bottom:1px solid var(--line)}
.list{overflow:auto;padding:6px 10px;flex:1}
.ev{padding:5px 0;border-bottom:1px dashed var(--line);white-space:pre-wrap;word-break:break-word}
.ev .k{display:inline-block;min-width:44px;font-size:10px;font-weight:700;text-transform:uppercase;border-radius:4px;padding:0 4px;margin-right:6px;text-align:center}
.oauth .k{background:#e8f0ff;color:#2450b3}.http .k{background:#eef1f5;color:#5c677d}.tool .k{background:#e7f7ee;color:#167a3e}
.error .k{background:#fde8e8;color:#b42318}.info .k{background:#fff3e8;color:#b34a00}
.ev small{color:var(--mute);display:block;margin-left:52px}
#client .ev{font-family:ui-monospace,Menlo,monospace;font-size:12px;border:0;padding:1px 0}
#screen{flex:1;display:flex;align-items:center;justify-content:center;padding:10px;min-height:0}
#screen img{max-width:100%;max-height:100%;border-radius:8px;box-shadow:0 2px 12px #0002}
#screen p{color:var(--mute)}#cap{padding:6px 12px;color:var(--mute);border-top:1px solid var(--line);min-height:30px}
</style></head><body>
<header><b>__TITLE__</b><span class="pill">sandbox</span><span id="url"></span><span id="banner"></span></header>
<main>
<section><h2>AI client</h2><div class="list" id="client"><p style="color:#5c677d">Connect an MCP client, or run <code>npm run test:clients</code>: its transcript shows here.</p></div></section>
<section><h2>Server: OAuth, MCP requests and tool calls</h2><div class="list" id="log"></div></section>
<section><h2>Device / browser screen</h2><div id="screen"><p>No screenshot yet</p></div><div id="cap"></div></section>
</main>
<script>
const log=document.getElementById('log'),client=document.getElementById('client'),screen=document.getElementById('screen'),cap=document.getElementById('cap');
document.getElementById('url').textContent=location.origin+'/mcp';
let clientStarted=false;
const t=(ms)=>new Date(ms).toLocaleTimeString();
new EventSource('events').onmessage=(m)=>{const e=JSON.parse(m.data);
 if(e.kind==='client'){if(!clientStarted){client.innerHTML='';clientStarted=true}
  const d=document.createElement('div');d.className='ev';d.textContent=e.title;client.appendChild(d);client.scrollTop=1e9;return}
 if(e.kind==='info'&&e.title){document.getElementById('banner').textContent=e.title}
 const d=document.createElement('div');d.className='ev '+e.kind;
 d.innerHTML='<span class="k"></span><span class="ti"></span>';d.querySelector('.k').textContent=e.kind;
 d.querySelector('.ti').textContent=t(e.t)+'  '+e.title;
 if(e.detail){const s=document.createElement('small');s.textContent=e.detail;d.appendChild(s)}
 log.appendChild(d);log.scrollTop=1e9;
 if(e.image){screen.innerHTML='';const i=new Image();i.src=e.image;screen.appendChild(i);cap.textContent=t(e.t)+'  after '+e.title}
};
</script></body></html>`;

function escapeHtml(s: string) {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}
