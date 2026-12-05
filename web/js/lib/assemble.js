// Joining Sanger reads into a contig.
//
// A handful of reads off a plasmid or a PCR product, overlapping each other, with the
// ends already trimmed: what is wanted is one sequence, a picture of which read covers
// what, and — the part that actually matters at the bench — a list of the places where
// the reads disagree, so they can be looked at on the chromatogram before the sequence
// is believed.
//
// How it works: each read is aligned to the contig as it stands so far, best first, and
// the alignment is merged in column by column. That is progressive alignment, the same
// idea as CAP3 and Phrap at their simplest, without their repeat handling — with five
// reads off one plasmid that is enough, and with a thousand reads off a genome it is the
// wrong tool entirely (use an assembler; this app has two).
//
// A base is called by the quality-weighted majority of the reads covering it, and a
// column where the reads disagree is reported whether or not the majority is clear.
//
// DOM-free: it runs on the page, in a worker and under Node (test/assemble.test.mjs).
import { revcomp } from "../browser/seqtools.js";
import { align } from "./align.js";

export const DEFAULTS = {
  minOverlap: 25,       // columns of real sequence shared before two reads are joined
  minIdentity: 0.9,     // over those columns
  minQuality: 15,       // a base below this is not trusted to settle a disagreement
  ambiguous: "n",
};

/**
 * Assemble reads into one contig.
 * `reads` is `[{ name, seq, qual? }]`; `qual` is a per-base array, as a trace file gives.
 *
 * @returns {{ seq, rows, columns, placed, unplaced, disagreements, width }}
 *   `rows` are the reads as aligned rows of the same width; `columns` carries the call,
 *   the depth and whether the reads disagreed; `unplaced` names the reads that did not
 *   overlap anything.
 */
export function assemble(reads, opts = {}) {
  const o = { ...DEFAULTS, ...opts };
  const clean = reads.map((r) => ({ name: r.name, seq: String(r.seq || "").toUpperCase().replace(/[^ACGTN]/g, "N"), qual: r.qual || null }))
    .filter((r) => r.seq.length >= o.minOverlap);
  if (!clean.length) return { seq: "", rows: [], columns: [], placed: [], unplaced: reads.map((r) => r.name), disagreements: [], width: 0 };

  // the longest read starts the contig; it is the one with the most to offer
  const order = clean.slice().sort((a, b) => b.seq.length - a.seq.length);
  const first = order.shift();
  let rows = [{ name: first.name, seq: first.seq, qual: expand(first.qual, first.seq), strand: 1 }];
  const unplaced = [];
  let rest = order;

  while (rest.length) {
    let best = null;
    const consensus = callColumns(rows, o).map((c) => c.base).join("");
    for (const read of rest) {
      for (const strand of [1, -1]) {
        const seq = strand === 1 ? read.seq : revcomp(read.seq);
        const qual = strand === 1 ? expand(read.qual, read.seq) : expand(read.qual, read.seq).slice().reverse();
        const r = findOverlap(consensus, seq, o);
        if (!r) continue;
        if (!best || r.score > best.r.score) best = { read, strand, seq, qual, r };
      }
    }
    if (!best) { unplaced.push(...rest.map((x) => x.name)); break; }
    rows = merge(rows, best);
    rest = rest.filter((x) => x !== best.read);
  }

  // Which way round the contig is given is arbitrary, so it is given the way the first
  // read was handed in: that is the one the person was looking at when they asked.
  const anchor = rows.find((r) => r.name === clean[0].name) || rows[0];
  if (anchor.strand === -1) rows = flip(rows);

  const columns = callColumns(rows, o);
  const disagreements = columns.map((c, i) => ({ ...c, at: i })).filter((c) => c.disagrees);
  return {
    seq: columns.map((c) => c.base).filter((b) => b !== "-").join(""),
    rows: rows.map((r) => ({ name: r.name, seq: r.seq, strand: r.strand,
      start: r.seq.search(/[^-]/), end: r.seq.length - [...r.seq].reverse().join("").search(/[^-]/) })),
    columns, width: columns.length, disagreements,
    placed: rows.map((r) => r.name),
    unplaced,
  };
}

/**
 * Where a read sits on the contig, if it sits on it at all.
 *
 * Not a local alignment of the whole pair: Smith-Waterman asked to align a read to a
 * contig they share forty bases with will happily return a three-hundred-column,
 * seventy-per-cent alignment that scores better and means nothing. Exact k-mers decide
 * where the read goes first, and only the two pieces that actually overlap are aligned —
 * end to end, so the answer is about the overlap and not about how far the aligner could
 * stretch a gap.
 */
