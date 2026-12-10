// Oligo thermodynamics: melting temperature, free energy, hairpins and dimers.
//
// Why this exists beside Primer3. Primer3 picks and scores primers, and it is what the
// primer pane and the primer book use for the numbers a person reads off a design. But
// Primer3 is a WebAssembly program: it has to be started, handed a job and waited for.
// Designing the tail of a Gibson primer means asking "how hot is this overlap?" a few
// hundred times while the overlap grows one base at a time, and the same goes for a
// sequencing walk or a batch of targets. Those sums are done here, in the page, with the
// published nearest-neighbour parameters, so the answer is immediate.
//
// The parameters are the unified set:
//   SantaLucia J (1998). A unified view of polymer, dumbbell, and oligonucleotide DNA
//   nearest-neighbor thermodynamics. PNAS 95(4):1460-1465. (Table 1 and the
//   initiation and symmetry terms; entropy salt correction, equation 7.)
//   SantaLucia J, Hicks D (2004). The thermodynamics of DNA structural motifs.
//   Annual Review of Biophysics and Biomolecular Structure 33:415-440.
// Magnesium and dNTPs are folded into an equivalent sodium concentration by
//   von Ahsen N, Wittwer CT, Schütz E (2001). Oligonucleotide melting temperatures under
//   PCR conditions. Clinical Chemistry 47(11):1956-1961.
// This is the same parameter set and the same two corrections Primer3 uses with
// PRIMER_TM_FORMULA=1 and PRIMER_SALT_CORRECTIONS=1, which is how this app runs it.
//
// What is approximate, and said so where it is used: the hairpin and dimer search below
// stacks matched base pairs and charges a loop penalty. It is not the full thermodynamic
// alignment Primer3 does, and it does not claim to be. It is here to rank structures and
// to draw the worst one, and the drawing shows exactly what was counted.
//
// DOM-free: it runs on the page, in a worker and under Node (test/tm.test.mjs).
import { revcomp } from "../browser/seqtools.js";

export const R = 1.9872;          // gas constant, cal/(mol·K)
const K = 273.15;

/** Nearest-neighbour stacks, 5'->3' on the top strand: [dH kcal/mol, dS cal/(mol·K)]. */
export const NN = {
  AA: [-7.9, -22.2], TT: [-7.9, -22.2],
  AT: [-7.2, -20.4],
  TA: [-7.2, -21.3],
  CA: [-8.5, -22.7], TG: [-8.5, -22.7],
  GT: [-8.4, -22.4], AC: [-8.4, -22.4],
  CT: [-7.8, -21.0], AG: [-7.8, -21.0],
  GA: [-8.2, -22.2], TC: [-8.2, -22.2],
  CG: [-10.6, -27.2],
  GC: [-9.8, -24.4],
  GG: [-8.0, -19.9], CC: [-8.0, -19.9],
};
/** Helix initiation, by which base pair is at that end. */
const INIT = { GC: [0.1, -2.8], AT: [2.3, 4.1] };
/** Self-complementary strands pay a symmetry term. */
const SYMMETRY = [0, -1.4];

/** Reaction conditions, in mM, mM, mM and nM. The same defaults as the primer pane. */
export const CONDITIONS = { saltMono: 50, saltDiv: 1.5, dntp: 0.6, dnaConc: 50 };

export const clean = (s) => String(s || "").replace(/[^A-Za-z]/g, "").toUpperCase().replace(/U/g, "T");
const isPlain = (s) => /^[ACGT]+$/.test(s);

/**
 * Enthalpy and entropy of a perfectly matched duplex, at 1 M sodium.
 * @returns {{ dH: number, dS: number, symmetric: boolean }} kcal/mol and cal/(mol·K)
 */
