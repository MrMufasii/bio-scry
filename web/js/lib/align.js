// Pairwise alignment with affine gaps (Gotoh), and the column statistics an
// alignment view needs. Plain functions, no DOM: they run on the page, in a worker
// and under Node (test/align.test.mjs).
//
// Multiple alignment is MAFFT's job (lib/mafft.js); what is here is for two
// sequences at a time (a Sanger read against a reference, a pair in the alignment
// workspace) and for reading a finished alignment.
import { revcomp } from "../browser/seqtools.js";

export const DNA_SCORES = { match: 5, mismatch: -4, gapOpen: -10, gapExtend: -1 };
// BLOSUM62, for protein pairs
const B62_ORDER = "ARNDCQEGHILKMFPSTWYVBZX*";
const B62_ROWS = [
  "4-1-2-20-2-10-2-1-2-1-1-10-2-1-110-3-20-2-10",
  "-15 0-2-31 0-20-3-220-1-3-2-1-1-3-1-3-1 0-1", // (rows below are built from the table text)
];
// The matrix as the 24x24 of NCBI's BLOSUM62, written out so it needs no parsing of
// signs run together.
const B62_TEXT = `
 4 -1 -2 -2  0 -1 -1  0 -2 -1 -1 -1 -1 -2 -1  1  0 -3 -2  0 -2 -1  0 -4
-1  5  0 -2 -3  1  0 -2  0 -3 -2  2 -1 -3 -2 -1 -1 -3 -2 -3 -1  0 -1 -4
-2  0  6  1 -3  0  0  0  1 -3 -3  0 -2 -3 -2  1  0 -4 -2 -3  3  0 -1 -4
-2 -2  1  6 -3  0  2 -1 -1 -3 -4 -1 -3 -3 -1  0 -1 -4 -3 -3  4  1 -1 -4
 0 -3 -3 -3  9 -3 -4 -3 -3 -1 -1 -3 -1 -2 -3 -1 -1 -2 -2 -1 -3 -3 -2 -4
-1  1  0  0 -3  5  2 -2  0 -3 -2  1  0 -3 -1  0 -1 -2 -1 -2  0  3 -1 -4
-1  0  0  2 -4  2  5 -2  0 -3 -3  1 -2 -3 -1  0 -1 -3 -2 -2  1  4 -1 -4
 0 -2  0 -1 -3 -2 -2  6 -2 -4 -4 -2 -3 -3 -2  0 -2 -2 -3 -3 -1 -2 -1 -4
-2  0  1 -1 -3  0  0 -2  8 -3 -3 -1 -2 -1 -2 -1 -2 -2  2 -3  0  0 -1 -4
-1 -3 -3 -3 -1 -3 -3 -4 -3  4  2 -3  1  0 -3 -2 -1 -3 -1  3 -3 -3 -1 -4
-1 -2 -3 -4 -1 -2 -3 -4 -3  2  4 -2  2  0 -3 -2 -1 -2 -1  1 -4 -3 -1 -4
-1  2  0 -1 -3  1  1 -2 -1 -3 -2  5 -1 -3 -1  0 -1 -3 -2 -2  0  1 -1 -4
-1 -1 -2 -3 -1  0 -2 -3 -2  1  2 -1  5  0 -2 -1 -1 -1 -1  1 -3 -1 -1 -4
-2 -3 -3 -3 -2 -3 -3 -3 -1  0  0 -3  0  6 -4 -2 -2  1  3 -1 -3 -3 -1 -4
-1 -2 -2 -1 -3 -1 -1 -2 -2 -3 -3 -1 -2 -4  7 -1 -1 -4 -3 -2 -2 -1 -2 -4
 1 -1  1  0 -1  0  0  0 -1 -2 -2  0 -1 -2 -1  4  1 -3 -2 -2  0  0  0 -4
 0 -1  0 -1 -1 -1 -1 -2 -2 -1 -1 -1 -1 -2 -1  1  5 -2 -2  0 -1 -1  0 -4
-3 -3 -4 -4 -2 -2 -3 -2 -2 -3 -2 -3 -1  1 -4 -3 -2 11  2 -3 -4 -3 -2 -4
-2 -2 -2 -3 -2 -1 -2 -3  2 -1 -1 -2 -1  3 -3 -2 -2  2  7 -1 -3 -2 -1 -4
 0 -3 -3 -3 -1 -2 -2 -3 -3  3  1 -2  1 -1 -2 -2  0 -3 -1  4 -3 -2 -1 -4
-2 -1  3  4 -3  0  1 -1  0 -3 -4  0 -3 -3 -2  0 -1 -4 -3 -3  4  1 -1 -4
-1  0  0  1 -3  3  4 -2  0 -3 -3  1 -1 -3 -1  0 -1 -3 -2 -2  1  4 -1 -4
 0 -1 -1 -1 -2 -1 -1 -1 -1 -1 -1 -1 -1 -1 -2  0  0 -2 -1 -1 -1 -1 -1 -4
-4 -4 -4 -4 -4 -4 -4 -4 -4 -4 -4 -4 -4 -4 -4 -4 -4 -4 -4 -4 -4 -4 -4  1`;
const B62 = (() => {
  const rows = B62_TEXT.trim().split("\n").map((l) => l.trim().split(/\s+/).map(Number));
  const at = new Int8Array(128 * 128).fill(-4);
  for (let i = 0; i < B62_ORDER.length; i++) {
    for (let j = 0; j < B62_ORDER.length; j++) at[(B62_ORDER.charCodeAt(i) << 7) | B62_ORDER.charCodeAt(j)] = rows[i][j];
  }
  return at;
})();
export const PROTEIN_SCORES = { gapOpen: -11, gapExtend: -1, matrix: "blosum62" };

