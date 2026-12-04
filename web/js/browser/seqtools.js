// Sequence utilities for the genome browser's tools: plain functions with no DOM,
// so they run on the page, in the scan worker (seq-worker.js) and under Node
// (test/seqtools.test.mjs).
//
// Coordinates are 0-based, half-open [start, end) on the forward strand of the
// sequence given, plus `offset` when the caller scans a piece of a longer
// sequence. What the user sees (1-based, inclusive) is made by formatRegion().

// --- alphabet ------------------------------------------------------------------------------

/** IUPAC nucleotide codes as sets of bases (A=1, C=2, G=4, T=8). */
export const IUPAC = {
  A: 1, C: 2, G: 4, T: 8, U: 8,
  R: 5, Y: 10, S: 6, W: 9, K: 12, M: 3,
  B: 14, D: 13, H: 11, V: 7, N: 15,
};
const MASK = new Uint8Array(128);
for (const [c, m] of Object.entries(IUPAC)) {
  MASK[c.charCodeAt(0)] = m;
  MASK[c.toLowerCase().charCodeAt(0)] = m;
}
const COMP_MASK = new Uint8Array(16);
for (let m = 0; m < 16; m++) COMP_MASK[m] = ((m & 1) << 3) | ((m & 2) << 1) | ((m & 4) >> 1) | ((m & 8) >> 3);
const MASK_CHAR = [];
for (const [c, m] of Object.entries(IUPAC)) if (c !== "U") MASK_CHAR[m] = c;

const COMP = {};
for (const [c, m] of Object.entries(IUPAC)) {
  const d = c === "U" ? "A" : MASK_CHAR[COMP_MASK[m]];
  COMP[c] = d;
  COMP[c.toLowerCase()] = d.toLowerCase();
}

/** Reverse complement (IUPAC codes too; case kept; other characters unchanged). */
export function revcomp(seq) {
  const out = new Array(seq.length);
  for (let i = 0, j = seq.length - 1; j >= 0; i++, j--) {
    const c = seq[j];
    out[i] = COMP[c] || c;
  }
  return out.join("");
}

/** A sequence as base sets, one byte per base (0 for anything that is not a nucleotide code). */
export function encode(seq) {
  const out = new Uint8Array(seq.length);
  for (let i = 0; i < seq.length; i++) {
    const c = seq.charCodeAt(i);
    out[i] = c < 128 ? MASK[c] : 0;
  }
  return out;
}

/** Letters and whitespace-free upper case of what a user pasted (FASTA header lines dropped). */
export function cleanSequence(text) {
  return String(text || "").split(/\r?\n/).filter((l) => !l.startsWith(">")).join("")
    .replace(/[\s\d]+/g, "").toUpperCase();
}

/** True when the letters look like protein rather than DNA/RNA. */
export function looksLikeProtein(seq) {
  if (!seq.length) return false;
  let nt = 0;
  for (const c of seq.toUpperCase()) if ("ACGTUN".includes(c)) nt++;
  return nt / seq.length < 0.85;
}

// --- FASTA and regions ---------------------------------------------------------------------

/** Records of a FASTA text: [{ name, desc, seq }] (sequence in upper case). */
export function parseFasta(text) {
  const out = [];
  let cur = null;
  let parts = [];
  const flush = () => { if (cur) { cur.seq = parts.join("").toUpperCase(); out.push(cur); } };
  let pos = 0;
  const n = text.length;
  while (pos < n) {
    let nl = text.indexOf("\n", pos);
    if (nl < 0) nl = n;
    let line = text.slice(pos, nl);
    pos = nl + 1;
    if (line.endsWith("\r")) line = line.slice(0, -1);
    if (line.startsWith(">")) {
      flush();
      const head = line.slice(1).trim();
      const sp = head.search(/\s/);
      cur = { name: sp < 0 ? head : head.slice(0, sp), desc: sp < 0 ? "" : head.slice(sp + 1).trim(), seq: "" };
      parts = [];
    } else if (cur && line) {
      parts.push(line.trim());
    }
  }
  flush();
  return out;
}

