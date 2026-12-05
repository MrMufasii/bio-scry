// The bookkeeping is the whole of this: the right codon, on the right strand, round
// the origin, and a primer that really carries the change.
import test from "node:test";
import assert from "node:assert/strict";
import { codonsOf, substitute, bestCodon, mutagenesisPrimers, quikchangeTm, describe, proteinOf } from "../mutagenesis.js";
import { revcomp, translate } from "../../browser/seqtools.js";
import { dna } from "./helpers.mjs";

const protein = "MASKLVEDWTGHRNQPFYIC";
const CODON = { M: "ATG", A: "GCG", S: "AGC", K: "AAA", L: "CTG", V: "GTG", E: "GAA", D: "GAT", W: "TGG",
  T: "ACC", G: "GGT", H: "CAT", R: "CGT", N: "AAC", Q: "CAG", P: "CCG", F: "TTT", Y: "TAC", I: "ATT", C: "TGT" };
const coding = [...protein].map((c) => CODON[c]).join("") + "TAA";

test("the codons of a forward CDS are read in order", () => {
  const rec = { seq: dna(300, 1) + coding + dna(300, 2) };
  const cds = { start: 300, end: 300 + coding.length, strand: 1 };
  const codons = codonsOf(rec, cds);
  assert.equal(codons.length, protein.length + 1);
  assert.equal(codons[0].codon, "ATG");
  assert.equal(codons[0].start, 300);
  assert.equal(codons[3].codon, CODON.K);
  assert.equal(codons[3].start, 309);
  assert.equal(codons.map((c) => c.aa).join(""), protein + "*");
});

test("the codons of a reverse CDS are read in order too, with the right places", () => {
  const rec = { seq: dna(300, 3) + revcomp(coding) + dna(300, 4) };
  const cds = { start: 300, end: 300 + coding.length, strand: -1 };
  const codons = codonsOf(rec, cds);
  assert.equal(codons.map((c) => c.aa).join(""), protein + "*");
  // the first codon sits at the far end of the feature, read backwards
  assert.equal(codons[0].start, 300 + coding.length - 3);
  assert.equal(revcomp(rec.seq.slice(codons[0].start, codons[0].start + 3)), "ATG");
  assert.equal(revcomp(rec.seq.slice(codons[3].start, codons[3].start + 3)), CODON.K);
});

test("a CDS that crosses a plasmid's origin is read straight through", () => {
  const tail = coding.slice(0, 30);
  const head = coding.slice(30);
  const rec = { seq: head + dna(400, 5) + tail, circular: true };
  const cds = { start: head.length + 400, end: head.length, strand: 1 };
  const codons = codonsOf(rec, cds);
  assert.equal(codons.map((c) => c.aa).join(""), protein + "*");
  assert.equal(codons[0].start, head.length + 400);
  assert.equal(codons[10].start, (head.length + 400 + 30) % rec.seq.length);
});

test("a substitution changes one codon and nothing else", () => {
  const rec = { seq: dna(200, 11) + coding + dna(200, 12) };
  const cds = { start: 200, end: 200 + coding.length, strand: 1 };
  const change = substitute(rec, cds, 3, "R");            // K4R
  assert.equal(describe(change), "K4R");
  assert.equal(change.seq.length, rec.seq.length);
  assert.equal(proteinOf({ ...rec, seq: change.seq }, cds), protein.slice(0, 3) + "R" + protein.slice(4) + "*");
  // every other base is untouched
  let differ = 0;
  for (let i = 0; i < rec.seq.length; i++) if (rec.seq[i] !== change.seq[i]) differ++;
  assert.equal(differ, change.changed.length);
  assert.ok(differ > 0 && differ <= 3);
  assert.ok(change.changed.every((p) => p >= 209 && p < 212));
});

