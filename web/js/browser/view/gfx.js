// Drawing surface for the genome view: the tracks draw through this small interface,
// so the same code paints the screen (CanvasG) and writes a vector picture (SvgG).

/** Colours and fonts, read from the app's CSS variables on `el`. */
export function readTheme(el) {
  const cs = getComputedStyle(el);
  const v = (name, fallback) => cs.getPropertyValue(name).trim() || fallback;
  const dark = document.documentElement.dataset.theme === "dark";
  const sans = v("--sans", "system-ui, sans-serif");
  const mono = v("--mono", "ui-monospace, monospace");
  return {
    dark, sans, mono,
    bg: v("--surface", dark ? "#15181b" : "#fff"),
    bg2: v("--surface-2", dark ? "#1b1f23" : "#f3f4f6"),
    line: v("--line", "#e2e5e9"),
    line2: v("--line-2", "#cdd2d8"),
    ink: v("--ink", "#11161b"),
    ink2: v("--ink-2", "#4a535d"),
    ink3: v("--ink-3", "#7b8591"),
    accent: v("--accent", "#d9541f"),
    font: `11px ${sans}`,
    fontSmall: `10px ${sans}`,
    fontBold: `600 11px ${sans}`,
    fontMono: `600 11px ${mono}`,
    bases: dark
      ? { A: "#4fbf6f", C: "#5b9bf0", G: "#e8a63a", T: "#ef6a60", N: "#7b8591" }
      : { A: "#23924a", C: "#2a6fd1", G: "#c97f10", T: "#d0423a", N: "#8b949e" },
    feature: {
      CDS: dark ? "#5b8fd6" : "#3f74c2",
      tRNA: dark ? "#55b56a" : "#2f9a4c",
      rRNA: dark ? "#b587d6" : "#8e5bb8",
      ncRNA: dark ? "#d98a4a" : "#c46a1e",
      regulatory: dark ? "#d6688a" : "#c2456b",
      mobile: dark ? "#c9b048" : "#a48a12",
      other: dark ? "#8492a0" : "#7a8794",
    },
    read: dark
      ? { fwd: "#4a6584", rev: "#84584f", weak: "#3a4149", ins: "#c58df0", del: "#e9ecef" }
      : { fwd: "#a9c0dc", rev: "#e2b9b0", weak: "#dde1e6", ins: "#8a3fd1", del: "#11161b" },
    variant: {
      snp: dark ? "#5b9bf0" : "#2a6fd1", mnp: dark ? "#5b9bf0" : "#2a6fd1",
      ins: dark ? "#4fbf6f" : "#23924a", del: dark ? "#ef6a60" : "#d0423a",
      complex: dark ? "#b587d6" : "#8e5bb8",
    },
    coverage: dark ? "#55626f" : "#aab4bf",
  };
}

export class CanvasG {
  constructor(ctx) { this.c = ctx; }
  rect(x, y, w, h, fill, alpha) {
    const c = this.c;
    c.fillStyle = fill;
    if (alpha != null && alpha !== 1) { c.globalAlpha = alpha; c.fillRect(x, y, w, h); c.globalAlpha = 1; } else c.fillRect(x, y, w, h);
  }
  frame(x, y, w, h, stroke, lw = 1) {
    const c = this.c;
    c.strokeStyle = stroke; c.lineWidth = lw;
    c.strokeRect(x + 0.5, y + 0.5, w - 1, h - 1);
  }
  line(x1, y1, x2, y2, stroke, lw = 1) {
    const c = this.c;
    c.strokeStyle = stroke; c.lineWidth = lw;
    c.beginPath(); c.moveTo(x1, y1); c.lineTo(x2, y2); c.stroke();
  }
  /** pts: flat [x0, y0, x1, y1, …], closed. */
  poly(pts, fill, stroke, alpha) {
    const c = this.c;
    c.beginPath(); c.moveTo(pts[0], pts[1]);
    for (let i = 2; i < pts.length; i += 2) c.lineTo(pts[i], pts[i + 1]);
    c.closePath();
    if (alpha != null && alpha !== 1) c.globalAlpha = alpha;
    if (fill) { c.fillStyle = fill; c.fill(); }
    if (stroke) { c.strokeStyle = stroke; c.lineWidth = 1; c.stroke(); }
    if (alpha != null && alpha !== 1) c.globalAlpha = 1;
  }
  polyline(pts, stroke, lw = 1) {
    const c = this.c;
    c.strokeStyle = stroke; c.lineWidth = lw; c.lineJoin = "round";
    c.beginPath(); c.moveTo(pts[0], pts[1]);
    for (let i = 2; i < pts.length; i += 2) c.lineTo(pts[i], pts[i + 1]);
    c.stroke();
  }
  text(s, x, y, fill, font, align = "left", baseline = "middle") {
    const c = this.c;
    if (c.font !== font) c.font = font;
    c.fillStyle = fill; c.textAlign = align; c.textBaseline = baseline;
    c.fillText(s, x, y);
  }
  measure(s, font) {
    const c = this.c;
    if (c.font !== font) c.font = font;
    return c.measureText(s).width;
  }
  /** Draw inside a clipped box whose top-left corner becomes the origin. */
  clip(x, y, w, h, fn) {
    const c = this.c;
    c.save(); c.beginPath(); c.rect(x, y, w, h); c.clip(); c.translate(x, y);
    try { fn(); } finally { c.restore(); }
  }
}