export function formatFasta(name, seq, width = 60) {
  const lines = [">" + name];
  for (let i = 0; i < seq.length; i += width) lines.push(seq.slice(i, i + width));
  return lines.join("\n") + "\n";
}

const withCommas = (n) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",");

/** "contig:1,001-2,000" for a 0-based half-open region. */
export function formatRegion(r, commas = true) {
  const f = commas ? withCommas : String;
  return `${r.chr}:${f(r.start + 1)}-${f(r.end)}`;
}

/**
 * Read what a user types as a region: "contig:1,000-2,000", "contig:1000..2000",
 * "contig:1500" (that base), "contig" (all of it) or "1000-2000" (on `defaultChr`).
 * Returns { chr, start, end } (0-based, half-open, clipped to the contig) or null.
 * @param {{name: string, length: number}[]} contigs
 */
export function parseRegion(text, contigs, defaultChr) {
  const t = String(text || "").trim();
  if (!t) return null;
  const byName = new Map(contigs.map((c) => [c.name, c]));
  const range = /^([\d,._ ]+?)(?:\s*(?:-|\.\.|–)\s*([\d,._ ]+))?$/;
  const num = (s) => Number(s.replace(/[,._ ]/g, ""));
  let chr = null;
  let rest = null;
  if (byName.has(t)) {
    chr = t;
  } else {
    const colon = t.lastIndexOf(":");
    if (colon > 0 && byName.has(t.slice(0, colon).trim())) {
      chr = t.slice(0, colon).trim();
      rest = t.slice(colon + 1).trim().replace(/\s*\([+-]\)$/, "");
    } else if (range.test(t)) {
      chr = defaultChr && byName.has(defaultChr) ? defaultChr : contigs[0]?.name;
      rest = t;
    }
  }
  if (!chr) return null;
  const len = byName.get(chr).length;
  if (rest === null || rest === "") return { chr, start: 0, end: len };
  const m = range.exec(rest);
  if (!m) return null;
  let a = num(m[1]);
  let b = m[2] === undefined ? a : num(m[2]);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  if (a > b) [a, b] = [b, a];
  const start = Math.max(0, Math.min(len, a - 1));
  const end = Math.max(start, Math.min(len, b));
  if (end <= start) return null;
  return { chr, start, end };
}

// --- translation ---------------------------------------------------------------------------

// NCBI translation table 11 (bacteria, archaea, plant plastids): the standard
// code; it differs from table 1 only in its start codons.
const AAS = "FFLLSSSSYY**CC*WLLLLPPPPHHQQRRRRIIIMTTTTNNKKSSRRVVVVAAAADDEEGGGG";
const BASES = "TCAG";
const CODON = new Map();
for (let i = 0; i < 64; i++) CODON.set(BASES[i >> 4] + BASES[(i >> 2) & 3] + BASES[i & 3], AAS[i]);
/** Start codons of table 11. */
export const START_CODONS_11 = ["ATG", "GTG", "TTG", "CTG", "ATT", "ATC", "ATA"];
// The other tables a bacterial annotation can name (/transl_table), as their
// differences from table 11: 4 (Mycoplasma, Spiroplasma: TGA is Trp) and 25
// (Gracilibacteria, SR1: TGA is Gly); 1 is the standard code with fewer starts.
const TABLE_CODONS = { 4: { TGA: "W" }, 25: { TGA: "G" } };
/** Start codons by translation table (NCBI's tables 1, 4, 11 and 25). */
export const START_CODONS = {
  1: ["TTG", "CTG", "ATG"],
  4: ["TTA", "TTG", "CTG", "ATT", "ATC", "ATA", "ATG", "GTG"],
  11: START_CODONS_11,
  25: ["TTG", "ATG", "GTG"],
};
/** The start codons of a translation table (table 11's for a table not listed). */
export const startCodons = (table = 11) => START_CODONS[table] || START_CODONS_11;
const EXPAND = {};
for (const [c, m] of Object.entries(IUPAC)) EXPAND[c] = [..."ACGT"].filter((b) => m & IUPAC[b]);