const NEG = -1e9;
const M_STATE = 0, X_STATE = 1, Y_STATE = 2, START = 3;
/** The largest number of cells an alignment may take (about 12 MB of pointers). */
export const MAX_CELLS = 16e6;

/**
 * Align two sequences with affine gaps (Gotoh: a gap of n costs gapOpen + (n-1) x gapExtend).
 * mode: "global" (the whole of both, Needleman-Wunsch), "local" (the best piece of
 * each, Smith-Waterman), or "fit" (the whole of `b` placed inside `a`, which is how
 * a Sanger read is placed against a reference: gaps before and after it cost nothing).
 * @returns {{ a, b, score, identity, matches, mismatches, gaps, columns, aStart, aEnd, bStart, bEnd }}
 *   `a` and `b` are the two rows with "-" for gaps; the starts and ends are the
 *   0-based half-open ranges of the inputs that those rows cover.
 */
export function align(seqA, seqB, opts = {}) {
  const { mode = "global", protein = false } = opts;
  const sc = { ...(protein ? PROTEIN_SCORES : DNA_SCORES), ...opts };
  const A = String(seqA).toUpperCase();
  const B = String(seqB).toUpperCase();
  const n = A.length;
  const m = B.length;
  if (!n || !m) throw new Error("Both sequences need letters to align.");
  if ((n + 1) * (m + 1) > MAX_CELLS) {
    throw new Error(`${n.toLocaleString()} by ${m.toLocaleString()} letters is too much to align in one piece. Align a region instead.`);
  }
  const blosum = protein || sc.matrix === "blosum62";
  const score = blosum
    ? (x, y) => B62[(x.charCodeAt(0) << 7) | y.charCodeAt(0)]
    : (x, y) => (x === "N" || y === "N" ? 0 : x === y ? sc.match : sc.mismatch);
  const open = sc.gapOpen;
  const ext = sc.gapExtend;
  const freeA = mode === "local" || mode === "fit"; // skipping the start or end of A is free
  const freeB = mode === "local";
  const width = m + 1;
  // scores: one row at a time; pointers: the whole grid, one byte per state
  let M = new Float64Array(width);
  let X = new Float64Array(width);
  let Y = new Float64Array(width);
  const pM = new Uint8Array((n + 1) * width);
  const pX = new Uint8Array((n + 1) * width);
  const pY = new Uint8Array((n + 1) * width);
  for (let j = 1; j <= m; j++) {
    M[j] = freeB ? 0 : NEG;
    X[j] = NEG;
    Y[j] = freeB ? NEG : open + ext * (j - 1);
    pM[j] = START;
    pY[j] = Y_STATE;
  }
  M[0] = 0;
  X[0] = NEG;
  Y[0] = NEG;
  let best = { score: NEG, i: 0, j: 0, state: M_STATE };
  const consider = (value, i, j, state) => { if (value > best.score) best = { score: value, i, j, state }; };
  for (let i = 1; i <= n; i++) {
    const prevM = M;
    const prevX = X;
    const prevY = Y;
    M = new Float64Array(width);
    X = new Float64Array(width);
    Y = new Float64Array(width);
    const row = i * width;
    M[0] = freeA ? 0 : NEG;
    X[0] = freeA ? 0 : open + ext * (i - 1);
    Y[0] = NEG;
    pM[row] = START;
    pX[row] = freeA ? START : X_STATE;
    const Ai = A[i - 1];
    for (let j = 1; j <= m; j++) {
      const s = score(Ai, B[j - 1]);
      // M: both letters used, from the best of the three states on the diagonal
      let mv = prevM[j - 1];
      let from = M_STATE;
      if (prevX[j - 1] > mv) { mv = prevX[j - 1]; from = X_STATE; }
      if (prevY[j - 1] > mv) { mv = prevY[j - 1]; from = Y_STATE; }
      mv += s;
      if (mode === "local" && mv < 0) { mv = 0; from = START; }
      M[j] = mv;
      pM[row + j] = from;
      // X: a gap in B (a letter of A against nothing), down a row
      const xOpen = prevM[j] + open;
      const xExt = prevX[j] + ext;
      X[j] = xExt > xOpen ? xExt : xOpen;
      pX[row + j] = xExt > xOpen ? X_STATE : M_STATE;
      // Y: a gap in A (a letter of B against nothing), along the row
      const yOpen = M[j - 1] + open;
      const yExt = Y[j - 1] + ext;
      Y[j] = yExt > yOpen ? yExt : yOpen;
      pY[row + j] = yExt > yOpen ? Y_STATE : M_STATE;
      if (mode === "local") consider(M[j], i, j, M_STATE);
      else if (mode === "fit" && j === m) consider(M[j], i, j, M_STATE);
    }
  }
  if (mode === "global") {
    best = { score: M[m], i: n, j: m, state: M_STATE };
    if (X[m] > best.score) best = { score: X[m], i: n, j: m, state: X_STATE };
    if (Y[m] > best.score) best = { score: Y[m], i: n, j: m, state: Y_STATE };
  }
  if (best.score === NEG) throw new Error("No alignment was found.");
  // walk back from the best cell
  const outA = [];
  const outB = [];
  let i = best.i;
  let j = best.j;
  let state = best.state;
  while (i > 0 || j > 0) {
    if (state === START) break;
    const at = i * width + j;
    if (state === M_STATE) {
      if (i === 0 || j === 0) break;
      outA.push(A[i - 1]);
      outB.push(B[j - 1]);
      const from = pM[at];
      i--; j--;
      if (from === START) break;
      state = from;
    } else if (state === X_STATE) {
      if (i === 0) break;
      // in fit mode the reference outside the read is simply left out
      if (mode === "fit" && j === 0) break;
      outA.push(A[i - 1]);
      outB.push("-");
      const from = pX[at];
      i--;
      if (from === START) break;
      state = from;
    } else {
      if (j === 0) break;
      outA.push("-");
      outB.push(B[j - 1]);
      const from = pY[at];
      j--;
      if (from === START) break;
      state = from;
    }
    if (mode === "fit" && j === 0) break;
  }
  const rowA = outA.reverse().join("");
  const rowB = outB.reverse().join("");
  const stats = alignmentStats(rowA, rowB);
  return { a: rowA, b: rowB, score: best.score, ...stats,
    aStart: i, aEnd: i + rowA.replace(/-/g, "").length, bStart: j, bEnd: j + rowB.replace(/-/g, "").length };
}

