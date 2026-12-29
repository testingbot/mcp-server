// What is on screen, and how to find it again.

export type SessionKind = "desktop" | "mobile-browser" | "native";
export type Platform = "android" | "ios" | "desktop";

export interface ElementTarget {
  webId?: string; // a W3C element reference
  x?: number; // centre, in pointer (viewport / window) units
  y?: number;
  label: string;
  // Native apps: how to find the element again (resource id or accessibility
  // id), and its class, so a tap on an old id never hits whatever moved there.
  locator?: { using: string; value: string };
  cls?: string;
  input?: boolean; // a text field's label is its text, which typing changes
  // Position among listed elements of the same class (and label, unless a
  // text field), and how many there were: the soft keyboard pans the window,
  // so an id-less field is found again by order, not by coordinates.
  ordinal?: number;
  peers?: number;
  // Native apps: what makes this the same element in the next listing, so it
  // keeps its id. Unset when nothing does (see nativeIdentity).
  identity?: string;
}

// Element names (tag or class) that take text, across browsers, XCUITest and UiAutomator2.
export const INPUT_TAG =
  /^(input|textarea|XCUIElementType(TextField|SecureTextField|SearchField|TextView)|android\.widget\.(EditText|AutoCompleteTextView|MultiAutoCompleteTextView))$/i;

export const LOCATOR_STRATEGIES = [
  "css selector",
  "xpath",
  "id",
  "accessibility id",
  "link text",
  "partial link text",
  "-android uiautomator",
  "-ios predicate string",
  "-ios class chain",
  "class name",
  "name",
  "tag name",
] as const;

const CSS_ESCAPE = (c: string) => c.replace(/[^\w-]/g, (ch) => `\\${ch}`);