/**
 * The amino acid of a codon (upper case DNA or RNA); X when ambiguous, * for stop.
 * @param {number} [table] NCBI translation table: 11 (default; 1 reads the same), 4 or 25
 */
export function codonToAa(codon, table = 11) {
  const other = TABLE_CODONS[table];
  if (other) {
    const aa = other[codon.replace(/U/g, "T")];
    if (aa) return aa;
    if (/[^ACGTU]/.test(codon)) return "X"; // ambiguous: not resolved for these tables
  }
  const hit = CODON.get(codon);
  if (hit) return hit;
  const c = codon.replace(/U/g, "T");
  if (c.length !== 3) return "X";
  const sets = [EXPAND[c[0]], EXPAND[c[1]], EXPAND[c[2]]];
  if (sets.some((s) => !s)) return "X";
  let aa = null;
  for (const x of sets[0]) for (const y of sets[1]) for (const z of sets[2]) {
    const a = CODON.get(x + y + z);
    if (aa === null) aa = a;
    else if (aa !== a) return "X";
  }
  return aa || "X";
}

/**
 * Translate with table 11, from the first base, whole codons only.
 * @param {{ cds?: boolean, toStop?: boolean, table?: number }} [opts] cds: a start codon at the
 *   first position reads as M (GTG, TTG and the other starts of the table);
 *   toStop: stop at the first stop codon (not included); table: NCBI translation
 *   table 11 (default), 1, 4 or 25
 */
export function translate(seq, opts = {}) {
  const s = seq.toUpperCase();
  const out = [];
  const table = opts.table || 11;
  const starts = startCodons(table);
  for (let i = 0; i + 3 <= s.length; i += 3) {
    const codon = s.slice(i, i + 3);
    let aa = codonToAa(codon, table);
    if (i === 0 && opts.cds && starts.includes(codon.replace(/U/g, "T"))) aa = "M";
    if (aa === "*" && opts.toStop) break;
    out.push(aa);
  }
  return out.join("");
}

/**
 * All six reading frames. Frame +1..+3 start at base 1..3 of the sequence; frame
 * -1..-3 at base 1..3 of its reverse complement.
 * @returns {{ frame: number, protein: string }[]}
 */
export function sixFrames(seq) {
  const rc = revcomp(seq);
  const out = [];
  for (let f = 0; f < 3; f++) out.push({ frame: f + 1, protein: translate(seq.slice(f)) });
  for (let f = 0; f < 3; f++) out.push({ frame: -(f + 1), protein: translate(rc.slice(f)) });
  return out;
}

// Average residue masses (Da), for a rough protein mass.
const RESIDUE_MASS = { A: 71.0788, R: 156.1875, N: 114.1038, D: 115.0886, C: 103.1388, E: 129.1155, Q: 128.1307,
  G: 57.0519, H: 137.1411, I: 113.1594, L: 113.1594, K: 128.1741, M: 131.1926, F: 147.1766, P: 97.1167,
  S: 87.0782, T: 101.1051, W: 186.2132, Y: 163.1760, V: 99.1326 };
/** Average molecular mass of a protein in Da (unknown residues counted as 110). */
export function proteinMass(protein) {
  let m = 18.01528;
  for (const c of protein) if (c !== "*") m += RESIDUE_MASS[c] ?? 110;
  return m;
}

// --- base composition ----------------------------------------------------------------------

