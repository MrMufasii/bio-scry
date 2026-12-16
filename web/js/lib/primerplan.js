// Primer jobs that are not "pick me the best pair for this one region".
//
// Primer3 is the right tool for one careful design, and the primer pane uses it. It is the
// wrong tool for the jobs below, which are about laying primers out rather than optimising
// one: a sequencing walk along a plasmid, forty targets to be ordered on one plate, a
// degenerate primer that has to sit on every member of a family. Those are done here, with
// the same nearest-neighbour sums the rest of the app uses (lib/tm.js).
//
// A primer picked here says what it is: the score behind it is written out, so a person can
// see why one candidate beat another rather than being handed a number.
//
// DOM-free: it runs on the page, in a worker and under Node (test/primerplan.test.mjs).
import { revcomp } from "../browser/seqtools.js";
import { tm, profile, clean, gcPercent, hairpin, dimer, IUPAC } from "./tm.js";

export const PICK_DEFAULTS = {
  tmOpt: 60, tmMin: 55, tmMax: 65,
  sizeMin: 18, sizeOpt: 20, sizeMax: 27,
  gcMin: 35, gcMax: 65,
  gcClamp: 1,            // at least this many G or C in the last five bases
  maxRun: 4,             // longest stretch of one base
  maxHairpin: -3,        // kcal/mol: a hairpin more stable than this is refused
  maxSelfDimer: -6,
  maxPairDimer: -8,
};

/** qPCR wants a short amplicon and primers that behave; everything else is the same. */
export const QPCR_DEFAULTS = { ...PICK_DEFAULTS, productMin: 70, productMax: 200, tmOpt: 60, tmMin: 58, tmMax: 63 };

/**
 * Score one candidate primer. Lower is better; `null` means it breaks a rule.
 * @returns {{ seq, start, end, strand, tm, gc, clamp, run, hairpin, selfDimer, score, why: string[] }|null}
 */
export function scorePrimer(seq, { start = 0, strand = 1, ...opts } = {}) {
  const o = { ...PICK_DEFAULTS, ...opts };
  const s = clean(seq);
  const why = [];
  const t = tm(s, opts);
  if (t < o.tmMin || t > o.tmMax) return null;
  const gc = gcPercent(s);
  if (gc < o.gcMin || gc > o.gcMax) return null;
  const clamp = (s.slice(-5).match(/[GC]/g) || []).length;
  if (clamp < o.gcClamp) return null;
  if (/([ACGT])\1{3,}/.test(s) && longestRun(s) > o.maxRun) return null;
  const hp = hairpin(s, opts);
  if (hp.dG < o.maxHairpin) return null;
  const sd = dimer(s, s, opts);
  if (sd.dG < o.maxSelfDimer) return null;
  // the 3' end is what gets extended, so a G or a C there is worth something, and a run
  // of them is not
  if (clamp >= 4) why.push("four or five of the last five bases are G or C, which can make it stick where it should not");
  if (/[ACGT]{1}$/.test(s) && !/[GC]$/.test(s)) why.push("no G or C at the very 3' end");
  const score = Math.abs(t - o.tmOpt) * 1.0
    + Math.abs(s.length - o.sizeOpt) * 0.2
    + Math.abs(gc - 50) * 0.05
    + Math.max(0, -hp.dG) * 0.3
    + Math.max(0, -sd.dG) * 0.3
    + (clamp === 0 ? 2 : 0);
  return { seq: s, start, end: start + s.length, strand, tm: t, gc, clamp, run: longestRun(s),
    hairpin: hp.dG, selfDimer: sd.dG, score, why };
}

const longestRun = (s) => Math.max(0, ...(s.match(/([ACGT])\1*/g) || []).map((r) => r.length));

/** Every primer that could start (forward) or end (reverse) in a window, best first. */
export function candidates(text, from, to, { strand = 1, ...opts } = {}) {
  const o = { ...PICK_DEFAULTS, ...opts };
  const s = clean(text);
  const out = [];
  for (let at = Math.max(0, from); at < Math.min(to, s.length); at++) {
    for (let n = o.sizeMin; n <= o.sizeMax; n++) {
      if (at + n > s.length) break;
      const piece = s.slice(at, at + n);
      const scored = scorePrimer(strand === 1 ? piece : revcomp(piece), { start: at, strand, ...opts });
      if (scored) out.push({ ...scored, start: at, end: at + n });
    }
  }
  return out.sort((a, b) => a.score - b.score);
}

/**
 * A pair of primers around a region, without Primer3.
 * `region` is `{ start, end }` on the record; the product has to contain all of it.
 * @returns {{ pairs: object[], why: string }}
 */