const esc = (s) => String(s).replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[ch]));
const n2 = (x) => (Math.round(x * 100) / 100).toString();
let measureCtx = null;

export class SvgG {
  constructor() { this.out = []; }
  rect(x, y, w, h, fill, alpha) {
    if (w <= 0 || h <= 0) return;
    this.out.push(`<rect x="${n2(x)}" y="${n2(y)}" width="${n2(w)}" height="${n2(h)}" fill="${fill}"${alpha != null && alpha !== 1 ? ` fill-opacity="${n2(alpha)}"` : ""}/>`);
  }
  frame(x, y, w, h, stroke, lw = 1) {
    this.out.push(`<rect x="${n2(x + 0.5)}" y="${n2(y + 0.5)}" width="${n2(w - 1)}" height="${n2(h - 1)}" fill="none" stroke="${stroke}" stroke-width="${lw}"/>`);
  }
  line(x1, y1, x2, y2, stroke, lw = 1) {
    this.out.push(`<line x1="${n2(x1)}" y1="${n2(y1)}" x2="${n2(x2)}" y2="${n2(y2)}" stroke="${stroke}" stroke-width="${lw}"/>`);
  }
  poly(pts, fill, stroke, alpha) {
    const p = [];
    for (let i = 0; i < pts.length; i += 2) p.push(n2(pts[i]) + "," + n2(pts[i + 1]));
    this.out.push(`<polygon points="${p.join(" ")}" fill="${fill || "none"}"${stroke ? ` stroke="${stroke}"` : ""}${alpha != null && alpha !== 1 ? ` opacity="${n2(alpha)}"` : ""}/>`);
  }
  polyline(pts, stroke, lw = 1) {
    const p = [];
    for (let i = 0; i < pts.length; i += 2) p.push(n2(pts[i]) + "," + n2(pts[i + 1]));
    this.out.push(`<polyline points="${p.join(" ")}" fill="none" stroke="${stroke}" stroke-width="${lw}" stroke-linejoin="round"/>`);
  }
  text(s, x, y, fill, font, align = "left", baseline = "middle") {
    const m = /^(?:(\d+)\s+)?(\d+(?:\.\d+)?)px\s+(.*)$/.exec(font) || [null, null, "11", "sans-serif"];
    const anchor = align === "center" ? "middle" : align === "right" ? "end" : "start";
    const dy = baseline === "middle" ? "0.35em" : baseline === "top" ? "0.8em" : baseline === "bottom" ? "-0.2em" : "0";
    this.out.push(`<text x="${n2(x)}" y="${n2(y)}" dy="${dy}" fill="${fill}" font-family="${esc(m[3])}" font-size="${m[2]}"${m[1] ? ` font-weight="${m[1]}"` : ""} text-anchor="${anchor}">${esc(s)}</text>`);
  }
  measure(s, font) {
    measureCtx ||= document.createElement("canvas").getContext("2d");
    measureCtx.font = font;
    return measureCtx.measureText(s).width;
  }
  clip(x, y, w, h, fn) {
    this.out.push(`<svg x="${n2(x)}" y="${n2(y)}" width="${n2(w)}" height="${n2(h)}" overflow="hidden">`);
    try { fn(); } finally { this.out.push("</svg>"); }
  }
  document(width, height, background) {
    return `<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">` +
      `<rect width="${width}" height="${height}" fill="${background}"/>${this.out.join("")}</svg>\n`;
  }
}
