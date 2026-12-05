// Codon usage: how well a coding sequence fits a host's habits, and rewriting it so
// it fits better without changing the protein.
//
// The adaptiveness w of a codon is its count divided by the count of the most used
// codon for the same amino acid (Sharp & Li 1987). CAI is the geometric mean of w
// over the codons of a sequence, leaving out the stop and the two amino acids with
// only one codon (Met and Trp), which carry no choice.
//
// Optimising is not just "always take the most used codon": a run of identical
// codons, a restriction site or a stretch of 80% GC is worse for expression than a
// slightly rarer codon. The rewriter below takes the best codon it can that does not
// break one of the rules it was given, and says what it did.

import { codonToAa, revcomp } from "../browser/seqtools.js";
import { CODON_TABLES } from "./codon-tables.js";

export { CODON_TABLES };

const CODONS = [];
for (const a of "TCAG") for (const b of "TCAG") for (const c of "TCAG") CODONS.push(a + b + c);

/** Codons grouped by the amino acid they code for, in the bacterial table (11). */
export function synonymous(table = 11) {
  const by = {};
  for (const c of CODONS) {
    const aa = codonToAa(c, table);
    (by[aa] ||= []).push(c);
  }
  return by;
}

/**
 * A usage table as adaptiveness values: `{ w: { codon: 0-1 }, counts, perAa }`.
 * `usage` is `{ counts: { codon: n } }`, as in codon-tables.js, or a bare count map.
 */
export function adaptiveness(usage, { table = 11 } = {}) {
  const counts = usage.counts || usage;
  const groups = synonymous(table);
  const w = {};
  const perAa = {};
  for (const [aa, list] of Object.entries(groups)) {
    if (aa === "*") continue;
    const top = Math.max(...list.map((c) => counts[c] || 0));
    perAa[aa] = list.map((c) => ({ codon: c, count: counts[c] || 0, w: top ? (counts[c] || 0) / top : 0,
      share: 0 })).sort((a, b) => b.w - a.w);
    const total = perAa[aa].reduce((a, x) => a + x.count, 0);
    for (const x of perAa[aa]) { x.share = total ? x.count / total : 0; w[x.codon] = x.w; }
  }
  return { w, perAa, counts, label: usage.label || "", genes: usage.genes, total: usage.codons };
}

/** Codon adaptation index, 0 to 1. Met, Trp and the stop are left out. */
export function cai(seq, usage, { table = 11 } = {}) {
  const { w } = usage.w ? usage : adaptiveness(usage, { table });
  const s = String(seq).toUpperCase().replace(/[^ACGT]/g, "");
  let sum = 0;
  let n = 0;
  for (let i = 0; i + 3 <= s.length; i += 3) {
    const c = s.slice(i, i + 3);
    const aa = codonToAa(c, table);
    if (aa === "*" || aa === "M" || aa === "W" || aa === "X") continue;
    const value = w[c];
    if (!value) { sum += Math.log(0.01); n++; continue; } // a codon the host never uses
    sum += Math.log(value);
    n++;
  }
  return n ? Math.exp(sum / n) : 0;
}

/** The share of codons whose w is below a threshold: the ones that stall a ribosome. */
export function rareCodons(seq, usage, { table = 11, below = 0.2 } = {}) {
  const { w } = usage.w ? usage : adaptiveness(usage, { table });
  const s = String(seq).toUpperCase().replace(/[^ACGT]/g, "");
  const out = [];
  for (let i = 0; i + 3 <= s.length; i += 3) {
    const c = s.slice(i, i + 3);
    const aa = codonToAa(c, table);
    if (aa === "*" || aa === "M" || aa === "W") continue;
    if ((w[c] ?? 0) < below) out.push({ at: i, codon: c, aa, w: w[c] ?? 0 });
  }
  return out;
}

const gcOf = (s) => (s.match(/[GC]/g)?.length || 0) / Math.max(1, s.length);

/** Would adding this codon make a pattern (or its reverse complement) appear? */
function breaksRule(text, codon, { avoid, maxRun, gcWindow, gcMax, gcMin }) {
  const next = text + codon;
  const tail = next.slice(-Math.max(12, ...avoid.map((p) => p.length * 2)));
  for (const p of avoid) {
    if (tail.includes(p) || tail.includes(revcomp(p))) return `it would make ${p}`;
  }
  // A run can end inside the codon as well as at its last base, so look at the
  // junction, and only mind a run the new codon is part of.
  if (maxRun) {
    const win = next.slice(-(maxRun + codon.length));
    const re = new RegExp(`(.)\\1{${maxRun},}`, "g");
    for (let m; (m = re.exec(win)); ) {
      if (m.index + m[0].length > win.length - codon.length) {
        return `it would make ${maxRun + 1} of the same base in a row`;
      }
    }
  }
  if (gcWindow && next.length >= gcWindow) {
    const win = next.slice(-gcWindow);
    const gc = gcOf(win);
    if (gc > gcMax) return `GC would reach ${Math.round(gc * 100)}% over ${gcWindow} bases`;
    if (gc < gcMin) return `GC would fall to ${Math.round(gc * 100)}% over ${gcWindow} bases`;
  }
  return null;
}