export function duplexEnergy(seq) {
  const s = clean(seq);
  if (s.length < 2) throw new Error("A duplex needs at least two bases.");
  if (!isPlain(s)) throw new Error("Only A, C, G and T have nearest-neighbour parameters. Spell out an ambiguous base first.");
  let dH = 0;
  let dS = 0;
  for (let i = 0; i + 1 < s.length; i++) {
    const step = NN[s.slice(i, i + 2)];
    dH += step[0];
    dS += step[1];
  }
  for (const base of [s[0], s[s.length - 1]]) {
    const init = INIT[base === "G" || base === "C" ? "GC" : "AT"];
    dH += init[0];
    dS += init[1];
  }
  const symmetric = revcomp(s) === s;
  if (symmetric) { dH += SYMMETRY[0]; dS += SYMMETRY[1]; }
  return { dH, dS, symmetric };
}

/**
 * The sodium concentration (M) that stands in for the whole buffer.
 * Magnesium not taken up by dNTPs is worth 120 times its square root in sodium.
 */
export function equivalentSodium({ saltMono = CONDITIONS.saltMono, saltDiv = CONDITIONS.saltDiv, dntp = CONDITIONS.dntp } = {}) {
  const free = Math.max(0, saltDiv - dntp);
  const mM = Math.max(0.01, saltMono + 120 * Math.sqrt(free));
  return mM / 1000;
}

/**
 * Melting temperature of an oligo against its perfect complement, in °C.
 * `dnaConc` is the total strand concentration in nM, as Primer3 takes it.
 */
export function tm(seq, opts = {}) {
  const o = { ...CONDITIONS, ...opts };
  const s = clean(seq);
  const { dH, dS, symmetric } = duplexEnergy(s);
  // entropy salt correction: 0.368 per phosphate, per ln of the sodium concentration
  const dSsalt = dS + 0.368 * (s.length - 1) * Math.log(equivalentSodium(o));
  // a self-complementary strand melts against itself, so the concentration term loses its 4
  const ct = Math.max(1e-12, o.dnaConc * 1e-9) / (symmetric ? 1 : 4);
  return (dH * 1000) / (dSsalt + R * Math.log(ct)) - K;
}

/** Free energy of the perfect duplex at 37 °C, kcal/mol (salt-corrected). */
export function deltaG(seq, opts = {}) {
  const o = { ...CONDITIONS, ...opts };
  const s = clean(seq);
  const { dH, dS } = duplexEnergy(s);
  const dSsalt = dS + 0.368 * (s.length - 1) * Math.log(equivalentSodium(o));
  return dH - (37 + K) * (dSsalt / 1000);
}

/** GC as a percentage, counting S as GC and W as AT; other ambiguity codes count as half. */
export function gcPercent(seq) {
  const s = clean(seq);
  if (!s.length) return 0;
  let gc = 0;
  for (const b of s) gc += b === "G" || b === "C" || b === "S" ? 1 : b === "A" || b === "T" || b === "W" ? 0 : 0.5;
  return (100 * gc) / s.length;
}

// --- ambiguous bases -------------------------------------------------------------------
export const IUPAC = { A: "A", C: "C", G: "G", T: "T", R: "AG", Y: "CT", S: "CG", W: "AT",
  K: "GT", M: "AC", B: "CGT", D: "AGT", H: "ACT", V: "ACG", N: "ACGT" };

/** How many plain sequences a degenerate one stands for. */
export function degeneracy(seq) {
  let n = 1;
  for (const b of clean(seq)) n *= (IUPAC[b] || "N").length;
  return n;
}

/**
 * Every plain sequence a degenerate one stands for, up to `max` of them.
 * @returns {{ list: string[], total: number, truncated: boolean }}
 */
export function expand(seq, { max = 512 } = {}) {
  const s = clean(seq);
  const total = degeneracy(s);
  let list = [""];
  let truncated = false;
  for (const b of s) {
    const choices = IUPAC[b] || "ACGT";
    const next = [];
    for (const head of list) for (const c of choices) next.push(head + c);
    if (next.length > max) { truncated = true; list = next.slice(0, max); break; }
    list = next;
  }
  return { list, total, truncated };
}

/**
 * The melting temperature of a degenerate oligo: the range its members cover.
 * @returns {{ min, max, mean, members: number, truncated: boolean }}
 */
