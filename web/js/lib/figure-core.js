// The parts of figure making that do not need a browser: paper sizes, colour modes and
// the SVG document that goes around a drawing.
//
// A view hands over the drawing it already makes, as the markup inside its <svg>, plus
// the size that markup was drawn at. Everything here works on strings and numbers, so
// it can be tested on its own and gives the same answer in every browser.

export const MM_PER_IN = 25.4;
// One SVG user unit is one pixel at 96 to the inch, which is what browsers assume.
export const UNITS_PER_IN = 96;
export const unitsPerMm = UNITS_PER_IN / MM_PER_IN;

/** Millimetres for a length given in mm, cm, inches or points. */
export function toMm(value, unit = "mm") {
  const n = Number(value) || 0;
  if (unit === "in") return n * MM_PER_IN;
  if (unit === "cm") return n * 10;
  if (unit === "pt") return (n / 72) * MM_PER_IN;
  return n;
}
/** The same length back in another unit. */
export function fromMm(mm, unit = "mm") {
  if (unit === "in") return mm / MM_PER_IN;
  if (unit === "cm") return mm / 10;
  if (unit === "pt") return (mm / MM_PER_IN) * 72;
  return mm;
}
export const mmToUnits = (mm) => mm * unitsPerMm;
export const unitsToMm = (u) => u / unitsPerMm;
/** How many pixels a width in millimetres comes to at a given resolution. */
export const mmToPx = (mm, dpi) => Math.max(1, Math.round((mm / MM_PER_IN) * dpi));
/** Points, for PDF. */
export const mmToPt = (mm) => (mm / MM_PER_IN) * 72;

/** The widths most journals ask for. */
export const COLUMNS = [
  { id: "single", label: "One column", mm: 85 },
  { id: "half", label: "One and a half columns", mm: 114 },
  { id: "double", label: "Two columns", mm: 178 },
  { id: "custom", label: "Any width", mm: 140 },
];
export const DPI_CHOICES = [150, 300, 600];

export const FONT_CHOICES = [
  { id: "sans", label: "Sans (Arial, Helvetica)", css: "Arial, Helvetica, sans-serif", pdf: "Helvetica" },
  { id: "serif", label: "Serif (Times)", css: '"Times New Roman", Times, serif', pdf: "Times-Roman" },
  { id: "mono", label: "Fixed width (Courier)", css: '"Courier New", Courier, monospace', pdf: "Courier" },
  { id: "system", label: "Whatever this computer uses", css: "system-ui, sans-serif", pdf: "Helvetica" },
];
export const fontCss = (id) => (FONT_CHOICES.find((f) => f.id === id) || FONT_CHOICES[0]).css;

/** What a new figure starts with, and what a project remembers. */
export const DEFAULTS = {
  column: "single",
  widthMm: 85,
  unit: "mm",
  dpi: 300,
  format: "svg",
  font: "sans",
  fontSize: 9,
  lineScale: 1,
  colour: "colour",      // colour | grey | cb
  background: "white",   // white | none
  marginMm: 4,
  title: "",
  caption: "",
  panel: "",
  legend: "top-right",   // top-right | top-left | bottom-right | bottom-left | below | none
  scaleBar: true,
  support: true,         // trees: show the support values
  palette: "light",      // light | screen: the light colours, or the ones on screen now
  labelSize: "drawn",    // drawn | match: labels in the picture as drawn, or at the text size
  hidden: [],            // label text that is left out
  renames: {},           // label text -> what it says instead
};