/** Base counts, GC fraction (of A+C+G+T) and GC skew (G-C)/(G+C). */
export function composition(seq) {
  const n = { A: 0, C: 0, G: 0, T: 0, other: 0 };
  for (let i = 0; i < seq.length; i++) {
    switch (seq.charCodeAt(i) | 32) {
      case 97: n.A++; break;
      case 99: n.C++; break;
      case 103: n.G++; break;
      case 116: case 117: n.T++; break;
      default: n.other++;
    }
  }
  const acgt = n.A + n.C + n.G + n.T;
  return {
    ...n, length: seq.length,
    gc: acgt ? (n.G + n.C) / acgt : 0,
    skew: n.G + n.C ? (n.G - n.C) / (n.G + n.C) : 0,
  };
}

/**
 * GC content and GC skew in windows along a sequence.
 * cumSkew is the running sum of the windows' skew: on a bacterial chromosome its
 * minimum lies near the replication origin and its maximum near the terminus.
 * @returns {{ starts: Int32Array, ends: Int32Array, gc: Float32Array, skew: Float32Array,
 *   cumSkew: Float32Array, minAt: number, maxAt: number, meanGc: number }}
 */
export function gcWindows(seq, window = 1000, step = window) {
  const len = seq.length;
  window = Math.max(1, Math.min(window, len || 1));
  step = Math.max(1, step);
  // prefix counts of G and C, and of all four bases
  const g = new Int32Array(len + 1);
  const c = new Int32Array(len + 1);
  const all = new Int32Array(len + 1);
  for (let i = 0; i < len; i++) {
    const ch = seq.charCodeAt(i) | 32;
    g[i + 1] = g[i] + (ch === 103 ? 1 : 0);
    c[i + 1] = c[i] + (ch === 99 ? 1 : 0);
    all[i + 1] = all[i] + (ch === 97 || ch === 99 || ch === 103 || ch === 116 || ch === 117 ? 1 : 0);
  }
  const count = Math.ceil(len / step);
  const starts = new Int32Array(count);
  const ends = new Int32Array(count);
  const gc = new Float32Array(count);
  const skew = new Float32Array(count);
  const cumSkew = new Float32Array(count);
  let run = 0;
  let minAt = 0;
  let maxAt = 0;
  let min = Infinity;
  let max = -Infinity;
  for (let k = 0; k < count; k++) {
    // Counted over a full window starting at k * step (at the end of the sequence: the
    // last full window); drawn over its own step, so that the windows tile the sequence.
    const e = Math.min(len, k * step + window);
    const s = Math.max(0, Math.min(k * step, e - window));
    starts[k] = k * step;
    ends[k] = Math.min(len, k * step + step);
    const G = g[e] - g[s];
    const C = c[e] - c[s];
    const N = all[e] - all[s];
    gc[k] = N ? (G + C) / N : 0;
    skew[k] = G + C ? (G - C) / (G + C) : 0;
    run += skew[k];
    cumSkew[k] = run;
    const mid = (s + e) >> 1;
    if (run < min) { min = run; minAt = mid; }
    if (run > max) { max = run; maxAt = mid; }
  }
  const total = all[len];
  return { starts, ends, gc, skew, cumSkew, minAt, maxAt, meanGc: total ? (g[len] + c[len]) / total : 0 };
}

// --- DNA motifs ----------------------------------------------------------------------------

/** True when a pattern (IUPAC) reads the same on both strands. */
export function isPalindrome(pattern) {
  return revcomp(pattern.toUpperCase()) === pattern.toUpperCase();
}

/** Check a DNA pattern; returns it in upper case (T for U) or throws with a plain message. */
export function checkDnaPattern(pattern) {
  const p = String(pattern || "").replace(/\s+/g, "").toUpperCase().replace(/U/g, "T");
  if (!p) throw new Error("Type a DNA motif, for example TTGACA or GATNNNNATC.");
  for (const ch of p) {
    if (!IUPAC[ch]) throw new Error(`"${ch}" is not a DNA letter. Use A, C, G, T or the IUPAC codes (R, Y, S, W, K, M, B, D, H, V, N).`);
  }
  return p;
}