export function tmRange(seq, opts = {}) {
  const { list, total, truncated } = expand(seq, { max: opts.max ?? 512 });
  if (!list.length) throw new Error("Nothing to work out a melting temperature for.");
  const all = list.map((x) => tm(x, opts));
  return { min: Math.min(...all), max: Math.max(...all), mean: all.reduce((a, b) => a + b, 0) / all.length,
    members: total, truncated };
}

// --- hairpins and dimers ---------------------------------------------------------------
// Both are the same sum: lay two stretches of DNA against each other, pair what pairs, and
// add up the stacks of neighbouring pairs. A mismatch simply breaks the stacking rather
// than being given an energy of its own, so these numbers are a little kinder than a full
// thermodynamic alignment. They are used to rank structures, not to report a measurement.

const PAIRS = { A: "T", T: "A", G: "C", C: "G" };
const pairs = (a, b) => PAIRS[a] === b;

/** Hairpin loop penalty at 37 °C, kcal/mol (SantaLucia & Hicks 2004, table of loop initiations). */
const LOOP = { 3: 3.5, 4: 3.5, 5: 3.3, 6: 4.0, 7: 4.2, 8: 4.3, 9: 4.5, 10: 4.6, 12: 5.0, 14: 5.1, 16: 5.3, 20: 5.6, 25: 5.9, 30: 6.1 };
function loopPenalty(n) {
  if (n < 3) return Infinity;
  if (LOOP[n] !== undefined) return LOOP[n];
  const keys = Object.keys(LOOP).map(Number).sort((a, b) => a - b);
  const below = keys.filter((k) => k < n).pop();
  if (n > 30) return LOOP[30] + 1.75 * R * (37 + K) * Math.log(n / 30) / 1000;
  const above = keys.find((k) => k > n);
  const f = (n - below) / (above - below);
  return LOOP[below] + f * (LOOP[above] - LOOP[below]);
}

/**
 * The stacking energy of a run of paired bases, with helix initiation at both ends.
 * `top` runs 5'->3'; `bottom` is what it is paired with, 3'->5'.
 */
function stackEnergy(top, bottom, salt) {
  if (top.length < 2) return 0;
  let dH = 0;
  let dS = 0;
  let stacks = 0;
  for (let i = 0; i + 1 < top.length; i++) {
    // only a step where both pairs are made is a stack
    if (!pairs(top[i], bottom[i]) || !pairs(top[i + 1], bottom[i + 1])) continue;
    const step = NN[top.slice(i, i + 2)];
    if (!step) continue;
    dH += step[0];
    dS += step[1];
    stacks++;
  }
  if (!stacks) return 0;
  for (const base of [top[0], top[top.length - 1]]) {
    const init = INIT[base === "G" || base === "C" ? "GC" : "AT"];
    dH += init[0];
    dS += init[1];
  }
  const dSsalt = dS + 0.368 * stacks * Math.log(salt);
  return dH - (37 + K) * (dSsalt / 1000);
}

/** The longest run of paired positions, and where it starts. */
function bestRun(top, bottom) {
  let best = { at: 0, len: 0 };
  let run = 0;
  for (let i = 0; i < top.length; i++) {
    if (pairs(top[i], bottom[i])) {
      run++;
      if (run > best.len) best = { at: i - run + 1, len: run };
    } else run = 0;
  }
  return best;
}

/**
 * The most stable structure two oligos make together (a self-dimer when they are the same
 * sequence). The second oligo is read 3'->5' underneath the first, which is how the two
 * strands of a duplex sit.
 * @returns {{ dG, pairs: number, offset: number, threePrime: boolean, drawing: string }}
 *   `threePrime` is true when the structure reaches the 3' end of either oligo, which is
 *   the kind that primes. `dG` is 0 when nothing pairs.
 */