/** Fill in anything missing and throw away anything odd. */
export function normalizeSettings(s = {}) {
  const out = { ...DEFAULTS, ...s };
  out.widthMm = Math.min(400, Math.max(20, Number(out.widthMm) || DEFAULTS.widthMm));
  out.fontSize = Math.min(24, Math.max(4, Number(out.fontSize) || DEFAULTS.fontSize));
  out.lineScale = Math.min(4, Math.max(0.25, Number(out.lineScale) || 1));
  out.marginMm = Math.min(40, Math.max(0, Number(out.marginMm) ?? DEFAULTS.marginMm));
  if (!DPI_CHOICES.includes(Number(out.dpi))) out.dpi = DEFAULTS.dpi;
  else out.dpi = Number(out.dpi);
  if (!["colour", "grey", "cb"].includes(out.colour)) out.colour = "colour";
  if (!["white", "none"].includes(out.background)) out.background = "white";
  if (!FONT_CHOICES.some((f) => f.id === out.font)) out.font = "sans";
  if (!["light", "screen"].includes(out.palette)) out.palette = "light";
  if (!["drawn", "match"].includes(out.labelSize)) out.labelSize = "drawn";
  if (!["mm", "in"].includes(out.unit)) out.unit = "mm";
  if (!["svg", "pdf", "png"].includes(out.format)) out.format = "svg";
  if (!Array.isArray(out.hidden)) out.hidden = [];
  if (!out.renames || typeof out.renames !== "object") out.renames = {};
  return out;
}

// --- colour ----------------------------------------------------------------------------------

const NAMED = { white: "#ffffff", black: "#000000", red: "#ff0000", green: "#008000", blue: "#0000ff",
  grey: "#808080", gray: "#808080", silver: "#c0c0c0", orange: "#ffa500", yellow: "#ffff00",
  purple: "#800080", brown: "#a52a2a", pink: "#ffc0cb", navy: "#000080", teal: "#008080", lime: "#00ff00" };

/** Any colour the app writes, as "#rrggbb". Returns null for none, transparent or a url. */
export function resolveColor(value) {
  if (value == null) return null;
  const v = String(value).trim().toLowerCase();
  if (!v || v === "none" || v === "transparent" || v === "currentcolor" || v.startsWith("url(")) return null;
  if (NAMED[v]) return NAMED[v];
  let m = /^#([0-9a-f]{3,8})$/.exec(v);
  if (m) {
    const d = m[1];
    if (d.length === 3 || d.length === 4) return "#" + d.slice(0, 3).split("").map((c) => c + c).join("");
    if (d.length >= 6) return "#" + d.slice(0, 6);
    return null;
  }
  m = /^rgba?\(([^)]*)\)$/.exec(v);
  if (m) {
    const parts = m[1].split(/[\s,/]+/).filter(Boolean).slice(0, 3)
      .map((p) => (p.endsWith("%") ? Math.round((parseFloat(p) / 100) * 255) : Math.round(parseFloat(p))));
    if (parts.length === 3 && parts.every((n) => Number.isFinite(n))) return rgbHex(parts[0], parts[1], parts[2]);
  }
  return null;
}
const clamp255 = (n) => Math.max(0, Math.min(255, Math.round(n)));
export const rgbHex = (r, g, b) => "#" + [r, g, b].map((n) => clamp255(n).toString(16).padStart(2, "0")).join("");
export const hexRgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));

/** The same colour with the colour taken out, keeping how light it is. */
export function toGrey(hex) {
  const [r, g, b] = hexRgb(hex);
  const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return rgbHex(y, y, y);
}

// Okabe and Ito's eight, which stay apart for every common kind of colour blindness.
export const CB_PALETTE = ["#000000", "#e69f00", "#56b4e9", "#009e73", "#f0e442", "#0072b2", "#d55e00", "#cc79a7"];

