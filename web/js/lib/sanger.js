// Sanger assembly: trimming reads, joining them into contigs, and the contig as an
// editable document.
//
// A contig is a set of rows over shared columns. Each row is one read, placed at a
// column (`offset`) and running along `idx`, one entry per column: the call in the trace
// file that sits there (an index into the trace's own bases), or -1 for a gap. Edits
// never change `idx`: they sit beside it in `over` (column within the row -> letter, or
// "-" for a deleted call), so the original call is always one lookup away.
//
// Reads are aligned with a banded alignment around the diagonal their shared k-mers
// point at, with free end gaps, so an overlap has to run off the end of one of the two
// sequences, as real overlaps do. De novo assembly lays reads out greedily from their
// best overlaps, then aligns them one at a time to the consensus as it stands.
//
// No DOM and no imports: it runs on the page, in a worker and under Node
// (test/sanger.test.mjs).

export const TRIM_DEFAULTS = { window: 10, minQ: 20, maxN: 1, minLength: 50 };
export const ASM_DEFAULTS = { minOverlap: 30, minIdentity: 0.85, k: 12, ratio: 0.7, lowQ: 20 };

const COMP = { A: "T", C: "G", G: "C", T: "A", N: "N", "-": "-", R: "Y", Y: "R", S: "S", W: "W", K: "M", M: "K",
  B: "V", V: "B", D: "H", H: "D" };
export const comp = (c) => COMP[c] || "N";
export function revcomp(s) {
  let o = "";
  for (let i = s.length - 1; i >= 0; i--) o += comp(s[i]);
  return o;
}
const BIT = { A: 1, C: 2, G: 4, T: 8 };
const IUPAC = ["N", "A", "C", "M", "G", "R", "S", "V", "T", "W", "Y", "H", "K", "D", "B", "N"];
const ACGT = "ACGT";
const isBase = (c) => c === "A" || c === "C" || c === "G" || c === "T";

// --- trimming ------------------------------------------------------------------------------

/**
 * The good middle of a read: from each end, the first window of `window` calls whose
 * mean quality reaches `minQ` and which holds no more than `maxN` calls that are not
 * A, C, G or T. A read with no quality values is trimmed on the calls alone.
 * Returns { start, end } over the calls (0-based, half-open); empty if nothing passes.
 */
export function qualityTrim(bases, quality, opts = {}) {
  const o = { ...TRIM_DEFAULTS, ...opts };
  const n = bases.length;
  if (!n) return { start: 0, end: 0 };
  const w = Math.max(1, Math.min(Math.round(o.window), n));
  const bad = new Int32Array(n + 1);
  const qs = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) {
    bad[i + 1] = bad[i] + (isBase(bases[i]) ? 0 : 1);
    qs[i + 1] = qs[i] + (quality ? quality[i] : 0);
  }
  const good = (from) => bad[from + w] - bad[from] <= o.maxN && (!quality || (qs[from + w] - qs[from]) / w >= o.minQ);
  let start = -1;
  for (let i = 0; i + w <= n; i++) if (good(i)) { start = i; break; }
  if (start < 0) return { start: 0, end: 0 };
  let end = start;
  for (let i = n - w; i >= start; i--) if (good(i)) { end = i + w; break; }
  // the window passes as a whole; the weak or uncalled calls at its outer edge still go
  const weak = (i) => !isBase(bases[i]) || (quality && quality[i] < o.minQ);
  while (start < end && weak(start)) start++;
  while (end > start && weak(end - 1)) end--;
  return { start, end };
}

/**
 * Cut vector or primer sequence off the ends of a read's clear range. Any stretch of the
 * read that shares k-mers with one of `vectors` (either strand) and reaches within `edge`
 * calls of an end is cut away with everything outside it.
 */
export function vectorTrim(bases, clip, vectors, { k = 12, edge = 30, gap = 4 } = {}) {
  let { start, end } = clip;
  const n = end - start;
  if (!vectors?.length || n <= 0) return { start, end };
  const marked = new Uint8Array(n);
  const text = bases.slice(start, end).toUpperCase();
  for (const v of vectors) {
    const V = String(v || "").toUpperCase().replace(/[^ACGTN]/g, "");
    const kk = Math.max(8, Math.min(k, V.length - 2));
    if (V.length < kk || n < kk) continue;
    const set = new Set();
    for (const s of [V, revcomp(V)]) for (let i = 0; i + kk <= s.length; i++) set.add(s.slice(i, i + kk));
    for (let i = 0; i + kk <= n; i++) if (set.has(text.slice(i, i + kk))) marked.fill(1, i, i + kk);
  }
  const runs = [];
  for (let i = 0; i < n;) {
    if (!marked[i]) { i++; continue; }
    let j = i;
    while (j < n && marked[j]) j++;
    const last = runs[runs.length - 1];
    if (last && i - last.end <= gap) last.end = j; else runs.push({ start: i, end: j });
    i = j;
  }
  let s = start;
  let e = end;
  for (const r of runs) {
    if (r.start <= edge) s = Math.max(s, start + r.end);
    if (r.end >= n - edge) e = Math.min(e, start + r.start);
  }
  if (e <= s) return { start: s, end: s };
  return { start: s, end: e };
}

// --- alignment -----------------------------------------------------------------------------

const NEG = -1e9;
const SC = { match: 2, mismatch: -3, gap: -4 };
const score = (x, y) => (isBase(x) && isBase(y) ? (x === y ? SC.match : SC.mismatch) : 0);

/** Where each k-mer of `s` sits (at most `cap` places each). */
export function kmerIndex(s, k, cap = 16) {
  const idx = new Map();
  for (let i = 0; i + k <= s.length; i++) {
    const w = s.slice(i, i + k);
    if (!/^[ACGT]+$/.test(w)) continue;
    let at = idx.get(w);
    if (!at) idx.set(w, (at = []));
    if (at.length < cap) at.push(i);
  }
  return idx;
}

