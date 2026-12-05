// Site-directed mutagenesis: change one residue, and get the primers that make it.
//
// What has to be right here is the bookkeeping. A codon lives at a position in a CDS
// that may run backwards, may cross a plasmid's origin, and may not begin at base 1 of
// the sequence; getting that wrong gives a primer that makes a different mutation from
// the one on the screen. Every position below is in the sequence's own coordinates, and
// the tests work the numbers through on both strands.
//
// The primer pair is the back-to-back overlapping design the QuikChange protocol uses:
// one pair of complementary primers carrying the change, with correct sequence on both
// sides of it, amplifying the whole plasmid. Its melting temperature is given by the
// formula from that protocol — Tm = 81.5 + 0.41(%GC) - 675/N - %mismatch — which is what
// the protocol's own 78 degree threshold refers to. It is not a nearest-neighbour Tm and
// does not pretend to be; for a primer that must match a thermodynamic model, design it
// in the primer pane, where Primer3 does the sums.
//
// DOM-free: it runs on the page, in a worker and under Node (test/mutagenesis.test.mjs).
import { revcomp, translate, codonToAa } from "../browser/seqtools.js";
import { synonymous } from "./codon.js";

export const DEFAULTS = {
  table: 11,
  flank: 13,        // correct bases wanted on each side of the change
  minLength: 25,
  maxLength: 45,
  targetTm: 78,     // the QuikChange protocol's threshold
};

/** The amino acids a residue can be changed to, with the stop written out. */
export const AMINO_ACIDS = "ACDEFGHIKLMNPQRSTVWY*".split("");

/**
 * The codons of a CDS, in translation order.
 * @param {{seq: string, circular?: boolean}} rec
 * @param {{start: number, end: number, strand: number}} cds
 * @returns {{ index: number, codon: string, aa: string, start: number, end: number }[]}
 *   `start`/`end` are the codon's place in the sequence (always start < end unless it
 *   crosses the origin), whichever strand the CDS is on.
 */
export function codonsOf(rec, cds) {
  const seq = String(rec.seq).toUpperCase();
  const n = seq.length;
  const crosses = cds.start >= cds.end && rec.circular;
  const length = crosses ? n - cds.start + cds.end : cds.end - cds.start;
  const text = crosses ? seq.slice(cds.start) + seq.slice(0, cds.end) : seq.slice(cds.start, cds.end);
  const reverse = cds.strand === -1;
  const coding = reverse ? revcomp(text) : text;
  const out = [];
  for (let i = 0; i + 3 <= coding.length; i += 3) {
    // where this codon sits in the record: forward from the start, or backwards from the end
    const offset = reverse ? length - i - 3 : i;
    const start = (cds.start + offset) % n;
    out.push({ index: out.length, codon: coding.slice(i, i + 3), aa: codonToAa(coding.slice(i, i + 3), 11),
      start, end: start + 3, strand: reverse ? -1 : 1 });
  }
  return out;
}

/**
 * The best codon for an amino acid, by the host's own usage when one is given.
 * `usage` is a table from lib/codon.js; without one the first codon of the group is taken.
 */
export function bestCodon(aa, usage = null, { table = 11, not = "" } = {}) {
  const groups = synonymous(table);
  const choices = (groups[aa] || []).filter((c) => c !== not);
  if (!choices.length) return null;
  if (!usage) return choices[0];
  const w = usage.w || usage;
  return choices.slice().sort((a, b) => (w[b] ?? 0) - (w[a] ?? 0))[0];
}

/**
 * Change one codon of a CDS to a different amino acid.
 * @returns {{ seq, codon, was, becomes, aa, wasAa, start, end, changed: number[] }}
 */
