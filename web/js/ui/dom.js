// Small DOM helpers shared by the frame and the views.
import { formatBp } from "../lib/assembly.js";
import { blobOf } from "../lib/bytes.js";

export const $ = (sel, root = document) => root.querySelector(sel);

/** Element builder: h("button.primary", { onclick }, "Run"). */
export function h(spec, attrs, ...kids) {
  const [tag, ...cls] = spec.split(".");
  const el = document.createElement(tag || "div");
  if (cls.length) el.className = cls.join(" ");
  if (attrs && (typeof attrs !== "object" || attrs instanceof Node || Array.isArray(attrs))) { kids.unshift(attrs); attrs = null; }
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "html") el.innerHTML = v;
    else if (k in el && k !== "list") el[k] = v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  el.append(...kids.flat(3).filter((x) => x != null && x !== false));
  return el;
}

/** Replace an element's children (nulls and nested lists allowed). */
export function fill(el, ...kids) { el.replaceChildren(...kids.flat(3).filter((x) => x != null && x !== false)); return el; }

// (a build for an organisation gives its own mark as an image: core/brand.js)
const OWN_MARK = globalThis.BENCHTOP_CONFIG?.brand?.mark;
export const MARK = OWN_MARK ? `<img src="${OWN_MARK}" alt="">` : '<svg viewBox="0 0 24 24" fill="none" stroke-linecap="round" aria-hidden="true"><path class="ring" d="M20.42 13.18A8.5 8.5 0 1 1 13.04 3.56" stroke-width="2.3"/><path class="arc" d="M14.91 4.01A8.5 8.5 0 0 1 20.47 11.26" stroke-width="2.3"/><circle class="pupil" cx="12" cy="12" r="3.1"/></svg>';

const ICON = {
  flow: '<rect x="2.5" y="7.5" width="4.5" height="5" rx="1"/><rect x="13" y="3" width="4.5" height="5" rx="1"/><rect x="13" y="12" width="4.5" height="5" rx="1"/><path d="M7 10h3M10 5.5v9M10 5.5h3M10 14.5h3"/>',
  info: '<circle cx="10" cy="10" r="7"/><path d="M10 9v4.5M10 6.4v.2"/>',
  start: '<path d="M3.5 9.5L10 4l6.5 5.5M5.5 8v8h9V8M8.5 16v-4h3v4"/>',
  samples: '<path d="M3 5.5h14M3 10h14M3 14.5h14"/>',
  compare: '<path d="M4 4v12M4 7h5v-2.5h7M4 13h5v2.5h7M9 13v-2h5"/>',
  browser: '<path d="M3 5h14M3 10h6M12 10h5M3 15h9M15 15h2"/>',
  data: '<ellipse cx="10" cy="5" rx="6" ry="2.3"/><path d="M4 5v10c0 1.3 2.7 2.3 6 2.3s6-1 6-2.3V5M4 10c0 1.3 2.7 2.3 6 2.3s6-1 6-2.3"/>',
  plus: '<path d="M10 4v12M4 10h12"/>',
  play: '<path d="M6.5 4.5v11l9-5.5z" fill="currentColor" stroke="none"/>',
  stop: '<rect x="5.5" y="5.5" width="9" height="9" rx="1.5" fill="currentColor" stroke="none"/>',
  sun: '<circle cx="10" cy="10" r="3.2"/><path d="M10 2.5v2M10 15.5v2M2.5 10h2M15.5 10h2M4.7 4.7l1.4 1.4M13.9 13.9l1.4 1.4M4.7 15.3l1.4-1.4M13.9 6.1l1.4-1.4"/>',
  moon: '<path d="M16 11.5A6.5 6.5 0 0 1 8.5 4a6.5 6.5 0 1 0 7.5 7.5z"/>',
  arrow: '<path d="M4 10h12M11 5l5 5-5 5"/>',
  x: '<path d="M5.5 5.5l9 9M14.5 5.5l-9 9"/>',
  chev: '<path d="M7.5 5l5 5-5 5"/>',
  down: '<path d="M5 7.5l5 5 5-5"/>',
  up: '<path d="M5 12.5l5-5 5 5"/>',
  search: '<circle cx="9" cy="9" r="5"/><path d="M13 13l4 4"/>',
  gear: '<circle cx="10" cy="10" r="2.6"/><path d="M10 2.8v2.1M10 15.1v2.1M2.8 10h2.1M15.1 10h2.1M4.9 4.9l1.5 1.5M13.6 13.6l1.5 1.5M4.9 15.1l1.5-1.5M13.6 6.4l1.5-1.5"/>',
  help: '<circle cx="10" cy="10" r="7"/><path d="M7.9 8a2.2 2.2 0 1 1 3.2 2c-.7.4-1.1.9-1.1 1.7M10 14.2v.2"/>',
  tool: '<path d="M4 6h8M15 6h1M4 10h2M9 10h7M4 14h6M13 14h3"/><circle cx="13.5" cy="6" r="1.5"/><circle cx="7.5" cy="10" r="1.5"/><circle cx="11.5" cy="14" r="1.5"/>',
  folder: '<path d="M3 6.5a1.5 1.5 0 0 1 1.5-1.5h3l1.5 2h6.5A1.5 1.5 0 0 1 17 8.5v5.5a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 3 14z"/>',
  sample: '<path d="M8 3h4M8.5 3v5L5 14.5A1.7 1.7 0 0 0 6.5 17h7a1.7 1.7 0 0 0 1.5-2.5L11.5 8V3M7 12h6"/>',
  panel: '<rect x="3" y="4" width="14" height="12" rx="1.5"/><path d="M3 12h14"/>',
  side: '<rect x="3" y="4" width="14" height="12" rx="1.5"/><path d="M8 4v12"/>',
  report: '<path d="M5.5 2.5h6l3.5 3.5v11.5h-9.5zM11.5 2.5v3.5h3.5M8 10h4.5M8 13h4.5"/>',
  menu: '<path d="M3.5 6h13M3.5 10h13M3.5 14h13"/>',
  download: '<path d="M10 3.5v9M6 9l4 4 4-4M4 16.5h12"/>',
  more: '<circle cx="5" cy="10" r="1.2" fill="currentColor"/><circle cx="10" cy="10" r="1.2" fill="currentColor"/><circle cx="15" cy="10" r="1.2" fill="currentColor"/>',
  trash: '<path d="M4.5 6h11M8 6V4.5h4V6M6 6l.7 10h6.6L14 6"/>',
  tree: '<path d="M4 4v12M4 6.5h6M4 13.5h6M10 4.5v4M10 11.5v4M10 6.5h6M10 13.5h6"/>',
  library: '<path d="M4 3.5h3.5v13H4zM9 3.5h3.5v13H9zM14.2 4.2l2.3.6-3 12.1-2.2-.6z"/>',
  plasmid: '<circle cx="10" cy="10" r="6.2"/><path d="M10 3.8v2.4M14.4 5.6l-1.7 1.7"/>',
  dna: '<path d="M6.5 3c0 4 7 6 7 10s-7 2-7 4M13.5 3c0 4-7 6-7 10s7 2 7 4"/><path d="M7.3 6.5h5.4M6.6 10h6.8M7.3 13.5h5.4"/>',
  protein: '<path d="M4.5 13.5c1.8-3.4 4-1.2 5.5-3.5s.6-4.6 2.4-6.1M5.5 16.3c1.8-3.4 4-1.2 5.5-3.5s.6-4.6 2.4-6.1"/><circle cx="15.2" cy="4.4" r="1.4"/><circle cx="4.8" cy="15.6" r="1.4"/>',
  align: '<path d="M3 5h11M3 8.5h8M3 12h13M3 15.5h6"/>',
  trace: '<path d="M2.5 14.5c1.2 0 1.6-7 2.8-7s1.6 7 2.8 7 1.6-9 2.8-9 1.6 9 2.8 9 1.6-5 2.8-5"/>',
  clone: '<circle cx="7" cy="10" r="4.2"/><path d="M12 5.8A4.2 4.2 0 0 1 12 14.2"/><path d="M11.2 10h6M15 7.8l2.2 2.2-2.2 2.2"/>',
};
export const icon = (name) => h("span.icon", { html: `<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON[name] || ""}</svg>` });