/** The diagonal (position in the indexed sequence minus position in `q`) most k-mers agree on. */
export function bestDiagonal(idx, q, k, minVotes = 2) {
  const votes = new Map();
  for (let j = 0; j + k <= q.length; j++) {
    const at = idx.get(q.slice(j, j + k));
    if (!at) continue;
    for (const i of at) votes.set(i - j, (votes.get(i - j) || 0) + 1);
  }
  let best = null;
  for (const [diag, n] of votes) if (n >= minVotes && (!best || n > best.votes)) best = { diag, votes: n };
  return best;
}

/**
 * Align `b` to `a` with free end gaps (an overlap, or one inside the other), only within
 * `band` of the diagonal `diag` (where b[0] is expected in `a`). Ops: M both, D a only,
 * I b only. Returns null when nothing aligns.
 */
export function bandAlign(a, b, diag, band) {
  const n = a.length;
  const m = b.length;
  if (!n || !m) return null;
  const W = 2 * band + 1;
  const iLo = Math.max(0, diag - band);
  const iHi = Math.min(n, m + diag + band);
  if (iLo > iHi) return null;
  const rows = iHi - iLo + 1;
  const H = new Int32Array(rows * W).fill(NEG);
  const P = new Uint8Array(rows * W);
  let best = { s: NEG, i: -1, j: -1 };
  for (let i = iLo; i <= iHi; i++) {
    const r = (i - iLo) * W;
    const jLo = Math.max(0, i - diag - band);
    const jHi = Math.min(m, i - diag + band);
    for (let j = jLo; j <= jHi; j++) {
      const d = j - i + diag + band;
      let v;
      let p = 0;
      if (i === 0 || j === 0) v = 0;
      else {
        v = NEG;
        if (i - 1 >= iLo) {
          const x = H[r - W + d];
          if (x > NEG) { v = x + score(a[i - 1], b[j - 1]); p = 1; }
          if (d + 1 < W) {
            const y = H[r - W + d + 1];
            if (y > NEG && y + SC.gap > v) { v = y + SC.gap; p = 2; }
          }
        }
        if (d - 1 >= 0 && j - 1 >= jLo) {
          const z = H[r + d - 1];
          if (z > NEG && z + SC.gap > v) { v = z + SC.gap; p = 3; }
        }
      }
      H[r + d] = v;
      P[r + d] = p;
      if ((i === n || j === m) && v > best.s && (i > 0 && j > 0)) best = { s: v, i, j };
    }
  }
  if (best.i < 0) return null;
  const ops = [];
  let i = best.i;
  let j = best.j;
  let matches = 0;
  let mismatches = 0;
  let gaps = 0;
  let unknown = 0;
  while (i > 0 && j > 0) {
    const d = j - i + diag + band;
    const p = P[(i - iLo) * W + d];
    if (p === 0) break;
    if (p === 1) {
      const x = a[i - 1];
      const y = b[j - 1];
      if (!isBase(x) || !isBase(y)) unknown++; else if (x === y) matches++; else mismatches++;
      ops.push("M"); i--; j--;
    } else if (p === 2) { ops.push("D"); gaps++; i--; } else { ops.push("I"); gaps++; j--; }
  }
  ops.reverse();
  const cols = ops.length;
  const scored = cols - unknown;
  return { i0: i, j0: j, i1: best.i, j1: best.j, ops: ops.join(""), score: best.s, matches, mismatches, gaps, cols,
    identity: scored > 0 ? matches / scored : 0 };
}

const bandFor = (m) => Math.round(16 + 0.03 * m);

/** Align `b` onto `a` where their k-mers say, or null. */
export function overlap(a, b, o = {}) {
  const k = o.k || ASM_DEFAULTS.k;
  const idx = o.index || kmerIndex(a, k);
  const d = bestDiagonal(idx, b, k);
  if (!d) return null;
  return bandAlign(a, b, d.diag, o.band || bandFor(Math.min(a.length, b.length)));
}

// --- the contig as columns ---------------------------------------------------------------

/** The letter a row shows in one of its cells (k = column - offset). */
export function cellBase(row, k, reads) {
  const ov = row.over?.[k];
  if (ov != null) return ov;
  const i = row.idx[k];
  if (i == null || i < 0) return "-";
  const r = reads[row.key];
  if (!r) return "N";
  const b = r.bases[i] || "N";
  return row.strand === -1 ? comp(b) : b;
}
/** The quality behind a cell: edited and inserted calls count as checked (60). */
export function cellQual(row, k, reads) {
  const ov = row.over?.[k];
  if (ov != null) return ov === "-" ? 0 : 60;
  const i = row.idx[k];
  if (i == null || i < 0) return 0;
  const q = reads[row.key]?.qual;
  return q ? q[i] : 20;
}
/** The trace calls a row still uses, as a clip over the trace: { start, end }. */
export function rowClip(row) {
  let lo = Infinity;
  let hi = -Infinity;
  for (const i of row.idx) if (i >= 0) { if (i < lo) lo = i; if (i > hi) hi = i; }
  return lo === Infinity ? { start: 0, end: 0 } : { start: lo, end: hi + 1 };
}

/**
 * The consensus of a contig, column by column: each base weighted by its quality, a gap
 * inside a read weighted like the calls either side of it. Where two bases are both
 * strong (the second at least `ratio` of the first) the call is the IUPAC code for both.
 * Rows marked `ref` (a reference) are left out unless `withRef` is given, and then
 * they weigh 1, so they only decide where no read reaches.
 * @returns {{ base: string[], qual: Uint8Array, depth: Uint16Array, conflict: Uint8Array }}
 */
