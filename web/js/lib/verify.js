// Checking a clone against what it was meant to be.
//
// The question a lab asks every week: I sequenced this construct — is it right? That is
// three questions at once, and a report that answers only the first is worse than none:
//
//   1. Where do the reads sit on the reference, and how much of it did they cover?
//      A clone is not confirmed by the reads agreeing; it is confirmed by the reads
//      agreeing over the part that matters, and the part nobody read is not evidence.
//   2. Where do they differ from it?
//   3. What does each difference do — which feature it falls in, and for a coding
//      feature, what it does to the protein.
//
// The third question is answered by lib/variant-effects.js, which already works out
// snpEff's effects and HGVS names for variant calling; a reference's features are turned
// into the annotation it wants by writing the record out as GenBank and reading it back,
// so there is one path through that code and not two.
//
// DOM-free: it runs on the page, in a worker and under Node (test/verify.test.mjs).
import { revcomp } from "../browser/seqtools.js";
import { align, locate } from "./align.js";
import { toGenbank } from "./seqio.js";
import { annotationFromGenbank, annotate } from "./variant-effects.js";

export const DEFAULTS = {
  minRead: 40,          // shorter than this is not a read
  minIdentity: 0.7,     // below this the read is not from this construct at all
  maxDiffs: 500,
  wrap: 2000,           // how much of a circular reference is carried round for reads over the origin
};

/**
 * Check reads (or a contig, or any sequence) against a reference.
 *
 * @param {{name, seq, circular?, features?}} reference
 * @param {{name, seq}[]} queries
 * @returns {{ reference, reads, coverage, covered, gaps, differences, annotation }}
 */
export function verify(reference, queries, opts = {}) {
  const o = { ...DEFAULTS, ...opts };
  const refSeq = String(reference.seq || "").toUpperCase();
  const n = refSeq.length;
  if (!n) throw new Error("The reference has no sequence.");
  const annotation = annotationOf(reference);
  const coverage = new Int32Array(n);
  const reads = [];
  const raw = [];

  for (const q of queries) {
    const read = String(q.seq || "").toUpperCase().replace(/[^ACGTN]/g, "N");
    if (read.length < o.minRead) { reads.push({ name: q.name, note: `too short to place (${read.length} bases)` }); continue; }
    const placed = place(refSeq, reference.circular, read, o);
    if (!placed) { reads.push({ name: q.name, note: "does not match the reference anywhere" }); continue; }
    if (placed.identity < o.minIdentity) {
      reads.push({ name: q.name, note: `only ${(placed.identity * 100).toFixed(0)}% identical where it does match — this is not the same construct` });
      continue;
    }
    for (let i = placed.start; i < placed.end; i++) coverage[((i % n) + n) % n]++;
    reads.push({ name: q.name, strand: placed.strand, start: ((placed.start % n) + n) % n,
      end: ((placed.start % n) + n) % n + (placed.end - placed.start), span: placed.end - placed.start,
      wraps: ((placed.start % n) + n) % n + (placed.end - placed.start) > n, identity: placed.identity, covered: placed.covered,
      length: read.length, differences: placed.diffs.length });
    for (const d of placed.diffs) raw.push({ ...d, read: q.name });
  }

  // the name the annotation knows the sequence by: GenBank's LOCUS line has no spaces in
  // it, so a plasmid called "pBS gfp" is "pBS_gfp" there, and a difference looked up under
  // the other name would come back as falling in nothing at all
  const chrom = [...annotation.sequences.keys()][0] || reference.name;
  const differences = gather(raw, refSeq, coverage, annotation, chrom, o);
  const gaps = unread(coverage);
  const coveredBases = coverage.reduce((a, c) => a + (c > 0 ? 1 : 0), 0);
  return {
    reference: { name: reference.name, length: n, circular: !!reference.circular },
    reads, coverage, gaps, differences, annotation,
    covered: { bases: coveredBases, fraction: coveredBases / n, depth: depthOf(coverage) },
  };
}