/**
 * Every place a DNA pattern matches, on both strands.
 * A base of the sequence matches a pattern letter when it is one of the bases the
 * letter stands for (N in the pattern matches anything; N in the sequence only
 * matches N).
 * @param {string|Uint8Array} seq the sequence, or its encode()d form
 * @param {string} pattern IUPAC letters
 * @param {{ mismatches?: number, strands?: "both"|"+"|"-", offset?: number, max?: number,
 *   exact3?: number }} [opts]
 *   exact3: this many bases at the pattern's 3' end must match (primers)
 * @returns {{ start: number, end: number, strand: "+"|"-", mismatches: number }[]}
 *   sorted by start; a palindromic pattern is reported once, on "+"
 */
export function findMotif(seq, pattern, opts = {}) {
  const { mismatches = 0, strands = "both", offset = 0, max = Infinity, exact3 = 0 } = opts;
  const codes = typeof seq === "string" ? encode(seq) : seq;
  const pat = checkDnaPattern(pattern);
  const L = pat.length;
  const fwd = encode(pat);
  const rev = new Uint8Array(L);
  for (let i = 0; i < L; i++) rev[i] = COMP_MASK[fwd[L - 1 - i]];
  const palin = fwd.every((m, i) => m === rev[i]);
  const hits = [];
  const n = codes.length - L;
  const k = Math.max(0, Math.min(mismatches, L));
  const doF = strands !== "-";
  const doR = strands !== "+" && !(palin && doF);
  // bases that must match: the 3' end is the right end on "+", the left end on "-"
  const strictF = L - Math.min(exact3, L);
  const strictR = Math.min(exact3, L);
  if (k === 0 && L >= 2) {
    // Exact search (restriction sites, plain motifs): one table look-up on the first
    // two bases rules out most positions on both strands at once.
    const pre = new Uint8Array(256);
    for (let a = 1; a < 16; a++) {
      for (let b = 1; b < 16; b++) {
        pre[(a << 4) | b] = (doF && !(a & ~fwd[0]) && !(b & ~fwd[1]) ? 1 : 0) | (doR && !(a & ~rev[0]) && !(b & ~rev[1]) ? 2 : 0);
      }
    }
    for (let i = 0; i <= n; i++) {
      const fl = pre[(codes[i] << 4) | codes[i + 1]];
      if (fl === 0) continue;
      if (fl & 1) {
        let j = 2;
        for (; j < L; j++) { const s = codes[i + j]; if (s === 0 || (s & ~fwd[j]) !== 0) break; }
        if (j === L) hits.push({ start: i + offset, end: i + L + offset, strand: "+", mismatches: 0 });
      }
      if (fl & 2) {
        let j = 2;
        for (; j < L; j++) { const s = codes[i + j]; if (s === 0 || (s & ~rev[j]) !== 0) break; }
        if (j === L) hits.push({ start: i + offset, end: i + L + offset, strand: "-", mismatches: 0 });
      }
      if (hits.length >= max) break;
    }
    return hits;
  }
  for (let i = 0; i <= n; i++) {
    if (doF) {
      let mm = 0;
      let j = L - 1;
      for (; j >= 0; j--) {
        const s = codes[i + j];
        if (s === 0 || (s & ~fwd[j]) !== 0) {
          if (j >= strictF || ++mm > k) break;
        }
      }
      if (j < 0) hits.push({ start: i + offset, end: i + L + offset, strand: "+", mismatches: mm });
    }
    if (doR) {
      let mm = 0;
      let j = 0;
      for (; j < L; j++) {
        const s = codes[i + j];
        if (s === 0 || (s & ~rev[j]) !== 0) {
          if (j < strictR || ++mm > k) break;
        }
      }
      if (j === L) hits.push({ start: i + offset, end: i + L + offset, strand: "-", mismatches: mm });
    }
    if (hits.length >= max) break;
  }
  return hits;
}

