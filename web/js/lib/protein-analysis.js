// Published protein methods, written out here so every number can be traced to a
// paper. Nothing in this file is a fold prediction: the secondary-structure values
// are propensities from residue tables, and the membrane and signal rules are
// published rules of thumb, not trained models.
//
// Sources, by section:
//   Kyte-Doolittle hydropathy        Kyte J, Doolittle RF (1982) J Mol Biol 157:105-132
//   Hopp-Woods hydrophilicity        Hopp TP, Woods KR (1981) PNAS 78:3824-3828
//   Chou-Fasman propensities         Chou PY, Fasman GD (1978) Adv Enzymol 47:45-148
//   FoldIndex disorder               Prilusky J et al. (2005) Bioinformatics 21:3435-3438
//   Membrane-helix rule              Kyte & Doolittle (1982), window 19 over 1.6
//   Signal-peptide rule              von Heijne G (1985) J Mol Biol 184:99-105
//   Kolaskar-Tongaonkar antigenicity Kolaskar AS, Tongaonkar PC (1990) FEBS Lett 276:172-174
//   Emini surface accessibility      Emini EA et al. (1985) J Virol 55:836-839
//   Karplus-Schulz flexibility       Karplus PA, Schulz GE (1985) Naturwissenschaften 72:212-213
//   Jameson-Wolf style index         Jameson BA, Wolf H (1988) CABIOS 4:181-186
//   Protease specificities           ExPASy PeptideCutter rules; CNBr: Gross E, Witkop B (1962)
//   PROSITE patterns                 Sigrist CJA et al. (2013) NAR 41:D344-D347 (syntax only)
//
//   Instability index                Guruprasad K, Reddy BV, Pandit MW (1990) Protein Eng 4:155-161
//                                    (the dipeptide weights as Biopython's ProtParamData
//                                    carries them; Biopython License or BSD 3-Clause)
//   pI, Bjellqvist pK set            Bjellqvist B et al. (1993) Electrophoresis 14:1023-1031;
//                                    (1994) 15:529-539 (as ExPASy ProtParam and Biopython use)
//
// Left out on purpose: GOR, whose information matrices are not reproduced here. The
// view says so where a reader would look for it.

import { cleanProtein, mass, KD } from "./protein.js";

export { cleanProtein, mass, KD };

/** Hopp & Woods (1981) hydrophilicity; high is hydrophilic (often surface). */
export const HOPP = { R: 3.0, D: 3.0, E: 3.0, K: 3.0, S: 0.3, N: 0.2, Q: 0.2, G: 0.0, P: 0.0, T: -0.4,
  A: -0.5, H: -0.5, C: -1.0, M: -1.3, V: -1.5, I: -1.8, L: -1.8, Y: -2.3, F: -2.5, W: -3.4 };

/** Chou & Fasman (1978) conformational parameters: helix, sheet and turn. */
export const CF_HELIX = { E: 1.51, M: 1.45, A: 1.42, L: 1.21, K: 1.16, F: 1.13, Q: 1.11, W: 1.08, I: 1.08,
  V: 1.06, D: 1.01, H: 1.00, R: 0.98, T: 0.83, S: 0.77, C: 0.70, Y: 0.69, N: 0.67, P: 0.57, G: 0.57 };
export const CF_SHEET = { V: 1.70, I: 1.60, Y: 1.47, C: 1.19, W: 1.37, F: 1.38, L: 1.30, T: 1.19, M: 1.05,
  Q: 1.10, R: 0.93, N: 0.89, H: 0.87, A: 0.83, S: 0.75, G: 0.75, K: 0.74, P: 0.55, D: 0.54, E: 0.37 };
export const CF_TURN = { N: 1.56, G: 1.56, P: 1.52, D: 1.46, S: 1.43, C: 1.19, Y: 1.14, K: 1.01, Q: 0.98,
  T: 0.96, W: 0.96, R: 0.95, H: 0.95, E: 0.74, A: 0.66, M: 0.60, F: 0.60, L: 0.59, V: 0.50, I: 0.47 };

/** Kolaskar & Tongaonkar (1990) antigenic propensity. */
export const KOLASKAR = { A: 1.064, C: 1.412, D: 0.866, E: 0.851, F: 1.091, G: 0.874, H: 1.105, I: 1.152,
  K: 0.930, L: 1.250, M: 0.826, N: 0.776, P: 1.064, Q: 1.015, R: 0.873, S: 1.012, T: 0.909, V: 1.383,
  W: 0.893, Y: 1.161 };