// W3C WebDriver only knows css selector, link text, partial link text, tag
// name and xpath; Selenium clients rewrite id/name/class name to CSS before
// sending. Browser sessions get the same rewrite; Appium takes them as they are.
export function wireLocator(kind: SessionKind, using: string, value: string) {
  if (kind === "native") return { using, value };
  const q = (v: string) => `"${v.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  switch (using) {
    case "id":
      return { using: "css selector", value: `[id=${q(value)}]` };
    case "name":
      return { using: "css selector", value: `[name=${q(value)}]` };
    case "class name":
      return {
        using: "css selector",
        value: `.${value
          .trim()
          .split(/\s+/)
          .map((c) => CSS_ESCAPE(c))
          .join(".")}`,
      };
    default:
      return { using, value };
  }
}

// Visible, interactive parts of a web page, tagged so a tap can find them again.
export const PAGE_ELEMENTS_SCRIPT = `
const max = arguments[0];
const sel = 'a[href],button,input,select,textarea,summary,[role=button],[role=link],[role=tab],[role=menuitem],[role=checkbox],[onclick],h1,h2,h3,label';
const out = [];
let n = 0;
for (const el of document.querySelectorAll(sel)) {
  const r = el.getBoundingClientRect();
  if (r.width < 2 || r.height < 2 || r.bottom < 0 || r.right < 0 || r.top > innerHeight || r.left > innerWidth) continue;
  const st = getComputedStyle(el);
  if (st.visibility === 'hidden' || st.display === 'none' || st.opacity === '0') continue;
  n += 1;
  el.setAttribute('data-tbmcp', String(n));
  const label = (el.getAttribute('aria-label') || el.innerText || el.value || el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('name') || '').trim().replace(/\\s+/g, ' ').slice(0, 80);
  const t = (el.getAttribute('type') || '').toLowerCase();
  const isField = /^(input|textarea|select)$/i.test(el.tagName);
  const flags = [];
  if (el.disabled || el.getAttribute('aria-disabled') === 'true') flags.push('disabled');
  if (el.checked || el.getAttribute('aria-checked') === 'true') flags.push('checked');
  if (el.getAttribute('aria-expanded') === 'true') flags.push('expanded');
  let value = null;
  if (isField && t !== 'checkbox' && t !== 'radio' && t !== 'submit' && t !== 'button') value = t === 'password' ? (el.value ? '(hidden)' : '') : String(el.value || '').slice(0, 60);
  out.push({ n, el, tag: el.tagName.toLowerCase(), type: t || el.getAttribute('role') || '', label: t === 'password' ? (el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('name') || 'password') : label, x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), st: flags, value });
  if (out.length >= max) break;
}
return { elements: out, title: document.title, url: location.href, vw: innerWidth, vh: innerHeight };
`;

function parseAttrs(s: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  for (const m of s.matchAll(/([\w:-]+)="([^"]*)"/g)) attrs[m[1]] = decodeXml(m[2]);
  return attrs;
}
function decodeXml(s: string) {
  return s
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#10;/g, " ")
    .replace(/&amp;/g, "&");
}

// Appium page source -> the elements a person would look at or tap.
export function nativeElements(xml: string, platform: "android" | "ios") {
  const out: {
    cls: string;
    label: string;
    x: number;
    y: number;
    w: number;
    h: number;
    tappable: boolean;
    input: boolean;
    secure: boolean;
    value?: string; // a text field's content (never for password fields)
    locator?: { using: string; value: string };
    depth: number; // how many listed elements it is inside
    path: string; // classes of everything it is inside
    state: string[];
  }[] = [];
  // Open tags around the current one, and whether each was listed.
  const open: { tag: string; listed: boolean }[] = [];
  for (const m of xml.matchAll(/<(\/?)([\w.$-]+)((?:\s+[\w:.-]+="[^"]*")*)\s*(\/?)>/g)) {
    const cls = m[2];
    if (m[1]) {
      const at = open.map((o) => o.tag).lastIndexOf(cls);
      if (at >= 0) open.length = at;
      continue;
    }
    const depth = open.filter((o) => o.listed).length;
    const path = open.map((o) => o.tag).join("/");
    const self = { tag: cls, listed: false };
    if (!m[4]) open.push(self);
    const a = parseAttrs(m[3]);
    let x: number, y: number, w: number, h: number;
    let label: string;
    let tappable: boolean;
    if (platform === "android") {
      const b = /\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]/.exec(a.bounds ?? "");
      if (!b) continue;
      x = +b[1];
      y = +b[2];
      w = +b[3] - x;
      h = +b[4] - y;
      label = (a.text || a["content-desc"] || "").trim();
      tappable = a.clickable === "true" || a["long-clickable"] === "true";
      if (a.displayed === "false") continue;
      if (!label && !tappable) continue;
      if (!label && a["resource-id"]) label = `#${a["resource-id"].split("/").pop()}`;
    } else {
      if (a.visible !== "true") continue;
      x = Number(a.x);
      y = Number(a.y);
      w = Number(a.width);
      h = Number(a.height);
      label = (a.label || a.name || a.value || "").trim();
      const t = (a.type || cls).replace("XCUIElementType", "");
      tappable =
        /^(Button|Cell|Link|TextField|SecureTextField|Switch|SearchField|TextView|Tab|Key|Slider|Image|Icon)$/.test(
          t
        );
      if (!label && !tappable) continue;
      // Containers repeat their children's labels; the children are listed.
      if (/^(Window|Application|Other)$/.test(t)) continue;
    }
    if (!(w > 1 && h > 1)) continue;
    const input = INPUT_TAG.test(cls) || INPUT_TAG.test(a.type ?? "");
    const secure =
      platform === "android" ? a.password === "true" : /SecureTextField$/.test(a.type || cls);
    let locator: { using: string; value: string } | undefined;
    if (platform === "android") {
      // UiAutomator2's "id" adds the app package to a bare id, so a bare
      // resource-id (React Native testID) is only found with an exact
      // UiSelector. The accessibility id is the simplest when there is one.
      const rid = a["resource-id"];
      if (a["content-desc"]) locator = { using: "accessibility id", value: a["content-desc"] };
      else if (rid && rid.includes(":id/")) locator = { using: "id", value: rid };
      else if (rid)
        locator = {
          using: "-android uiautomator",
          value: `new UiSelector().resourceId(${JSON.stringify(rid)})`,
        };
    } else if (a.name) {
      locator = { using: "accessibility id", value: a.name };
    }
    // Android puts a field's content in text (so it is the label); XCUITest
    // labels a field by its accessibility name and keeps the content in value.
    const value = !input || secure ? undefined : platform === "android" ? a.text : a.value;
    out.push({
      cls: cls.replace(/^android\.widget\.|^XCUIElementType/, ""),
      value: value === undefined ? undefined : value.slice(0, 80),
      label: secure ? "(password field)" : label.slice(0, 80),
      x,
      y,
      w,
      h,
      tappable,
      input,
      secure,
      locator,
      depth,
      path,
      state: nativeState(a, platform),
    });
    self.listed = true;
  }
  return out;
}

function nativeState(a: Record<string, string>, platform: "android" | "ios"): string[] {
  const state: string[] = [];
  if (a.enabled === "false") state.push("disabled");
  if (a.selected === "true") state.push("selected");
  if (platform === "android") {
    if (a.checkable === "true") state.push(a.checked === "true" ? "checked" : "not checked");
    if (a.focused === "true") state.push("focused");
    if (a.scrollable === "true") state.push("scrollable");
  } else if (/(Switch|CheckBox|Toggle)$/.test(a.type ?? "")) {
    state.push(a.value === "1" ? "on" : "off");
  }
  return state;
}

export type NativeElement = ReturnType<typeof nativeElements>[number];

// The same element in two listings: same class, name and place in the tree. An
// element without a name of its own (an icon button, a text field whose label
// is what was typed) has no identity: its twin on another screen would pass for
// it, so it gets a new id each time.
export function nativeIdentity(el: NativeElement): string | undefined {
  const name = el.locator ? `${el.locator.using}=${el.locator.value}` : "";
  const label = el.input || el.secure || el.label.startsWith("#") ? "" : el.label;
  return name || label ? [el.path, el.cls, name, label].join("\u0000") : undefined;
}