export function consensus(contig, reads, opts = {}) {
  const o = { ...ASM_DEFAULTS, ...opts };
  const Wd = contig.width;
  const w = new Float64Array(Wd * 5);
  const seen = new Uint8Array(Wd * 5);
  const depth = new Uint16Array(Wd);
  for (const row of contig.rows) {
    if (row.ref && !o.withRef) continue;
    if (!reads[row.key]) continue;
    const len = row.idx.length;
    const bs = new Array(len);
    const qs = new Float64Array(len);
    for (let k = 0; k < len; k++) { bs[k] = cellBase(row, k, reads); qs[k] = row.ref ? 1 : cellQual(row, k, reads); }
    // a gap weighs what the calls either side of it do (the lesser)
    const left = new Float64Array(len);
    let last = 0;
    for (let k = 0; k < len; k++) { if (bs[k] !== "-") last = qs[k]; left[k] = last; }
    last = 0;
    for (let k = len - 1; k >= 0; k--) {
      if (bs[k] !== "-") last = qs[k];
      else qs[k] = Math.min(left[k], last);
    }
    for (let k = 0; k < len; k++) {
      const col = row.offset + k;
      if (col < 0 || col >= Wd) continue;
      const b = bs[k];
      const code = b === "-" ? 4 : BIT[b] ? "ACGT".indexOf(b) : -1;
      if (!row.ref) depth[col]++;
      if (code < 0) continue;
      w[col * 5 + code] += Math.max(1, qs[k]);
      if (!row.ref) seen[col * 5 + code] = 1;
    }
  }
  const base = new Array(Wd);
  const qual = new Uint8Array(Wd);
  const conflict = new Uint8Array(Wd);
  for (let c = 0; c < Wd; c++) {
    const at = c * 5;
    let top = -1;
    let tw = 0;
    let total = 0;
    for (let x = 0; x < 5; x++) { total += w[at + x]; if (w[at + x] > tw) { tw = w[at + x]; top = x; } }
    let kinds = 0;
    for (let x = 0; x < 5; x++) kinds += seen[at + x];
    conflict[c] = kinds > 1 ? 1 : 0;
    const ov = contig.over?.[c];
    if (ov != null) { base[c] = ov; qual[c] = ov === "-" ? 0 : 90; continue; }
    if (top < 0) { base[c] = depth[c] ? "N" : "-"; qual[c] = 0; continue; }
    if (top === 4) { base[c] = "-"; qual[c] = Math.max(0, Math.min(90, Math.round(tw - (total - tw)))); continue; }
    let mask = 0;
    for (let x = 0; x < 4; x++) if (w[at + x] >= o.ratio * tw && w[at + x] > 0) mask |= 1 << x;
    if (mask !== 1 << top) { base[c] = IUPAC[mask]; qual[c] = 0; continue; }
    base[c] = ACGT[top];
    qual[c] = Math.max(0, Math.min(90, Math.round(tw - (total - tw))));
  }
  return { base, qual, depth, conflict };
}

/** The consensus as letters to align to, and the column of each letter. */
export function guideOf(contig, reads, opts = {}) {
  const c = consensus(contig, reads, { ...opts, withRef: true });
  let seq = "";
  const map = [];
  for (let i = 0; i < contig.width; i++) {
    const b = c.base[i];
    if (b === "-") continue;
    seq += isBase(b) ? b : "N";
    map.push(i);
  }
  return { seq, map };
}

/** Columns moved: every row and override goes to `to[oldColumn]`; the width is `width`. */
export function remap(contig, to, width) {
  const rows = contig.rows.map((row) => {
    const len = row.idx.length;
    const first = to[row.offset];
    const last = to[row.offset + len - 1];
    const idx = new Array(last - first + 1).fill(-1);
    const over = {};
    for (let k = 0; k < len; k++) {
      const nk = to[row.offset + k] - first;
      idx[nk] = row.idx[k];
      if (row.over?.[k] != null) over[nk] = row.over[k];
    }
    return { ...row, offset: first, idx, over };
  });
  const over = {};
  for (const [c, b] of Object.entries(contig.over || {})) if (to[c] != null) over[to[c]] = b;
  return { ...contig, rows, over, width };
}

/**
 * Join contig B into contig A along an alignment of their guides (`aln` from bandAlign
 * of gA.seq against gB.seq). Columns the alignment pairs become one; the rest are new.
 */
export function mergeContigs(A, B, aln, gA, gB) {
  const toA = new Array(A.width);
  const toB = new Array(B.width);
  let ca = 0;
  let cb = 0;
  let out = 0;
  const emitA = (upTo) => { while (ca <= upTo && ca < A.width) toA[ca++] = out++; };
  const emitB = (upTo) => { while (cb <= upTo && cb < B.width) toB[cb++] = out++; };
  let i = aln.i0;
  let j = aln.j0;
  // whatever hangs off the start: the one that starts earlier goes first
  if (j > 0) { emitB(gB.map[j] - 1); emitA(gA.map[i] - 1); } else { emitA(gA.map[i] - 1); emitB(gB.map[j] - 1); }
  for (const op of aln.ops) {
    if (op === "M") {
      emitA(gA.map[i] - 1);
      emitB(gB.map[j] - 1);
      toA[gA.map[i]] = out;
      toB[gB.map[j]] = out;
      out++;
      ca = gA.map[i] + 1;
      cb = gB.map[j] + 1;
      i++; j++;
    } else if (op === "D") { emitA(gA.map[i]); i++; } else { emitB(gB.map[j]); j++; }
  }
  if (aln.j1 < gB.seq.length) { emitA(A.width - 1); emitB(B.width - 1); } else { emitB(B.width - 1); emitA(A.width - 1); }
  emitA(A.width - 1);
  emitB(B.width - 1);
  const a = remap(A, toA, out);
  const b = remap(B, toB, out);
  return { ...a, rows: [...a.rows, ...b.rows], over: { ...b.over, ...a.over }, width: out };
}