/** Emini et al. (1985) fractional surface probability, used as a product over 6 residues. */
export const EMINI_DELTA = { A: 0.49, R: 0.95, N: 0.78, D: 0.81, C: 0.26, Q: 0.84, E: 0.84, G: 0.48,
  H: 0.66, I: 0.34, L: 0.40, K: 0.97, M: 0.48, F: 0.42, P: 0.75, S: 0.65, T: 0.70, W: 0.51, Y: 0.76, V: 0.36 };

/** Karplus & Schulz (1985) backbone flexibility (average over all neighbours). */
export const KARPLUS = { A: 1.041, R: 1.038, N: 1.117, D: 1.033, C: 0.960, Q: 1.165, E: 1.094, G: 1.142,
  H: 0.982, I: 1.002, L: 0.967, K: 1.093, M: 0.947, F: 0.930, P: 1.055, S: 1.169, T: 1.073, W: 0.925,
  Y: 0.961, V: 0.982 };

/** The scales offered along the sequence, with what each one is for. */
export const SCALES = {
  kd: { label: "Kyte-Doolittle hydropathy", table: KD, cite: "Kyte & Doolittle 1982", window: 9, zero: 0 },
  hopp: { label: "Hopp-Woods hydrophilicity", table: HOPP, cite: "Hopp & Woods 1981", window: 7, zero: 0 },
  helix: { label: "Chou-Fasman helix propensity", table: CF_HELIX, cite: "Chou & Fasman 1978", window: 6, zero: 1 },
  sheet: { label: "Chou-Fasman sheet propensity", table: CF_SHEET, cite: "Chou & Fasman 1978", window: 5, zero: 1 },
  turn: { label: "Chou-Fasman turn propensity", table: CF_TURN, cite: "Chou & Fasman 1978", window: 4, zero: 1 },
  kolaskar: { label: "Kolaskar-Tongaonkar antigenicity", table: KOLASKAR, cite: "Kolaskar & Tongaonkar 1990", window: 7, zero: 1 },
  flex: { label: "Karplus-Schulz flexibility", table: KARPLUS, cite: "Karplus & Schulz 1985", window: 7, zero: 1 },
};

/**
 * The mean of a residue table over a sliding window, one value per centre residue.
 * Returns [{ at, value }] with `at` 1-based. Residues with no table value count as the
 * table's own mean, so one unknown letter does not punch a hole in the curve.
 */
export function profile(seq, table, window = 9) {
  const s = String(seq);
  const w = Math.max(1, Math.min(window | 0 || 1, s.length));
  const out = [];
  if (!s.length) return out;
  const vals = Object.values(table);
  const fallback = vals.reduce((a, b) => a + b, 0) / (vals.length || 1);
  let sum = 0;
  for (let i = 0; i < s.length; i++) {
    sum += table[s[i]] ?? fallback;
    if (i >= w) sum -= table[s[i - w]] ?? fallback;
    if (i >= w - 1) out.push({ at: i - Math.floor((w - 1) / 2) + 1, value: sum / w });
  }
  return out;
}

/**
 * Emini surface accessibility: the product of six fractional surface probabilities,
 * divided by the value expected for an average hexapeptide (0.37^6). Over 1 means
 * more exposed than average.
 */
export function eminiProfile(seq, window = 6) {
  const s = String(seq);
  const w = Math.max(1, Math.min(window | 0 || 6, s.length));
  const out = [];
  if (!s.length) return out;
  for (let i = 0; i + w <= s.length; i++) {
    let p = 1;
    for (let k = 0; k < w; k++) p *= EMINI_DELTA[s[i + k]] ?? 0.37;
    out.push({ at: i + Math.floor((w - 1) / 2) + 1, value: p / 0.37 ** w });
  }
  return out;
}

/** Scale a profile's values into 0..1 over its own range (for mixing scales). */
function normalise(list) {
  if (!list.length) return new Map();
  let lo = Infinity;
  let hi = -Infinity;
  for (const p of list) { if (p.value < lo) lo = p.value; if (p.value > hi) hi = p.value; }
  const span = hi - lo || 1;
  return new Map(list.map((p) => [p.at, (p.value - lo) / span]));
}

