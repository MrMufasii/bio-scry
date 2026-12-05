// Finding a piece of sequence in a lot of sequence: seeds, then alignment.
//
// The question is "where else does this occur?", asked of a library of plasmids and
// contigs. Full dynamic programming against every sequence would be far too slow, so
// this works the way every sequence search has since FASTA: exact k-mers first, then
// an alignment only where enough of them agree on a diagonal.
//
// It is not BLAST. There is no statistics of extreme values here and no E-value: a hit
// is reported with its identity and how much of the query it covers, and the caller
// decides what is worth looking at. For short, near-exact queries (a feature, a primer,
// a fragment) that is the honest answer; for a remote homology search, use a real
// aligner on a server.
//
// DOM-free: it runs on the page, in a worker and under Node (test/search.test.mjs).
import { revcomp } from "../browser/seqtools.js";
import { align } from "./align.js";

export const DEFAULTS = {
  k: 12,              // seed length; shorter finds more and costs more
  minSeeds: 2,        // seeds that must agree on a diagonal before anything is aligned
  minIdentity: 0.9,   // of the aligned columns
  minCoverage: 0.8,   // of the query
  minColumns: 24,     // an alignment shorter than this says nothing
  maxHits: 200,
  strands: "both",    // "both" | "+" | "-"
};

/**
 * Why the thresholds start high: a local alignment of two unrelated sequences still
 * finds something. In five megabases of random DNA a 600-base query turns up stretches
 * of two hundred-odd columns at 80% identity, which look like hits and are not. Near
 * identity over most of the query is what tells a real match from arithmetic. Lower the
 * thresholds deliberately, and read what comes back with that in mind.
 */

/** The longest query searched in one piece; longer ones are cut up and the pieces chained. */
export const CHUNK = 2000;
/** Longer than this is a genome, not a query: align the two sequences instead. */
export const MAX_QUERY = 2e6;

const clean = (s) => String(s).toUpperCase().replace(/[^ACGTU]/g, "N").replace(/U/g, "T");

/**
 * Where a short query sits in each subject.
 * `subjects` is `[{ id?, name, seq, circular? }]`; a circular subject is searched across
 * its origin as well, and a hit that crosses it comes back with `end > seq.length`.
 *
 * @returns {{ subject, id, name, strand, start, end, length, identity, coverage, score,
 *   qStart, qEnd, mismatches, gaps, crosses, rows: {query, subject} }[]} best first
 */
export function search(subjects, query, opts = {}) {
  const o = { ...DEFAULTS, ...opts };
  const q = clean(query);
  if (q.length < o.k || q.length > MAX_QUERY) return [];
  const seeds = seedMap(q, o.k);
  if (!seeds.size) return [];
  // A long query is cut into pieces and each piece aligned inside the band, but the scan
  // over the subject, and everything after it, is the same for both.
  const pieces = q.length > CHUNK ? split(q, o) : null;
  const hits = [];
  for (const subject of subjects) {
    const n = subject.seq.length;
    if (!n) continue;
    const forward = clean(subject.seq);
    for (const strand of o.strands === "both" ? [1, -1] : [o.strands === "-" ? -1 : 1]) {
      const base = strand === 1 ? forward : revcomp(forward);
      // A circular sequence has no end: carry the start round so a match over the origin
      // is found once, as one hit, rather than as two halves.
      const text = subject.circular && n > q.length ? base + base.slice(0, q.length - 1) : base;
      for (const band of diagonals(text, seeds, o, q.length)) {
        const hit = pieces ? extendPieces(text, q, pieces, band, o) : extend(text, q, band, o);
        if (!hit) continue;
        // where the match sits in the subject, always read 5'->3' on the given strand
        const length = hit.tEnd - hit.tStart;
        if (hit.tStart >= n) continue;          // the same hit, found again in the carried-round tail
        const start = strand === 1 ? hit.tStart : ((n - hit.tEnd) % n + n) % n;
        hits.push({ subject, id: subject.id ?? null, name: subject.name, strand: strand === 1 ? "+" : "-",
          start, end: start + length, length, crosses: start + length > n,
          identity: hit.identity, coverage: hit.coverage, score: hit.score,
          qStart: hit.qStart, qEnd: hit.qEnd, mismatches: hit.mismatches, gaps: hit.gaps,
          pieces: hit.pieces || 1, rows: hit.rowQ ? { query: hit.rowQ, subject: hit.rowT } : null });
      }
    }
  }
  return prune(hits).slice(0, o.maxHits);
}

