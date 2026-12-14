// What a genome looks like at a glance: a ring per sample, drawn from its assembly, and one
// colour per drug class (the same class is the same colour on every screen).
import { h } from "./dom.js";

// Families of the classes AMRFinder names, in the order a legend lists them.
const FAMILIES = [
  ["carbapenem", "#c2402f", /carbapenem/],
  ["beta-lactam", "#ad4d8c", /beta-lactam|cephalosporin|penicillin|penam|monobactam|methicillin/],
  ["aminoglycoside", "#c98a1b", /aminoglycoside|streptomycin|gentamicin|kanamycin|amikacin|tobramycin|spectinomycin/],
  ["quinolone", "#2f7fc1", /quinolone/],
  ["tetracycline", "#7558bd", /tetracycline|tigecycline/],
  ["sulfonamide", "#1c968c", /sulfonamide|trimethoprim/],
  ["phenicol", "#6f8f2a", /phenicol/],
  ["macrolide", "#b8612e", /macrolide|lincosamide|streptogramin/],
  ["colistin", "#8a3a6a", /colistin|polymyxin/],
  ["glycopeptide", "#5566c4", /glycopeptide|vancomycin/],
  ["fosfomycin", "#4a7a8c", /fosfomycin|fosmidomycin/],
];
export const OTHER_CLASS = "#7b8591";
/** The family a class belongs to: { key, colour, rank } (rank orders a legend; other classes last). */
export function drugClass(name) {
  const n = String(name || "").toLowerCase();
  const i = FAMILIES.findIndex(([, , re]) => re.test(n));
  return i < 0 ? { key: n || "other", colour: OTHER_CLASS, rank: FAMILIES.length } : { key: FAMILIES[i][0], colour: FAMILIES[i][1], rank: i };
}
export const classColour = (name) => drugClass(name).colour;
/** "beta-lactam" -> "Beta-lactam". */
export const classLabel = (name) => { const n = String(name || "other").toLowerCase(); return n[0].toUpperCase() + n.slice(1); };
/** Classes in legend order, one per family and colour. */
export function sortClasses(list) {
  return [...new Set(list)].sort((a, b) => drugClass(a).rank - drugClass(b).rank || a.localeCompare(b));
}
/** True when one of the classes is a carbapenem (the one a ring is drawn red for). */
export const hasCarbapenem = (classes) => (classes || []).some((c) => drugClass(c).key === "carbapenem");
/** A small square in the class's colour, then its name. */
export const classTag = (name) => h("span.cls-tag", { title: classLabel(name) }, h("i", { style: `background:${classColour(name)}` }), classLabel(name));

const TAU = 2 * Math.PI;
const pt = (cx, cy, r, a) => [(cx + r * Math.sin(a)).toFixed(2), (cy - r * Math.cos(a)).toFixed(2)];
/** An SVG path for the arc from angle a0 to a1 (radians, clockwise from the top). */
export function arcPath(cx, cy, r, a0, a1) {
  const [x0, y0] = pt(cx, cy, r, a0), [x1, y1] = pt(cx, cy, r, a1);
  return `M${x0} ${y0}A${r} ${r} 0 ${a1 - a0 > Math.PI ? 1 : 0} 1 ${x1} ${y1}`;
}

/**
 * The pieces of an assembly as shares of a ring. asm: a sample's facts.assembly
 * ({ contigs, total, largest, sizes? }). The largest pieces are drawn as they are; the many
 * small ones of a fragmented assembly are one dashed stretch.
 */
export function ringParts(asm, most = 14) {
  if (!asm || !asm.total) return [];
  const sizes = asm.sizes?.length ? asm.sizes : asm.contigs === 1 ? [asm.total] : null;
  if (!sizes) {
    // (no sizes kept yet: the largest piece, then the rest in equal parts)
    const n = Math.max(1, Math.min(asm.contigs - 1, most - 1));
    const rest = Math.max(0, asm.total - (asm.largest || 0));
    return [{ share: (asm.largest || asm.total / asm.contigs) / asm.total }, ...Array.from({ length: n }, () => ({ share: rest / n / asm.total }))].filter((p) => p.share > 0);
  }
  const shown = sizes.slice(0, most).filter((x) => x / asm.total >= 0.004);
  const parts = shown.map((x) => ({ share: x / asm.total, bp: x }));
  const rest = asm.total - shown.reduce((a, b) => a + b, 0);
  if (rest / asm.total > 0.002) parts.push({ share: rest / asm.total, bp: rest, rest: asm.contigs - shown.length });
  return parts;
}

/**
 * A sample's genome as a small ring: unbroken for one contig, in pieces for a fragmented
 * assembly. opts: size (px), colour (the ring's), plasmids (a count, drawn as small rings).
 */
export function ringGlyph(asm, { size = 72, colour = "var(--ok)", plasmids = 0, title = null } = {}) {
  const c = 36, r = 27, w = 7;
  const parts = ringParts(asm);
  let body = "";
  if (!parts.length) body = `<circle cx="${c}" cy="${c}" r="${r}" fill="none" stroke="var(--line-2)" stroke-width="${w}" stroke-dasharray="3 6"/>`;
  else if (parts.length === 1) body = `<circle cx="${c}" cy="${c}" r="${r}" fill="none" stroke="${colour}" stroke-width="${w}"/>`;
  else {
    // (a small piece still shows: it is given a little more than its share, the largest a little less)
    const gap = Math.min(0.08, TAU / parts.length / 3);
    const least = gap * 1.6;
    const short = parts.reduce((x, p) => x + Math.max(0, least - p.share * TAU), 0);
    let a = 0;
    for (const p of parts) {
      const own = p.share * TAU;
      const len = own < least ? least : own - (short * own) / (TAU - parts.filter((q) => q.share * TAU < least).reduce((x, q) => x + q.share * TAU, 0));
      if (len > gap) body += `<path d="${arcPath(c, c, r, a + gap / 2, a + len - gap / 2)}" fill="none" stroke="${colour}" stroke-width="${w}"${p.rest ? ' stroke-dasharray="2 3" opacity=".7"' : ""}/>`;
      a += len;
    }
  }
  const n = Math.min(plasmids || 0, 3);
  let extra = "";
  for (let i = 0; i < n; i++) extra += `<circle cx="${82}" cy="${14 + i * 21}" r="${7 - i}" fill="none" stroke="var(--ink-3)" stroke-width="2.5"/>`;
  const wide = n ? 94 : 72;
  return h("span.ring-glyph", { title, html: `<svg viewBox="0 0 ${wide} 72" width="${(size * wide) / 72}" height="${size}" aria-hidden="true">${body}${extra}</svg>` });
}
