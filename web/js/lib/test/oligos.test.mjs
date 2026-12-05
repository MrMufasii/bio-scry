// A lab's oligo list comes in whatever shape it was kept in, and the book has to read it
// without losing a primer or inventing one.
import test from "node:test";
import assert from "node:assert/strict";
import { parseList, tidySeq, facts, warnings, isOligo, bookTsv, OLIGO_TYPE } from "../oligos.js";

test("a sequence is tidied the way it is written down", () => {
  assert.equal(tidySeq("5'-ACG TTA cgt-3'"), "ACGTTACGT");
  assert.equal(tidySeq("acg-tta-cgt"), "ACGTTACGT");
  assert.equal(tidySeq("1 ACGTTA 7 CGTAAC"), "ACGTTACGTAAC");
  assert.equal(tidySeq("ACGUUA"), "ACGTTA");
});

test("name then sequence, tab separated, is the usual list", () => {
  const { rows, skipped } = parseList("M13F\tGTAAAACGACGGCCAGT\nM13R\tCAGGAAACAGCTATGAC\n");
  assert.deepEqual(rows.map((r) => r.name), ["M13F", "M13R"]);
  assert.equal(rows[0].seq, "GTAAAACGACGGCCAGT");
  assert.deepEqual(skipped, []);
});

test("the sequence may come first, and anything else is kept as the note", () => {
  const { rows } = parseList("GTAAAACGACGGCCAGT\tM13F\tordered 2024-03-01\tbench 2");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].name, "M13F");
  assert.equal(rows[0].seq, "GTAAAACGACGGCCAGT");
  assert.equal(rows[0].note, "ordered 2024-03-01 · bench 2");
});

test("a comma-separated list and a FASTA list both read", () => {
  const csv = parseList("M13F,GTAAAACGACGGCCAGT\nM13R,CAGGAAACAGCTATGAC");
  assert.deepEqual(csv.rows.map((r) => r.seq), ["GTAAAACGACGGCCAGT", "CAGGAAACAGCTATGAC"]);
  const fa = parseList(">M13F forward sequencing\nGTAAAACGAC\nGGCCAGT\n>M13R\nCAGGAAACAGCTATGAC\n");
  assert.deepEqual(fa.rows.map((r) => r.name), ["M13F", "M13R"]);
  assert.equal(fa.rows[0].seq, "GTAAAACGACGGCCAGT", "the sequence is joined across lines");
  assert.equal(fa.rows[0].note, "forward sequencing");
});

test("bare sequences are named for you, and two of a name are told apart", () => {
  const { rows } = parseList("GTAAAACGACGGCCAGT\nCAGGAAACAGCTATGAC", { prefix: "primer" });
  assert.deepEqual(rows.map((r) => r.name), ["primer 1", "primer 2"]);
  const dup = parseList("p1\tGTAAAACGACGGCCAGT\np1\tCAGGAAACAGCTATGAC");
  assert.deepEqual(dup.rows.map((r) => r.name), ["p1", "p2"]);
});

test("what is not a primer is left out and named, not quietly dropped", () => {
  const { rows, skipped } = parseList("# my oligos\n\nM13F\tGTAAAACGACGGCCAGT\nnotes to self, nothing here\nlong\t" + "ACGT".repeat(80));
  assert.equal(rows.length, 1);
  assert.equal(skipped.length, 2);
  assert.ok(skipped.some((s) => /notes to self/.test(s)), JSON.stringify(skipped));
});

test("the facts are the ones a person reads first", () => {
  const f = facts("GTAAAACGACGGCCAGT");
  assert.equal(f.length, 17);
  assert.ok(Math.abs(f.gc - (100 * 9) / 17) < 0.01, String(f.gc));
  assert.equal(f.threePrime, "T");
  assert.equal(f.gcClamp, 3, "three of the last five (CCAGT) are G or C");
  assert.equal(f.runs, 4, "AAAA");
  assert.equal(facts("ACGTACGT").palindrome, true);
});

test("the warnings are the ones worth acting on", () => {
  // GGATCCGCTTAA followed by its own reverse complement: 24 bases, 50% GC, ending in C
  assert.deepEqual(warnings("GGATCCGCTTAATTAAGCGGATCC"), ["its own reverse complement"]);
  const bad = warnings("AAAAATTTTTAAAAATTTTTAA");
  assert.ok(bad.some((w) => /GC, below/.test(w)), JSON.stringify(bad));
  assert.ok(bad.some((w) => /no G or C at the 3' end/.test(w)), JSON.stringify(bad));
  assert.ok(bad.some((w) => /run of 5/.test(w)), JSON.stringify(bad));
  assert.deepEqual(warnings("GGCACTGACCTAGCTAGGTCAGC").filter((w) => /GC,/.test(w)), []);
});

test("an oligo is a short straight piece of DNA, or one you said is", () => {
  assert.equal(isOligo({ type: "dna", length: 22, circular: false }), true);
  assert.equal(isOligo({ type: "dna", length: 4000, circular: true }), false);
  assert.equal(isOligo({ type: "protein", length: 20 }), false);
  assert.equal(isOligo({ type: OLIGO_TYPE, length: 95 }), true, "a long oligo you called one still counts");
  assert.equal(isOligo({ type: "dna", seq: "ACGTACGTACGT" }), true, "a record carrying its letters instead of a length");
});

test("the book writes out as the lab's own sheet", () => {
  const tsv = bookTsv([{ name: "M13F", seq: "GTAAAACGACGGCCAGT", tm: 55.3, hairpin: 12.1, selfAny: 3.4, sites: 2, note: "stock" }]);
  const [head, row] = tsv.trim().split("\n");
  assert.equal(head.split("\t")[0], "name");
  const cols = row.split("\t");
  assert.equal(cols[0], "M13F");
  assert.equal(cols[2], "17");
  assert.equal(cols[4], "55.3");
  assert.equal(cols[7], "2");
  assert.equal(cols[8], "stock");
  // a primer Primer3 has not been near leaves those columns empty rather than guessing
  const bare = bookTsv([{ name: "x", seq: "GTAAAACGACGGCCAGT" }]).split("\n")[1].split("\t");
  assert.equal(bare[4], "");
  assert.equal(bare[5], "");
});