/** Matches, mismatches, gaps and identity (over the aligned columns) of two rows. */
export function alignmentStats(rowA, rowB) {
  let matches = 0;
  let mismatches = 0;
  let gaps = 0;
  for (let k = 0; k < rowA.length; k++) {
    const x = rowA[k];
    const y = rowB[k];
    if (x === "-" || y === "-") gaps++;
    else if (x === y) matches++;
    else mismatches++;
  }
  const scored = matches + mismatches;
  return { matches, mismatches, gaps, identity: scored ? matches / scored : 0, columns: rowA.length };
}

/**
 * Where a query sits in a long reference, found by exact k-mers before any
 * alignment (a Sanger read against a chromosome: full dynamic programming over
 * millions of bases would be far too slow).
 * @returns {{ chr, start, end, strand, seeds }|null} a window to align in
 */
export function locate(contigs, query, { k = 14, margin = 0.2, minSeeds = 3, bucket = 500 } = {}) {
  const q = String(query).toUpperCase().replace(/[^ACGT]/g, "N");
  if (q.length < k) return null;
  // the query's k-mers, every k/2 bases, and where each sits in it
  const want = new Map();
  const step = Math.max(1, Math.floor(k / 2));
  for (let i = 0; i + k <= q.length; i += step) {
    const kmer = q.slice(i, i + k);
    if (kmer.includes("N")) continue;
    if (!want.has(kmer)) want.set(kmer, []);
    want.get(kmer).push(i);
  }
  if (!want.size) return null;
  const pad = Math.max(20, Math.round(q.length * margin));
  let best = null;
  for (const c of contigs) {
    const forward = c.seq.toUpperCase();
    for (const strand of [1, -1]) {
      const text = strand === 1 ? forward : revcomp(forward);
      // Seeds agreeing on where the query starts (p - its offset in the query) lie on
      // one diagonal. Count them in coarse buckets, but keep the real extremes, so
      // the window comes from the seeds themselves and not from the bucket's edges.
      const groups = new Map();
      for (let p = 0; p + k <= text.length; p++) {
        const hits = want.get(text.slice(p, p + k));
        if (!hits) continue;
        for (const off of hits) {
          const diag = p - off;
          const key = Math.floor(diag / bucket);
          for (const kk of [key, key - 1]) { // a cluster across a boundary still gathers in one
            let g = groups.get(kk);
            if (!g) groups.set(kk, (g = { n: 0, lo: Infinity, hi: -Infinity }));
            g.n++;
            if (diag < g.lo) g.lo = diag;
            if (diag > g.hi) g.hi = diag;
          }
        }
      }
      for (const g of groups.values()) {
        if (best && g.n <= best.seeds) continue;
        const from = Math.max(0, g.lo - pad);
        const to = Math.min(text.length, g.hi + q.length + pad);
        best = { chr: c.name, strand, seeds: g.n, window: text.slice(from, to), windowStart: from,
          start: strand === 1 ? from : forward.length - to, end: strand === 1 ? to : forward.length - from };
      }
    }
  }
  return best && best.seeds >= minSeeds ? best : null;
}

