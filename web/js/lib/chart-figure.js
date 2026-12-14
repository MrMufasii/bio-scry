// The bar charts on result pages are plain page elements, not drawings. For "Save figure"
// they are drawn again here as SVG, from numbers and literal colours, so the file keeps
// its words as text and does not need the app's stylesheet.

import { esc, r, textWidth } from "./figure-core.js";

const INK = "#11161b", INK2 = "#4a535d", INK3 = "#7b8591", TRACK = "#f3f4f6";

/**
 * Labelled horizontal bars.
 * rows: [{ label, frac (0..1), text, colour, note?, mark? (0..1), mono? }]
 * Returns a standalone SVG document as text.
 */
export function barsSvg(rows, { width = 520, fontSize = 12 } = {}) {
  const fs = fontSize, rowH = fs * 1.9, noteH = fs * 1.2;
  const labelW = Math.min(width * 0.38, Math.max(60, ...rows.map((x) => textWidth(x.label, fs))) + fs * 0.6);
  const valueW = Math.max(30, ...rows.map((x) => textWidth(x.text ?? "", fs))) + fs * 0.6;
  const trackX = labelW, trackW = Math.max(40, width - labelW - valueW);
  const out = [];
  let y = 2;
  for (const row of rows) {
    const mid = y + rowH / 2, barH = fs * 0.8;
    out.push(`<text x="0" y="${r(mid + fs * 0.35)}" font-size="${fs}" fill="${INK}"${row.mono ? ' font-family="Courier New, Courier, monospace"' : ""}>${esc(row.label)}</text>`);
    out.push(`<rect x="${r(trackX)}" y="${r(mid - barH / 2)}" width="${r(trackW)}" height="${r(barH)}" rx="2" fill="${TRACK}"/>`);
    const f = Math.max(0, Math.min(1, Number(row.frac) || 0));
    if (f > 0) out.push(`<rect x="${r(trackX)}" y="${r(mid - barH / 2)}" width="${r(Math.max(1, f * trackW))}" height="${r(barH)}" rx="2" fill="${row.colour || INK3}"/>`);
    if (row.mark != null) {
      const mx = trackX + Math.max(0, Math.min(1, row.mark)) * trackW;
      out.push(`<rect x="${r(mx - 1)}" y="${r(mid - barH / 2 - 3)}" width="2" height="${r(barH + 6)}" fill="${INK}"/>`);
    }
    out.push(`<text x="${r(width)}" y="${r(mid + fs * 0.35)}" font-size="${fs}" font-weight="600" text-anchor="end" fill="${row.valueColour || INK}">${esc(row.text ?? "")}</text>`);
    y += rowH;
    if (row.note) {
      out.push(`<text x="${r(trackX)}" y="${r(y + fs * 0.2)}" font-size="${r(fs * 0.9)}" fill="${INK3}">${esc(row.note)}</text>`);
      y += noteH;
    }
  }
  const height = Math.max(10, y + 2);
  return doc(width, height, out);
}

/**
 * One bar cut into parts, with its key underneath.
 * parts: [{ label, frac, colour, key }] where key is the line the key shows for it.
 */
export function splitSvg(parts, { width = 520, fontSize = 12 } = {}) {
  const fs = fontSize, barH = fs * 1.2;
  const out = [];
  let x = 0;
  const total = parts.reduce((a, p) => a + (Number(p.frac) || 0), 0) || 1;
  for (const p of parts) {
    const w = ((Number(p.frac) || 0) / total) * width;
    if (w <= 0) continue;
    out.push(`<rect x="${r(x)}" y="0" width="${r(Math.max(1, w - 1))}" height="${r(barH)}" fill="${p.colour || INK3}"/>`);
    x += w;
  }
  // the key, wrapped onto as many lines as it needs
  let kx = 0, ky = barH + fs * 1.7;
  const box = fs * 0.75, gap = fs * 0.4;
  for (const p of parts) {
    const label = p.key || p.label;
    const w = box + gap + textWidth(label, fs) + fs * 1.2;
    if (kx > 0 && kx + w > width) { kx = 0; ky += fs * 1.6; }
    out.push(`<rect x="${r(kx)}" y="${r(ky - box * 0.85)}" width="${r(box)}" height="${r(box)}" rx="1.5" fill="${p.colour || INK3}"/>`);
    out.push(`<text x="${r(kx + box + gap)}" y="${r(ky)}" font-size="${fs}" fill="${INK2}">${esc(label)}</text>`);
    kx += w;
  }
  return doc(width, ky + fs * 0.6, out);
}

const doc = (W, H, out) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${r(W)} ${r(H)}" width="${r(W)}" height="${r(H)}">${out.join("")}</svg>`;
