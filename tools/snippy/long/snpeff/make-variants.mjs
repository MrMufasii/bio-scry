#!/usr/bin/env node
// A test VCF for comparing the variant effects (web/js/lib/variant-effects.js) with snpEff:
// several thousand made-up variants against an annotated reference (written for NCBI's
// E. coli K-12 MG1655, NC_000913.3), chosen to cover every kind of place a variant can be.
// The same reference and seed give the same file.
//
//   make-variants.mjs <reference.gbk> [seed] > variants.vcf
//
// The ID column names the category of each variant (snp_cds_plus_codon1, del_cds_3, ...).
// Insertions and deletions are written the VCF way, with the base before them.
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const { annotationFromGenbank, transcript } = await import(join(here, "../../../../web/js/lib/variant-effects.js"));
const { codonToAa } = await import(join(here, "../../../../web/js/browser/seqtools.js"));

const [gbk, seedArg] = process.argv.slice(2);
if (!gbk) { console.error("usage: make-variants.mjs <reference.gbk> [seed] > variants.vcf"); process.exit(2); }
const ann = annotationFromGenbank(readFileSync(gbk, "utf8"));
const [chrom, seq] = [...ann.sequences][0];
const feats = ann.features.filter((f) => f.chr === chrom);

// --- a seeded random number generator (mulberry32) -------------------------------------------
let state = (Number(seedArg) || 20261204) >>> 0;
const rnd = () => {
  state = (state + 0x6d2b79f5) >>> 0;
  let t = state;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const int = (n) => Math.floor(rnd() * n); // 0 .. n-1
const pick = (a) => a[int(a.length)];
const sample = (a, n) => {
  const b = [...a];
  for (let i = b.length - 1; i > 0; i--) { const j = int(i + 1); [b[i], b[j]] = [b[j], b[i]]; }
  return b.slice(0, n);
};
const BASES = "ACGT";
const other = (b) => pick([...BASES].filter((x) => x !== b));
const randSeq = (n) => Array.from({ length: n }, () => BASES[int(4)]).join("");
const comp = (s) => [...s].reverse().map((b) => ({ A: "T", C: "G", G: "C", T: "A" })[b] || "N").join("");

// --- the variants -----------------------------------------------------------------------------
const out = new Map(); // "pos ref alt" -> { pos, ref, alt, id }
const add = (id, pos, ref, alt) => {
  if (pos < 1 || pos + ref.length - 1 > seq.length || ref === alt || /[^ACGT]/.test(ref + alt)) return;
  const k = `${pos} ${ref} ${alt}`;
  if (!out.has(k)) out.set(k, { pos, ref, alt, id });
};
// g: 0-based position in the sequence
const snp = (id, g, alt) => add(id, g + 1, seq[g], alt || other(seq[g]));
const sub = (id, g, alt) => add(id, g + 1, seq.slice(g, g + alt.length), alt); // MNP, same length
// Insertions and deletions are moved as far left as they go, as "vt normalize" leaves them
// in Snippy (and BCFtools in the long-read driver); rawIns and rawDel keep the place given.
const rawIns = (id, g, s) => { if (g >= 1) add(id, g, seq[g - 1], seq[g - 1] + s); }; // s before base g
const rawDel = (id, g, n) => { if (g >= 1) add(id, g, seq.slice(g - 1, g + n), seq[g - 1]); }; // bases g .. g+n-1
const ins = (id, g, s) => {
  while (g > 1 && seq[g - 1] === s[s.length - 1]) { s = s[s.length - 1] + s.slice(0, -1); g--; }
  rawIns(id, g, s);
};
const del = (id, g, n) => {
  while (g > 1 && seq[g - 1] === seq[g + n - 1]) g--;
  rawDel(id, g, n);
};
const delins = (id, g, n, s) => add(id, g + 1, seq.slice(g, g + n), s);
/** A replacement for the n bases at g in which the first and the last base differ (so nothing is trimmed). */
const changed = (g, n) => {
  const s = [...seq.slice(g, g + n)];
  s[0] = other(s[0]);
  if (n > 1) s[n - 1] = other(s[n - 1]);
  for (let i = 1; i < n - 1; i++) if (rnd() < 0.5) s[i] = other(s[i]);
  return s.join("");
};

const single = (f) => f.parts.length === 1;
const coding = (f) => f.type === "CDS" && !f.pseudo;
/** Position in the sequence of transcript position t of a one-part feature. */
const g = (f, t) => (f.strand === "+" ? f.start + t : f.end - 1 - t);
/** Lowest position in the sequence of the n transcript bases from t. */
const gLow = (f, t, n) => (f.strand === "+" ? f.start + t : f.end - t - n);
/** s, given in the feature's direction, as written on the sequence's plus strand. */
const onPlus = (f, s) => (f.strand === "+" ? s : comp(s));
const strandName = (f) => (f.strand === "+" ? "plus" : "minus");

const plain = feats.filter((f) => coding(f) && single(f) && !f.except && f.length >= 150);
const byStrand = { "+": plain.filter((f) => f.strand === "+"), "-": plain.filter((f) => f.strand === "-") };

// 1. SNPs at each position of a codon, both strands
for (const s of ["+", "-"]) {
  for (const f of sample(byStrand[s], 300)) {
    const codon = 2 + int(f.length / 3 - 4);
    for (let k = 0; k < 3; k++) snp(`snp_cds_${strandName(f)}_codon${k + 1}`, g(f, codon * 3 + k));
  }
}
// 2. start codons and stop codons, every base, every other base at it; the codons next to them
for (const s of ["+", "-"]) {
  for (const f of sample(byStrand[s], 70)) {
    for (let k = 0; k < 3; k++) {
      for (const b of BASES) {
        if (b !== seq[g(f, k)]) snp(`snp_start_codon_${strandName(f)}`, g(f, k), b);
        if (b !== seq[g(f, f.length - 3 + k)]) snp(`snp_stop_codon_${strandName(f)}`, g(f, f.length - 3 + k), b);
      }
      snp(`snp_second_codon_${strandName(f)}`, g(f, 3 + k));
      snp(`snp_last_codon_${strandName(f)}`, g(f, f.length - 6 + k));
    }
  }
}
// 3. start codons that are not ATG: to ATG and to the other start codons
for (const f of sample(plain.filter((x) => transcript(x, seq).slice(0, 3) !== "ATG"), 80)) {
  snp("snp_start_other_to_atg", g(f, 0), onPlus(f, "A"));
  snp("snp_start_other", g(f, 0));
}
// 4. SNPs that make a stop codon
{
  let n = 0;
  for (const f of sample(plain, 400)) {
    if (n >= 150) break;
    const cds = transcript(f, seq);
    const codon = 2 + int(f.length / 3 - 4);
    for (let c = codon; c < f.length / 3 - 2 && c < codon + 30; c++) {
      let done = false;
      for (let k = 0; k < 3 && !done; k++) {
        for (const b of BASES) {
          const now = cds.slice(c * 3, c * 3 + k) + b + cds.slice(c * 3 + k + 1, c * 3 + 3);
          if (b !== cds[c * 3 + k] && codonToAa(now, 11) === "*") { snp("snp_stop_gained", g(f, c * 3 + k), onPlus(f, b)); n++; done = true; break; }
        }
      }
      if (done) break;
    }
  }
}
// 5. MNPs within a codon and across codons
for (const f of sample(plain, 250)) {
  const c = (2 + int(f.length / 3 - 6)) * 3;
  const name = strandName(f);
  { const k = int(2); sub(`mnp_in_codon_2_${name}`, gLow(f, c + k, 2), changed(gLow(f, c + k, 2), 2)); }
  sub(`mnp_in_codon_3_${name}`, gLow(f, c + 6, 3), changed(gLow(f, c + 6, 3), 3));
  sub(`mnp_across_codons_2_${name}`, gLow(f, c + 14, 2), changed(gLow(f, c + 14, 2), 2));
  { const k = 1 + int(2); sub(`mnp_across_codons_3_${name}`, gLow(f, c + 21 + k, 3), changed(gLow(f, c + 21 + k, 3), 3)); }
  { const k = int(3); const n = 4 + int(3); sub(`mnp_across_codons_long_${name}`, gLow(f, c + 30 + k, n), changed(gLow(f, c + 30 + k, n), n)); }
}
// 6. insertions and deletions of 1 to 12 bases inside coding sequences, at every position of a codon
for (let n = 1; n <= 12; n++) {
  for (const s of ["+", "-"]) {
    for (const f of sample(byStrand[s], 24)) {
      const c = (3 + int(f.length / 3 - 12)) * 3;
      const k = int(3);
      const name = `${n}_${strandName(f)}_codon${k + 1}`;
      ins(`ins_cds_${name}`, gLow(f, c + k, 1), randSeq(n));
      del(`del_cds_${name}`, gLow(f, c + 30 + k, n), n);
    }
    // a copy of the bases before or after (a duplication), and in a run of one base
    for (const f of sample(byStrand[s], 8)) {
      const c = (3 + int(f.length / 3 - 12)) * 3 + int(3);
      const at = gLow(f, c, 1);
      ins(`ins_cds_dup_${n}_${strandName(f)}`, at, seq.slice(at - n, at));
      ins(`ins_cds_dup_after_${n}_${strandName(f)}`, at + 40, seq.slice(at + 40, at + 40 + n));
    }
  }
}
{
  // runs of one base inside coding sequences: one base more, one fewer, three more, three fewer
  let n = 0;
  for (const f of sample(plain, 600)) {
    if (n >= 80) break;
    const m = /A{5,}|T{5,}|C{5,}|G{5,}/.exec(seq.slice(f.start + 30, f.end - 30));
    if (!m) continue;
    const at = f.start + 30 + m.index;
    const name = strandName(f);
    ins(`ins_cds_run_1_${name}`, at + 2, m[0][0]);
    del(`del_cds_run_1_${name}`, at + 1, 1);
    ins(`ins_cds_run_3_${name}`, at + 1, m[0].slice(0, 3));
    del(`del_cds_run_3_${name}`, at, 3);
    // the same, not moved left (not what a variant caller writes)
    if (n % 4 === 0) {
      rawIns(`ins_cds_run_unaligned_${name}`, at + 2, m[0][0]);
      rawDel(`del_cds_run_unaligned_${name}`, at + 2, 1);
    }
    n++;
  }
}
// 7. in-frame insertions that bring a stop codon, at a codon's edge and inside it
for (const f of sample(plain, 60)) {
  const c = (3 + int(f.length / 3 - 8)) * 3;
  const stop = pick(["TAA", "TAG", "TGA"]);
  const at = (t) => (f.strand === "+" ? f.start + t : f.end - t); // the base an insertion before tx position t goes before
  ins("ins_cds_stop_at_codon_edge", at(c), onPlus(f, stop));
  ins("ins_cds_stop_in_codon", at(c + 9 + 1 + int(2)), onPlus(f, stop));
  ins("ins_cds_stop_6", at(c + 18), onPlus(f, randSeq(3) + stop));
}
// 8. replacements of unequal length (freebayes: "complex")
for (const f of sample(plain, 150)) {
  const c = (3 + int(f.length / 3 - 12)) * 3 + int(3);
  const n = 1 + int(6);
  let m = 1 + int(6);
  if (m === n) m++;
  const at = gLow(f, c, n);
  const s = randSeq(m);
  if (s[0] !== seq[at] && s[m - 1] !== seq[at + n - 1]) delins(`complex_cds_${(m - n) % 3 === 0 ? "inframe" : "frameshift"}_${strandName(f)}`, at, n, s);
}
// 9. at the two ends of coding sequences: inside the first and last codons, at the edge, over it
for (const s of ["+", "-"]) {
  for (const f of sample(byStrand[s], 90)) {
    const name = strandName(f);
    const n = 1 + int(6);
    const L = f.length;
    // insertions: before the first base, inside the start codon, after it; the same at the stop codon
    for (const t of [0, 1, 2, 3, 4]) if (rnd() < 0.5) ins(`ins_start_codon_${name}`, f.strand === "+" ? f.start + t : f.end - t, randSeq(1 + int(6)));
    for (const t of [L - 4, L - 3, L - 2, L - 1, L]) if (rnd() < 0.5) ins(`ins_stop_codon_${name}`, f.strand === "+" ? f.start + t : f.end - t, randSeq(1 + int(6)));
    // deletions inside the first two and the last two codons
    { const t = int(6 - Math.min(n, 5)); del(`del_start_codon_${name}`, gLow(f, t, Math.min(n, 5)), Math.min(n, 5)); }
    { const m = Math.min(n, 5); const t = L - 6 + int(6 - m + 1); del(`del_stop_codon_${name}`, gLow(f, t, m), m); }
    // deletions that run over the edge: k bases outside, m inside
    { const k = 1 + int(8); const m = 1 + int(8); del(`del_over_start_${name}`, f.strand === "+" ? f.start - k : f.end - m, k + m); }
    { const k = 1 + int(8); const m = 1 + int(8); del(`del_over_stop_${name}`, f.strand === "+" ? f.end - m : f.start - k, k + m); }
    // deletions that end exactly at the edge, outside and inside
    if (rnd() < 0.4) del(`del_before_start_${name}`, f.strand === "+" ? f.start - n : f.end, n);
    if (rnd() < 0.4) del(`del_after_stop_${name}`, f.strand === "+" ? f.end : f.start - n, n);
    if (rnd() < 0.4) del(`del_whole_start_codon_${name}`, gLow(f, 0, 3), 3);
    if (rnd() < 0.4) del(`del_whole_stop_codon_${name}`, gLow(f, L - 3, 3), 3);
    // replacements over the edge
    if (rnd() < 0.3) { const at = (f.strand === "+" ? f.start : f.end) - 2; sub(`mnp_over_start_${name}`, at, changed(at, 4)); }
    if (rnd() < 0.3) { const at = (f.strand === "+" ? f.end : f.start) - 2; sub(`mnp_over_stop_${name}`, at, changed(at, 4)); }
  }
}
// 10. RNA genes
for (const type of ["tRNA", "rRNA", "ncRNA"]) {
  for (const f of sample(feats.filter((x) => x.type === type && single(x) && !x.pseudo && x.length >= 40), 45)) {
    const t = 5 + int(f.length - 25);
    snp(`snp_${type}`, g(f, t));
    ins(`ins_${type}`, gLow(f, t + 3, 1), randSeq(1 + int(4)));
    del(`del_${type}`, gLow(f, t + 6, 1 + int(4)), 1 + int(4));
    if (rnd() < 0.3) del(`del_over_edge_${type}`, f.start - 3, 8);
  }
}
// 11. pseudogenes: CDS features marked /pseudo (in one piece or joined) and gene features without a CDS
for (const f of feats.filter((x) => x.pseudo)) {
  const kind = f.type === "CDS" ? (single(f) ? "pseudo_cds" : "pseudo_cds_join") : "pseudo_gene";
  if (kind === "pseudo_gene" && rnd() < 0.5) continue;
  for (const p of f.parts) {
    if (p.end - p.start < 30) continue;
    const at = p.start + 5 + int(p.end - p.start - 20);
    snp(`snp_${kind}`, at);
    snp(`snp_${kind}`, at + 1);
    snp(`snp_${kind}`, at + 2);
    ins(`ins_${kind}`, at + 5, randSeq(1 + int(3)));
    del(`del_${kind}`, at + 8, 1 + int(3));
  }
  if (!single(f)) {
    // between the parts of a joined pseudogene, and over the edge of a part
    const sorted = [...f.parts].sort((a, b) => a.start - b.start);
    for (let i = 1; i < sorted.length; i++) {
      const gap = sorted[i].start - sorted[i - 1].end;
      if (gap > 10) { snp("snp_pseudo_cds_join_gap", sorted[i - 1].end + int(gap)); del("del_pseudo_cds_join_edge", sorted[i - 1].end - 2, 5); }
    }
  }
}
// 12. between genes, and in features that are not genes
{
  const sorted = [...feats].sort((a, b) => a.start - b.start);
  const gaps = [];
  let end = 0;
  for (const f of sorted) {
    if (f.start - end >= 40) gaps.push([end, f.start]);
    end = Math.max(end, f.end);
  }
  for (const [a, b] of sample(gaps, 200)) {
    const at = a + 10 + int(b - a - 30);
    snp("snp_intergenic", at);
    if (rnd() < 0.5) ins("ins_intergenic", at + 3, randSeq(1 + int(6)));
    if (rnd() < 0.5) del("del_intergenic", at + 6, 1 + int(6));
    if (rnd() < 0.2) ins("ins_intergenic_dup", at + 9, seq.slice(at + 9 - 3, at + 9));
    if (rnd() < 0.2) sub("mnp_intergenic", at + 12, changed(at + 12, 2 + int(3)));
  }
  // right next to genes
  for (const f of sample(plain, 80)) {
    snp("snp_before_gene", f.start - 1 - int(3));
    snp("snp_after_gene", f.end + int(3));
  }
}
// 13. where two genes overlap
{
  const sorted = [...feats].filter((f) => single(f)).sort((a, b) => a.start - b.start);
  const pairs = [];
  for (let i = 0; i < sorted.length; i++) {
    for (let j = i + 1; j < sorted.length && sorted[j].start < sorted[i].end; j++) pairs.push([sorted[i], sorted[j]]);
  }
  for (const [a, b] of sample(pairs, 220)) {
    const from = b.start;
    const to = Math.min(a.end, b.end);
    const kind = `${a.strand === b.strand ? "same" : "opposite"}_strand`;
    for (let at = from; at < to && at < from + 4; at++) snp(`snp_overlap_${kind}`, at);
    if (to - from >= 2) del(`del_overlap_${kind}`, from, 1);
    ins(`ins_overlap_${kind}`, from + 1, randSeq(1 + int(3)));
    if (to - from > 8) { snp(`snp_overlap_${kind}`, to - 1); del(`del_overlap_${kind}`, to - 4, 3); }
  }
}
// 14. coding sequences written as join(): ribosomal frameshifts (prfB, dnaX, copA in MG1655)
for (const f of feats.filter((x) => coding(x) && !single(x))) {
  for (const p of f.parts) {
    const len = p.end - p.start;
    for (let i = 0; i < 12; i++) {
      const at = p.start + int(len);
      snp("snp_join", at);
      if (i < 4) ins("ins_join", at, randSeq(1 + int(3)));
      if (i < 4 && at + 3 < p.end) del("del_join", at, 1 + int(3));
    }
    for (let k = -4; k <= 4; k++) { snp("snp_join_edge", p.start + k); snp("snp_join_edge", p.end + k); }
    del("del_join_edge", p.start - 2, 4);
    del("del_join_edge", p.end - 2, 4);
    ins("ins_join_edge", p.start, randSeq(2));
    ins("ins_join_edge", p.end, randSeq(2));
  }
}
// 15. coding sequences with /transl_except (selenocysteine: fdhF, fdnG, fdoG in MG1655)
for (const f of feats.filter((x) => coding(x) && x.except && single(x))) {
  for (const t of f.except.keys()) {
    for (let k = -6; k < 9; k++) for (const b of BASES) if (b !== seq[g(f, t + k)]) snp(k >= 0 && k < 3 ? "snp_transl_except_codon" : "snp_transl_except_near", g(f, t + k), b);
    for (const n of [1, 2, 3, 6]) {
      ins(`ins_transl_except_before_${n}`, gLow(f, t - 30, 1), randSeq(n));
      del(`del_transl_except_before_${n}`, gLow(f, t - 60, n), n);
      ins(`ins_transl_except_after_${n}`, gLow(f, t + 30, 1), randSeq(n));
      del(`del_transl_except_after_${n}`, gLow(f, t + 60, n), n);
    }
    del("del_transl_except_codon", gLow(f, t, 3), 3);
    del("del_transl_except_in_codon", gLow(f, t + 1, 1), 1);
    ins("ins_transl_except_in_codon", gLow(f, t + 1, 1), randSeq(3));
    sub("mnp_transl_except_codon", gLow(f, t, 3), changed(gLow(f, t, 3), 3));
  }
  for (let i = 0; i < 20; i++) snp("snp_transl_except_gene", g(f, 30 + int(f.length - 60)));
}
// 16. near the origin: the first and the last bases of the sequence
for (let i = 0; i < 40; i++) {
  const a = 1 + int(400);
  const b = seq.length - 1 - int(400);
  snp("snp_origin", a);
  snp("snp_origin", b);
  if (i < 12) { ins("ins_origin", a + 1, randSeq(1 + int(4))); del("del_origin", b - 8, 1 + int(4)); ins("ins_origin", b - 3, randSeq(1 + int(4))); del("del_origin", a + 3, 1 + int(4)); }
}
snp("snp_origin", 0);
snp("snp_origin", seq.length - 1);
del("del_origin", seq.length - 3, 3);
ins("ins_origin", 1, "ACG");
// 17. whole genes deleted, alone and with a neighbour; large deletions from inside a gene to outside it
{
  const small = feats.filter((f) => single(f) && f.length <= 450);
  for (const f of sample(small.filter(coding), 30)) del("del_whole_gene_cds", f.start - 1 - int(6), f.length + 2 + int(12));
  for (const f of sample(small.filter((x) => x.type === "tRNA"), 8)) del("del_whole_gene_trna", f.start - 3, f.length + 6);
  for (const f of sample(small.filter(coding), 12)) del("del_gene_exactly", f.start, f.length);
  for (const f of sample(plain, 30)) {
    const n = 40 + int(160);
    del(`del_large_over_start_${strandName(f)}`, f.strand === "+" ? f.start - int(n) : f.end - int(n), n);
    del(`del_large_over_stop_${strandName(f)}`, f.strand === "+" ? f.end - int(n) : f.start - int(n), n);
    del(`del_large_in_cds_${n % 3 === 0 ? "inframe" : "frameshift"}`, f.start + 20 + int(Math.max(1, f.length - n - 40)), Math.min(n, f.length - 60));
  }
  const sorted = [...feats].sort((a, b) => a.start - b.start);
  for (const i of sample([...sorted.keys()].slice(0, -1), 400)) {
    const a = sorted[i];
    const b = sorted[i + 1];
    if (b.end - a.start <= 700 && b.start >= a.end - 20) del("del_two_genes", a.start - 2, b.end - a.start + 4);
  }
}

const rows = [...out.values()].sort((a, b) => a.pos - b.pos || a.ref.length - b.ref.length || (a.alt < b.alt ? -1 : 1));
const lines = ["##fileformat=VCFv4.2", `##contig=<ID=${chrom},length=${seq.length}>`, "#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO"];
for (const r of rows) lines.push([chrom, r.pos, r.id, r.ref, r.alt, ".", ".", "."].join("\t"));
process.stdout.write(lines.join("\n") + "\n");