/** How badly adding this codon breaks the rules, for when none of them can be kept. */
function ruleCost(text, codon, { avoid, maxRun, gcWindow, gcMax, gcMin }) {
  const next = text + codon;
  let cost = 0;
  const tail = next.slice(-Math.max(12, ...avoid.map((p) => p.length * 2), 0));
  for (const p of avoid) if (tail.includes(p) || tail.includes(revcomp(p))) cost += 1000;
  if (maxRun) {
    const win = next.slice(-(maxRun + codon.length + 3));
    for (let m, re = new RegExp("(.)\\1{1,}", "g"); (m = re.exec(win)); ) {
      if (m.index + m[0].length > win.length - codon.length) cost += 10 * Math.max(0, m[0].length - maxRun);
    }
  }
  if (gcWindow && next.length >= gcWindow) {
    const gc = gcOf(next.slice(-gcWindow));
    cost += 100 * (Math.max(0, gc - gcMax) + Math.max(0, gcMin - gc));
  }
  return cost;
}

/**
 * Rewrite a coding sequence for a host, keeping the protein.
 *
 * Options:
 *   avoid     sequences that must not appear (restriction sites, say), both strands
 *   maxRun    the longest run of one base allowed (default 5)
 *   gcWindow  the window GC is measured over (default 50), with gcMin/gcMax
 *   keepStart leave the first codon alone (default true)
 *   minW      never use a codon rarer than this when another one fits (default 0.1)
 *
 * Returns `{ seq, changed, kept, protein, notes, caiBefore, caiAfter }`.
 */
export function optimise(seq, usage, { table = 11, avoid = [], maxRun = 5, gcWindow = 50, gcMin = 0.25,
  gcMax = 0.72, keepStart = true, minW = 0.1 } = {}) {
  const tableW = usage.w ? usage : adaptiveness(usage, { table });
  const groups = synonymous(table);
  const s = String(seq).toUpperCase().replace(/[^ACGT]/g, "");
  if (s.length % 3) throw new Error(`The sequence is ${s.length} bases: a coding sequence must be a multiple of three.`);
  const want = avoid.map((p) => String(p).toUpperCase().replace(/[^ACGT]/g, "")).filter(Boolean);
  const notes = [];
  let out = "";
  let changed = 0;
  let kept = 0;
  const protein = [];
  for (let i = 0; i + 3 <= s.length; i += 3) {
    const was = s.slice(i, i + 3);
    const aa = codonToAa(was, table);
    protein.push(aa);
    const isStop = aa === "*";
    const choices = (groups[aa] || [was]).slice().sort((a, b) => (tableW.w[b] ?? 0) - (tableW.w[a] ?? 0));
    if ((keepStart && i === 0) || aa === "X" || (isStop && i + 3 === s.length)) {
      // the start codon and the stop stay as they are
      out += was;
      kept++;
      continue;
    }
    let picked = null;
    let why = null;
    for (const c of choices) {
      if ((tableW.w[c] ?? 0) < minW && choices.some((x) => (tableW.w[x] ?? 0) >= minW)) continue;
      const bad = breaksRule(out, c, { avoid: want, maxRun, gcWindow, gcMax, gcMin });
      if (bad) { why ||= bad; continue; }
      picked = c;
      break;
    }
    if (!picked) {
      // Nothing fits. Some proteins cannot be written inside the rules at all: a
      // run of lysines in E. coli has only AAA and AAG to work with, and both leave
      // five As at the join. Take the codon that breaks the rules least and say so.
      const scored = choices.map((c) => ({ c, cost: ruleCost(out, c, { avoid: want, maxRun, gcWindow, gcMax, gcMin }) }))
        .sort((a, b) => a.cost - b.cost || (tableW.w[b.c] ?? 0) - (tableW.w[a.c] ?? 0));
      picked = scored[0].c;
      notes.push({ at: i, codon: was, aa, why: why || "no synonymous codon fitted the rules" });
    }
    out += picked;
    if (picked === was) kept++;
    else changed++;
  }
  const left = want.filter((p) => out.includes(p) || out.includes(revcomp(p)));
  if (left.length) notes.push({ at: null, why: `still in the sequence: ${left.join(", ")}` });
  return { seq: out, changed, kept, protein: protein.join(""), notes,
    caiBefore: cai(s, tableW, { table }), caiAfter: cai(out, tableW, { table }),
    gcBefore: gcOf(s), gcAfter: gcOf(out) };
}

/** A coding sequence for a protein, taking the host's favourite codon for each residue. */
export function backTranslate(protein, usage, opts = {}) {
  const table = opts.table ?? 11;
  const tableW = usage.w ? usage : adaptiveness(usage, { table });
  const groups = synonymous(table);
  const aas = String(protein).toUpperCase().replace(/[^A-Z*]/g, "");
  let dna = "";
  for (const aa of aas) {
    const list = (groups[aa] || []).slice().sort((a, b) => (tableW.w[b] ?? 0) - (tableW.w[a] ?? 0));
    if (!list.length) throw new Error(`${aa} is not an amino acid this table knows.`);
    dna += list[0];
  }
  // then run it through the rules, so the result obeys them too
  return optimise(dna, tableW, { ...opts, table, keepStart: false });
}

/** Count codons in coding sequences of your own, to make a table from them. */
export function usageFrom(sequences, { table = 11, label = "Your own sequences" } = {}) {
  const counts = {};
  let genes = 0;
  let codons = 0;
  for (const raw of sequences) {
    const s = String(raw).toUpperCase().replace(/[^ACGT]/g, "");
    if (s.length < 60 || s.length % 3) continue;
    genes++;
    const end = codonToAa(s.slice(-3), table) === "*" ? s.length - 3 : s.length;
    for (let i = 0; i + 3 <= end; i += 3) { counts[s.slice(i, i + 3)] = (counts[s.slice(i, i + 3)] || 0) + 1; codons++; }
  }
  return { id: "custom", label, genes, codons, counts };
}
