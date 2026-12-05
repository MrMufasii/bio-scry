// What a protein sequence is made of: mass, charge, pI, extinction coefficient,
// hydropathy and the residue counts. The methods are the usual published ones and
// are named where they are used, so a number can be checked against the paper.
//
// Masses are average isotopic masses unless monoisotopic is asked for. pI is found
// by bisection on the net charge, with the EMBOSS pK values (iep), which is what
// most tools print. The extinction coefficient follows Gill & von Hippel (1989) as
// ProtParam uses it. Hydropathy is Kyte & Doolittle (1982); the aliphatic index is
// Ikai (1980); GRAVY is the mean Kyte-Doolittle value.

export const AMINO_ACIDS = "ACDEFGHIKLMNPQRSTVWY";

export const AA_NAME = { A: "alanine", C: "cysteine", D: "aspartate", E: "glutamate", F: "phenylalanine", G: "glycine",
  H: "histidine", I: "isoleucine", K: "lysine", L: "leucine", M: "methionine", N: "asparagine", P: "proline",
  Q: "glutamine", R: "arginine", S: "serine", T: "threonine", V: "valine", W: "tryptophan", Y: "tyrosine" };

/** Average residue masses in Da (the mass of water is added once for the chain). */
const AVERAGE = { A: 71.0788, R: 156.1875, N: 114.1038, D: 115.0886, C: 103.1388, E: 129.1155, Q: 128.1307,
  G: 57.0519, H: 137.1411, I: 113.1594, L: 113.1594, K: 128.1741, M: 131.1926, F: 147.1766, P: 97.1167,
  S: 87.0782, T: 101.1051, W: 186.2132, Y: 163.1760, V: 99.1326, U: 150.0379, O: 237.3018 };
/** Monoisotopic residue masses in Da. */
const MONO = { A: 71.03711, R: 156.10111, N: 114.04293, D: 115.02694, C: 103.00919, E: 129.04259, Q: 128.05858,
  G: 57.02146, H: 137.05891, I: 113.08406, L: 113.08406, K: 128.09496, M: 131.04049, F: 147.06841, P: 97.05276,
  S: 87.03203, T: 101.04768, W: 186.07931, Y: 163.06333, V: 99.06841, U: 150.95364, O: 237.14773 };
const WATER = { average: 18.01528, mono: 18.010565 };

/** Kyte & Doolittle hydropathy. */
export const KD = { A: 1.8, R: -4.5, N: -3.5, D: -3.5, C: 2.5, Q: -3.5, E: -3.5, G: -0.4, H: -3.2, I: 4.5,
  L: 3.8, K: -3.9, M: 1.9, F: 2.8, P: -1.6, S: -0.8, T: -0.7, W: -0.9, Y: -1.3, V: 4.2 };

// EMBOSS iep pK values: the side chains, then the free ends.
const PK_SIDE = { D: 3.65, E: 4.25, C: 8.37, Y: 10.46, H: 6.0, K: 10.53, R: 12.48 };
const PK_N = 8.6;
const PK_C = 3.6;
const NEGATIVE = "DECY";
const POSITIVE = "HKR";

/** The letters of a protein, with anything that is not a residue dropped. */
export const cleanProtein = (seq) => String(seq).toUpperCase().replace(/[^A-Z]/g, "").replace(/\*.*$/s, "");

/** How many of each residue, and anything unknown. */
export function residueCounts(seq) {
  const counts = {};
  let other = 0;
  for (const c of seq) {
    if (AMINO_ACIDS.includes(c)) counts[c] = (counts[c] || 0) + 1;
    else other++;
  }
  return { counts, other };
}

/** Molecular mass in Da. Unknown letters are counted as the average residue (110 Da). */
export function mass(seq, { monoisotopic = false } = {}) {
  const table = monoisotopic ? MONO : AVERAGE;
  let m = monoisotopic ? WATER.mono : WATER.average;
  for (const c of seq) m += table[c] ?? (monoisotopic ? 110 : 110);
  return m;
}