/** The nearest colour-blind safe stand-in, keeping white, black and greys as they are. */
export function toCbSafe(hex) {
  const [r, g, b] = hexRgb(hex);
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  if (max - min < 24) return rgbHex(r, g, b);        // a grey stays a grey
  let best = CB_PALETTE[1], bestD = Infinity;
  for (const c of CB_PALETTE) {
    const [cr, cg, cb] = hexRgb(c);
    if (Math.max(cr, cg, cb) - Math.min(cr, cg, cb) < 24) continue;
    const d = hueDist(r, g, b, cr, cg, cb);
    if (d < bestD) { bestD = d; best = c; }
  }
  return best;
}
function hueDist(r1, g1, b1, r2, g2, b2) {
  const n = (r, g, b) => { const s = r + g + b || 1; return [r / s, g / s, b / s]; };
  const a = n(r1, g1, b1), c = n(r2, g2, b2);
  return (a[0] - c[0]) ** 2 + (a[1] - c[1]) ** 2 + (a[2] - c[2]) ** 2;
}

export function mapColour(hex, mode) {
  if (mode === "grey") return toGrey(hex);
  if (mode === "cb") return toCbSafe(hex);
  return hex;
}

// A reference such as url(#clip) is matched first so it is never mistaken for a colour.
const COLOUR_RE = /url\(\s*#[^)]*\)|(^|[^\w#])(#[0-9a-fA-F]{3,8}\b|rgba?\([^)]*\))/g;
/** Every colour written in the markup, put through the chosen colour mode. */
export function recolour(markup, mode) {
  if (mode !== "grey" && mode !== "cb") return markup;
  return markup.replace(COLOUR_RE, (whole, lead, colour) => {
    if (colour == null) return whole;
    const hex = resolveColor(colour);
    return hex ? lead + mapColour(hex, mode) : whole;
  });
}

// --- text and markup -------------------------------------------------------------------------

export const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** About how wide a run of text is, in the same units as the font size. */
export const textWidth = (s, fontSize) => String(s).length * fontSize * 0.52;

/** Break a line so each piece fits `width`. */
export function wrapText(text, fontSize, width) {
  const words = String(text).split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const lines = [];
  let line = words[0];
  for (const w of words.slice(1)) {
    if (textWidth(line + " " + w, fontSize) <= width) line += " " + w;
    else { lines.push(line); line = w; }
  }
  lines.push(line);
  return lines;
}

/** The pieces of a standalone SVG: what is inside it and how big it was drawn. */
export function parseSvg(text) {
  const open = /<svg\b[^>]*>/i.exec(text);
  if (!open) return { inner: String(text), width: 0, height: 0 };
  const head = open[0];
  const end = text.lastIndexOf("</svg>");
  const inner = text.slice(open.index + head.length, end < 0 ? undefined : end);
  const vb = /viewBox\s*=\s*"([^"]*)"/i.exec(head);
  let width = 0, height = 0;
  if (vb) { const n = vb[1].trim().split(/[\s,]+/).map(Number); width = n[2] || 0; height = n[3] || 0; }
  if (!width) width = numAttr(head, "width");
  if (!height) height = numAttr(head, "height");
  return { inner, width: width || 600, height: height || 400 };
}
function numAttr(head, name) {
  const m = new RegExp(name + '\\s*=\\s*"([\\d.]+)', "i").exec(head);
  return m ? Number(m[1]) : 0;
}

/** Every piece of text the drawing shows, in the order it is drawn, each one once. */
export function labelsIn(markup, limit = 60) {
  const out = [];
  const seen = new Set();
  const re = /<text\b[^>]*>([\s\S]*?)<\/text>/gi;
  let m;
  while ((m = re.exec(markup)) && out.length < limit) {
    const t = m[1].replace(/<[^>]*>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&amp;/g, "&").trim();
    if (!t || seen.has(t)) continue;
    seen.add(t);
    out.push(t);
  }
  return out;
}

/** Leave out the labels in `hidden`, and put the new wording in for the rest. */
export function applyLabels(markup, { hidden = [], renames = {} } = {}) {
  const hide = new Set(hidden);
  const has = hide.size || Object.keys(renames).length;
  if (!has) return markup;
  return markup.replace(/<text\b[^>]*>[\s\S]*?<\/text>/gi, (tag) => {
    const body = /<text\b[^>]*>([\s\S]*?)<\/text>/i.exec(tag)[1];
    const plain = body.replace(/<[^>]*>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&amp;/g, "&").trim();
    if (hide.has(plain)) return "";
    const to = renames[plain];
    if (to == null || to === plain) return tag;
    return tag.replace(body, esc(to));
  });
}

