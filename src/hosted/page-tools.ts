import { z } from "zod";
import { fenceUntrusted } from "../lib/untrusted.js";
import { elementId, elementRef } from "./hub-client.js";
import { nativeElements, type ElementTarget } from "./session-tools.js";
import {
  registerSessionFeature,
  type SessionContext as ActionContext,
} from "./session-extensions.js";
import { registerHostedTools } from "./tool-policy.js";

// Page understanding for browser sessions:
//  - getPageSnapshot: an accessibility-tree style outline of the page (roles,
//    names, states) with a ref per interactive element, like Playwright MCP's
//    snapshot. Refs ("s12") are elementIds for tap, typeText and the other
//    actions. A DOM element keeps its number for as long as it exists, so the
//    same button has the same ref in the next snapshot.
//  - getPageText: the readable text of the page or one element, as light
//    markdown, length-capped and pageable.
// Both are page content, so both come back fenced as untrusted.

type ToolDef = {
  name: string;
  description: string;
  schema: any;
  handler: (args: any) => Promise<any>;
};

const text = (t: string) => ({ content: [{ type: "text", text: t }] });
const fail = (t: string) => ({ content: [{ type: "text", text: t }], isError: true });

export const SNAPSHOT_MAX_CHARS = 24_000;
export const SNAPSHOT_MAX_REFS = 400;
export const PAGE_TEXT_DEFAULT_CHARS = 8_000;
export const PAGE_TEXT_MAX_CHARS = 30_000;