/**
 * An antigenic index in the style of Jameson & Wolf (1988): hydrophilicity,
 * surface accessibility, flexibility and turn propensity mixed with the published
 * weights, each scaled over its own range first.
 *
 * Jameson & Wolf weight two secondary-structure terms (Chou-Fasman and Garnier)
 * at 0.2 each. Only the Chou-Fasman term is here, carrying the whole 0.4, because
 * this app does not reproduce the Garnier information matrices. The index is
 * therefore "in the style of", not the published index itself.
 */
export function antigenicIndex(seq, window = 7) {
  const s = String(seq);
  if (!s.length) return [];
  const hopp = normalise(profile(s, HOPP, window));
  const emini = normalise(eminiProfile(s, 6));
  const flex = normalise(profile(s, KARPLUS, window));
  const turn = normalise(profile(s, CF_TURN, 4));
  const out = [];
  for (let at = 1; at <= s.length; at++) {
    const parts = [[0.3, hopp], [0.15, emini], [0.15, flex], [0.4, turn]];
    let value = 0;
    let weight = 0;
    for (const [w, map] of parts) if (map.has(at)) { value += w * map.get(at); weight += w; }
    if (weight) out.push({ at, value: value / weight });
  }
  return out;
}

/**
 * FoldIndex (Prilusky et al. 2005): 2.785 * mean scaled hydrophobicity - |mean net
 * charge| - 1.151, over a window. Below zero means the stretch looks disordered.
 */
export function foldIndex(seq, window = 51) {
  const s = String(seq);
  const w = Math.max(1, Math.min(window | 0 || 51, s.length));
  const out = [];
  if (!s.length) return out;
  const hyd = (c) => ((KD[c] ?? 0) + 4.5) / 9;
  const chg = (c) => (c === "D" || c === "E" ? -1 : c === "K" || c === "R" ? 1 : 0);
  let h = 0;
  let q = 0;
  for (let i = 0; i < s.length; i++) {
    h += hyd(s[i]);
    q += chg(s[i]);
    if (i >= w) { h -= hyd(s[i - w]); q -= chg(s[i - w]); }
    if (i >= w - 1) out.push({ at: i - Math.floor((w - 1) / 2) + 1, value: 2.785 * (h / w) - Math.abs(q / w) - 1.151 });
  }
  return out;
}

/** Runs where a profile stays on one side of a cut-off, at least `min` residues long. */
export function runsOver(list, cut, min, { below = false } = {}) {
  const out = [];
  let from = null;
  for (const p of list) {
    const on = below ? p.value < cut : p.value > cut;
    if (on && from == null) from = p.at;
    if (!on && from != null) { if (p.at - from >= min) out.push({ start: from, end: p.at - 1 }); from = null; }
  }
  if (from != null && list.at(-1).at - from + 1 >= min) out.push({ start: from, end: list.at(-1).at });
  return out;
}

/**
 * Stretches that look like membrane helices by the Kyte-Doolittle rule: a mean
 * hydropathy over 1.6 across a window of 19. Each segment runs over the windows that
 * pass, trimmed to its outermost hydrophobic residues. It is a rule of thumb from the 1982
 * paper, not a trained predictor, and it over-calls signal peptides and buried cores.
 */
export function membraneSegments(seq, { window = 19, cut = 1.6 } = {}) {
  const s = cleanProtein(seq);
  const list = profile(s, KD, window);
  // any window over the cut marks a segment; the segment is the windows' whole span
  const half = Math.floor((window - 1) / 2);
  const out = [];
  for (const r of runsOver(list, cut, 1)) {
    let start = Math.max(1, r.start - half);
    let end = Math.min(s.length, r.end + half);
    // the ends are trimmed back to the first and last hydrophobic residue
    while (start < end && !((KD[s[start - 1]] ?? 0) > 0)) start++;
    while (end > start && !((KD[s[end - 1]] ?? 0) > 0)) end--;
    const last = out.at(-1);
    if (last && start <= last.end + 1) last.end = Math.max(last.end, end);
    else out.push({ start, end, kind: "membrane" });
  }
  return out;
}