export const bp = (n) => formatBp(n).join(" ");
export const clock = (s) => (s >= 3600 ? `${Math.floor(s / 3600)}:${String(Math.floor(s / 60) % 60).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`
  : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`);
export const plural = (n, one, many = one + "s") => `${n} ${n === 1 ? one : many}`;
export const STATUS = { ready: "Ready to run", waiting: "Waiting", queued: "Queued", running: "Running", done: "Done",
  failed: "Failed", stale: "Out of date", skipped: "Skipped" };
export const isMac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
/** "mod+K" -> "⌘K" on a Mac, "Ctrl+K" elsewhere. */
export const keyLabel = (k) => k.split("+").map((p) => ({ mod: isMac ? "⌘" : "Ctrl", alt: isMac ? "⌥" : "Alt", shift: isMac ? "⇧" : "Shift", enter: "↵" }[p] || p.toUpperCase()))
  .join(isMac ? "" : "+");

export function download(name, data) {
  const a = h("a", { href: URL.createObjectURL(data instanceof Blob ? data : typeof data === "string" ? new Blob([data]) : blobOf(data)), download: name });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}

/** A message at the bottom of the window; `action` adds a button ({ label, run }). */
export function toast(msg, action = null, ms = action ? 8000 : 4200) {
  const t = h("div.toast", { role: "status" }, h("span", msg),
    action ? h("button", { type: "button", onclick: () => { action.run(); t.remove(); } }, action.label) : null);
  $("#toasts").append(t);
  setTimeout(() => t.classList.add("out"), ms);
  setTimeout(() => t.remove(), ms + 500);
  return t;
}

export const pref = {
  get(key, fallback = null) { try { const v = localStorage.getItem("bioscry." + key); return v == null ? fallback : JSON.parse(v); } catch { return fallback; } },
  set(key, value) { try { localStorage.setItem("bioscry." + key, JSON.stringify(value)); } catch { /* private mode */ } },
};

/** Drag a splitter: onMove(dx, dy) from the press point; onEnd() when released. */
export function dragHandle(el, onStart, onMove, onEnd) {
  el.addEventListener("pointerdown", (e) => {
    if (e.button) return;
    e.preventDefault();
    el.setPointerCapture(e.pointerId);
    const x0 = e.clientX, y0 = e.clientY;
    const start = onStart();
    el.classList.add("dragging");
    document.body.classList.add("resizing");
    const move = (ev) => onMove(start, ev.clientX - x0, ev.clientY - y0);
    const up = () => {
      el.removeEventListener("pointermove", move);
      el.classList.remove("dragging");
      document.body.classList.remove("resizing");
      onEnd?.();
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up, { once: true });
    el.addEventListener("pointercancel", up, { once: true });
  });
}