// arguments: [root element or null, { interactiveOnly, maxLines, maxRefs }]
// returns { lines: string[], refs: [number, element, label][], truncated, title, url }
export const SNAPSHOT_SCRIPT = `
const root = arguments[0] || document.body;
if (!root) return { lines: [], refs: [], truncated: false, title: document.title, url: location.href };
const opt = arguments[1] || {};
const maxLines = opt.maxLines || 1500, maxRefs = opt.maxRefs || 400;
window.__tbmcpSeq = window.__tbmcpSeq || 0;
const lines = [], refs = [];
let truncated = false;
const clean = (s, n) => String(s || '').replace(/\\s+/g, ' ').trim().slice(0, n || 100);
const q = (s) => JSON.stringify(s);
const SKIP = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEMPLATE: 1, HEAD: 1, META: 1, LINK: 1, svg: 1, SVG: 1 };
const LEAF = { link: 1, button: 1, tab: 1, menuitem: 1, menuitemcheckbox: 1, menuitemradio: 1, option: 1, checkbox: 1, radio: 1, 'switch': 1, textbox: 1, searchbox: 1, spinbutton: 1, slider: 1, combobox: 1, listbox: 1, heading: 1, img: 1, clickable: 1, treeitem: 1 };
const INTERACTIVE = { link: 1, button: 1, tab: 1, menuitem: 1, menuitemcheckbox: 1, menuitemradio: 1, option: 1, checkbox: 1, radio: 1, 'switch': 1, textbox: 1, searchbox: 1, spinbutton: 1, slider: 1, combobox: 1, listbox: 1, clickable: 1, treeitem: 1 };
const TEXTY = { paragraph: 1, listitem: 1, cell: 1, columnheader: 1, rowheader: 1, label: 1 };
const INTERACTIVE_SEL = 'a[href],button,input:not([type=hidden]),select,textarea,summary,[role],[tabindex],[onclick],[contenteditable=true]';
function hidden(el) {
  if (el.hidden || el.getAttribute('aria-hidden') === 'true') return true;
  const st = getComputedStyle(el);
  return st.display === 'none' || st.visibility === 'hidden' || st.visibility === 'collapse';
}
function implicitRole(el) {
  const t = el.tagName.toLowerCase(), type = (el.getAttribute('type') || 'text').toLowerCase();
  switch (t) {
    case 'a': return el.hasAttribute('href') ? 'link' : null;
    case 'button': case 'summary': return 'button';
    case 'select': return el.multiple || el.size > 1 ? 'listbox' : 'combobox';
    case 'textarea': return 'textbox';
    case 'input':
      if (type === 'hidden') return null;
      if (type === 'button' || type === 'submit' || type === 'reset' || type === 'image' || type === 'file') return 'button';
      if (type === 'checkbox') return 'checkbox';
      if (type === 'radio') return 'radio';
      if (type === 'range') return 'slider';
      if (type === 'number') return 'spinbutton';
      if (type === 'search') return 'searchbox';
      return 'textbox';
    case 'img': return el.getAttribute('alt') ? 'img' : null;
    case 'h1': case 'h2': case 'h3': case 'h4': case 'h5': case 'h6': return 'heading';
    case 'nav': return 'navigation';
    case 'main': return 'main';
    case 'header': return el.closest('article,section,main') ? null : 'banner';
    case 'footer': return el.closest('article,section,main') ? null : 'contentinfo';
    case 'aside': return 'complementary';
    case 'form': return 'form';
    case 'dialog': return 'dialog';
    case 'ul': case 'ol': return 'list';
    case 'li': return 'listitem';
    case 'table': return 'table';
    case 'tr': return 'row';
    case 'th': return 'columnheader';
    case 'td': return 'cell';
    case 'p': return 'paragraph';
    case 'iframe': return 'iframe';
  }
  return null;
}
function nameOf(el, role) {
  const al = el.getAttribute('aria-label');
  if (al && clean(al)) return clean(al);
  const lb = el.getAttribute('aria-labelledby');
  if (lb) {
    const s = lb.split(/\\s+/).map((id) => document.getElementById(id)).filter(Boolean).map((e) => e.innerText || e.textContent).join(' ');
    if (clean(s)) return clean(s);
  }
  const t = el.tagName;
  if (t === 'INPUT' || t === 'TEXTAREA' || t === 'SELECT') {
    if (el.labels && el.labels.length) {
      const s = Array.from(el.labels).map((l) => l.innerText || l.textContent).join(' ');
      if (clean(s)) return clean(s);
    }
    if (t === 'INPUT' && /^(button|submit|reset)$/i.test(el.type)) return clean(el.value);
    return clean(el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('name'));
  }
  if (t === 'IMG') return clean(el.getAttribute('alt'));
  if (t === 'IFRAME') return clean(el.getAttribute('title') || el.getAttribute('name'));
  if (LEAF[role] || TEXTY[role]) {
    const s = clean(el.innerText || el.textContent, TEXTY[role] ? 300 : 100);
    if (s) return s;
    const img = el.querySelector && el.querySelector('img[alt]');
    return clean((img && img.getAttribute('alt')) || el.getAttribute('title'));
  }
  return '';
}
function states(el, role) {
  const s = [];
  if (role === 'heading') s.push('level=' + (Number(el.tagName.slice(1)) || el.getAttribute('aria-level') || 2));
  if (el.checked || el.getAttribute('aria-checked') === 'true') s.push('checked');
  if (el.getAttribute('aria-selected') === 'true') s.push('selected');
  if (el.getAttribute('aria-expanded') === 'true') s.push('expanded');
  if (el.getAttribute('aria-expanded') === 'false') s.push('collapsed');
  if (el.getAttribute('aria-pressed') === 'true') s.push('pressed');
  if (el.disabled || el.getAttribute('aria-disabled') === 'true') s.push('disabled');
  if (el.required || el.getAttribute('aria-required') === 'true') s.push('required');
  if (el.getAttribute('aria-invalid') === 'true') s.push('invalid');
  return s;
}
function valueOf(el, role) {
  if (el.tagName === 'SELECT') {
    const o = el.selectedOptions && el.selectedOptions[0];
    return o ? clean(o.text, 60) : '';
  }
  if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
    if (/^(checkbox|radio|button|submit|reset|image|file)$/i.test(el.type)) return null;
    if (/^password$/i.test(el.type)) return el.value ? '(hidden)' : '';
    return clean(el.value, 80);
  }
  if (el.isContentEditable && role === 'textbox') return clean(el.innerText, 80);
  return null;
}
function emit(depth, s) {
  if (lines.length >= maxLines) { truncated = true; return false; }
  lines.push('  '.repeat(Math.min(depth, 12)) + '- ' + s);
  return true;
}
function children(el) {
  if (el.shadowRoot) return Array.from(el.shadowRoot.childNodes);
  if (el.tagName === 'SLOT') return el.assignedNodes({ flatten: true });
  return Array.from(el.childNodes);
}
function walk(node, depth) {
  if (truncated) return;
  if (node.nodeType === 3) {
    if (opt.interactiveOnly) return;
    const s = clean(node.textContent, 200);
    if (s) emit(depth, 'text: ' + q(s));
    return;
  }
  if (node.nodeType !== 1) return;
  const el = node;
  if (SKIP[el.tagName] || hidden(el)) return;
  let role = el.getAttribute('role') || implicitRole(el);
  if (role === 'presentation' || role === 'none' || role === 'generic') role = null;
  if (!role && ((el.hasAttribute('tabindex') && el.tabIndex >= 0) || el.hasAttribute('onclick'))) role = 'clickable';
  if (!role && el.isContentEditable && el.getAttribute('contenteditable') !== null) role = 'textbox';
  const interactive = role && INTERACTIVE[role];
  const textOnly = role && TEXTY[role] && !(el.querySelector && el.querySelector(INTERACTIVE_SEL));
  // A label's text is its control's name: list the control, not the text twice.
  if (el.tagName === 'LABEL' && el.control) {
    for (const c of children(el)) if (c.nodeType === 1) walk(c, depth);
    return;
  }
  if (role && (LEAF[role] || textOnly || role === 'iframe')) {
    if (opt.interactiveOnly && !interactive) return;
    const name = nameOf(el, role);
    if (textOnly && !name) return;
    let s = role + (name ? ' ' + q(name) : '');
    const st = states(el, role);
    if (st.length) s += ' [' + st.join(', ') + ']';
    const v = interactive ? valueOf(el, role) : null;
    if (v) s += ' value=' + q(v);
    if (role === 'link') {
      const h = el.getAttribute('href') || '';
      if (h && !/^javascript:/i.test(h)) s += ' -> ' + clean(h, 80);
    }
    if (role === 'iframe') s += ' (frame content not included)';
    if (interactive) {
      if (refs.length >= maxRefs) { truncated = true; return; }
      if (!el.__tbmcpRef) el.__tbmcpRef = ++window.__tbmcpSeq;
      refs.push([el.__tbmcpRef, el, clean(name || role, 60)]);
      s += ' [ref=s' + el.__tbmcpRef + ']';
    }
    emit(depth, s);
    return;
  }
  let d = depth;
  if (role && !opt.interactiveOnly) {
    const name = el.getAttribute('aria-label') ? clean(el.getAttribute('aria-label')) : '';
    if (!emit(depth, role + (name ? ' ' + q(name) : '') + ':')) return;
    d = depth + 1;
  }
  for (const c of children(el)) walk(c, d);
}
walk(root, 0);
return { lines, refs, truncated, title: document.title, url: location.href };
`;