/**
 * A signal peptide by von Heijne's tripartite rule: a short positively charged
 * n-region, a hydrophobic h-region of at least seven residues inside the first 30,
 * and a c-region with small residues at the -3 and -1 positions of the cut.
 * Rough: it is three published conditions, not a trained model, and it will call
 * N-terminal membrane anchors as signals.
 */
export function signalPeptide(seq) {
  const s = cleanProtein(seq).slice(0, 60);
  const reasons = [];
  if (s.length < 20) return { found: false, reasons: ["The sequence is too short to judge."] };
  const nRegion = s.slice(0, 6);
  const charge = [...nRegion].reduce((a, c) => a + (c === "K" || c === "R" ? 1 : c === "D" || c === "E" ? -1 : 0), 0);
  const hydrophobic = new Set("AVLIMFWCG");
  let best = null;
  for (let start = 4; start < 22; start++) {
    let len = 0;
    while (start + len < s.length && hydrophobic.has(s[start + len])) len++;
    if (len >= 7 && (!best || len > best.len)) best = { start, len };
  }
  if (charge > 0) reasons.push(`The first six residues carry a charge of +${charge}.`);
  else reasons.push("The first six residues are not positively charged.");
  if (best) reasons.push(`A hydrophobic stretch of ${best.len} runs from residue ${best.start + 1}.`);
  else reasons.push("No hydrophobic stretch of seven or more in the first 22 residues.");
  if (!best) return { found: false, reasons };
  // The cut is looked for in the c-region, past the hydrophobic core: small residues
  // at -3 and -1 (von Heijne's (-3,-1) rule), with alanine at both the commonest case.
  const small = new Set("AGSCTV");
  const coreEnd = best.start + best.len;        // 1-based position of the last core residue
  let site = null;
  let bestScore = -1;
  for (let cut = coreEnd + 1; cut <= Math.min(s.length - 1, coreEnd + 10); cut++) {
    if (cut < 15 || cut > 40) continue;
    const m1 = s[cut - 1];
    const m3 = s[cut - 3];
    if (!small.has(m1) || !small.has(m3) || s[cut] === "P") continue;
    const score = (m1 === "A" ? 2 : 1) + (m3 === "A" ? 2 : 1);
    if (score > bestScore) { bestScore = score; site = cut; }
  }
  if (site) reasons.push(`Small residues at -3 (${s[site - 3]}) and -1 (${s[site - 1]}) put the cut after residue ${site}.`);
  else reasons.push("No -3/-1 small-residue pair was found after the hydrophobic stretch.");
  const found = charge > 0 && !!site;
  return { found, cleavage: site || null, hRegion: best ? { start: best.start + 1, end: best.start + best.len } : null, reasons };
}

// --- stability and charge, ProtParam's way ----------------------------------------------
/**
 * Guruprasad's dipeptide instability weights (DIWV), first residue by row, second by
 * column in the order ACDEFGHIKLMNPQRSTVWY.
 */