export function pickPair(rec, region, opts = {}) {
  const o = { ...PICK_DEFAULTS, productMin: 100, productMax: 1000, numReturn: 3, ...opts };
  const s = clean(rec.seq);
  const need = region.end - region.start;
  if (need + 2 * o.sizeMin > o.productMax) {
    return { pairs: [], why: `The region is ${need} bases, which does not leave room for two primers inside a product of ${o.productMax}.` };
  }
  const room = o.productMax - need;
  const leftFrom = Math.max(0, region.start - room);
  const rightTo = Math.min(s.length, region.end + room);
  const lefts = candidates(s, leftFrom, region.start, { strand: 1, ...o }).slice(0, 60);
  const rights = candidates(s, region.end, rightTo, { strand: -1, ...o }).slice(0, 60);
  if (!lefts.length) return { pairs: [], why: "No forward primer in front of the region meets these settings." };
  if (!rights.length) return { pairs: [], why: "No reverse primer after the region meets these settings." };
  const pairs = [];
  for (const l of lefts) {
    for (const r of rights) {
      const size = r.end - l.start;
      if (size < o.productMin || size > o.productMax) continue;
      if (Math.abs(l.tm - r.tm) > (o.tmMaxDiff ?? 3)) continue;
      const cross = dimer(l.seq, r.seq, opts);
      if (cross.dG < o.maxPairDimer) continue;
      pairs.push({ left: l, right: r, productSize: size, crossDimer: cross.dG, crossDrawing: cross.drawing,
        score: l.score + r.score + Math.abs(l.tm - r.tm) * 0.5 + Math.max(0, -cross.dG) * 0.3 });
    }
  }
  pairs.sort((a, b) => a.score - b.score);
  // one pair per place, so the list is not twenty versions of the same primer
  const picked = [];
  for (const p of pairs) {
    if (picked.some((q) => Math.abs(q.left.start - p.left.start) < 10 && Math.abs(q.right.end - p.right.end) < 10)) continue;
    picked.push(p);
    if (picked.length >= o.numReturn) break;
  }
  return { pairs: picked, why: picked.length ? "" : "No pair of primers meets these settings together. The dimer or the product size is usually what stops it." };
}

/**
 * Primers to read a long piece by Sanger, one after another.
 * Each read starts a little way after its primer and runs `readLength` bases, so the next
 * primer is placed `spacing` on from the last, leaving an overlap worth having.
 *
 * @returns {{ primers: object[], gaps: {start, end}[], covered: number }}
 */
export function sequencingWalk(rec, {
  start = 0, end = null, spacing = 500, readLength = 800, lead = 50,
  bothStrands = false, prefix = "", ...opts
} = {}) {
  const o = { ...PICK_DEFAULTS, ...opts };
  const s = clean(rec.seq);
  const to = end ?? s.length;
  if (to - start < 1) throw new Error("There is nothing to walk along.");
  if (spacing < 50) throw new Error("A spacing under 50 bases would order far more primers than anyone needs.");
  const primers = [];
  const covered = [];
  const place = (want, strand) => {
    // look for a primer that starts within a window either side of where it is wanted
    const window = Math.min(120, Math.floor(spacing / 3));
    const from = Math.max(0, Math.min(want - window, s.length - o.sizeMax));
    const till = Math.min(s.length - o.sizeMin, want + window);
    const list = candidates(s, from, till, { strand, ...o });
    if (!list.length) return null;
    // nearest to where it was wanted wins ties, so the walk keeps its spacing
    return list.sort((a, b) => (a.score + Math.abs(a.start - want) * 0.02) - (b.score + Math.abs(b.start - want) * 0.02))[0];
  };
  for (let want = start; want < to; want += spacing) {
    const p = place(want, 1);
    if (!p) continue;
    const readFrom = p.end + lead;
    const readTo = Math.min(s.length, p.end + readLength);
    primers.push({ ...p, name: `${prefix || rec.name || "walk"} F${primers.filter((x) => x.strand === 1).length + 1}`,
      reads: { start: readFrom, end: readTo } });
    covered.push([readFrom, readTo]);
  }
  if (bothStrands) {
    for (let want = to; want > start; want -= spacing) {
      const p = place(Math.max(0, want - o.sizeOpt), -1);
      if (!p) continue;
      const readTo = p.start - lead;
      const readFrom = Math.max(0, p.start - readLength);
      primers.push({ ...p, name: `${prefix || rec.name || "walk"} R${primers.filter((x) => x.strand === -1).length + 1}`,
        reads: { start: readFrom, end: readTo } });
      covered.push([readFrom, readTo]);
    }
  }
  return { primers: primers.sort((a, b) => a.start - b.start), ...coverage(covered, start, to) };
}