/** A contig of one read, in the given orientation, over the read's clear range. */
export function readContig(key, read, strand) {
  const { start, end } = read.clip;
  const idx = [];
  if (strand === -1) for (let i = end - 1; i >= start; i--) idx.push(i);
  else for (let i = start; i < end; i++) idx.push(i);
  return { name: "", width: idx.length, over: {}, rows: [{ key, strand, offset: 0, idx, over: {} }] };
}
const readText = (read, strand) => {
  const s = read.bases.slice(read.clip.start, read.clip.end).toUpperCase();
  return strand === -1 ? revcomp(s) : s;
};

/**
 * Put one read into a contig, on the strand given (or the better one if `strand` is 0).
 * Returns { contig, aln, strand } or null if the read does not sit on it well enough.
 */
export function placeRead(contig, key, reads, strand = 0, opts = {}) {
  const o = { ...ASM_DEFAULTS, ...opts };
  const read = reads[key];
  if (!read || read.clip.end - read.clip.start < o.k) return null;
  const g = guideOf(contig, reads);
  if (g.seq.length < o.k) return null;
  const index = kmerIndex(g.seq, o.k);
  let best = null;
  for (const s of strand ? [strand] : [1, -1]) {
    const text = readText(read, s);
    const aln = overlap(g.seq, text, { ...o, index });
    if (!aln) continue;
    const cols = aln.matches + aln.mismatches;
    if (cols < Math.min(o.minOverlap, text.length - 1) || aln.identity < o.minIdentity) continue;
    if (!best || aln.score > best.aln.score) best = { aln, s, text };
  }
  if (!best) return null;
  const B = readContig(key, read, best.s);
  const gB = { seq: best.text, map: B.rows[0].idx.map((_, k) => k) };
  return { contig: mergeContigs(contig, B, best.aln, g, gB), aln: best.aln, strand: best.s };
}

/** Drop the columns nobody covers at the ends, so the contig starts at column 0. */
export function normalize(contig) {
  if (!contig.rows.length) return { ...contig, width: 0, over: {} };
  let lo = Infinity;
  let hi = 0;
  for (const r of contig.rows) { lo = Math.min(lo, r.offset); hi = Math.max(hi, r.offset + r.idx.length); }
  const to = [];
  for (let c = 0; c < contig.width; c++) to[c] = c - lo;
  const out = remap(contig, to, hi - lo);
  for (const k of Object.keys(out.over)) if (k < 0 || k >= out.width) delete out.over[k];
  return out;
}

/** The whole contig turned round: every read swaps strand. */
export function flipContig(contig) {
  const W = contig.width;
  const rows = contig.rows.map((r) => {
    const len = r.idx.length;
    const over = {};
    for (const [k, b] of Object.entries(r.over || {})) over[len - 1 - k] = comp(b);
    return { ...r, strand: -r.strand, offset: W - (r.offset + len), idx: r.idx.slice().reverse(), over };
  });
  const over = {};
  for (const [c, b] of Object.entries(contig.over || {})) over[W - 1 - c] = comp(b);
  return { ...contig, rows, over };
}

// --- assembly ------------------------------------------------------------------------------

/**
 * Assemble reads de novo. `reads` is { key: { bases, qual, clip } }; `order` the keys in
 * the order the person sees them (the first read of each contig reads forward).
 * @returns {{ contigs, unplaced }}
 */