const DIWV_ORDER = "ACDEFGHIKLMNPQRSTVWY";
const DIWV = {
  A: [1, 44.94, -7.49, 1, 1, 1, -7.49, 1, 1, 1, 1, 1, 20.26, 1, 1, 1, 1, 1, 1, 1],
  C: [1, 1, 20.26, 1, 1, 1, 33.6, 1, 1, 20.26, 33.6, 1, 20.26, -6.54, 1, 1, 33.6, -6.54, 24.68, 1],
  D: [1, 1, 1, 1, -6.54, 1, 1, 1, -7.49, 1, 1, 1, 1, 1, -6.54, 20.26, -14.03, 1, 1, 1],
  E: [1, 44.94, 20.26, 33.6, 1, 1, -6.54, 20.26, 1, 1, 1, 1, 20.26, 20.26, 1, 20.26, 1, 1, -14.03, 1],
  F: [1, 1, 13.34, 1, 1, 1, 1, 1, -14.03, 1, 1, 1, 20.26, 1, 1, 1, 1, 1, 1, 33.601],
  G: [-7.49, 1, 1, -6.54, 1, 13.34, 1, -7.49, -7.49, 1, 1, -7.49, 1, 1, 1, 1, -7.49, 1, 13.34, -7.49],
  H: [1, 1, 1, 1, -9.37, -9.37, 1, 44.94, 24.68, 1, 1, 24.68, -1.88, 1, 1, 1, -6.54, 1, -1.88, 44.94],
  I: [1, 1, 1, 44.94, 1, 1, 13.34, 1, -7.49, 20.26, 1, 1, -1.88, 1, 1, 1, 1, -7.49, 1, 1],
  K: [1, 1, 1, 1, 1, -7.49, 1, -7.49, 1, -7.49, 33.6, 1, -6.54, 24.64, 33.6, 1, 1, -7.49, 1, 1],
  L: [1, 1, 1, 1, 1, 1, 1, 1, -7.49, 1, 1, 1, 20.26, 33.6, 20.26, 1, 1, 1, 24.68, 1],
  M: [13.34, 1, 1, 1, 1, 1, 58.28, 1, 1, 1, -1.88, 1, 44.94, -6.54, -6.54, 44.94, -1.88, 1, 1, 24.68],
  N: [1, -1.88, 1, 1, -14.03, -14.03, 1, 44.94, 24.68, 1, 1, 1, -1.88, -6.54, 1, 1, -7.49, 1, -9.37, 1],
  P: [20.26, -6.54, -6.54, 18.38, 20.26, 1, 1, 1, 1, 1, -6.54, 1, 20.26, 20.26, -6.54, 20.26, 1, 20.26, -1.88, 1],
  Q: [1, -6.54, 20.26, 20.26, -6.54, 1, 1, 1, 1, 1, 1, 1, 20.26, 20.26, 1, 44.94, 1, -6.54, 1, -6.54],
  R: [1, 1, 1, 1, 1, -7.49, 20.26, 1, 1, 1, 1, 13.34, 20.26, 20.26, 58.28, 44.94, 1, 1, 58.28, -6.54],
  S: [1, 33.6, 1, 20.26, 1, 1, 1, 1, 1, 1, 1, 1, 44.94, 20.26, 20.26, 20.26, 1, 1, 1, 1],
  T: [1, 1, 1, 20.26, 13.34, -7.49, 1, 1, 1, 1, 1, -14.03, 1, -6.54, 1, 1, 1, 1, -14.03, 1],
  V: [1, 1, -14.03, 1, 1, -7.49, 1, 1, -1.88, 1, 1, 1, 20.26, 1, 1, 1, -7.49, 1, 1, -6.54],
  W: [-14.03, 1, 1, 1, 1, -9.37, 24.68, 1, 1, 13.34, 24.68, 13.34, 1, 1, 1, 1, -14.03, -7.49, 1, 1],
  Y: [24.68, 1, 24.68, -6.54, 1, -7.49, 13.34, 1, 1, 1, 44.94, 1, 13.34, 1, -15.91, 1, -7.49, 1, -9.37, 13.34],
};

/**
 * Instability index (Guruprasad et al. 1990): 10/L times the sum of the weights of
 * every neighbouring pair. Over 40 suggests the protein is unstable in a test tube.
 * An estimate from sequence alone. Pairs with a letter outside the twenty are skipped.
 */
export function instabilityIndex(seq) {
  const s = cleanProtein(seq);
  if (s.length < 2) return 0;
  let sum = 0;
  for (let i = 0; i < s.length - 1; i++) {
    const row = DIWV[s[i]];
    const j = DIWV_ORDER.indexOf(s[i + 1]);
    if (row && j >= 0) sum += row[j];
  }
  return (10 / s.length) * sum;
}

/** Bjellqvist pK values, with the end groups set by the first and last residue. */
const BJ_POS = { K: 10.0, R: 12.0, H: 5.98 };
const BJ_NEG = { D: 4.05, E: 4.45, C: 9.0, Y: 10.0 };
const BJ_NTERM = { A: 7.59, M: 7.0, S: 6.93, P: 8.36, T: 6.82, V: 7.44, E: 7.7 };
const BJ_CTERM = { D: 4.55, E: 4.75 };