/** Column statistics of a finished alignment: the consensus and how conserved each column is. */
export function columns(rows, { threshold = 0.7, protein = false } = {}) {
  const width = Math.max(0, ...rows.map((r) => r.seq.length));
  const out = [];
  for (let i = 0; i < width; i++) {
    const counts = new Map();
    let total = 0;
    for (const r of rows) {
      const ch = (r.seq[i] || "-").toUpperCase();
      if (ch === "-" || ch === ".") { counts.set("-", (counts.get("-") || 0) + 1); continue; }
      counts.set(ch, (counts.get(ch) || 0) + 1);
      total++;
    }
    let top = "";
    let topN = 0;
    for (const [ch, n] of counts) if (ch !== "-" && n > topN) { top = ch; topN = n; }
    const identical = total > 0 && topN === total && counts.get("-") === undefined;
    out.push({ consensus: total && topN / total >= threshold ? top : protein ? "x" : "n", top, support: total ? topN / total : 0,
      gaps: counts.get("-") || 0, identical, total });
  }
  return out;
}

/** The consensus of an alignment as a string. */
export const consensusOf = (rows, opts) => columns(rows, opts).map((c) => c.consensus).join("");

/** Pairwise identity of every pair of rows: a square matrix of percentages. */
export function identityMatrix(rows) {
  const n = rows.length;
  const out = Array.from({ length: n }, () => new Float64Array(n));
  for (let i = 0; i < n; i++) {
    out[i][i] = 100;
    for (let j = i + 1; j < n; j++) {
      const { identity } = alignmentStats(rows[i].seq, rows[j].seq);
      out[i][j] = out[j][i] = identity * 100;
    }
  }
  return out;
}

