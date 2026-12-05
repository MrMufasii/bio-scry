// The piece of a record Primer3 is given, and putting its answers back.
//
// A plasmid is a circle, so the piece you want primers around may run across the
// origin, and Primer3 only reads a straight stretch of letters. The sequence is
// turned so that the piece is whole and has room for primers before it; the
// positions that come back are turned the same way again.
//
// No DOM here: views/primers.js draws, this works out where things are.
import { DESIGN_DEFAULTS, designWindow } from "../browser/primers.js";

/**
 * The template for a design, turned so the region is whole.
 * `region` is `{ start, length }` on the record, 0-based, and may cross the origin
 * of a circular record. Returns the text to hand Primer3, the target inside it, and
 * what is needed to put the answers back on the record.
 */
export function templateFor(rec, region, opts = {}) {
  const o = { ...DESIGN_DEFAULTS, ...opts };
  const len = rec.seq.length;
  if (!len) throw new Error("The sequence is empty.");
  const length = Math.min(region.length, len);
  // on a circle, turn the sequence so the region starts a product's length in
  const shift = rec.circular ? (((region.start - o.productMax) % len) + len) % len : 0;
  const seq = shift ? rec.seq.slice(shift) + rec.seq.slice(0, shift) : rec.seq;
  const start = ((region.start - shift) % len + len) % len;
  const end = start + length;
  if (end > len) throw new Error("That piece runs across the origin. Start the sequence somewhere else first (Edit → Start the sequence at the selection).");
  const w = designWindow({ start, end }, len, o);
  return {
    text: seq.slice(w.tplStart, w.tplEnd).replace(/[^ACGTacgt]/g, "N").toUpperCase(),
    target: w.target, tplStart: w.tplStart, shift, len,
  };
}

/** Primer3's positions, turned back onto the record (0-based, half-open). */
export function placePairs(pairs, { shift, len }) {
  const at = (x) => ((x + shift) % len + len) % len;
  const side = (o) => (o ? { ...o, start: at(o.start), end: at(o.start) + o.len } : null);
  return pairs.map((p) => {
    const left = side(p.left);
    const right = side(p.right);
    return { ...p, left, right, internal: side(p.internal), start: left.start,
      end: left.start + (p.productSize ?? p.end - p.start) };
  });
}