// --- protein motifs ------------------------------------------------------------------------

/**
 * A protein pattern as a regular expression. Accepts plain residues with X (or x)
 * for any residue ("GXGXXG"), and PROSITE notation: C-x(2,4)-C, [ST], {P}, < and >
 * for the ends.
 */
export function proteinPatternToRegExp(pattern) {
  let p = String(pattern || "").replace(/\s+/g, "").replace(/\.$/, "");
  if (!p) throw new Error("Type a protein motif, for example GXGXXG or C-x(2,4)-C.");
  if (!/^[A-Za-z\-\[\]{}(),<>*\d]+$/.test(p)) throw new Error("A protein motif can use amino acid letters, X for any residue, [ST] for alternatives, {P} for exclusions and x(2,4) for repeats.");
  let re = "";
  for (let i = 0; i < p.length; i++) {
    const ch = p[i];
    if (ch === "-") continue;
    if (ch === "<") re += "^";
    else if (ch === ">") re += "$";
    else if (ch === "[") {
      const j = p.indexOf("]", i);
      if (j < 0) throw new Error("A [ in the motif has no closing ].");
      re += "[" + p.slice(i + 1, j).toUpperCase().replace(/[^A-Z*]/g, "") + "]";
      i = j;
    } else if (ch === "{") {
      const j = p.indexOf("}", i);
      if (j < 0) throw new Error("A { in the motif has no closing }.");
      re += "[^" + p.slice(i + 1, j).toUpperCase().replace(/[^A-Z]/g, "") + "*]";
      i = j;
    } else if (ch === "(") {
      const j = p.indexOf(")", i);
      const m = j > 0 && /^(\d+)(?:,(\d+))?$/.exec(p.slice(i + 1, j));
      if (!m) throw new Error("Repeats are written x(3) or x(2,4).");
      re += "{" + m[1] + (m[2] ? "," + m[2] : "") + "}";
      i = j;
    } else if (ch === "x" || ch === "X") re += "[^*]";
    else if (ch === "*") re += "\\*";
    else if (/[A-Za-z]/.test(ch)) re += ch.toUpperCase();
    else throw new Error(`"${ch}" cannot be used in a protein motif.`);
  }
  return new RegExp(re, "g");
}

/**
 * A protein motif in the six-frame translation of a DNA sequence.
 * @returns {{ start: number, end: number, strand: "+"|"-", frame: number, match: string }[]}
 *   DNA coordinates of each match, sorted by start
 */
export function findProteinMotif(seq, pattern, opts = {}) {
  const { offset = 0, max = Infinity } = opts;
  const re = proteinPatternToRegExp(pattern);
  const hits = [];
  const len = seq.length;
  for (const { frame, protein } of sixFrames(seq)) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(protein)) && hits.length < max) {
      if (!m[0].length) { re.lastIndex++; continue; }
      const f = Math.abs(frame) - 1;
      const a = f + 3 * m.index;
      const b = a + 3 * m[0].length;
      hits.push(frame > 0
        ? { start: a + offset, end: b + offset, strand: "+", frame, match: m[0] }
        : { start: len - b + offset, end: len - a + offset, strand: "-", frame, match: m[0] });
      re.lastIndex = m.index + 1; // overlapping matches too
    }
  }
  return hits.sort((x, y) => x.start - y.start || x.end - y.end);
}

// --- open reading frames -------------------------------------------------------------------

/**
 * Open reading frames: from a start codon to the next stop in frame (the longest
 * one for each stop), on both strands, table 11.
 * @param {{ minLength?: number, starts?: string[], strands?: "both"|"+"|"-", offset?: number,
 *   partial?: boolean }} [opts]
 *   minLength: in nucleotides, stop codon included; partial: also frames that run
 *   off an end of the sequence (no start or no stop seen), as on a contig edge
 * @returns {{ start: number, end: number, strand: "+"|"-", frame: number, length: number,
 *   aa: number, startCodon: string, partial: boolean }[]} sorted by start
 */