// --- tidying a finished alignment -------------------------------------------------------
// An alignment straight out of an aligner has ragged ends, where only one or two
// sequences reach, and columns that are mostly gap because one sequence has an insertion
// nobody else does. Both are honest output and both make the picture harder to read, so
// they are cut here — never silently: every function below says how many columns it took
// and the caller is expected to say so too.

/** How many rows have a letter (not a gap) in each column. */
export function coverage(rows) {
  const width = Math.max(0, ...rows.map((r) => r.seq.length));
  const out = new Int32Array(width);
  for (const r of rows) for (let i = 0; i < width; i++) { const c = r.seq[i]; if (c && c !== "-" && c !== ".") out[i]++; }
  return out;
}

/**
 * Where the alignment really starts and ends: the first and last column that at least
 * `minRows` of the sequences reach.
 * @returns {{ from: number, to: number }} half-open, in columns
 */
export function raggedEnds(rows, { fraction = 0.5 } = {}) {
  const cov = coverage(rows);
  const need = Math.max(1, Math.ceil(rows.length * fraction));
  let from = 0;
  let to = cov.length;
  while (from < to && cov[from] < need) from++;
  while (to > from && cov[to - 1] < need) to--;
  return { from, to };
}

/** The columns that are mostly gap: more than `maxGaps` of the rows have none. */
export function gappyColumns(rows, { maxGaps = 0.5 } = {}) {
  const cov = coverage(rows);
  const out = [];
  for (let i = 0; i < cov.length; i++) if (1 - cov[i] / rows.length > maxGaps) out.push(i);
  return out;
}

/**
 * The alignment with some columns taken out.
 * `drop` is a set or array of column indices; `keep` a half-open range to stay inside.
 * @returns {{ rows, removed: number, width: number }}
 */
export function trimColumns(rows, { drop = [], keep = null } = {}) {
  const width = Math.max(0, ...rows.map((r) => r.seq.length));
  const gone = drop instanceof Set ? drop : new Set(drop);
  const from = keep ? Math.max(0, keep.from) : 0;
  const to = keep ? Math.min(width, keep.to) : width;
  const take = [];
  for (let i = from; i < to; i++) if (!gone.has(i)) take.push(i);
  const out = rows.map((r) => ({ ...r, seq: take.map((i) => r.seq[i] || "-").join("") }));
  return { rows: out, removed: width - take.length, width: take.length };
}

/** A row with nothing left in it after trimming is no longer a sequence. */
export const emptyRows = (rows) => rows.filter((r) => !/[^-.]/.test(r.seq)).map((r) => r.name);