/** Take out a background rectangle the drawing painted for itself. */
export function stripBackground(markup, width, height) {
  const re = /<rect\b[^>]*\/?>(?:<\/rect>)?/i;
  const m = re.exec(markup);
  if (!m || m.index > 200) return markup;
  const tag = m[0];
  const w = numAttr(tag, "width"), hh = numAttr(tag, "height");
  const fill = resolveColor((/fill\s*=\s*"([^"]*)"/i.exec(tag) || [])[1]);
  if (w < width * 0.98 || hh < height * 0.98) return markup;
  if (!fill || hexRgb(fill).some((c) => c < 180)) return markup;
  return markup.slice(0, m.index) + markup.slice(m.index + tag.length);
}

/**
 * Put a literal value in for every CSS variable, so the file never depends on the app's
 * stylesheet. lookup(name) gives the value or nothing; then the fallback is used, and
 * a mid grey if there is none.
 */
export function resolveVars(markup, lookup, fallback = "#808080") {
  const VAR = /var\(\s*(--[\w-]+)\s*(?:,\s*([^()]*(?:\([^()]*\))?[^()]*))?\)/g;
  let out = String(markup);
  for (let i = 0; i < 4 && out.includes("var("); i++) {
    out = out.replace(VAR, (_, name, fb) => {
      const v = lookup(name);
      if (v != null && String(v).trim()) return String(v).trim();
      return fb != null && fb.trim() ? fb.trim() : fallback;
    });
  }
  return out;
}

// Letters of a sequence keep a fixed-width face; everything else takes the figure's own.
const keepFace = (v) => /mono|courier|consol|menlo/i.test(v);
/** Take out the typefaces the view wrote, so the one chosen for the figure is used. */
export function unifyFonts(markup) {
  return String(markup)
    .replace(/\sfont-family\s*=\s*("[^"]*"|'[^']*')/gi, (whole, v) => (keepFace(v) ? whole : ""))
    .replace(/\sstyle\s*=\s*"([^"]*)"/gi, (whole, raw) => {
      // quoted family names come through as &quot;, whose ";" is not the end of a rule
      const css = raw.replace(/&quot;/g, "'").replace(/&#39;|&apos;/g, "'");
      const kept = css.split(";").filter((bit) => {
        const m = /^\s*font-family\s*:(.*)$/i.exec(bit);
        return !m || keepFace(m[1]);
      }).join(";");
      return kept.trim() ? ` style="${kept}"` : "";
    });
}