export function assemble(reads, order = Object.keys(reads), opts = {}) {
  const o = { ...ASM_DEFAULTS, ...opts };
  const keys = order.filter((k) => reads[k] && reads[k].clip.end - reads[k].clip.start >= Math.max(o.k * 2, 20));
  const fwd = keys.map((k) => readText(reads[k], 1));
  const index = new Map();
  fwd.forEach((s, r) => {
    for (const [w, at] of kmerIndex(s, o.k, 8)) {
      let list = index.get(w);
      if (!list) index.set(w, (list = []));
      for (const p of at) if (list.length < 24) list.push(r, p);
    }
  });
  // every pair that shares k-mers, both ways round, aligned once
  const edges = [];
  for (let j = 0; j < keys.length; j++) {
    for (const strand of [1, -1]) {
      const q = strand === 1 ? fwd[j] : revcomp(fwd[j]);
      const votes = new Map();
      for (let p = 0; p + o.k <= q.length; p++) {
        const list = index.get(q.slice(p, p + o.k));
        if (!list) continue;
        for (let x = 0; x < list.length; x += 2) {
          const i = list[x];
          if (i >= j) continue;
          let v = votes.get(i);
          if (!v) votes.set(i, (v = new Map()));
          const d = list[x + 1] - p;
          v.set(d, (v.get(d) || 0) + 1);
        }
      }
      for (const [i, v] of votes) {
        let bestD = 0;
        let bestN = 0;
        for (const [d, n] of v) if (n > bestN) { bestN = n; bestD = d; }
        if (bestN < 2) continue;
        const aln = bandAlign(fwd[i], q, bestD, bandFor(Math.min(fwd[i].length, q.length)));
        if (!aln) continue;
        if (aln.matches + aln.mismatches < o.minOverlap || aln.identity < o.minIdentity) continue;
        edges.push({ i, j, strand, off: aln.i0 - aln.j0, score: aln.score });
      }
    }
  }
  edges.sort((a, b) => b.score - a.score);
  // greedy layout: each read has a group, a strand and a start within it
  const group = keys.map((_, r) => r);
  const strandOf = keys.map(() => 1);
  const pos = keys.map(() => 0);
  const members = keys.map((_, r) => [r]);
  const len = fwd.map((s) => s.length);
  for (const e of edges) {
    const ga = group[e.i];
    const gb = group[e.j];
    if (ga === gb) continue;
    // where read j goes in a's group
    const want = strandOf[e.i] === 1
      ? { strand: e.strand, at: pos[e.i] + e.off }
      : { strand: -e.strand, at: pos[e.i] + len[e.i] - e.off - len[e.j] };
    const flip = strandOf[e.j] !== want.strand;
    const pj = flip ? -(pos[e.j] + len[e.j]) : pos[e.j];
    const shift = want.at - pj;
    for (const r of members[gb]) {
      if (flip) { pos[r] = -(pos[r] + len[r]); strandOf[r] = -strandOf[r]; }
      pos[r] += shift;
      group[r] = ga;
    }
    members[ga].push(...members[gb]);
    members[gb] = [];
  }
  const contigs = [];
  const unplaced = order.filter((k) => !keys.includes(k));
  for (const list of members) {
    if (!list.length) continue;
    if (list.length === 1 && keys.length > 1) { unplaced.push(keys[list[0]]); continue; }
    // the group's first read (in the person's order) reads forward
    const lead = Math.min(...list);
    const turn = strandOf[lead];
    const sorted = list.slice().sort((a, b) => (turn * pos[a] - turn * pos[b]) || ((turn === 1 ? 0 : len[a] - len[b])));
    const placedOrder = turn === 1 ? sorted : list.slice().sort((a, b) => -(pos[a] + len[a]) + (pos[b] + len[b]));
    let contig = readContig(keys[placedOrder[0]], reads[keys[placedOrder[0]]], strandOf[placedOrder[0]] * turn);
    for (const r of placedOrder.slice(1)) {
      const put = placeRead(contig, keys[r], reads, strandOf[r] * turn, o)
        || placeRead(contig, keys[r], reads, 0, { ...o, minIdentity: o.minIdentity - 0.05 });
      if (put) contig = put.contig; else unplaced.push(keys[r]);
    }
    if (contig.rows.length < 2 && keys.length > 1) { unplaced.push(...contig.rows.map((x) => x.key)); continue; }
    contigs.push(normalize(contig));
  }
  contigs.sort((a, b) => b.rows.length - a.rows.length || b.width - a.width);
  contigs.forEach((c, n) => { c.name = `Contig ${n + 1}`; });
  return { contigs, unplaced };
}

/**
 * Assemble reads against a reference: the reference is a row of its own (`ref`), left
 * out of the consensus; each read goes on whichever strand fits it.
 */
export function assembleToReference(ref, reads, order = Object.keys(reads), opts = {}) {
  const o = { ...ASM_DEFAULTS, ...opts };
  const all = { ...reads, "@ref": { bases: ref.seq.toUpperCase(), qual: null, clip: { start: 0, end: ref.seq.length } } };
  let contig = readContig("@ref", all["@ref"], 1);
  contig.rows[0].ref = true;
  contig.name = ref.name || "Reference";
  const unplaced = [];
  for (const key of order) {
    if (!reads[key] || reads[key].clip.end - reads[key].clip.start < o.k * 2) { unplaced.push(key); continue; }
    const put = placeRead(contig, key, all, 0, o);
    if (put) contig = put.contig; else unplaced.push(key);
  }
  return { contigs: [contig], unplaced };
}

// --- edits (each returns the new contig, or null when it does not apply) ---------------------

const rowAt = (contig, r, col) => {
  const row = contig.rows[r];
  if (!row) return null;
  const k = col - row.offset;
  return k >= 0 && k < row.idx.length ? { row, k } : null;
};
const cloneRow = (row) => ({ ...row, idx: row.idx.slice(), over: { ...row.over } });
const withRow = (contig, r, row) => ({ ...contig, rows: contig.rows.map((x, i) => (i === r ? row : x)) });

/** Change the call of a read at a column (back to the original clears the edit). */
export function setBase(contig, r, col, base, reads) {
  const at = rowAt(contig, r, col);
  if (!at || at.row.ref) return null;
  const row = cloneRow(at.row);
  const i = row.idx[at.k];
  const orig = i >= 0 ? (row.strand === -1 ? comp(reads[row.key].bases[i]) : reads[row.key].bases[i]) : "-";
  if (base === orig) delete row.over[at.k]; else row.over[at.k] = base;
  return withRow(contig, r, row);
}
/** Delete a read's call at a column: an inserted base goes; a trace call becomes "-". */
export function deleteBase(contig, r, col) {
  const at = rowAt(contig, r, col);
  if (!at || at.row.ref) return null;
  const row = cloneRow(at.row);
  if (row.idx[at.k] < 0) { if (row.over[at.k] == null) return null; delete row.over[at.k]; } else row.over[at.k] = "-";
  return withRow(contig, r, row);
}
/** Put back what the trace called at a column. */
export function restoreBase(contig, r, col) {
  const at = rowAt(contig, r, col);
  if (!at || at.row.over[at.k] == null) return null;
  const row = cloneRow(at.row);
  delete row.over[at.k];
  return withRow(contig, r, row);
}
/** A new column before `col`, with `base` in read r and gaps in every other read. */
export function insertBase(contig, r, col, base) {
  const target = contig.rows[r];
  if (!target || target.ref) return null;
  if (col < target.offset || col > target.offset + target.idx.length) return null;
  const to = [];
  for (let c = 0; c < contig.width; c++) to[c] = c < col ? c : c + 1;
  let out = remap(contig, to, contig.width + 1);
  const row = cloneRow(out.rows[r]);
  if (col < row.offset) { row.idx.unshift(-1); row.over = shiftKeys(row.over, 1); row.offset = col; }
  if (col >= row.offset + row.idx.length) row.idx.push(-1);
  row.over[col - row.offset] = base;
  return withRow(out, r, row);
}
const shiftKeys = (o, by) => Object.fromEntries(Object.entries(o || {}).map(([k, v]) => [Number(k) + by, v]));
/** Override the consensus at a column (null clears it). */
export function setConsensus(contig, col, base) {
  if (col < 0 || col >= contig.width) return null;
  const over = { ...contig.over };
  if (base == null) { if (over[col] == null) return null; delete over[col]; } else over[col] = base;
  return { ...contig, over };
}