/** Net charge at a pH, from the free ends and the charged side chains. */
export function chargeAt(seq, ph) {
  const { counts } = residueCounts(seq);
  if (!seq.length) return 0;
  let q = 1 / (1 + 10 ** (ph - PK_N)) - 1 / (1 + 10 ** (PK_C - ph));
  for (const c of POSITIVE) q += (counts[c] || 0) / (1 + 10 ** (ph - PK_SIDE[c]));
  for (const c of NEGATIVE) q -= (counts[c] || 0) / (1 + 10 ** (PK_SIDE[c] - ph));
  return q;
}

/** The pH at which the net charge is zero, to two decimals (bisection). */
export function isoelectricPoint(seq) {
  if (!seq.length) return 7;
  let low = 0;
  let high = 14;
  for (let i = 0; i < 60; i++) {
    const mid = (low + high) / 2;
    if (chargeAt(seq, mid) > 0) low = mid;
    else high = mid;
  }
  return Math.round(((low + high) / 2) * 100) / 100;
}

/**
 * Molar extinction coefficient at 280 nm (M⁻¹ cm⁻¹), Gill & von Hippel.
 * `cystines` counts every pair of cysteines as a disulphide bridge; `reduced` has none.
 */
export function extinction(seq) {
  const { counts } = residueCounts(seq);
  const w = counts.W || 0;
  const y = counts.Y || 0;
  const c = counts.C || 0;
  const reduced = 5500 * w + 1490 * y;
  return { reduced, cystines: reduced + 125 * Math.floor(c / 2), hasAromatics: w + y > 0 };
}

/** A 1 g/l solution's absorbance at 280 nm, for the two cysteine states. */
export function absorbance(seq) {
  const m = mass(seq);
  const e = extinction(seq);
  return { reduced: e.reduced / m, cystines: e.cystines / m };
}

/** Mean Kyte-Doolittle hydropathy; positive is hydrophobic overall. */
export function gravy(seq) {
  let sum = 0;
  let n = 0;
  for (const c of seq) if (KD[c] != null) { sum += KD[c]; n++; }
  return n ? sum / n : 0;
}

/** Ikai's aliphatic index: the share of A, V, I and L, weighted. */
export function aliphaticIndex(seq) {
  const { counts } = residueCounts(seq);
  const n = seq.length || 1;
  const mole = (c) => (100 * (counts[c] || 0)) / n;
  return mole("A") + 2.9 * mole("V") + 3.9 * (mole("I") + mole("L"));
}

/** Kyte-Doolittle hydropathy along the chain: the mean over a sliding window. */
export function hydropathy(seq, window = 9) {
  const w = Math.max(1, Math.min(window | 0, seq.length));
  const out = [];
  if (!seq.length) return out;
  let sum = 0;
  for (let i = 0; i < seq.length; i++) {
    sum += KD[seq[i]] ?? 0;
    if (i >= w) sum -= KD[seq[i - w]] ?? 0;
    if (i >= w - 1) out.push({ at: i - Math.floor((w - 1) / 2) + 1, value: sum / w });
  }
  return out;
}

/** Everything above for one sequence. */
export function proteinStats(seq) {
  const s = cleanProtein(seq);
  const { counts, other } = residueCounts(s);
  const charged = { negative: [...NEGATIVE].reduce((a, c) => a + (counts[c] || 0), 0) - (counts.C || 0) - (counts.Y || 0),
    positive: (counts.K || 0) + (counts.R || 0) };
  return {
    length: s.length,
    mass: mass(s),
    monoisotopic: mass(s, { monoisotopic: true }),
    pI: isoelectricPoint(s),
    chargeAt7: chargeAt(s, 7),
    extinction: extinction(s),
    absorbance: absorbance(s),
    gravy: gravy(s),
    aliphatic: aliphaticIndex(s),
    counts,
    other,
    negative: charged.negative,
    positive: charged.positive,
  };
}