export function findOrfs(seq, opts = {}) {
  const { minLength = 300, starts = ["ATG", "GTG", "TTG"], strands = "both", offset = 0, partial = false } = opts;
  const len = seq.length;
  const out = [];
  const startSet = new Set(starts.map((s) => s.toUpperCase()));
  const scan = (s, strand) => {
    for (let f = 0; f < 3; f++) {
      let open = -1; // position of the first start codon since the last stop
      let openCodon = "";
      let sawStop = false;
      const emit = (a, b, codon, part) => {
        if (b - a < minLength) return;
        const frame = strand === "+" ? f + 1 : -(f + 1);
        out.push(strand === "+"
          ? { start: a + offset, end: b + offset, strand, frame, length: b - a, aa: Math.floor((b - a) / 3) - (part ? 0 : 1), startCodon: codon, partial: part }
          : { start: len - b + offset, end: len - a + offset, strand, frame, length: b - a, aa: Math.floor((b - a) / 3) - (part ? 0 : 1), startCodon: codon, partial: part });
      };
      let i = f;
      for (; i + 3 <= len; i += 3) {
        const codon = s.slice(i, i + 3);
        const aa = CODON.get(codon);
        if (aa === "*") {
          if (open >= 0) emit(open, i + 3, openCodon, false);
          else if (partial && !sawStop) emit(f, i + 3, "", true); // open at the 5' end
          open = -1;
          sawStop = true;
        } else if (open < 0 && startSet.has(codon)) {
          open = i;
          openCodon = codon;
        }
      }
      if (partial) {
        if (open >= 0) emit(open, i, openCodon, true); // open at the 3' end
        else if (!sawStop) emit(f, i, "", true);
      }
    }
  };
  const upper = seq.toUpperCase();
  if (strands !== "-") scan(upper, "+");
  if (strands !== "+") scan(revcomp(upper), "-");
  return out.sort((a, b) => a.start - b.start || a.end - b.end);
}

// --- annotations ---------------------------------------------------------------------------