/**
 * Move one end of a read's clear range: `side` is the contig's left or right, `delta`
 * calls more (positive) or fewer (negative). New calls are laid on ungapped beside the
 * read; the contig widens if they run past its end.
 */
export function adjustEnd(contig, r, side, delta, reads) {
  let row = cloneRow(contig.rows[r]);
  if (!row || row.ref || !delta) return null;
  const read = reads[row.key];
  const n = read.bases.length;
  const atLeft = side === "left";
  if (delta < 0) {
    let left = -delta;
    let cut = 0;
    const len = row.idx.length;
    while (cut < len && left > 0) {
      const k = atLeft ? cut : len - 1 - cut;
      if (row.idx[k] >= 0) left--;
      cut++;
    }
    // and any gaps that would now lead
    while (cut < len) {
      const k = atLeft ? cut : len - 1 - cut;
      if (row.idx[k] >= 0 || row.over[k] != null) break;
      cut++;
    }
    if (cut >= len) return null; // a read is removed, not trimmed to nothing
    if (atLeft) { row.idx = row.idx.slice(cut); row.over = shiftKeys(Object.fromEntries(Object.entries(row.over).filter(([k]) => k >= cut)), -cut); row.offset += cut; }
    else { row.idx = row.idx.slice(0, len - cut); row.over = Object.fromEntries(Object.entries(row.over).filter(([k]) => k < len - cut)); }
    return withRow(contig, r, row);
  }
  // extending: the next calls of the trace, in the direction this end faces
  const ks = row.idx.map((x, k) => (x >= 0 ? k : -1)).filter((k) => k >= 0);
  if (!ks.length) return null;
  const edgeIdx = row.idx[atLeft ? ks[0] : ks[ks.length - 1]];
  const dir = (atLeft ? -1 : 1) * (row.strand === -1 ? -1 : 1);
  const add = [];
  for (let s = 1; s <= delta; s++) { const t = edgeIdx + dir * s; if (t < 0 || t >= n) break; add.push(t); }
  if (!add.length) return null;
  if (atLeft) {
    const lead = ks[0];
    row.idx = [...add.slice().reverse(), ...row.idx.slice(lead)];
    row.over = shiftKeys(Object.fromEntries(Object.entries(row.over).filter(([k]) => k >= lead)), add.length - lead);
    row.offset = row.offset + lead - add.length;
  } else {
    const tail = ks[ks.length - 1];
    row.idx = [...row.idx.slice(0, tail + 1), ...add];
    row.over = Object.fromEntries(Object.entries(row.over).filter(([k]) => k <= tail));
  }
  let out = withRow(contig, r, row);
  if (row.offset < 0) {
    const by = -row.offset;
    const rows = out.rows.map((x) => ({ ...x, offset: x.offset + by }));
    out = { ...out, rows, over: Object.fromEntries(Object.entries(out.over || {}).map(([c, b]) => [Number(c) + by, b])), width: out.width + by };
  }
  out.width = Math.max(out.width, ...out.rows.map((x) => x.offset + x.idx.length));
  return out;
}
/** Move a read's left or right trim boundary to a column (its first or last kept column). */
export function trimTo(contig, r, side, col, reads) {
  const row = contig.rows[r];
  if (!row || row.ref) return null;
  const len = row.idx.length;
  if (side === "left") {
    if (col < row.offset) return adjustEnd(contig, r, "left", row.offset - col, reads);
    let calls = 0;
    for (let k = 0; k < Math.min(len, col - row.offset); k++) if (row.idx[k] >= 0) calls++;
    return calls ? adjustEnd(contig, r, "left", -calls, reads) : null;
  }
  const last = row.offset + len - 1;
  if (col > last) return adjustEnd(contig, r, "right", col - last, reads);
  let calls = 0;
  for (let k = Math.max(0, col - row.offset + 1); k < len; k++) if (row.idx[k] >= 0) calls++;
  return calls ? adjustEnd(contig, r, "right", -calls, reads) : null;
}

/** Take a read out of a contig. */
export function removeRow(contig, r) {
  if (!contig.rows[r]) return null;
  return normalize({ ...contig, rows: contig.rows.filter((_, i) => i !== r) });
}
/** Split before a column: reads starting before it stay, the rest form a new contig. */
export function splitContig(contig, col) {
  const a = contig.rows.filter((r) => r.offset < col || r.ref);
  const b = contig.rows.filter((r) => !(r.offset < col || r.ref));
  if (!a.filter((r) => !r.ref).length || !b.length) return null;
  const overA = {};
  const overB = {};
  for (const [c, x] of Object.entries(contig.over || {})) (c < col ? overA : overB)[c] = x;
  return [normalize({ ...contig, rows: a, over: overA }), normalize({ ...contig, name: "", rows: b, over: overB })];
}
/**
 * Join B onto A wherever their consensus sequences overlap (either way round, as loosely
 * as `minIdentity`); if they do not, B is laid end to end after A. Returns { contig, overlapped }.
 */