/** Which parts of [start, to) no read reaches. */
function coverage(spans, start, to) {
  const sorted = spans.filter(([a, b]) => b > a).sort((a, b) => a[0] - b[0]);
  const gaps = [];
  let at = start;
  let covered = 0;
  for (const [a, b] of sorted) {
    if (a > at) gaps.push({ start: at, end: Math.min(a, to) });
    if (b > at) { covered += Math.min(b, to) - Math.max(a, at); at = Math.max(at, b); }
    if (at >= to) break;
  }
  if (at < to) gaps.push({ start: at, end: to });
  return { gaps: gaps.filter((g) => g.end > g.start), covered };
}

/**
 * One design for each of many targets, as a table.
 * `targets` is `[{ name, rec, region }]`. A target that cannot be designed keeps its row
 * and says why, because a batch that silently drops rows is worse than one that does not.
 */
export function batchDesign(targets, opts = {}) {
  return targets.map((t) => {
    try {
      const region = t.region || { start: 0, end: t.rec.seq.length };
      const { pairs, why } = pickPair(t.rec, region, opts);
      if (!pairs.length) return { name: t.name, ok: false, problem: why };
      const p = pairs[0];
      return { name: t.name, ok: true, forward: p.left.seq, reverse: p.right.seq,
        forwardTm: p.left.tm, reverseTm: p.right.tm, productSize: p.productSize,
        forwardStart: p.left.start, reverseEnd: p.right.end, crossDimer: p.crossDimer, alternatives: pairs.length - 1 };
    } catch (e) {
      return { name: t.name, ok: false, problem: String(e.message || e) };
    }
  });
}

// --- degenerate primers -------------------------------------------------------------------
const CODE_FOR = (() => {
  const by = new Map();
  for (const [code, bases] of Object.entries(IUPAC)) by.set(bases.split("").sort().join(""), code);
  return by;
})();

/** The IUPAC letter standing for a set of bases. */
export const codeFor = (bases) => CODE_FOR.get([...new Set(bases)].sort().join("")) || "N";

/**
 * A primer that sits on every one of several aligned sequences, with an ambiguous base
 * wherever they differ.
 * @param {string[]} rows aligned sequences of the same length (gaps allowed, and skipped)
 * @returns {{ seq, degeneracy, columns: number[] }} `columns` are where they differ
 */
export function degenerateFrom(rows, { maxDegeneracy = 64 } = {}) {
  const list = rows.map((r) => clean(r));
  if (!list.length) throw new Error("There is nothing to build a degenerate primer from.");
  const width = Math.min(...list.map((r) => r.length));
  let seq = "";
  const columns = [];
  let degeneracy = 1;
  for (let i = 0; i < width; i++) {
    const bases = [...new Set(list.map((r) => r[i]).filter((b) => "ACGT".includes(b)))];
    if (!bases.length) { seq += "N"; degeneracy *= 4; columns.push(i); continue; }
    const code = bases.length === 1 ? bases[0] : codeFor(bases);
    if (bases.length > 1) columns.push(i);
    seq += code;
    degeneracy *= bases.length;
  }
  if (degeneracy > maxDegeneracy) {
    throw new Error(`That stretch would need ${degeneracy.toLocaleString("en")} different oligos, more than the ${maxDegeneracy} allowed. `
      + "Choose a stretch where the sequences agree better, or raise the limit.");
  }
  return { seq, degeneracy, columns };
}

// --- the order sheet --------------------------------------------------------------------
export const ORDER_COLUMNS = ["Name", "Sequence (5'-3')", "Length", "Scale", "Purification", "Tm (C)", "GC (%)", "Notes"];

/** The scale a length suggests: longer oligos are made in bigger batches to get enough. */
export const scaleFor = (n) => (n <= 60 ? "25 nmol" : n <= 90 ? "100 nmol" : "250 nmol");
export const purificationFor = (n) => (n <= 45 ? "desalted" : n <= 60 ? "cartridge" : "PAGE");

/**
 * An order sheet as comma-separated text: the file that gets uploaded to whoever makes the
 * oligos. Quoted properly, so a note with a comma in it does not break the columns.
 */
export function orderCsv(rows, opts = {}) {
  const q = (x) => {
    const s = x === null || x === undefined ? "" : String(x);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const line = (xs) => xs.map(q).join(",");
  const body = rows.map((r) => {
    const s = clean(r.seq);
    const p = /^[ACGT]+$/.test(s) ? profile(s, opts) : null;
    return line([r.name || "", s, s.length, r.scale || scaleFor(s.length), r.purification || purificationFor(s.length),
      p ? p.tm.toFixed(1) : "", (p ? p.gc : gcPercent(s)).toFixed(0), r.note || ""]);
  });
  return [line(ORDER_COLUMNS), ...body].join("\n") + "\n";
}