export function substitute(rec, cds, index, aa, { usage = null, table = 11 } = {}) {
  const codons = codonsOf(rec, cds);
  const target = codons[index];
  if (!target) throw new Error(`There is no codon ${index + 1} in this CDS.`);
  if (codonToAa(target.codon, table) === aa) throw new Error(`Codon ${index + 1} already codes for ${aa}.`);
  const codon = bestCodon(aa, usage, { table });
  if (!codon) throw new Error(`No codon codes for ${aa} in this table.`);
  // written into the sequence the way round the CDS runs
  const written = target.strand === -1 ? revcomp(codon) : codon;
  const seq = String(rec.seq).toUpperCase();
  const n = seq.length;
  const at = target.start;
  // written base by base, so a codon that straddles the origin needs no special case
  const letters = seq.split("");
  const changed = [];
  for (let i = 0; i < 3; i++) {
    const p = (at + i) % n;
    if (letters[p] !== written[i]) changed.push(p);
    letters[p] = written[i];
  }
  return { seq: letters.join(""), codon: written, was: target.codon, becomes: codon, aa,
    wasAa: codonToAa(target.codon, table), start: at, end: at + 3, strand: target.strand,
    circular: !!rec.circular, index, changed, mismatches: changed.length };
}

/**
 * The primer pair that makes a change: complementary primers carrying it, with correct
 * sequence either side.
 * `change` is `{ seq, start, end }` — the mutated sequence and where the change sits in it.
 * @returns {{ forward, reverse, length, gc, tm, mismatches, flank5, flank3, warnings }}
 */
export function mutagenesisPrimers(change, opts = {}) {
  const o = { ...DEFAULTS, ...opts };
  const seq = String(change.seq).toUpperCase();
  const n = seq.length;
  const mutLength = change.end - change.start;
  const grow = (flank) => {
    const from = change.start - flank;
    const to = change.end + flank;
    if (!change.circular && (from < 0 || to > n)) return null;
    const take = (a, b) => (a < 0 ? seq.slice((a % n + n) % n) + seq.slice(0, b) : b > n ? seq.slice(a) + seq.slice(0, b - n) : seq.slice(a, b));
    return take(from, to);
  };
  let flank = o.flank;
  let forward = grow(flank);
  if (!forward) throw new Error("The change is too near the end of a linear sequence to sit in the middle of a primer.");
  const warnings = [];
  // grow the primer until it is hot enough, or until it is as long as it may be
  const tmOf = (text) => quikchangeTm(text, change.mismatches ?? mutLength);
  while (tmOf(forward) < o.targetTm && forward.length < o.maxLength) {
    const bigger = grow(flank + 1);
    if (!bigger) break;
    flank += 1;
    forward = bigger;
  }
  while (forward.length < o.minLength) {
    const bigger = grow(flank + 1);
    if (!bigger) break;
    flank += 1;
    forward = bigger;
  }
  const gc = 100 * ((forward.match(/[GC]/g) || []).length / forward.length);
  const tm = tmOf(forward);
  if (tm < o.targetTm) warnings.push(`The melting temperature is ${tm.toFixed(1)} °C; the protocol asks for ${o.targetTm} °C or more. A longer primer, or a change nearer the middle of a GC-rich stretch, would raise it.`);
  if (gc < 40) warnings.push(`The primer is ${gc.toFixed(0)}% GC; the protocol asks for 40% or more.`);
  if (!/[GC]$/.test(forward) || !/^[GC]/.test(forward)) warnings.push("The protocol asks for a G or a C at each end; this primer does not have one at both.");
  return { forward, reverse: revcomp(forward), length: forward.length, gc, tm,
    mismatches: change.mismatches ?? mutLength, flank, warnings };
}

/**
 * Melting temperature by the formula the QuikChange protocol gives:
 * Tm = 81.5 + 0.41(%GC) - 675/N - % mismatch.
 */
export function quikchangeTm(primer, mismatches = 0) {
  const n = primer.length;
  if (!n) return 0;
  const gc = 100 * ((primer.match(/[GC]/g) || []).length / n);
  return 81.5 + 0.41 * gc - 675 / n - (100 * mismatches) / n;
}

/** What a change does to the protein, said in one line. */
export function describe(change) {
  const one = (aa) => (aa === "*" ? "stop" : aa);
  return `${one(change.wasAa)}${change.index + 1}${one(change.aa)}`;
}

/** The protein a CDS codes for, with the change in place. */
export function proteinOf(rec, cds) {
  const coding = codonsOf(rec, cds).map((c) => c.codon).join("");
  return translate(coding, { table: 11 });
}