export function joinContigs(A, B, reads, { minOverlap = 12, minIdentity = 0.6, k = 10 } = {}) {
  const gA = guideOf(A, reads);
  let best = null;
  for (const flip of [false, true]) {
    const b = flip ? flipContig(B) : B;
    const gB = guideOf(b, reads);
    const aln = overlap(gA.seq, gB.seq, { k });
    if (!aln || aln.matches + aln.mismatches < minOverlap || aln.identity < minIdentity) continue;
    if (!best || aln.score > best.aln.score) best = { aln, b, gB };
  }
  if (best) return { contig: normalize(mergeContigs(A, best.b, best.aln, gA, best.gB)), overlapped: true };
  const rows = B.rows.map((r) => ({ ...r, offset: r.offset + A.width }));
  const over = { ...A.over, ...shiftKeys(B.over, A.width) };
  return { contig: { ...A, rows: [...A.rows, ...rows], over, width: A.width + B.width }, overlapped: false };
}
/** Turn one read round and lay it on again; null if it does not fit the other way. */
export function flipRead(contig, r, reads, opts = {}) {
  const row = contig.rows[r];
  if (!row || row.ref) return null;
  const rest = contig.rows.filter((x, i) => i !== r && !x.ref);
  if (!rest.length && !contig.rows.some((x) => x.ref)) return flipContig(contig);
  const key = row.key;
  const read = { ...reads[key], clip: rowClip(row) };
  const without = normalize({ ...contig, rows: contig.rows.filter((_, i) => i !== r) });
  const put = placeRead(without, key, { ...reads, [key]: read }, -row.strand, { ...opts, minIdentity: 0 });
  return put ? put.contig : null;
}

// --- what the contig says --------------------------------------------------------------------

/** The consensus as letters (gaps dropped), and its column for each letter. */
export function consensusText(contig, reads, c = consensus(contig, reads)) {
  let seq = "";
  const cols = [];
  for (let i = 0; i < contig.width; i++) if (c.base[i] !== "-") { seq += c.base[i]; cols.push(i); }
  return { seq, cols };
}

/** Counts for a report: coverage, disagreements, weak and ambiguous calls, edits. */
export function contigStats(contig, reads, opts = {}) {
  const o = { ...ASM_DEFAULTS, ...opts };
  const c = consensus(contig, reads, o);
  let length = 0;
  let depthSum = 0;
  let minDepth = Infinity;
  let maxDepth = 0;
  let single = 0;
  let conflicts = 0;
  let low = 0;
  let ambiguous = 0;
  for (let i = 0; i < contig.width; i++) {
    if (c.base[i] === "-") continue;
    length++;
    const d = c.depth[i];
    depthSum += d;
    minDepth = Math.min(minDepth, d);
    maxDepth = Math.max(maxDepth, d);
    if (d === 1) single++;
    if (c.conflict[i]) conflicts++;
    if (c.qual[i] < o.lowQ) low++;
    if (!isBase(c.base[i])) ambiguous++;
  }
  const edits = { changed: 0, inserted: 0, deleted: 0, consensus: Object.keys(contig.over || {}).length };
  for (const r of contig.rows) {
    for (const [k, b] of Object.entries(r.over || {})) {
      if (r.idx[k] < 0) edits.inserted++; else if (b === "-") edits.deleted++; else edits.changed++;
    }
  }
  return { length, reads: contig.rows.filter((r) => !r.ref).length, meanDepth: length ? depthSum / length : 0,
    minDepth: length ? minDepth : 0, maxDepth, single, conflicts, low, ambiguous, edits };
}

/** Every edit in a contig, with what the trace said: [{ key, col, from, to, kind }]. */
export function editList(contig, reads) {
  const out = [];
  for (const r of contig.rows) {
    for (const [k, b] of Object.entries(r.over || {})) {
      const i = r.idx[k];
      const from = i >= 0 ? (r.strand === -1 ? comp(reads[r.key]?.bases[i] || "N") : reads[r.key]?.bases[i] || "N") : "-";
      out.push({ key: r.key, col: r.offset + Number(k), from, to: b, kind: i < 0 ? "inserted" : b === "-" ? "deleted" : "changed" });
    }
  }
  for (const [c, b] of Object.entries(contig.over || {})) out.push({ key: null, col: Number(c), from: "", to: b, kind: "consensus" });
  return out.sort((a, b) => a.col - b.col);
}

const wrap = (s, n) => (s.match(new RegExp(`.{1,${n}}`, "g")) || []).join("\n");

/** The contigs as an ACE file (pads as "*"), as Consed and most viewers read it. */
export function toAce(contigs, reads, names = {}) {
  const lines = [];
  const realRows = (c) => c.rows.filter((r) => !r.ref && reads[r.key]);
  lines.push(`AS ${contigs.length} ${contigs.reduce((a, c) => a + realRows(c).length, 0)}`, "");
  for (const whole of contigs) {
    // a reference row is not a read: the file holds the reads and what they cover
    const contig = normalize({ ...whole, rows: whole.rows.filter((r) => !r.ref) });
    const c = consensus(contig, reads);
    const padded = c.base.map((b) => (b === "-" ? "*" : b)).join("");
    const rows = realRows(contig);
    lines.push(`CO ${safeName(contig.name)} ${padded.length} ${rows.length} ${rows.length} U`, wrap(padded, 60), "");
    const quals = [];
    for (let i = 0; i < contig.width; i++) if (c.base[i] !== "-") quals.push(c.qual[i]);
    const bq = [];
    for (let i = 0; i < quals.length; i += 50) bq.push(quals.slice(i, i + 50).join(" "));
    lines.push("BQ", ...bq, "");
    for (const r of rows) lines.push(`AF ${safeName(names[r.key] || r.key)} ${r.strand === -1 ? "C" : "U"} ${r.offset + 1}`);
    // which read the consensus follows, column by column
    let from = 0;
    while (from < contig.width) {
      const r = rows.find((x) => x.offset <= from && x.offset + x.idx.length > from) || rows[0];
      const to = Math.min(contig.width, r.offset + r.idx.length);
      lines.push(`BS ${from + 1} ${Math.max(from + 1, to)} ${safeName(names[r.key] || r.key)}`);
      from = Math.max(from + 1, to);
    }
    lines.push("");
    for (const r of rows) {
      const text = r.idx.map((_, k) => { const b = cellBase(r, k, reads); return b === "-" ? "*" : b; }).join("");
      lines.push(`RD ${safeName(names[r.key] || r.key)} ${text.length} 0 0`, wrap(text, 60), "",
        `QA 1 ${text.length} 1 ${text.length}`, `DS CHROMAT_FILE: ${safeName(r.key)} PHD_FILE: ${safeName(r.key)}.phd.1 TIME: Thu Jan 1 00:00:00 1970`, "");
    }
  }
  return lines.join("\n") + "\n";
}
const safeName = (s) => String(s).replace(/\s+/g, "_");