/** Net charge at a pH with the Bjellqvist pK set (the ExPASy ProtParam method). */
export function chargeBjellqvist(seq, ph) {
  const s = cleanProtein(seq);
  if (!s.length) return 0;
  const n = {};
  for (const c of s) n[c] = (n[c] || 0) + 1;
  let q = 1 / (1 + 10 ** (ph - (BJ_NTERM[s[0]] ?? 7.5)));
  q -= 1 / (1 + 10 ** ((BJ_CTERM[s.at(-1)] ?? 3.55) - ph));
  for (const [c, pk] of Object.entries(BJ_POS)) q += (n[c] || 0) / (1 + 10 ** (ph - pk));
  for (const [c, pk] of Object.entries(BJ_NEG)) q -= (n[c] || 0) / (1 + 10 ** (pk - ph));
  return q;
}

/** The isoelectric point with the Bjellqvist pK set, by bisection. */
export function pIBjellqvist(seq) {
  const s = cleanProtein(seq);
  if (!s.length) return 7;
  let lo = 0;
  let hi = 14;
  for (let i = 0; i < 60; i++) {
    const mid = (lo + hi) / 2;
    if (chargeBjellqvist(s, mid) > 0) lo = mid; else hi = mid;
  }
  return (lo + hi) / 2;
}

// --- protease digest ------------------------------------------------------------------
/**
 * Where each protease cuts. `after` are the residues it cuts after; `notBefore` are
 * residues that block the cut when they follow. The rules are the ones ExPASy's
 * PeptideCutter states; CNBr cleaves after methionine (Gross & Witkop 1962).
 */
export const PROTEASES = {
  trypsin: { label: "Trypsin", after: "KR", notBefore: "P", note: "Cuts after K or R, not before proline." },
  chymotrypsin: { label: "Chymotrypsin (high specificity)", after: "FYW", notBefore: "P", note: "Cuts after F, Y or W, not before proline." },
  "chymotrypsin-low": { label: "Chymotrypsin (low specificity)", after: "FYWLM", notBefore: "P", note: "Adds L and M to the high-specificity rule." },
  lysc: { label: "Lys-C", after: "K", notBefore: "", note: "Cuts after every lysine." },
  gluc: { label: "Glu-C (ammonium bicarbonate)", after: "E", notBefore: "P", note: "Cuts after E, not before proline." },
  "gluc-phosphate": { label: "Glu-C (phosphate buffer)", after: "ED", notBefore: "P", note: "Cuts after E or D in phosphate buffer." },
  argc: { label: "Arg-C", after: "R", notBefore: "P", note: "Cuts after arginine, not before proline." },
  aspn: { label: "Asp-N", before: "D", note: "Cuts before every aspartate." },
  cnbr: { label: "CNBr", after: "M", notBefore: "", note: "Chemical cleavage after methionine; the peptide ends in homoserine lactone, which is not in the mass here." },
};

/** The cut positions (1-based, the cut is after this residue) for one protease. */
export function cutSites(seq, enzyme) {
  const rule = PROTEASES[enzyme];
  const s = cleanProtein(seq);
  const sites = [];
  if (!rule) return sites;
  for (let i = 0; i < s.length - 1; i++) {
    if (rule.before) { if (rule.before.includes(s[i + 1])) sites.push(i + 1); continue; }
    if (!rule.after.includes(s[i])) continue;
    if (rule.notBefore && rule.notBefore.includes(s[i + 1])) continue;
    sites.push(i + 1);
  }
  return sites;
}

/**
 * The peptides a protease leaves, with their masses. `missed` allows that many
 * missed cleavages (0 gives the complete digest). Peptides are 1-based and inclusive.
 */
export function digest(seq, { enzyme = "trypsin", missed = 0, minLength = 1, maxLength = Infinity } = {}) {
  const s = cleanProtein(seq);
  if (!s.length) return [];
  const sites = cutSites(s, enzyme);
  const bounds = [0, ...sites, s.length];
  const out = [];
  for (let i = 0; i < bounds.length - 1; i++) {
    for (let k = 0; k <= missed && i + k + 1 < bounds.length; k++) {
      const start = bounds[i] + 1;
      const end = bounds[i + k + 1];
      const text = s.slice(start - 1, end);
      if (text.length < minLength || text.length > maxLength) continue;
      out.push({ start, end, seq: text, length: text.length, missed: k,
        mass: mass(text), mono: mass(text, { monoisotopic: true }) });
    }
  }
  return out.sort((a, b) => a.start - b.start || a.end - b.end);
}

/** [M+nH]n+ for a peptide's monoisotopic mass. */
export const mz = (m, z = 1) => (m + z * 1.00727646688) / z;