/** The reference's own features, in the form lib/variant-effects.js wants. */
export function annotationOf(reference) {
  const named = {
    ...reference,
    seq: String(reference.seq || "").toUpperCase(),
    features: (reference.features || []).map((f) => ({ ...f, q: { ...(f.q || {}), gene: f.q?.gene || f.name || "" } })),
  };
  return annotationFromGenbank(toGenbank(named));
}

/**
 * Where a read sits on the reference, and what it says that differs.
 * Exact k-mers decide where; the alignment is a fit of the whole read into that window,
 * so the read is placed as a read and not as whichever piece of it aligns best.
 */
function place(refSeq, circular, read, o) {
  const n = refSeq.length;
  const text = circular ? refSeq + refSeq.slice(0, Math.min(n, o.wrap)) : refSeq;
  const contigs = [{ name: "ref", seq: text }];
  const where = locate(contigs, read, { k: 12 }) || locate(contigs, read, { k: 9, minSeeds: 4 });
  if (!where) return null;
  // `locate` searches the reverse strand by turning the reference round, so its own
  // window is in that turned-round sequence. Everything here is in the reference's own
  // coordinates instead: the window is cut from the reference and the read is turned
  // round to meet it, which is also the way a reverse read is read at the bench.
  const windowStart = Math.max(0, Math.min(text.length, where.start));
  const windowEnd = Math.max(windowStart, Math.min(text.length, where.end));
  const window = text.slice(windowStart, windowEnd);
  const query = where.strand === -1 ? revcomp(read) : read;
  if (!window.length) return null;
  let r;
  try { r = align(window, query, { mode: "fit" }); } catch { return null; }
  if (!r || !r.columns) return null;
  const start = windowStart + r.aStart;
  const diffs = [];
  let at = start;            // position in `text`, 0-based
  let i = 0;
  while (i < r.a.length && diffs.length < o.maxDiffs) {
    const a = r.a[i];
    const b = r.b[i];
    if (a !== "-" && b !== "-") {
      if (a !== b && b !== "N") diffs.push({ kind: "substitution", at, ref: a, alt: b });
      at++;
      i++;
    } else if (a === "-") {                      // the read has bases the reference has not
      let text2 = "";
      while (i < r.a.length && r.a[i] === "-") { text2 += r.b[i]; i++; }
      diffs.push({ kind: "insertion", at, ref: "", alt: text2 });
    } else {                                      // the reference has bases the read has not
      let gone = "";
      const from = at;
      while (i < r.a.length && r.b[i] === "-") { gone += r.a[i]; at++; i++; }
      diffs.push({ kind: "deletion", at: from, ref: gone, alt: "" });
    }
  }
  // back into the reference's own coordinates, for a read that ran over the origin
  for (const d of diffs) d.at = ((d.at % n) + n) % n;
  return { strand: where.strand === -1 ? -1 : 1, start, end: start + (r.aEnd - r.aStart),
    identity: r.identity, covered: r.bEnd - r.bStart, diffs };
}

/**
 * One row per difference, however many reads saw it, with what it does.
 * A difference seen by one read of three that cover the place is called out: that is
 * either a sequencing error or a mixed clone, and both are worth looking at.
 */