/** The reads as SAM records against each contig's consensus (gaps dropped). */
export function toSam(contigs, reads, names = {}) {
  const out = ["@HD\tVN:1.6\tSO:coordinate"];
  const cons = contigs.map((c) => consensus(c, reads));
  contigs.forEach((c, n) => {
    const len = cons[n].base.filter((b) => b !== "-").length;
    out.push(`@SQ\tSN:${safeName(c.name)}\tLN:${len}`);
  });
  contigs.forEach((contig, n) => {
    const cb = cons[n].base;
    const before = new Int32Array(contig.width + 1);
    for (let i = 0; i < contig.width; i++) before[i + 1] = before[i] + (cb[i] !== "-" ? 1 : 0);
    for (const r of contig.rows) {
      if (r.ref || !reads[r.key]) continue;
      const ops = [];
      let seq = "";
      let qual = "";
      let pos = -1;
      for (let k = 0; k < r.idx.length; k++) {
        const col = r.offset + k;
        const b = cellBase(r, k, reads);
        const onRef = cb[col] !== "-";
        let op = null;
        if (b !== "-") {
          op = onRef ? "M" : "I";
          seq += b;
          qual += String.fromCharCode(33 + Math.min(60, cellQual(r, k, reads)));
          if (onRef && pos < 0) pos = before[col];
        } else if (onRef && pos >= 0) op = "D";
        if (op) ops.push(op);
      }
      while (ops.length && ops[ops.length - 1] === "D") ops.pop();
      if (pos < 0 || !seq) continue;
      let cigar = "";
      for (let i = 0; i < ops.length;) { let j = i; while (j < ops.length && ops[j] === ops[i]) j++; cigar += `${j - i}${ops[i]}`; i = j; }
      out.push([safeName(names[r.key] || r.key), r.strand === -1 ? 16 : 0, safeName(contig.name), pos + 1, 60, cigar, "*", 0, 0, seq, qual].join("\t"));
    }
  });
  return out.join("\n") + "\n";
}

// --- storing it ------------------------------------------------------------------------------

/** A row's calls as runs: [first, length, step] (a gap run is [-1, length, 0]). */
export function packIdx(idx) {
  const out = [];
  for (let k = 0; k < idx.length;) {
    const v = idx[k];
    if (v < 0) { let j = k; while (j < idx.length && idx[j] < 0) j++; out.push(-1, j - k, 0); k = j; continue; }
    const step = k + 1 < idx.length && idx[k + 1] >= 0 && Math.abs(idx[k + 1] - v) === 1 ? idx[k + 1] - v : 1;
    let j = k + 1;
    while (j < idx.length && idx[j] >= 0 && idx[j] - idx[j - 1] === step) j++;
    out.push(v, j - k, step);
    k = j;
  }
  return out;
}
export function unpackIdx(runs) {
  const idx = [];
  for (let x = 0; x < runs.length; x += 3) {
    const [v, n, step] = [runs[x], runs[x + 1], runs[x + 2]];
    for (let k = 0; k < n; k++) idx.push(v < 0 ? -1 : v + k * step);
  }
  return idx;
}
export const packContig = (c) => ({ name: c.name, width: c.width, over: c.over || {},
  rows: c.rows.map((r) => ({ key: r.key, strand: r.strand, offset: r.offset, ref: r.ref || undefined, idx: packIdx(r.idx), over: r.over || {} })) });
export const unpackContig = (c) => ({ name: c.name, width: c.width, over: { ...c.over },
  rows: c.rows.map((r) => ({ key: r.key, strand: r.strand, offset: r.offset, ...(r.ref ? { ref: true } : {}), idx: unpackIdx(r.idx), over: { ...r.over } })) });

/** Reference features carried onto the consensus: those whose ends both fall on it. */
export function carryFeatures(contig, reads, features, c = consensus(contig, reads)) {
  const ref = contig.rows.find((r) => r.ref);
  if (!ref || !features?.length) return [];
  const colOf = new Map();
  ref.idx.forEach((i, k) => { if (i >= 0) colOf.set(i, ref.offset + k); });
  const before = new Int32Array(contig.width + 1);
  for (let i = 0; i < contig.width; i++) before[i + 1] = before[i] + (c.base[i] !== "-" ? 1 : 0);
  const out = [];
  for (const f of features) {
    if (f.end <= f.start) continue;
    const a = colOf.get(f.start);
    const b = colOf.get(f.end - 1);
    if (a == null || b == null || c.base[a] === "-" || c.base[b] === "-") continue;
    out.push({ ...f, start: before[a], end: before[b] + 1 });
  }
  return out;
}