// --- motifs ----------------------------------------------------------------------------
/** A PROSITE pattern as a regular expression. Returns null when it cannot be read. */
export function prositeToRegex(pattern) {
  const text = String(pattern || "").trim().replace(/\.$/, "").replace(/-/g, "");
  if (!text) return null;
  let out = "";
  let i = 0;
  const aa = /[ACDEFGHIKLMNPQRSTVWYXBZU]/;
  while (i < text.length) {
    const c = text[i];
    if (c === "<") { out += "^"; i++; continue; }
    if (c === ">") { out += "$"; i++; continue; }
    if (c === "x" || c === "X") { out += "."; i++; }
    else if (c === "[") {
      const end = text.indexOf("]", i);
      if (end < 0) return null;
      out += "[" + text.slice(i + 1, end).toUpperCase() + "]";
      i = end + 1;
    } else if (c === "{") {
      const end = text.indexOf("}", i);
      if (end < 0) return null;
      out += "[^" + text.slice(i + 1, end).toUpperCase() + "]";
      i = end + 1;
    } else if (aa.test(c.toUpperCase())) { out += c.toUpperCase(); i++; }
    else return null;
    // a repeat count on the element just written
    if (text[i] === "(") {
      const end = text.indexOf(")", i);
      if (end < 0) return null;
      const inside = text.slice(i + 1, end);
      if (!/^\d+(,\d+)?$/.test(inside)) return null;
      out += "{" + inside + "}";
      i = end + 1;
    }
  }
  try { return new RegExp(out, "g"); } catch { return null; }
}

/** Patterns a microbiology group looks for most often, as PROSITE-style strings. */
export const MOTIFS = [
  { id: "nglyc", label: "N-glycosylation site", pattern: "N-{P}-[ST]-{P}", note: "PROSITE PS00001. Common by chance; it says a site is possible, not that it is used." },
  { id: "pkc", label: "Protein kinase C site", pattern: "[ST]-x-[RK]", note: "PROSITE PS00005." },
  { id: "ck2", label: "Casein kinase II site", pattern: "[ST]-x(2)-[DE]", note: "PROSITE PS00006." },
  { id: "myr", label: "N-myristoylation site", pattern: "G-{EDRKHPFYW}-x(2)-[STAGCN]-{P}", note: "PROSITE PS00008." },
  { id: "tyr", label: "Tyrosine kinase site", pattern: "[RK]-x(2)-[DE]-x(3)-Y", note: "PROSITE PS00007." },
  { id: "amid", label: "Amidation site", pattern: "x-G-[RK]-[RK]", note: "PROSITE PS00009." },
  { id: "rgd", label: "Cell attachment (RGD)", pattern: "R-G-D", note: "Integrin binding motif." },
];

/** Every place a pattern matches, overlapping ones included. [{ start, end, seq }] */
export function findPattern(seq, pattern) {
  const s = cleanProtein(seq);
  const re = pattern instanceof RegExp ? new RegExp(pattern.source, "g") : prositeToRegex(pattern);
  if (!re) return null;
  const out = [];
  for (let i = 0; i < s.length; i++) {
    re.lastIndex = i;
    const m = re.exec(s);
    if (!m || m.index !== i) continue;
    if (!m[0].length) continue;
    out.push({ start: i + 1, end: i + m[0].length, seq: m[0] });
  }
  return out;
}

// --- helical wheel ---------------------------------------------------------------------
/**
 * Residues placed round a wheel at 100 degrees each (3.6 residues a turn), and the
 * hydrophobic moment of the stretch (Eisenberg et al. 1982), worked out on the
 * Kyte-Doolittle scale so it matches the hydropathy track.
 */
export function helicalWheel(seq, { degrees = 100 } = {}) {
  const s = cleanProtein(seq);
  const step = (degrees * Math.PI) / 180;
  const points = [...s].map((c, i) => ({ at: i + 1, residue: c, angle: i * step, kd: KD[c] ?? 0 }));
  let x = 0;
  let y = 0;
  for (const p of points) { x += p.kd * Math.cos(p.angle); y += p.kd * Math.sin(p.angle); }
  const moment = s.length ? Math.hypot(x, y) / s.length : 0;
  return { points, moment, momentAngle: Math.atan2(y, x) };
}