test("a substitution in a reverse CDS writes the reverse complement", () => {
  const rec = { seq: dna(150, 21) + revcomp(coding) + dna(150, 22) };
  const cds = { start: 150, end: 150 + coding.length, strand: -1 };
  const change = substitute(rec, cds, 5, "W");            // V6W
  assert.equal(describe(change), "V6W");
  assert.equal(proteinOf({ ...rec, seq: change.seq }, cds), protein.slice(0, 5) + "W" + protein.slice(6) + "*");
  assert.equal(revcomp(change.seq.slice(change.start, change.start + 3)), change.becomes);
});

test("a substitution in a CDS over the origin lands in the right place", () => {
  const head = coding.slice(12);
  const tail = coding.slice(0, 12);
  const rec = { seq: head + dna(300, 31) + tail, circular: true };
  const cds = { start: head.length + 300, end: head.length, strand: 1 };
  const change = substitute(rec, cds, 1, "Y");            // A2Y, in the tail before the origin
  assert.equal(describe(change), "A2Y");
  assert.equal(proteinOf({ ...rec, seq: change.seq }, cds), "MY" + protein.slice(2) + "*");
  assert.equal(change.seq.length, rec.seq.length);
});

test("a change to the amino acid already there is refused", () => {
  const rec = { seq: coding };
  const cds = { start: 0, end: coding.length, strand: 1 };
  assert.throws(() => substitute(rec, cds, 0, "M"), /already codes/);
  assert.throws(() => substitute(rec, cds, 99, "A"), /no codon 100/);
});

test("the host's own usage picks the codon", () => {
  const usage = { w: { GCG: 0.2, GCA: 0.3, GCT: 0.4, GCC: 1 } };
  assert.equal(bestCodon("A", usage), "GCC");
  assert.equal(bestCodon("W", usage), "TGG");
  assert.equal(bestCodon("X", usage), null);
});

test("the primers carry the change, in the middle, and are complementary", () => {
  const rec = { seq: dna(400, 41) + coding + dna(400, 42) };
  const cds = { start: 400, end: 400 + coding.length, strand: 1 };
  const change = substitute(rec, cds, 7, "P");
  const p = mutagenesisPrimers(change);
  assert.equal(p.reverse, revcomp(p.forward));
  assert.ok(p.length >= 25 && p.length <= 45, `length ${p.length}`);
  // it is the mutated sequence the primer came from, and the change is in it
  assert.ok(change.seq.includes(p.forward), "the forward primer is not in the mutated sequence");
  assert.ok(!rec.seq.includes(p.forward), "the forward primer matches the sequence before the change");
  // the changed bases sit away from both ends
  const at = change.seq.indexOf(p.forward);
  for (const pos of change.changed) {
    const inPrimer = pos - at;
    assert.ok(inPrimer >= 8 && inPrimer <= p.length - 8, `a changed base sits ${inPrimer} from the start of a ${p.length}-mer`);
  }
});

test("a change too near the end of a linear sequence is refused, but not on a plasmid", () => {
  const rec = { seq: coding + dna(400, 51) };
  const cds = { start: 0, end: coding.length, strand: 1 };
  const change = substitute(rec, cds, 0, "L");
  assert.throws(() => mutagenesisPrimers(change), /too near the end/);
  const round = mutagenesisPrimers({ ...change, circular: true });
  assert.equal(round.length >= 25, true);
  assert.equal(round.reverse, revcomp(round.forward));
});

test("the melting temperature is the protocol's own formula", () => {
  // 81.5 + 0.41 x 50 - 675/30 - 0 = 79.5
  const primer = "GCGCGCGCGCGCGCGATATATATATATATA";
  assert.equal(primer.length, 30);
  assert.ok(Math.abs(quikchangeTm(primer, 0) - 79.5) < 0.01, String(quikchangeTm(primer, 0)));
  // a mismatch costs 100/N degrees each
  assert.ok(Math.abs(quikchangeTm(primer, 3) - (79.5 - 10)) < 0.01);
});

test("the protein of a CDS is what the codons say", () => {
  const rec = { seq: "GGG" + coding };
  assert.equal(proteinOf(rec, { start: 3, end: 3 + coding.length, strand: 1 }), translate(coding, { table: 11 }));
});