function gather(raw, refSeq, coverage, annotation, chrom, o) {
  const n = refSeq.length;
  const by = new Map();
  for (const d of raw) {
    const key = `${d.at}\t${d.kind}\t${d.ref}\t${d.alt}`;
    let row = by.get(key);
    if (!row) by.set(key, (row = { ...d, reads: [], support: 0 }));
    row.reads.push(d.read);
    row.support++;
  }
  const out = [];
  for (const row of by.values()) {
    const depth = coverage[row.at] || 0;
    const variant = toVariant(row, refSeq, chrom);
    let effects = [];
    try { effects = annotate(annotation, variant); } catch { effects = []; }
    const best = effects[0] || null;
    out.push({
      at: row.at, pos: row.at + 1, kind: row.kind, ref: row.ref, alt: row.alt,
      reads: row.reads, support: row.support, depth,
      agreed: depth > 0 && row.support === depth,
      variant,
      effect: best?.effects?.join(" & ") || best?.effect || "", impact: best?.impact || "",
      hgvsC: best?.hgvsC || "", hgvsP: best?.hgvsP || "",
      feature: best?.gene || best?.locusTag || "", product: best?.product || "", ftype: best?.ftype || "",
      nearby: best?.nearby || "", annotations: effects,
    });
  }
  return out.sort((a, b) => a.at - b.at).slice(0, o.maxDiffs);
}

/** A difference as a VCF-style variant, with the anchoring base an indel needs. */
export function toVariant(d, refSeq, chrom) {
  const n = refSeq.length;
  if (d.kind === "substitution") return { chrom, pos: d.at + 1, ref: d.ref, alt: d.alt };
  const anchorAt = ((d.at - 1) % n + n) % n;
  const anchor = refSeq[anchorAt] || refSeq[0];
  if (d.kind === "deletion") return { chrom, pos: anchorAt + 1, ref: anchor + d.ref, alt: anchor };
  return { chrom, pos: anchorAt + 1, ref: anchor, alt: anchor + d.alt };
}

/** The stretches of the reference nobody read. */
export function unread(coverage) {
  const out = [];
  let from = -1;
  for (let i = 0; i < coverage.length; i++) {
    if (!coverage[i] && from < 0) from = i;
    else if (coverage[i] && from >= 0) { out.push({ start: from, end: i, length: i - from }); from = -1; }
  }
  if (from >= 0) out.push({ start: from, end: coverage.length, length: coverage.length - from });
  return out;
}

const depthOf = (coverage) => {
  let sum = 0;
  let max = 0;
  for (const c of coverage) { sum += c; if (c > max) max = c; }
  return { mean: coverage.length ? sum / coverage.length : 0, max };
};

/**
 * The one-line answer, and whether it is a yes.
 * A clone is confirmed when everything that was read agrees with the reference and the
 * features that matter were read at all. Anything else is said plainly.
 */
export function verdict(result, { features = [] } = {}) {
  const placed = result.reads.filter((r) => !r.note);
  if (!placed.length) return { ok: false, text: "None of the reads could be placed on the reference." };
  const real = result.differences.filter((d) => d.agreed || d.support > 1);
  const shaky = result.differences.length - real.length;
  const pct = (100 * result.covered.fraction).toFixed(1);
  const missed = features.filter((f) => !coveredFeature(result.coverage, f, result.reference.length));
  const bits = [];
  if (!real.length) bits.push(`No differences from ${result.reference.name} in the ${pct}% of it that was read`);
  else bits.push(`${real.length === 1 ? "One difference" : `${real.length} differences`} from ${result.reference.name}`);
  if (shaky) bits.push(`${shaky === 1 ? "one place" : `${shaky} places`} where a single read disagrees with the others`);
  if (missed.length) bits.push(`${missed.length === 1 ? `${name(missed[0])} was` : `${missed.length} features were`} not read at all`);
  else if (result.gaps.length) bits.push(`${(100 - Number(pct)).toFixed(1)}% of the reference was not read`);
  return { ok: !real.length && !missed.length, text: bits.join("; ") + "." };
}

const name = (f) => f.name || f.type || "a feature";
function coveredFeature(coverage, f, n) {
  const start = Math.min(f.start, f.end);
  const end = Math.max(f.start, f.end);
  const spans = f.start >= f.end ? [[f.start, n], [0, f.end]] : [[start, end]];
  for (const [a, b] of spans) for (let i = a; i < b; i++) if (!coverage[i]) return false;
  return true;
}