// Readable text of the page (or one element) as light markdown.
export const PAGE_TEXT_SCRIPT = `
const root = arguments[0] || document.body;
if (!root) return { text: '', title: document.title, url: location.href };
const withLinks = arguments[1] !== false;
const SKIP = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEMPLATE: 1, SVG: 1, svg: 1, HEAD: 1, IFRAME: 1, CANVAS: 1 };
const BLOCK = /^(ADDRESS|ARTICLE|ASIDE|BLOCKQUOTE|DD|DETAILS|DIALOG|DIV|DL|DT|FIELDSET|FIGCAPTION|FIGURE|FOOTER|FORM|HEADER|HR|LI|MAIN|NAV|OL|P|SECTION|SUMMARY|TABLE|TR|UL|H[1-6]|PRE|LABEL)$/;
let out = '';
const hidden = (el) => {
  if (el.hidden || el.getAttribute('aria-hidden') === 'true') return true;
  const st = getComputedStyle(el);
  return st.display === 'none' || st.visibility === 'hidden';
};
const nl = () => { if (out && !/\\n\\n$/.test(out)) out += out.endsWith('\\n') ? '\\n' : '\\n\\n'; };
const br = () => { if (out && !out.endsWith('\\n')) out += '\\n'; };
const kids = (el) => (el.shadowRoot ? el.shadowRoot.childNodes : el.tagName === 'SLOT' ? el.assignedNodes({ flatten: true }) : el.childNodes);
function walk(n) {
  if (n.nodeType === 3) { out += n.textContent.replace(/\\s+/g, ' '); return; }
  if (n.nodeType !== 1) return;
  const el = n, t = el.tagName;
  if (SKIP[t] || hidden(el)) return;
  if (/^H[1-6]$/.test(t)) { nl(); out += '#'.repeat(Number(t[1])) + ' ' + (el.innerText || '').replace(/\\s+/g, ' ').trim(); nl(); return; }
  if (t === 'BR') { out += '\\n'; return; }
  if (t === 'PRE') { nl(); out += '\\n' + (el.innerText || '') + '\\n'; nl(); return; }
  if (t === 'IMG') { const a = el.getAttribute('alt'); if (a) out += '[image: ' + a.trim() + ']'; return; }
  if (t === 'INPUT' || t === 'TEXTAREA' || t === 'SELECT') {
    const type = (el.type || '').toLowerCase();
    if (type === 'hidden') return;
    if (type === 'checkbox' || type === 'radio') { out += el.checked ? '[x] ' : '[ ] '; return; }
    if (/^(submit|button|reset)$/.test(type)) { out += '[button: ' + (el.value || type) + ']'; return; }
    if (t === 'SELECT') { const o = el.selectedOptions && el.selectedOptions[0]; out += '[select: ' + (o ? o.text.trim() : '') + ']'; return; }
    out += type === 'password' ? '[password field]' : '[field' + (el.getAttribute('placeholder') ? ': ' + el.getAttribute('placeholder') : '') + ']';
    return;
  }
  if (t === 'A' && withLinks) {
    const href = el.href || '';
    const inner = (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
    if (inner && /^https?:/i.test(href)) { out += '[' + inner + '](' + href.slice(0, 200) + ')'; return; }
  }
  const line = t === 'LI' || t === 'TR' || t === 'DT' || t === 'DD';
  const block = !line && BLOCK.test(t);
  if (block) nl();
  if (line) br();
  if (t === 'LI') out += '- ';
  if (t === 'TD' || t === 'TH') out += '| ';
  for (const c of kids(el)) walk(c);
  if (t === 'TD' || t === 'TH') out += ' ';
  if (t === 'TR') out += '|';
  if (line) br();
  if (block) nl();
}
walk(root);
return { text: out.replace(/[ \\t]+\\n/g, '\\n').replace(/\\n{3,}/g, '\\n\\n').trim(), title: document.title, url: location.href };
`;