export function findOverlap(contig, read, opts = {}) {
  const o = { ...DEFAULTS, ...opts };
  const k = Math.min(14, Math.max(8, Math.floor(o.minOverlap / 2)));
  if (contig.length < k || read.length < k) return null;
  const where = new Map();
  for (let i = 0; i + k <= contig.length; i++) {
    const kmer = contig.slice(i, i + k);
    if (kmer.includes("N")) continue;
    let at = where.get(kmer);
    if (!at) where.set(kmer, (at = []));
    if (at.length < 6) at.push(i);
  }
  const votes = new Map();
  for (let j = 0; j + k <= read.length; j++) {
    const at = where.get(read.slice(j, j + k));
    if (!at) continue;
    for (const i of at) votes.set(i - j, (votes.get(i - j) || 0) + 1);
  }
  if (!votes.size) return null;
  // the diagonals with the most seeds, and their neighbours, since an indel moves one
  const best = [...votes.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4);
  let out = null;
  for (const [diag] of best) {
    const aFrom = Math.max(0, diag);
    const bFrom = Math.max(0, -diag);
    const span = Math.min(contig.length - aFrom, read.length - bFrom);
    if (span < o.minOverlap) continue;
    const aWin = contig.slice(aFrom, aFrom + span);
    const bWin = read.slice(bFrom, bFrom + span);
    let r;
    try { r = align(aWin, bWin, { mode: "global" }); } catch { continue; }
    if (!r) continue;
    const shared = r.matches + r.mismatches;
    if (shared < o.minOverlap || r.identity < o.minIdentity) continue;
    if (!out || r.score > out.score) {
      out = { score: r.score, identity: r.identity, matches: r.matches, mismatches: r.mismatches, gaps: r.gaps,
        a: r.a, b: r.b, aStart: aFrom, aEnd: aFrom + span, bStart: bFrom, bEnd: bFrom + span, shared };
    }
  }
  return out;
}

const COMP = { A: "T", C: "G", G: "C", T: "A", N: "N", "-": "-" };
/** The whole pile turned round, gaps and qualities with it. */
function flip(rows) {
  return rows.map((r) => ({ ...r, strand: r.strand === -1 ? 1 : -1,
    seq: [...r.seq].reverse().map((c) => COMP[c] || "N").join(""),
    qual: Array.from(r.qual).reverse() }));
}

/** A quality per base, or a flat one when the read brought none. */
function expand(qual, seq) {
  if (qual && qual.length === seq.length) return Array.from(qual);
  return new Array(seq.length).fill(40);
}

/**
 * Put one read into the rows, keeping every row the same width.
 * Where the read has a base the contig does not, a column is opened in every row.
 */
function merge(rows, { read, strand, seq, qual, r }) {
  const width = rows[0].seq.length;
  // the alignment covers consensus [aStart, aEnd) and read [bStart, bEnd)
  const head = r.bStart;                       // read bases hanging off the 5' end
  const tail = seq.length - r.bEnd;            // and off the 3' end
  const out = rows.map((x) => ({ ...x, seq: "", qual: [] }));
  const fresh = { name: read.name, seq: "", qual: [], strand };
  const put = (ch, q, col) => {
    out.forEach((x, i) => { x.seq += col == null ? "-" : rows[i].seq[col]; x.qual.push(col == null ? 0 : rows[i].qual[col]); });
    fresh.seq += ch;
    fresh.qual.push(q);
  };
  // the read's own 5' overhang, in columns of its own
  for (let i = 0; i < head; i++) put(seq[i], qual[i], null);
  // the contig before the alignment starts
  for (let c = 0; c < r.aStart; c++) put("-", 0, c);
  let col = r.aStart;
  let at = r.bStart;
  for (let i = 0; i < r.a.length; i++) {
    const onContig = r.a[i] !== "-";
    const onRead = r.b[i] !== "-";
    if (onContig) { put(onRead ? seq[at] : "-", onRead ? qual[at] : 0, col); col++; if (onRead) at++; }
    else { put(seq[at], qual[at], null); at++; }      // an insertion in the read: a new column
  }
  for (let c = col; c < width; c++) put("-", 0, c);
  for (let i = 0; i < tail; i++) put(seq[r.bEnd + i], qual[r.bEnd + i], null);
  return [...out, fresh];
}

/**
 * The call for each column: the quality-weighted majority of the reads covering it.
 * A column where two reads with trustworthy bases differ is marked, whatever the majority.
 */
export function callColumns(rows, opts = {}) {
  const o = { ...DEFAULTS, ...opts };
  const width = Math.max(0, ...rows.map((r) => r.seq.length));
  const out = [];
  for (let i = 0; i < width; i++) {
    const weight = new Map();
    let depth = 0;
    let good = new Map();
    for (const r of rows) {
      const ch = r.seq[i];
      if (!ch || ch === "-") continue;
      depth++;
      const q = r.qual?.[i] ?? 40;
      weight.set(ch, (weight.get(ch) || 0) + Math.max(1, q));
      if (q >= o.minQuality && ch !== "N") good.set(ch, (good.get(ch) || 0) + 1);
    }
    let base = "-";
    let top = 0;
    let total = 0;
    for (const [ch, w] of weight) { total += w; if (w > top) { top = w; base = ch; } }
    const tie = [...weight.values()].filter((w) => w === top).length > 1;
    out.push({ base: depth === 0 ? "-" : tie ? o.ambiguous : base, depth,
      support: total ? top / total : 0, disagrees: good.size > 1, calls: [...weight.keys()] });
  }
  return out;
}

/** A contig as FASTA, and the reads under it as an alignment. */
export function toFasta(result, name = "contig") {
  return `>${name} ${result.seq.length} bp from ${result.placed.length} reads\n`
    + (result.seq.match(/.{1,70}/g) || []).join("\n") + "\n";
}