export function dimer(a, b = a, opts = {}) {
  const o = { ...CONDITIONS, ...opts };
  const top = clean(a);
  const other = clean(b);
  if (!isPlain(top) || !isPlain(other)) throw new Error("Only A, C, G and T can be checked for dimers.");
  const salt = equivalentSodium(o);
  const flipped = other.split("").reverse().join("");   // the other oligo written 3'->5'
  let best = null;
  // slide the second oligo along the first; `offset` is where its 3' end sits
  for (let offset = -(flipped.length - 1); offset < top.length; offset++) {
    const from = Math.max(0, offset);
    const to = Math.min(top.length, offset + flipped.length);
    if (to - from < 2) continue;
    const topPart = top.slice(from, to);
    const botPart = flipped.slice(from - offset, to - offset);
    const run = bestRun(topPart, botPart);
    if (run.len < 2) continue;
    const t = topPart.slice(run.at, run.at + run.len);
    const bpart = botPart.slice(run.at, run.at + run.len);
    const dG = stackEnergy(t, bpart, salt);
    if (dG >= 0) continue;
    // does it hold the 3' end of either oligo? (the end that gets extended)
    // flipped[0] is the second oligo's 3' end; top's is its last base
    const topEnd = from + run.at + run.len === top.length;
    const botEnd = from - offset + run.at === 0;
    const hit = { dG, pairs: run.len, offset, threePrime: topEnd || botEnd,
      from: from + run.at, to: from + run.at + run.len, topPart, botPart, runAt: run.at, runLen: run.len };
    if (!best || hit.dG < best.dG) best = hit;
  }
  if (!best) return { dG: 0, pairs: 0, offset: 0, threePrime: false, drawing: "No two bases pair." };
  return { dG: best.dG, pairs: best.pairs, offset: best.offset, threePrime: best.threePrime,
    drawing: drawDimer(top, other, best.offset) };
}

/** The structure written out, so a person can see what was counted. */
export function drawDimer(a, b, offset) {
  const top = clean(a);
  const flipped = clean(b).split("").reverse().join("");
  const lead = Math.max(0, -offset);
  const topLine = " ".repeat(lead) + top;
  const botLine = " ".repeat(Math.max(0, offset)) + flipped;
  const n = Math.max(topLine.length, botLine.length);
  let bars = "";
  for (let i = 0; i < n; i++) {
    const t = topLine[i];
    const u = botLine[i];
    bars += t && u && pairs(t, u) ? "|" : " ";
  }
  return [`5'-${topLine}-3'`, `   ${bars}`, `3'-${botLine}-5'`].join("\n");
}

/**
 * The most stable hairpin an oligo folds into: a stem of at least three pairs round a loop
 * of at least three bases.
 * @returns {{ dG, stem: number, loop: number, at: number, drawing: string }}
 */
export function hairpin(seq, opts = {}) {
  const o = { ...CONDITIONS, ...opts };
  const s = clean(seq);
  if (!isPlain(s)) throw new Error("Only A, C, G and T can be checked for hairpins.");
  const salt = equivalentSodium(o);
  let best = null;
  for (let i = 0; i < s.length; i++) {
    for (let j = i + 4; j < s.length; j++) {
      // the stem grows outwards from the pair (i, j); the loop is what is left between
      let stem = 0;
      while (i - stem >= 0 && j + stem < s.length && pairs(s[i - stem], s[j + stem])) stem++;
      if (stem < 3) continue;
      const loop = j - i - 1;
      if (loop < 3) continue;
      const left = s.slice(i - stem + 1, i + 1);
      const right = s.slice(j, j + stem).split("").reverse().join("");
      const dG = stackEnergy(left, right, salt) + loopPenalty(loop);
      if (dG >= 0) continue;
      if (!best || dG < best.dG) best = { dG, stem, loop, at: i - stem + 1, close: j + stem };
    }
  }
  if (!best) return { dG: 0, stem: 0, loop: 0, at: 0, drawing: "No hairpin with a stem of three pairs or more." };
  return { ...best, drawing: drawHairpin(s, best) };
}