/** Every font size written in the markup, as numbers in drawing units. */
export function fontSizesIn(markup) {
  const out = [];
  for (const m of String(markup).matchAll(/font-size\s*(?:=\s*["']|:\s*)([\d.]+)(px|pt)?/gi)) {
    const v = Number(m[1]) * (m[2] && m[2].toLowerCase() === "pt" ? 96 / 72 : 1);
    if (v > 0) out.push(v);
  }
  return out;
}
/** The same markup with every font size multiplied by `factor`. */
export function scaleFontSizes(markup, factor) {
  if (!(factor > 0) || factor === 1) return markup;
  return String(markup).replace(/(font-size\s*(?:=\s*["']|:\s*))([\d.]+)(px|pt)?/gi,
    (_, head, v, unit) => head + r(Number(v) * factor, 3) + (unit || ""));
}
/** Every line drawn `factor` times as thick; a line with no width of its own gets one. */
export function scaleStrokes(markup, factor) {
  if (!(factor > 0) || factor === 1) return markup;
  return String(markup)
    .replace(/(stroke-width\s*(?:=\s*["']|:\s*))([\d.]+)(px)?/gi, (_, head, v, unit) => head + r(Number(v) * factor, 3) + (unit || ""))
    .replace(/<(line|polyline|path)\b(?![^>]*stroke-width)([^>]*\sstroke\s*=\s*"(?!none)[^"]*"[^>]*?)(\/?)>/gi,
      (_, tag, rest, close) => `<${tag}${rest} stroke-width="${r(factor, 3)}"${close}>`);
}
const median = (xs) => { const a = [...xs].sort((x, y) => x - y); return a.length ? a[Math.floor(a.length / 2)] : 0; };

// --- the figure ------------------------------------------------------------------------------

/** A round number near `n`, for a scale bar. */
export function niceRound(n) {
  if (!(n > 0)) return 1;
  const p = 10 ** Math.floor(Math.log10(n));
  return [1, 2, 2.5, 5, 10].map((m) => m * p).find((x) => x >= n * 0.75) || p * 10;
}

/** A length with the unit people expect: 1 500 bases becomes "1.5 kb". */
export function scaleLabel(n, unit) {
  if (unit === "bp") {
    if (n >= 1e6) return `${trim(n / 1e6)} Mb`;
    if (n >= 1e3) return `${trim(n / 1e3)} kb`;
    return `${trim(n)} bp`;
  }
  return `${trim(n)}${unit ? " " + unit : ""}`;
}
const trim = (n) => String(Number(n.toFixed(2)));

/**
 * The finished figure: the drawing at the size asked for, with its title, caption,
 * panel letter, legend and scale bar around it.
 *
 * drawing: { inner, width, height } from parseSvg; scale: { perPx, unit, left? } or null, where
 * left is where the measured part of the drawing starts, in drawing units;
 * legend: [{ label, colour }].
 */
export function composeFigure({ drawing, settings, legend = [], scale = null, extra = "" }) {
  const s = normalizeSettings(settings);
  const W = mmToUnits(s.widthMm);
  const M = mmToUnits(s.marginMm);
  const fs = s.fontSize;
  const titleSize = fs * 1.2, capSize = fs * 0.95, panelSize = fs * 1.45;
  const font = fontCss(s.font);
  const ink = s.colour === "cb" ? "#000000" : "#111111";

  let inner = drawing.inner;
  if (s.background === "none") inner = stripBackground(inner, drawing.width, drawing.height);
  inner = applyLabels(inner, s);
  inner = recolour(inner, s.colour);
  inner = unifyFonts(inner);
  inner = scaleStrokes(inner, s.lineScale);

  const contentW = Math.max(1, W - 2 * M);
  const k = contentW / (drawing.width || 1);
  if (s.labelSize === "match") {
    // the most common label size, once the drawing is scaled, becomes the text size
    const typical = median(fontSizesIn(inner));
    if (typical > 0) inner = scaleFontSizes(inner, Math.min(4, Math.max(0.25, fs / (typical * k))));
  }
  const contentH = (drawing.height || 1) * k;

  const titleLines = s.title ? wrapText(s.title, titleSize, contentW - (s.panel ? panelSize * 1.4 : 0)) : [];
  const capLines = s.caption ? wrapText(s.caption, capSize, contentW) : [];
  const headH = (s.panel || titleLines.length) ? Math.max(s.panel ? panelSize * 1.25 : 0, titleLines.length * titleSize * 1.3) + fs * 0.6 : 0;
  // the scale bar goes under the drawing, so it never covers anything in it
  let bar = null;
  if (scale && s.scaleBar && scale.perPx > 0) {
    const left = Number(scale.left) > 0 ? Math.min(scale.left, drawing.width * 0.8) : 0;
    const dataLen = niceRound(scale.perPx * ((drawing.width || 1) - left) * 0.2);
    const barW = (dataLen / scale.perPx) * k;
    if (barW > 4 && barW < contentW) bar = { x: M + left * k, w: barW, label: scaleLabel(dataLen, scale.unit || "") };
  }
  const barH = bar ? fs * 2.4 : 0;
  const belowLegend = s.legend === "below" && legend.length ? fs * 1.6 : 0;
  const capH = capLines.length ? capLines.length * capSize * 1.35 + fs * 0.5 : 0;
  const H = M + headH + contentH + barH + belowLegend + capH + M;

  const parts = [];
  if (s.background === "white") parts.push(`<rect x="0" y="0" width="${r(W)}" height="${r(H)}" fill="#ffffff"/>`);
  let y = M;
  if (headH) {
    if (s.panel) parts.push(`<text x="${r(M)}" y="${r(y + panelSize)}" font-size="${r(panelSize)}" font-weight="700" fill="${ink}">${esc(s.panel)}</text>`);
    const tx = M + (s.panel ? panelSize * 1.4 : 0);
    titleLines.forEach((line, i) => parts.push(
      `<text x="${r(tx)}" y="${r(y + titleSize + i * titleSize * 1.3)}" font-size="${r(titleSize)}" font-weight="600" fill="${ink}">${esc(line)}</text>`));
    y += headH;
  }
  parts.push(`<g transform="translate(${r(M)} ${r(y)}) scale(${r(k, 5)})">${inner}</g>`);

  if (bar) {
    const bx = bar.x, barW = bar.w, by = y + contentH + fs * 1.9, lw = Math.max(0.6, 1.2 * s.lineScale);
    parts.push(`<g fill="${ink}" stroke="${ink}" stroke-width="${r(lw)}">`
      + `<line x1="${r(bx)}" y1="${r(by)}" x2="${r(bx + barW)}" y2="${r(by)}"/>`
      + `<line x1="${r(bx)}" y1="${r(by - fs * 0.35)}" x2="${r(bx)}" y2="${r(by + fs * 0.35)}"/>`
      + `<line x1="${r(bx + barW)}" y1="${r(by - fs * 0.35)}" x2="${r(bx + barW)}" y2="${r(by + fs * 0.35)}"/>`
      + `<text x="${r(bx + barW + fs * 0.5)}" y="${r(by + fs * 0.32)}" font-size="${r(fs * 0.9)}" stroke="none">`
      + `${esc(bar.label)}</text></g>`);
  }

  if (legend.length && s.legend !== "none") {
    const box = fs * 0.85, gap = fs * 0.45, lh = fs * 1.35;
    const wide = Math.max(...legend.map((it) => textWidth(it.label, fs))) + box + gap + fs * 0.8;
    let lx, ly;
    if (s.legend === "below") { lx = M; ly = y + contentH + barH + fs * 1.1; }
    else {
      const right = s.legend.endsWith("right");
      const bottom = s.legend.startsWith("bottom");
      lx = right ? M + contentW - wide - fs * 0.4 : M + fs * 0.4;
      ly = bottom ? y + contentH - legend.length * lh - fs * 0.4 : y + fs * 0.9;
    }
    const items = [];
    if (s.legend === "below") {
      let cx = lx;
      for (const it of legend) {
        items.push(`<rect x="${r(cx)}" y="${r(ly - box * 0.8)}" width="${r(box)}" height="${r(box)}" fill="${legendColour(it.colour, s.colour)}"/>`
          + `<text x="${r(cx + box + gap)}" y="${r(ly)}" font-size="${r(fs)}" fill="${ink}">${esc(it.label)}</text>`);
        cx += box + gap + textWidth(it.label, fs) + fs;
      }
    } else {
      if (s.background === "white") items.push(`<rect x="${r(lx - fs * 0.4)}" y="${r(ly - fs)}" width="${r(wide)}" height="${r(legend.length * lh + fs * 0.5)}" fill="#ffffff" fill-opacity="0.85"/>`);
      legend.forEach((it, i) => {
        const iy = ly + i * lh;
        items.push(`<rect x="${r(lx)}" y="${r(iy - box * 0.8)}" width="${r(box)}" height="${r(box)}" fill="${legendColour(it.colour, s.colour)}"/>`
          + `<text x="${r(lx + box + gap)}" y="${r(iy)}" font-size="${r(fs)}" fill="${ink}">${esc(it.label)}</text>`);
      });
    }
    parts.push(items.join(""));
  }

  if (capLines.length) {
    const cy = y + contentH + barH + belowLegend + fs * 0.5 + capSize;
    capLines.forEach((line, i) => parts.push(
      `<text x="${r(M)}" y="${r(cy + i * capSize * 1.35)}" font-size="${r(capSize)}" fill="${ink}">${esc(line)}</text>`));
  }
  if (extra) parts.push(extra);

  const heightMm = unitsToMm(H);
  const svg = svgDocument({ W, H, widthMm: s.widthMm, heightMm, font, fontSize: fs, body: parts.join("") });
  return { svg, widthMm: s.widthMm, heightMm, width: W, height: H };
}

const legendColour = (c, mode) => mapColour(resolveColor(c) || "#808080", mode);

/** The outer <svg>, sized in millimetres so a page program places it right away. */
export function svgDocument({ W, H, widthMm, heightMm, font, fontSize, body }) {
  return `<?xml version="1.0" encoding="UTF-8"?>\n`
    + `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" version="1.1"`
    + ` width="${r(widthMm, 3)}mm" height="${r(heightMm, 3)}mm" viewBox="0 0 ${r(W)} ${r(H)}">`
    + `<g font-family="${esc(font)}" font-size="${r(fontSize)}">${body}</g></svg>\n`;
}

export function r(n, digits = 2) {
  const v = Number(n);
  if (!Number.isFinite(v)) return "0";
  return String(Number(v.toFixed(digits)));
}

/**
 * Several saved figures side by side in a grid, each with its letter.
 * panels: [{ svg, widthMm, heightMm, label }]; returns one SVG document.
 */
export function composePanels(panels, { columns = 2, widthMm = 178, gapMm = 4, fontSize = 10, font = "sans", background = "white", labels = true } = {}) {
  const cols = Math.max(1, Math.min(panels.length, Math.round(columns)));
  const rows = Math.ceil(panels.length / cols);
  const W = mmToUnits(widthMm), gap = mmToUnits(gapMm);
  const cellW = (W - gap * (cols - 1)) / cols;
  const labelH = labels ? fontSize * 1.6 : 0;
  const placed = panels.map((p, i) => {
    const d = parseSvg(p.svg);
    const k = cellW / (d.width || 1);
    return { d, k, h: (d.height || 1) * k + labelH, col: i % cols, row: Math.floor(i / cols), label: p.label || String.fromCharCode(65 + i) };
  });
  const rowH = [];
  for (const p of placed) rowH[p.row] = Math.max(rowH[p.row] || 0, p.h);
  const H = rowH.reduce((a, b) => a + b, 0) + gap * (rows - 1);
  const parts = [];
  if (background === "white") parts.push(`<rect x="0" y="0" width="${r(W)}" height="${r(H)}" fill="#ffffff"/>`);
  const rowTop = [];
  let acc = 0;
  for (let i = 0; i < rows; i++) { rowTop[i] = acc; acc += rowH[i] + gap; }
  for (const p of placed) {
    const x = p.col * (cellW + gap), y = rowTop[p.row];
    if (labels) parts.push(`<text x="${r(x)}" y="${r(y + fontSize * 1.1)}" font-size="${r(fontSize * 1.25)}" font-weight="700" fill="#111111">${esc(p.label)}</text>`);
    parts.push(`<g transform="translate(${r(x)} ${r(y + labelH)}) scale(${r(p.k, 5)})">${p.d.inner}</g>`);
  }
  const heightMm = unitsToMm(H);
  return { svg: svgDocument({ W, H, widthMm, heightMm, font: fontCss(font), fontSize, body: parts.join("") }), widthMm, heightMm, width: W, height: H };
}