export function addPageTools(ctx: ActionContext): Record<string, ToolDef> {
  const tools: Record<string, ToolDef> = {};
  const { ready, resolveTarget } = ctx;

  // The element to read from, when the call names one.
  async function scopeOf(e: any, hub: any, id: string, args: any) {
    if (!(args.elementId || (args.using && args.value))) return null;
    const t: ElementTarget = await resolveTarget(e, hub, id, args);
    if (!t.webId) throw new Error("Scope the call with an elementId or a locator, not x/y.");
    return elementRef(t.webId);
  }

  tools.getPageSnapshot = {
    name: "getPageSnapshot",
    description:
      "Outline of the web page as an accessibility tree: landmarks, headings, text, links, buttons, fields with their names, states (checked, disabled, expanded) and values (passwords hidden). Every interactive element has a ref such as s12; pass it as elementId to tap, typeText, pressKey, selectOption, hover or scrollIntoView. The same element keeps its ref in later snapshots while it exists. Covers the whole page, not just what is on screen; scope it with elementId or a locator, or set interactiveOnly to list just the controls. Browser sessions only; in apps use getSessionElements.",
    schema: {
      sessionId: ctx.sessionIdArg,
      interactiveOnly: z
        .boolean()
        .optional()
        .describe("Only interactive elements (links, buttons, fields), no text."),
      elementId: ctx.targetArgs.elementId,
      using: ctx.targetArgs.using,
      value: ctx.targetArgs.value,
    },
    handler: async (args: any) => {
      const { e, hub, id } = await ready(args.sessionId);
      if (e.kind === "native")
        return fail("getPageSnapshot works in browser sessions; in apps use getSessionElements.");
      const scope = await scopeOf(e, hub, id, args);
      const r = await hub.request("POST", hub.s(id, "/execute/sync"), {
        script: SNAPSHOT_SCRIPT,
        args: [
          scope,
          { interactiveOnly: Boolean(args.interactiveOnly), maxRefs: SNAPSHOT_MAX_REFS },
        ],
      });
      // Snapshot refs replace the previous snapshot's; other listings keep theirs.
      for (const k of [...e.elements.keys()]) if (k.startsWith("s")) e.elements.delete(k);
      for (const [n, el, label] of (r?.refs ?? []) as [number, unknown, string][]) {
        const webId = elementId(el);
        if (webId) e.elements.set(`s${n}`, { webId, label: label || `s${n}` });
      }
      let body = (r?.lines ?? []).join("\n");
      let cut = Boolean(r?.truncated);
      if (body.length > SNAPSHOT_MAX_CHARS) {
        const cutAt = body.lastIndexOf("\n", SNAPSHOT_MAX_CHARS);
        body = body.slice(0, cutAt > 0 ? cutAt : SNAPSHOT_MAX_CHARS);
        cut = true;
      }
      const head = `Page: ${String(r?.title ?? "").slice(0, 200)} ${String(r?.url ?? "").slice(0, 300)}`;
      const note = cut
        ? "\nThe snapshot was cut short. Scope it to a part of the page with elementId or a locator, set interactiveOnly, or read text with getPageText."
        : "";
      return text(`${fenceUntrusted(`${head}\n${body || "(nothing visible)"}`, "page")}${note}`);
    },
  };

  tools.getPageText = {
    name: "getPageText",
    description:
      "Read the text of the web page, or of one element (elementId or locator), as light markdown: headings, paragraphs, lists, tables, links with their URLs. Hidden text is left out. Returns at most maxChars characters (default 8000); call again with startAt to read further. In apps it returns the text on screen.",
    schema: {
      sessionId: ctx.sessionIdArg,
      elementId: ctx.targetArgs.elementId,
      using: ctx.targetArgs.using,
      value: ctx.targetArgs.value,
      maxChars: z
        .number()
        .int()
        .min(500)
        .max(PAGE_TEXT_MAX_CHARS)
        .optional()
        .describe(
          `Most characters to return (default ${PAGE_TEXT_DEFAULT_CHARS}, max ${PAGE_TEXT_MAX_CHARS}).`
        ),
      startAt: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe("Character offset to start from, to read on."),
      links: z.boolean().optional().describe("Include link URLs (default true)."),
    },
    handler: async (args: any) => {
      const { e, hub, id } = await ready(args.sessionId);
      let full: string;
      let head = "";
      if (e.kind === "native") {
        const xml = String(await hub.request("GET", hub.s(id, "/source")));
        full = nativeElements(xml, e.platform as "android" | "ios")
          .filter((el) => !el.secure)
          .map((el) =>
            [el.label, el.value && el.value !== el.label ? el.value : ""].filter(Boolean).join(": ")
          )
          .filter((s) => s && !s.startsWith("#"))
          .join("\n");
      } else {
        const scope = await scopeOf(e, hub, id, args);
        const r = await hub.request("POST", hub.s(id, "/execute/sync"), {
          script: PAGE_TEXT_SCRIPT,
          args: [scope, args.links !== false],
        });
        full = String(r?.text ?? "");
        head = `Page: ${String(r?.title ?? "").slice(0, 200)} ${String(r?.url ?? "").slice(0, 300)}\n\n`;
      }
      const max = Math.min(
        PAGE_TEXT_MAX_CHARS,
        Math.max(500, Number(args.maxChars) || PAGE_TEXT_DEFAULT_CHARS)
      );
      const start = Math.min(full.length, Math.max(0, Number(args.startAt) || 0));
      const part = full.slice(start, start + max);
      const end = start + part.length;
      const more =
        end < full.length
          ? `Showing characters ${start}-${end} of ${full.length}. Call getPageText with startAt ${end} to read on.`
          : start > 0
            ? `Showing characters ${start}-${end} of ${full.length} (the end).`
            : `${full.length} characters.`;
      return text(
        `${more}\n${fenceUntrusted(`${head}${part || "(no text)"}`, e.kind === "native" ? "app" : "page")}`
      );
    },
  };

  return tools;
}

registerHostedTools({
  getPageSnapshot: {
    scope: "mcp:read",
    title: "Page outline with refs",
    idempotent: true,
    openWorld: true,
  },
  getPageText: {
    scope: "mcp:read",
    title: "Read the page text",
    idempotent: true,
    openWorld: true,
  },
});
registerSessionFeature({
  name: "page-reading",
  hint: "getPageSnapshot reads web pages.",
  tools: (ctx) => addPageTools(ctx),
});