/**
 * The hairpin written out: the stem as two paired lines, the loop named beside it.
 * The molecule is before - stem - loop - stem back - after; the second half of the stem is
 * drawn under the first, read the other way, which is how it folds.
 */
export function drawHairpin(seq, h) {
  const s = clean(seq);
  const rev = (x) => x.split("").reverse().join("");
  const left = s.slice(h.at, h.at + h.stem);
  const loop = s.slice(h.at + h.stem, h.at + h.stem + h.loop);
  const rightAt = h.at + h.stem + h.loop;
  const right = s.slice(rightAt, rightAt + h.stem);
  const before = s.slice(0, h.at);
  const after = rev(s.slice(rightAt + h.stem));
  const pad = Math.max(before.length, after.length);
  const topArm = " ".repeat(pad - before.length) + before;
  const botArm = " ".repeat(pad - after.length) + after;
  const bars = left.split("").map((c, i) => (pairs(c, right[h.stem - 1 - i]) ? "|" : " ")).join("");
  return [
    `5'-${topArm}${left} ${loop}`,
    `   ${" ".repeat(pad)}${bars} ${" ".repeat(Math.max(0, loop.length - 1))}|`,
    `3'-${botArm}${rev(right)} ${"-".repeat(loop.length)}`,
  ].join("\n");
}

/**
 * Everything worth knowing about one oligo, in one call.
 * `anneal` is the part that matches the template when the oligo has a tail; without one it
 * is the whole oligo. A tailed primer has two melting temperatures that matter: the
 * annealing part in the first rounds, and the whole oligo once it is in the product.
 */
export function profile(seq, { anneal = null, ...opts } = {}) {
  const s = clean(seq);
  const tail = anneal ? s.slice(0, s.length - clean(anneal).length) : "";
  const degenerate = !isPlain(s);
  const out = {
    seq: s, length: s.length, gc: gcPercent(s), tail,
    gcClamp: (s.slice(-5).match(/[GC]/g) || []).length,
    runs: Math.max(0, ...(s.match(/([ACGTN])\1*/g) || []).map((r) => r.length)),
    degenerate, members: degenerate ? degeneracy(s) : 1,
  };
  if (degenerate) {
    const range = tmRange(s, opts);
    out.tm = range.mean;
    out.tmMin = range.min;
    out.tmMax = range.max;
    out.hairpin = null;
    out.selfDimer = null;
    return out;
  }
  out.tm = tm(s, opts);
  out.dG = deltaG(s, opts);
  out.annealTm = anneal ? tm(clean(anneal), opts) : out.tm;
  out.hairpin = hairpin(s, opts);
  out.selfDimer = dimer(s, s, opts);
  return out;
}

/**
 * The shortest stretch of `text` ending at `end` whose melting temperature reaches
 * `target`. Used wherever a piece has to be grown to a temperature: a Gibson overlap, a
 * sequencing primer, the annealing part of a tailed primer.
 * @param {string} text the sequence to take from
 * @param {number} end where the piece ends (exclusive)
 * @returns {{ seq, start, end, tm }|null} null when even the longest allowed piece is too cold
 */
export function growTo(text, end, { target = 60, min = 15, max = 45, ...opts } = {}) {
  const s = clean(text);
  let last = null;
  for (let n = min; n <= max; n++) {
    const start = end - n;
    if (start < 0) break;
    const piece = s.slice(start, end);
    if (piece.length < n) break;
    const t = tm(piece, opts);
    last = { seq: piece, start, end, tm: t };
    if (t >= target) return last;
  }
  return last && last.tm >= target ? last : null;
}

/** The same, forwards: the shortest piece starting at `start` that reaches the target. */
export function growFrom(text, start, { target = 60, min = 15, max = 45, ...opts } = {}) {
  const s = clean(text);
  let last = null;
  for (let n = min; n <= max; n++) {
    const end = start + n;
    if (end > s.length) break;
    const piece = s.slice(start, end);
    const t = tm(piece, opts);
    last = { seq: piece, start, end, tm: t };
    if (t >= target) return last;
  }
  return last && last.tm >= target ? last : null;
}