const unescapeGff = (s) => s.replace(/%([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));

/**
 * The features of a GFF3 text (up to ##FASTA), for searching and for picking a
 * gene as the region to work on. Whole-sequence rows (region, source) are left out.
 * `parent` is the Parent attribute as written (several are comma-separated) and
 * `attributes` holds every attribute of column 9, unescaped (data/features.js builds
 * its feature model on these).
 * @returns {{ chr, start, end, strand, type, id, name, gene, locusTag, product, phase,
 *   parent, source, score, attributes, translTable, translExcept, pseudo, partial }[]} start is 0-based, end
 *   exclusive; translTable is 0 when the row names none; partial: the attribute partial=..., or
 *   start_range/end_range, is there
 */
export function parseGff3(text) {
  const out = [];
  let pos = 0;
  const n = text.length;
  while (pos < n) {
    let nl = text.indexOf("\n", pos);
    if (nl < 0) nl = n;
    const line = text.slice(pos, nl);
    pos = nl + 1;
    if (line.startsWith("##FASTA") || line.startsWith(">")) break;
    if (!line || line.charCodeAt(0) === 35) continue;
    const c = line.split("\t");
    if (c.length < 9) continue;
    const type = c[2];
    if (type === "region" || type === "source" || type === "chromosome") continue;
    const start = Number(c[3]) - 1;
    const end = Number(c[4]);
    if (!(start >= 0) || !(end > start)) continue;
    const attr = {};
    for (const kv of c[8].trim().split(";")) {
      const eq = kv.indexOf("=");
      if (eq > 0) attr[kv.slice(0, eq).trim()] = unescapeGff(kv.slice(eq + 1).trim());
    }
    out.push({
      chr: c[0], start, end, strand: c[6] === "-" ? "-" : c[6] === "+" ? "+" : ".", type,
      id: attr.ID || "", name: attr.Name || attr.gene || attr.locus_tag || attr.ID || "",
      gene: attr.gene || "", locusTag: attr.locus_tag || "", product: attr.product || attr.Note || "",
      phase: c[7] === "1" ? 1 : c[7] === "2" ? 2 : 0,
      source: c[1], score: c[5] === "." || c[5] === "" ? null : Number(c[5]), attributes: attr,
      parent: attr.Parent || "", translTable: Number(attr.transl_table) || 0, translExcept: attr.transl_except || "",
      pseudo: "pseudo" in attr || "pseudogene" in attr || /^pseudogen/i.test(attr.gene_biotype || ""),
      partial: (attr.partial && attr.partial !== "false") || "start_range" in attr || "end_range" in attr || false,
    });
  }
  return out;
}

const TYPE_RANK = { CDS: 0, gene: 1, tRNA: 0, rRNA: 0, ncRNA: 0, tmRNA: 0 };

/**
 * Features whose gene name, locus tag, ID or product contains the words typed
 * (all of them, any case). Exact name matches come first; a gene and its CDS
 * at the same place are listed once (the CDS, which carries the product).
 */
export function searchFeatures(features, query, max = 500) {
  const words = String(query || "").toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const q = words.join(" ");
  const scored = [];
  for (const f of features) {
    const names = [f.gene, f.name, f.locusTag, f.id].map((s) => s.toLowerCase());
    const hay = names.join("\n") + "\n" + f.product.toLowerCase() + "\n" + f.type.toLowerCase();
    if (!words.every((w) => hay.includes(w))) continue;
    const score = names.includes(q) ? 0 : names.some((s) => s.startsWith(q)) ? 1 : names.some((s) => s.includes(q)) ? 2 : 3;
    scored.push({ f, score });
  }
  scored.sort((a, b) => a.score - b.score || (TYPE_RANK[a.f.type] ?? 2) - (TYPE_RANK[b.f.type] ?? 2) ||
    a.f.chr.localeCompare(b.f.chr) || a.f.start - b.f.start);
  const seen = new Set();
  const out = [];
  for (const { f } of scored) {
    const key = `${f.chr}:${f.start}-${f.end}${f.strand}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(f);
    if (out.length >= max) break;
  }
  return out;
}

/** A short label for a feature: gene name, else locus tag, else ID. */
export const featureLabel = (f) => f.gene || f.name || f.locusTag || f.id || f.type;

// --- text tables ---------------------------------------------------------------------------

/** Rows as tab-separated text with a header line. */
export function toTsv(columns, rows) {
  const clean = (v) => String(v ?? "").replace(/[\t\r\n]+/g, " ");
  return [columns.join("\t"), ...rows.map((r) => r.map(clean).join("\t"))].join("\n") + "\n";
}

/**
 * BED text (0-based starts) for features { chr, start, end, name, score?, strand? }.
 * A feature with `blocks` ([{ start, end }], e.g. the two primers of a product)
 * is written as BED12.
 */
export function toBed(features, trackName) {
  const lines = trackName ? [`track name="${trackName.replace(/"/g, "'")}"`] : [];
  for (const f of features) {
    const name = String(f.name ?? ".").replace(/\s+/g, "_") || ".";
    const row = [f.chr, f.start, f.end, name, Math.max(0, Math.min(1000, Math.round(f.score ?? 0))), f.strand === "-" ? "-" : f.strand === "+" ? "+" : "."];
    if (f.blocks?.length) {
      const b = [...f.blocks].sort((x, y) => x.start - y.start);
      row.push(f.start, f.end, "0", b.length, b.map((x) => x.end - x.start).join(","), b.map((x) => x.start - f.start).join(","));
    }
    lines.push(row.join("\t"));
  }
  return lines.join("\n") + "\n";
}
