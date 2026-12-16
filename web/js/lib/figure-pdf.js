// A small PDF writer for the figures this app draws.
//
// It reads the SVG the figure module just made and writes the same shapes into a
// one-page PDF. The drawing stays vector and the words stay words: text is written with
// the fonts every PDF reader already has, so it can still be picked, searched and
// edited in Illustrator or Inkscape.
//
// It covers what the app's own drawings use: groups and transforms, rectangles, lines,
// circles, ellipses, polygons, polylines, paths and text. Anything else (an image, a
// gradient, a clip) is left out rather than drawn wrong.

import { resolveColor, hexRgb, r } from "./figure-core.js";

// --- a very small XML reader ------------------------------------------------------------------

/** The SVG as a tree of { name, attrs, kids, text }. */
export function parseXml(text) {
  const root = { name: "#root", attrs: {}, kids: [] };
  const stack = [root];
  const re = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>|<\/([\w:-]+)\s*>|<([\w:-]+)((?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/g;
  let m;
  while ((m = re.exec(text))) {
    const [all, closeName, openName, attrText, selfClose, chars] = m;
    const top = stack[stack.length - 1];
    if (closeName) { if (stack.length > 1) stack.pop(); }
    else if (openName) {
      const node = { name: openName, attrs: readAttrs(attrText || ""), kids: [], text: "" };
      top.kids.push(node);
      if (!selfClose) stack.push(node);
    } else if (chars != null) { top.text = (top.text || "") + chars; }
    else if (all.startsWith("<![CDATA[")) { top.text = (top.text || "") + all.slice(9, -3); }
  }
  return root;
}
function readAttrs(s) {
  const out = {};
  const re = /([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m;
  while ((m = re.exec(s))) out[m[1]] = m[2] != null ? m[2] : m[3];
  return out;
}
const unescapeXml = (s) => String(s).replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&apos;/g, "'").replace(/&amp;/g, "&");

// --- matrices ----------------------------------------------------------------------------------
// [a b c d e f]: x' = a·x + c·y + e, y' = b·x + d·y + f

export const IDENTITY = [1, 0, 0, 1, 0, 0];
export function mul(A, B) {   // apply B first, then A
  return [A[0] * B[0] + A[2] * B[1], A[1] * B[0] + A[3] * B[1],
    A[0] * B[2] + A[2] * B[3], A[1] * B[2] + A[3] * B[3],
    A[0] * B[4] + A[2] * B[5] + A[4], A[1] * B[4] + A[3] * B[5] + A[5]];
}
export const apply = (M, x, y) => [M[0] * x + M[2] * y + M[4], M[1] * x + M[3] * y + M[5]];

/** An SVG transform attribute as one matrix. */
export function parseTransform(str) {
  let M = IDENTITY;
  const re = /(matrix|translate|scale|rotate|skewX|skewY)\s*\(([^)]*)\)/g;
  let m;
  while ((m = re.exec(str || ""))) {
    const n = m[2].split(/[\s,]+/).filter(Boolean).map(Number);
    const rad = (d) => (d * Math.PI) / 180;
    let T = IDENTITY;
    if (m[1] === "matrix") T = n.slice(0, 6);
    else if (m[1] === "translate") T = [1, 0, 0, 1, n[0] || 0, n[1] || 0];
    else if (m[1] === "scale") T = [n[0] ?? 1, 0, 0, n[1] ?? n[0] ?? 1, 0, 0];
    else if (m[1] === "rotate") {
      const c = Math.cos(rad(n[0] || 0)), s = Math.sin(rad(n[0] || 0));
      T = [c, s, -s, c, 0, 0];
      if (n.length >= 3) T = mul([1, 0, 0, 1, n[1], n[2]], mul(T, [1, 0, 0, 1, -n[1], -n[2]]));
    } else if (m[1] === "skewX") T = [1, 0, Math.tan(rad(n[0] || 0)), 1, 0, 0];
    else if (m[1] === "skewY") T = [1, Math.tan(rad(n[0] || 0)), 0, 1, 0, 0];
    M = mul(M, T);
  }
  return M;
}

// --- Helvetica widths, so centred and right-aligned text lands in the right place ---------------

const W_HELV = [278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278,
  556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556, 1015,
  667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611,
  278, 278, 278, 469, 556, 333,
  556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500,
  334, 260, 334, 584];
/** How wide a string is, in thousandths of the font size. */
export function stringWidth1000(s, bold = false) {
  let w = 0;
  for (const ch of String(s)) {
    const c = ch.codePointAt(0);
    const base = c >= 32 && c <= 126 ? W_HELV[c - 32] : 556;
    w += bold ? base * 1.06 : base;
  }
  return w;
}

// WinAnsi is what the built-in fonts speak; swap the few characters the app uses for ones it has.
const SWAP = { "−": "-", "–": "-", "—": "-", "…": "...", "·": "·", "×": "x", "≥": ">=", "≤": "<=", "≈": "~",
  "‘": "'", "’": "'", "“": '"', "”": '"', " ": " ", "✓": "x", "→": "->", "°": "°", "±": "±", "µ": "µ" };
export function toWinAnsi(s) {
  let out = "";
  for (const ch of String(s)) {
    const sw = SWAP[ch];
    const t = sw != null ? sw : ch;
    for (const c of t) out += c.codePointAt(0) <= 255 ? c : "?";
  }
  return out;
}
const pdfString = (s) => toWinAnsi(s).replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");

// --- paths ---------------------------------------------------------------------------------------

/** An SVG path's `d` as a list of { op, pts } with everything absolute and arcs turned into curves. */
export function parsePath(d) {
  const out = [];
  const re = /([MmLlHhVvCcSsQqTtAaZz])|(-?(?:\d*\.\d+|\d+)(?:[eE][-+]?\d+)?)/g;
  const toks = [];
  let m;
  while ((m = re.exec(d || ""))) toks.push(m[1] || Number(m[2]));
  let i = 0, cmd = "M", x = 0, y = 0, sx = 0, sy = 0, px = 0, py = 0, qx = 0, qy = 0, prev = "";
  const num = () => Number(toks[i++]);
  while (i < toks.length) {
    if (typeof toks[i] === "string") cmd = toks[i++];
    if (i >= toks.length && !/[Zz]/.test(cmd)) break;
    const rel = cmd === cmd.toLowerCase(), C = cmd.toUpperCase();
    if (C === "M") {
      const nx = num() + (rel ? x : 0), ny = num() + (rel ? y : 0);
      x = nx; y = ny; sx = x; sy = y;
      out.push({ op: "m", pts: [x, y] });
      cmd = rel ? "l" : "L";
    } else if (C === "L") {
      x = num() + (rel ? x : 0); y = num() + (rel ? y : 0);
      out.push({ op: "l", pts: [x, y] });
    } else if (C === "H") { x = num() + (rel ? x : 0); out.push({ op: "l", pts: [x, y] }); }
    else if (C === "V") { y = num() + (rel ? y : 0); out.push({ op: "l", pts: [x, y] }); }
    else if (C === "C" || C === "S") {
      let c1x, c1y;
      if (C === "C") { c1x = num() + (rel ? x : 0); c1y = num() + (rel ? y : 0); }
      else { const smooth = /[CS]/.test(prev); c1x = smooth ? 2 * x - px : x; c1y = smooth ? 2 * y - py : y; }
      const c2x = num() + (rel ? x : 0), c2y = num() + (rel ? y : 0);
      const nx = num() + (rel ? x : 0), ny = num() + (rel ? y : 0);
      out.push({ op: "c", pts: [c1x, c1y, c2x, c2y, nx, ny] });
      px = c2x; py = c2y; x = nx; y = ny;
    } else if (C === "Q" || C === "T") {
      let cx, cy;
      if (C === "Q") { cx = num() + (rel ? x : 0); cy = num() + (rel ? y : 0); }
      else { const smooth = /[QT]/.test(prev); cx = smooth ? 2 * x - qx : x; cy = smooth ? 2 * y - qy : y; }
      const nx = num() + (rel ? x : 0), ny = num() + (rel ? y : 0);
      out.push({ op: "c", pts: [x + (2 / 3) * (cx - x), y + (2 / 3) * (cy - y), nx + (2 / 3) * (cx - nx), ny + (2 / 3) * (cy - ny), nx, ny] });
      qx = cx; qy = cy; x = nx; y = ny;
    } else if (C === "A") {
      const rx = num(), ry = num(), rot = num(), large = num(), sweep = num();
      const nx = num() + (rel ? x : 0), ny = num() + (rel ? y : 0);
      for (const seg of arcToCubic(x, y, rx, ry, rot, large, sweep, nx, ny)) out.push({ op: "c", pts: seg });
      x = nx; y = ny;
    } else if (C === "Z") { out.push({ op: "h", pts: [] }); x = sx; y = sy; }
    else { i++; continue; }
    prev = C;
  }
  return out;
}

/** An elliptical arc as up to four cubic curves. */
export function arcToCubic(x1, y1, rx, ry, rotDeg, large, sweep, x2, y2) {
  rx = Math.abs(rx); ry = Math.abs(ry);
  if (!rx || !ry || (x1 === x2 && y1 === y2)) return [[x1, y1, x2, y2, x2, y2]];
  const phi = (rotDeg * Math.PI) / 180, cos = Math.cos(phi), sin = Math.sin(phi);
  const dx = (x1 - x2) / 2, dy = (y1 - y2) / 2;
  const x1p = cos * dx + sin * dy, y1p = -sin * dx + cos * dy;
  const lam = (x1p * x1p) / (rx * rx) + (y1p * y1p) / (ry * ry);
  if (lam > 1) { const s = Math.sqrt(lam); rx *= s; ry *= s; }
  const sign = large !== sweep ? 1 : -1;
  const num = rx * rx * ry * ry - rx * rx * y1p * y1p - ry * ry * x1p * x1p;
  const den = rx * rx * y1p * y1p + ry * ry * x1p * x1p;
  const co = sign * Math.sqrt(Math.max(0, num / (den || 1)));
  const cxp = (co * rx * y1p) / ry, cyp = (-co * ry * x1p) / rx;
  const cx = cos * cxp - sin * cyp + (x1 + x2) / 2, cy = sin * cxp + cos * cyp + (y1 + y2) / 2;
  const ang = (ux, uy, vx, vy) => {
    const d = (ux * vx + uy * vy) / (Math.hypot(ux, uy) * Math.hypot(vx, vy));
    const a = Math.acos(Math.max(-1, Math.min(1, d)));
    return ux * vy - uy * vx < 0 ? -a : a;
  };
  let theta = ang(1, 0, (x1p - cxp) / rx, (y1p - cyp) / ry);
  let delta = ang((x1p - cxp) / rx, (y1p - cyp) / ry, (-x1p - cxp) / rx, (-y1p - cyp) / ry);
  if (!sweep && delta > 0) delta -= 2 * Math.PI;
  if (sweep && delta < 0) delta += 2 * Math.PI;
  const n = Math.max(1, Math.ceil(Math.abs(delta) / (Math.PI / 2)));
  const step = delta / n;
  const k = (4 / 3) * Math.tan(step / 4);
  const out = [];
  const at = (t) => {
    const ct = Math.cos(t), st = Math.sin(t);
    return [cx + cos * rx * ct - sin * ry * st, cy + sin * rx * ct + cos * ry * st];
  };
  const d1 = (t) => {
    const ct = Math.cos(t), st = Math.sin(t);
    return [-cos * rx * st - sin * ry * ct, -sin * rx * st + cos * ry * ct];
  };
  for (let i = 0; i < n; i++) {
    const t0 = theta + i * step, t1 = t0 + step;
    const [p0x, p0y] = at(t0), [p1x, p1y] = at(t1);
    const [m0x, m0y] = d1(t0), [m1x, m1y] = d1(t1);
    out.push([p0x + k * m0x, p0y + k * m0y, p1x - k * m1x, p1y - k * m1y, p1x, p1y]);
  }
  return out;
}

// --- the writer ----------------------------------------------------------------------------------

const INHERIT = ["fill", "stroke", "stroke-width", "stroke-opacity", "fill-opacity", "opacity",
  "font-size", "font-family", "font-weight", "text-anchor", "stroke-linecap", "stroke-linejoin", "stroke-dasharray",
  "dominant-baseline"];

function styleOf(node, parent) {
  const st = { ...parent };
  const inline = {};
  for (const bit of String(node.attrs.style || "").split(";")) {
    const i = bit.indexOf(":");
    if (i > 0) inline[bit.slice(0, i).trim()] = bit.slice(i + 1).trim();
  }
  for (const k of INHERIT) {
    const v = inline[k] != null ? inline[k] : node.attrs[k];
    if (v != null && v !== "") st[k] = v;
  }
  return st;
}

const n = (v, d = 0) => { const x = parseFloat(v); return Number.isFinite(x) ? x : d; };

/**
 * One SVG document (as a string) as PDF bytes. `widthMm`/`heightMm` set the paper size;
 * the SVG's viewBox gives the drawing's own coordinates.
 */
export function svgToPdf(svgText, { widthMm, heightMm, title = "Figure" } = {}) {
  const root = parseXml(svgText);
  const svg = find(root, "svg");
  if (!svg) throw new Error("That is not an SVG drawing.");
  const vb = String(svg.attrs.viewBox || "").trim().split(/[\s,]+/).map(Number);
  const vw = vb.length === 4 && vb[2] ? vb[2] : n(svg.attrs.width, 600);
  const vh = vb.length === 4 && vb[3] ? vb[3] : n(svg.attrs.height, 400);
  const pw = ((widthMm || (vw * 25.4) / 96) / 25.4) * 72;
  const ph = ((heightMm || (vh * 25.4) / 96) / 25.4) * 72;
  const sx = pw / (vw || 1), sy = ph / (vh || 1);

  const out = [];
  const alphas = new Map();
  CLIPS = new Map();
  collectClips(svg);
  // page space has y going up, so flip once here and the rest can use the drawing's own numbers
  out.push(`${r(sx, 5)} 0 0 ${r(-sy, 5)} ${r(vb.length === 4 ? -vb[0] * sx : 0, 4)} ${r(ph + (vb.length === 4 ? vb[1] * sy : 0), 4)} cm`);
  out.push("1 J 1 j");
  walk(svg, IDENTITY, { fill: "#000000", stroke: "none", "stroke-width": "1", "font-size": "10", "font-family": "sans-serif" }, out, alphas);

  const content = out.join("\n");
  return buildPdf(content, pw, ph, alphas, title);
}

function find(node, name) {
  if (node.name === name) return node;
  for (const k of node.kids) { const r2 = find(k, name); if (r2) return r2; }
  return null;
}

// clipPath elements by id, for the document being written
let CLIPS = new Map();
function collectClips(node) {
  for (const k of node.kids) {
    if (k.name.toLowerCase() === "clippath" && k.attrs.id) CLIPS.set(k.attrs.id, k);
    collectClips(k);
  }
}

/** Start a clip for `kid` if it has one; returns true when a "Q" must close it. */
function beginClip(kid, name, M, out) {
  const a = kid.attrs;
  // a nested <svg> is a box: its corner is the new origin and nothing shows outside it
  if (name === "svg") {
    const w = n(a.width), h = n(a.height);
    if (!(w > 0) || !(h > 0) || a.overflow === "visible") return false;
    out.push("q");
    emitPath(shapeSegments("rect", { x: n(a.x), y: n(a.y), width: w, height: h }), M, out);
    out.push("W n");
    return true;
  }
  const ref = /url\(\s*#([^)\s]+)\s*\)/.exec(String(a["clip-path"] || ""));
  const clip = ref && CLIPS.get(ref[1]);
  if (!clip) return false;
  const segs = [];
  for (const c of clip.kids) {
    const cm = c.attrs.transform ? parseTransform(c.attrs.transform) : null;
    const got = shapeSegments(c.name.toLowerCase(), c.attrs);
    if (got) segs.push({ got, cm });
  }
  if (!segs.length) return false;
  out.push("q");
  for (const { got, cm } of segs) emitPath(got, cm ? mul(M, cm) : M, out);
  out.push("W n");
  return true;
}

function walk(node, ctm, parentStyle, out, alphas) {
  for (const kid of node.kids) {
    const name = kid.name.toLowerCase();
    if (name === "defs" || name === "clippath" || name === "title" || name === "desc" || name === "style" || name === "metadata" || name === "mask") continue;
    const M = kid.attrs.transform ? mul(ctm, parseTransform(kid.attrs.transform)) : ctm;
    const clipped = beginClip(kid, name, M, out);
    try { drawKid(kid, name, M, parentStyle, out, alphas); } finally { if (clipped) out.push("Q"); }
  }
}

function drawKid(kid, name, M, parentStyle, out, alphas) {
  {
    const st = styleOf(kid, parentStyle);
    if (name === "svg") {
      const a = kid.attrs;
      let inner = mul(M, [1, 0, 0, 1, n(a.x), n(a.y)]);
      const vb = String(a.viewBox || "").trim().split(/[\s,]+/).map(Number);
      if (vb.length === 4 && vb[2] > 0 && vb[3] > 0 && n(a.width) > 0 && n(a.height) > 0) {
        inner = mul(inner, [n(a.width) / vb[2], 0, 0, n(a.height) / vb[3], -vb[0] * (n(a.width) / vb[2]), -vb[1] * (n(a.height) / vb[3])]);
      }
      walk(kid, inner, st, out, alphas);
      return;
    }
    if (name === "g" || name === "a" || name === "switch") { walk(kid, M, st, out, alphas); return; }
    const paint = paintOf(st, M, alphas);
    if (name === "text" || name === "tspan") { drawText(kid, M, st, out, alphas); return; }
    const segs = shapeSegments(name, kid.attrs);
    if (!segs || !segs.length) return;
    if (!paint.fill && !paint.stroke) return;
    out.push("q");
    if (paint.gs) out.push(`/${paint.gs} gs`);
    if (paint.fill) out.push(`${paint.fill} rg`);
    if (paint.stroke) { out.push(`${paint.stroke} RG`); out.push(`${r(paint.lw, 4)} w`); }
    if (paint.dash) out.push(paint.dash);
    emitPath(segs, M, out);
    out.push(paint.fill && paint.stroke ? "B" : paint.fill ? "f" : "S");
    out.push("Q");
  }
}

function paintOf(st, M, alphas) {
  const fill = st.fill === undefined ? "#000000" : st.fill;
  const fillHex = resolveColor(fill);
  const strokeHex = resolveColor(st.stroke);
  const sc = Math.sqrt(Math.abs(M[0] * M[3] - M[1] * M[2])) || 1;
  const fa = Math.min(n(st["fill-opacity"], 1), n(st.opacity, 1));
  const sa = Math.min(n(st["stroke-opacity"], 1), n(st.opacity, 1));
  let gs = null;
  if (fa < 0.999 || sa < 0.999) {
    const key = `${r(fa, 3)}/${r(sa, 3)}`;
    if (!alphas.has(key)) alphas.set(key, { name: `GS${alphas.size + 1}`, ca: fa, CA: sa });
    gs = alphas.get(key).name;
  }
  let dash = null;
  const d = st["stroke-dasharray"];
  if (d && d !== "none") {
    const nums = d.split(/[\s,]+/).map(Number).filter((x) => Number.isFinite(x)).map((x) => r(x * sc, 3));
    if (nums.length) dash = `[${nums.join(" ")}] 0 d`;
  }
  return { fill: fillHex ? pdfRgb(fillHex) : null, stroke: strokeHex ? pdfRgb(strokeHex) : null,
    lw: Math.max(0.05, n(st["stroke-width"], 1) * sc), gs, dash };
}
const pdfRgb = (hex) => hexRgb(hex).map((c) => r(c / 255, 4)).join(" ");

function shapeSegments(name, a) {
  if (name === "rect") {
    const x = n(a.x), y = n(a.y), w = n(a.width), h = n(a.height);
    if (!(w > 0) || !(h > 0)) return null;
    const rx = Math.min(n(a.rx, n(a.ry, 0)), w / 2), ry = Math.min(n(a.ry, n(a.rx, 0)), h / 2);
    if (!rx && !ry) return [{ op: "m", pts: [x, y] }, { op: "l", pts: [x + w, y] }, { op: "l", pts: [x + w, y + h] }, { op: "l", pts: [x, y + h] }, { op: "h", pts: [] }];
    return parsePath(`M${x + rx},${y}H${x + w - rx}A${rx},${ry} 0 0 1 ${x + w},${y + ry}V${y + h - ry}A${rx},${ry} 0 0 1 ${x + w - rx},${y + h}H${x + rx}A${rx},${ry} 0 0 1 ${x},${y + h - ry}V${y + ry}A${rx},${ry} 0 0 1 ${x + rx},${y}Z`);
  }
  if (name === "line") return [{ op: "m", pts: [n(a.x1), n(a.y1)] }, { op: "l", pts: [n(a.x2), n(a.y2)] }];
  if (name === "circle" || name === "ellipse") {
    const cx = n(a.cx), cy = n(a.cy);
    const rx = name === "circle" ? n(a.r) : n(a.rx), ry = name === "circle" ? n(a.r) : n(a.ry);
    if (!(rx > 0) || !(ry > 0)) return null;
    return parsePath(`M${cx - rx},${cy}A${rx},${ry} 0 1 0 ${cx + rx},${cy}A${rx},${ry} 0 1 0 ${cx - rx},${cy}Z`);
  }
  if (name === "polygon" || name === "polyline") {
    const pts = String(a.points || "").trim().split(/[\s,]+/).map(Number).filter((x) => Number.isFinite(x));
    if (pts.length < 4) return null;
    const segs = [{ op: "m", pts: [pts[0], pts[1]] }];
    for (let i = 2; i + 1 < pts.length; i += 2) segs.push({ op: "l", pts: [pts[i], pts[i + 1]] });
    if (name === "polygon") segs.push({ op: "h", pts: [] });
    return segs;
  }
  if (name === "path") return parsePath(a.d);
  return null;
}

function emitPath(segs, M, out) {
  for (const s of segs) {
    if (s.op === "h") { out.push("h"); continue; }
    const p = [];
    for (let i = 0; i < s.pts.length; i += 2) { const [x, y] = apply(M, s.pts[i], s.pts[i + 1]); p.push(r(x, 3), r(y, 3)); }
    out.push(`${p.join(" ")} ${s.op}`);
  }
}

const FONTS = { Helvetica: "F1", "Helvetica-Bold": "F2", "Times-Roman": "F3", "Times-Bold": "F4", Courier: "F5" };
function pickFont(st) {
  const fam = String(st["font-family"] || "").toLowerCase();
  const bold = /bold|[6-9]00/.test(String(st["font-weight"] || ""));
  if (/courier|mono/.test(fam)) return { key: "F5", bold: false };
  if (/times|serif/.test(fam) && !/sans/.test(fam)) return { key: bold ? "F4" : "F3", bold };
  return { key: bold ? "F2" : "F1", bold };
}

function drawText(node, M, st, out, alphas) {
  const body = textOf(node).replace(/\s+/g, " ").trim();
  const kidsWithSpan = node.kids.filter((k) => k.name.toLowerCase() === "tspan");
  if (kidsWithSpan.length) {
    for (const k of kidsWithSpan) drawOne(k, mul(M, k.attrs.transform ? parseTransform(k.attrs.transform) : IDENTITY), styleOf(k, st), textOf(k).replace(/\s+/g, " ").trim(), node);
    if (!node.text || !node.text.trim()) return;
  }
  drawOne(node, M, st, body, null);

  function drawOne(el, Mx, stx, text, parentEl) {
    if (!text) return;
    const size = n(stx["font-size"], 10);
    const f = pickFont(stx);
    const x = n(el.attrs.x, parentEl ? n(parentEl.attrs.x) : 0) + n(el.attrs.dx);
    const y = n(el.attrs.y, parentEl ? n(parentEl.attrs.y) : 0) + emLength(el.attrs.dy, size) + baselineShift(stx["dominant-baseline"], size);
    const anchor = stx["text-anchor"] || "start";
    const w = (stringWidth1000(toWinAnsi(text), f.bold) / 1000) * size;
    const ox = anchor === "middle" ? -w / 2 : anchor === "end" ? -w : 0;
    const colour = resolveColor(stx.fill === undefined ? "#000000" : stx.fill);
    if (!colour) return;
    const fa = Math.min(n(stx["fill-opacity"], 1), n(stx.opacity, 1));
    let gs = null;
    if (fa < 0.999) {
      const key = `${r(fa, 3)}/1`;
      if (!alphas.has(key)) alphas.set(key, { name: `GS${alphas.size + 1}`, ca: fa, CA: 1 });
      gs = alphas.get(key).name;
    }
    // glyphs stand up on the page even though the page matrix points y downwards
    const Tm = mul(Mx, mul([1, 0, 0, 1, x + ox, y], [1, 0, 0, -1, 0, 0]));
    out.push("q");
    if (gs) out.push(`/${gs} gs`);
    out.push(`${pdfRgb(colour)} rg`);
    out.push("BT");
    out.push(`/${f.key} ${r(size, 3)} Tf`);
    out.push(`${r(Tm[0], 5)} ${r(Tm[1], 5)} ${r(Tm[2], 5)} ${r(Tm[3], 5)} ${r(Tm[4], 3)} ${r(Tm[5], 3)} Tm`);
    out.push(`(${pdfString(text)}) Tj`);
    out.push("ET");
    out.push("Q");
  }
}
/** A length that may be written in em, as SVG text often moves itself by "0.35em". */
function emLength(v, size) {
  if (v == null || v === "") return 0;
  const s = String(v).trim();
  return /em$/.test(s) ? n(s) * size : n(s);
}
/** How far down the text sits for a dominant-baseline other than the usual one. */
function baselineShift(v, size) {
  const b = String(v || "").trim();
  if (b === "central" || b === "middle") return size * 0.35;
  if (b === "hanging" || b === "text-before-edge") return size * 0.8;
  return 0;
}
function textOf(node) {
  let s = unescapeXml(node.text || "");
  for (const k of node.kids) if (k.name.toLowerCase() === "tspan") s += unescapeXml(k.text || "");
  return s;
}

function buildPdf(content, pw, ph, alphas, title) {
  const objs = [];
  const add = (body) => { objs.push(body); return objs.length; };
  const fontIds = {};
  const catalog = add(null), pages = add(null), page = add(null), stream = add(null);
  for (const [name, base] of Object.entries({ F1: "Helvetica", F2: "Helvetica-Bold", F3: "Times-Roman", F4: "Times-Bold", F5: "Courier" })) {
    fontIds[name] = add(`<< /Type /Font /Subtype /Type1 /BaseFont /${base} /Encoding /WinAnsiEncoding >>`);
  }
  const gsIds = [];
  for (const g of alphas.values()) gsIds.push([g.name, add(`<< /Type /ExtGState /ca ${r(g.ca, 3)} /CA ${r(g.CA, 3)} >>`)]);
  const info = add(`<< /Title (${pdfString(title)}) /Producer (figure export) >>`);

  objs[catalog - 1] = `<< /Type /Catalog /Pages ${pages} 0 R >>`;
  objs[pages - 1] = `<< /Type /Pages /Kids [${page} 0 R] /Count 1 >>`;
  const fontRes = Object.entries(fontIds).map(([k, id]) => `/${k} ${id} 0 R`).join(" ");
  const gsRes = gsIds.length ? ` /ExtGState << ${gsIds.map(([k, id]) => `/${k} ${id} 0 R`).join(" ")} >>` : "";
  objs[page - 1] = `<< /Type /Page /Parent ${pages} 0 R /MediaBox [0 0 ${r(pw, 3)} ${r(ph, 3)}]`
    + ` /Resources << /Font << ${fontRes} >>${gsRes} >> /Contents ${stream} 0 R >>`;
  objs[stream - 1] = `<< /Length ${byteLength(content)} >>\nstream\n${content}\nendstream`;

  let pdf = "%PDF-1.4\n%âãÏÓ\n";
  const offsets = [];
  for (let i = 0; i < objs.length; i++) {
    offsets.push(byteLength(pdf));
    pdf += `${i + 1} 0 obj\n${objs[i]}\nendobj\n`;
  }
  const xref = byteLength(pdf);
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (const o of offsets) pdf += `${String(o).padStart(10, "0")} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objs.length + 1} /Root ${catalog} 0 R /Info ${info} 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return latin1Bytes(pdf);
}

function byteLength(s) {
  let n2 = 0;
  for (let i = 0; i < s.length; i++) n2 += s.charCodeAt(i) > 255 ? 1 : 1;
  return n2;
}
function latin1Bytes(s) {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff;
  return out;
}