/** Every place a query occurs exactly, and nothing else: far cheaper than `search`. */
export function exactMatches(subjects, query, { strands = "both", max = 1000 } = {}) {
  const q = clean(query);
  const out = [];
  if (!q.length || q.includes("N")) return out;
  for (const subject of subjects) {
    const n = subject.seq.length;
    const forward = clean(subject.seq);
    for (const strand of strands === "both" ? [1, -1] : [strands === "-" ? -1 : 1]) {
      const base = strand === 1 ? forward : revcomp(forward);
      const text = subject.circular && n > q.length ? base + base.slice(0, q.length - 1) : base;
      for (let at = text.indexOf(q); at >= 0 && out.length < max; at = text.indexOf(q, at + 1)) {
        if (at >= n) break;
        const start = strand === 1 ? at : ((n - (at + q.length)) % n + n) % n;
        out.push({ subject, id: subject.id ?? null, name: subject.name, strand: strand === 1 ? "+" : "-",
          start, end: start + q.length, length: q.length, crosses: start + q.length > n, identity: 1, coverage: 1 });
      }
    }
  }
  return out;
}

// --- the parts ------------------------------------------------------------------------------

/** The query's k-mers and where each one sits in it. */
function seedMap(q, k) {
  const want = new Map();
  const step = q.length > 20000 ? Math.max(1, Math.floor(k / 2)) : 1;
  for (let i = 0; i + k <= q.length; i += step) {
    const kmer = q.slice(i, i + k);
    if (kmer.includes("N")) continue;
    let at = want.get(kmer);
    if (!at) want.set(kmer, (at = []));
    // a k-mer repeated all over the query says nothing about where it sits
    if (at.length < 8) at.push(i);
  }
  return want;
}

/**
 * Diagonals of the dynamic-programming matrix that enough seeds agree on.
 * A gapless match lies on one diagonal (text position minus query offset); indels shift
 * it, so nearby diagonals are gathered into one band.
 */
function diagonals(text, seeds, o, qLen) {
  const k = o.k;
  const counts = new Map();
  for (let p = 0; p + k <= text.length; p++) {
    const at = seeds.get(text.slice(p, p + k));
    if (!at) continue;
    for (const off of at) {
      const diag = p - off;
      let g = counts.get(diag);
      if (!g) counts.set(diag, (g = { n: 0, lo: p, hi: p + k, dlo: diag, dhi: diag }));
      g.n++;
      if (p < g.lo) g.lo = p;
      if (p + k > g.hi) g.hi = p + k;
    }
  }
  if (!counts.size) return [];
  // Gather neighbouring diagonals: an indel of m bases moves the match m diagonals over,
  // so a query that may carry an indel of a quarter its length still gathers in one band.
  const slack = Math.min(2000, Math.max(16, Math.round(qLen * 0.3)));
  const bands = [];
  for (const diag of [...counts.keys()].sort((a, b) => a - b)) {
    const g = counts.get(diag);
    const last = bands[bands.length - 1];
    if (last && diag - last.diag <= slack && diag - last.dlo <= 4000) {
      last.n += g.n;
      last.diag = diag;
      last.dhi = diag;
      if (g.lo < last.lo) last.lo = g.lo;
      if (g.hi > last.hi) last.hi = g.hi;
    } else bands.push({ diag, n: g.n, lo: g.lo, hi: g.hi, dlo: diag, dhi: diag });
  }
  // A long query that really is here agrees on thousands of seeds, so asking for more of
  // them keeps the chance bands — and the alignment each one would cost — out of the way.
  const need = Math.max(o.minSeeds, Math.floor(qLen / 500));
  return bands.filter((b) => b.n >= need).sort((a, b) => b.n - a.n).slice(0, qLen > CHUNK ? 8 : 60);
}

/** Align the query to the window a band points at, and judge the result. */
function extend(text, q, band, o) {
  const pad = Math.max(20, Math.round(q.length * 0.2));
  const from = Math.max(0, band.lo - pad);
  const to = Math.min(text.length, band.hi + pad);
  const window = text.slice(from, to);
  if (!window) return null;
  const r = align(window, q, { mode: "local" });
  if (!r || !r.columns) return null;
  const coverage = (r.bEnd - r.bStart) / q.length;
  if (r.identity < o.minIdentity || coverage < o.minCoverage) return null;
  if (r.matches + r.mismatches < Math.min(o.minColumns, q.length)) return null;
  return { tStart: from + r.aStart, tEnd: from + r.aEnd, qStart: r.bStart, qEnd: r.bEnd,
    identity: r.identity, coverage, score: r.score, mismatches: r.mismatches, gaps: r.gaps,
    rowT: r.a, rowQ: r.b };
}

/**
 * Where a hit sits, as intervals inside the subject: one, or two when it crosses the
 * origin. Overlap has to be judged this way or a hit over the origin and the piece of
 * it that lies after the origin look like two different places.
 */
const intervals = (h) => {
  const n = h.subject.seq.length;
  return h.end <= n ? [[h.start, h.end]] : [[h.start, n], [0, h.end - n]];
};

/**
 * A long query, in pieces.
 *
 * Aligning ten kilobases against the window it might sit in is a hundred million cells of
 * dynamic programming, so the query is cut into pieces of a couple of kilobases and each
 * is aligned where the band says it should fall. The pieces that land end to end are the
 * match; an insertion or deletion between two of them shows as a step in the chain rather
 * than breaking it, and a piece that falls in a patch of poorer sequence is stepped over.
 */
function extendPieces(text, q, pieces, band, o) {
  const placed = [];
  let skipped = 0;
  for (const piece of pieces) {
    // Where this piece should fall: after the piece before it, or — for the first piece
    // placed — on the diagonals the seeds agreed on. The window is kept to a few times
    // the piece so the alignment stays a few million cells however wide the band was.
    const slack = Math.max(200, Math.round((piece.text.length + skipped) * 0.3));
    const prev = placed[placed.length - 1];
    const guess = prev ? prev.tEnd + skipped : piece.at + band.dlo;
    const spread = prev ? 0 : band.dhi - band.dlo;
    const from = Math.max(0, Math.min(guess - slack, text.length));
    const to = Math.max(from, Math.min(text.length, guess + piece.text.length + spread + slack,
      from + 3 * piece.text.length + 600));
    const base = from;
    const window = text.slice(from, to);
    if (window.length < o.k) { skipped += piece.text.length; continue; }
    const r = align(window, piece.text, { mode: "local" });
    const cover = r && r.columns ? (r.bEnd - r.bStart) / piece.text.length : 0;
    if (!r || r.identity < o.minIdentity || cover < Math.min(o.minCoverage, 0.6)) {
      skipped += piece.text.length;
      if (skipped > 2.5 * CHUNK) break;      // two pieces in a row missing: not this place
      continue;
    }
    placed.push({ tStart: base + r.aStart, tEnd: base + r.aEnd, qStart: piece.at + r.bStart, qEnd: piece.at + r.bEnd,
      identity: r.identity, score: r.score, mismatches: r.mismatches, gaps: r.gaps });
    skipped = 0;
  }
  if (!placed.length) return null;
  const cols = placed.reduce((a, p) => a + (p.qEnd - p.qStart), 0);
  const identity = cols ? placed.reduce((a, p) => a + (p.qEnd - p.qStart) * p.identity, 0) / cols : 0;
  const coverage = cols / q.length;
  if (identity < o.minIdentity || coverage < o.minCoverage) return null;
  return { tStart: placed[0].tStart, tEnd: placed[placed.length - 1].tEnd,
    qStart: placed[0].qStart, qEnd: placed[placed.length - 1].qEnd,
    identity, coverage, score: placed.reduce((a, p) => a + p.score, 0),
    mismatches: placed.reduce((a, p) => a + p.mismatches, 0), gaps: placed.reduce((a, p) => a + p.gaps, 0),
    pieces: placed.length, rowQ: null, rowT: null };
}

/** The query cut into pieces, each with where it starts in the query. */
function split(q, o) {
  const pieces = [];
  for (let i = 0; i < q.length; i += CHUNK) {
    const text = q.slice(i, i + CHUNK);
    if (text.length < Math.max(o.k, 100) && pieces.length) pieces[pieces.length - 1].text += text;
    else pieces.push({ at: i, text });
  }
  return pieces;
}

/** One hit per place: bands overlapping on the same strand of the same subject are the same match. */
function prune(hits) {
  const out = [];
  for (const h of hits.sort((a, b) => b.score - a.score || b.identity - a.identity)) {
    const mine = intervals(h);
    const same = out.some((x) => x.subject === h.subject && x.strand === h.strand
      && intervals(x).some(([xs, xe]) => mine.some(([hs, he]) => hs < xe && xs < he)));
    if (!same) out.push(h);
  }
  return out.sort((a, b) => b.score - a.score || a.start - b.start);
}
