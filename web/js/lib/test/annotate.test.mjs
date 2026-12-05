// Annotation has to put a name in the right place, on the right strand, and not put
// one where it does not belong.
import test from "node:test";
import assert from "node:assert/strict";
import { annotate, peptideHits, featureSeq } from "../annotate.js";
import { DNA_MOTIFS, PEPTIDES } from "../features.js";
import { revcomp } from "../../browser/seqtools.js";
import { dna } from "./helpers.mjs";

const T7 = "TAATACGACTCACTATAG";
const LOXP = "ATAACTTCGTATAATGTATGCTATACGAAGTTAT";
// codons chosen at random from each amino acid's choices, as a cloner would have
const CODON = { H: "CAT", D: "GAT", Y: "TAC", K: "AAA", E: "GAA", N: "AAC", L: "CTG", F: "TTT", Q: "CAG",
  G: "GGT", P: "CCG", S: "AGC", T: "ACC", V: "GTG", A: "GCG", I: "ATT", W: "TGG", R: "CGT", M: "ATG", C: "TGT" };
const back = (aa) => [...aa].map((c) => CODON[c]).join("");

test("a fixed element is found where it was put, on both strands", () => {
  const seq = dna(400, 1) + T7 + dna(400, 2) + revcomp(T7) + dna(400, 3);
  const found = annotate({ name: "x", seq }, {}, { library: false, peptides: false });
  const t7 = found.filter((f) => f.name === "T7 promoter");
  assert.equal(t7.length, 2);
  assert.deepEqual(t7.map((f) => f.start), [400, 818]);
  assert.deepEqual(t7.map((f) => f.strand), [1, -1]);
  assert.equal(seq.slice(400, 418), T7);
  assert.equal(revcomp(seq.slice(818, 836)), T7);
});

test("a fixed element across a plasmid's origin is still one feature", () => {
  const body = dna(2000, 5);
  const seq = T7.slice(8) + body + T7.slice(0, 8);      // the promoter straddles the origin
  const found = annotate({ name: "p", seq, circular: true }, {}, { library: false, peptides: false });
  const t7 = found.filter((f) => f.name === "T7 promoter");
  assert.equal(t7.length, 1);
  assert.equal(t7[0].start, seq.length - 8);
  assert.equal(t7[0].end, seq.length + 10);             // past the end: it crosses the origin
});

test("nothing is found in sequence that holds nothing", () => {
  const found = annotate({ name: "x", seq: dna(3000, 9) }, {}, { library: false });
  assert.deepEqual(found, []);
});

test("a tag is found in the translation, whatever codons were used", () => {
  const his = back("HHHHHH");
  const seq = dna(300, 11) + "ATG" + back("MASTEFGH").slice(3) + his + back("GGSENLYFQGSK") + "TAA" + dna(300, 12);
  const found = peptideHits(seq);
  const names = found.map((f) => f.name);
  assert.ok(names.includes("His tag"), names.join());
  assert.ok(names.includes("TEV site"), names.join());
  const tag = found.find((f) => f.name === "His tag");
  assert.equal(seq.slice(tag.start, tag.end), his);
  assert.equal(tag.strand, 1);
});

test("a tag on the reverse strand is reported on the reverse strand", () => {
  const piece = back("GGHHHHHHGG");
  const seq = dna(300, 13) + revcomp(piece) + dna(300, 14);
  const tag = peptideHits(seq).find((f) => f.name === "His tag");
  assert.ok(tag);
  assert.equal(tag.strand, -1);
  assert.equal(revcomp(seq.slice(tag.start, tag.end)), back("HHHHHH"));
});

test("a FLAG tag is one feature, not a FLAG and an enterokinase site inside it", () => {
  const seq = dna(300, 15) + back("GGDYKDDDDKGG") + dna(300, 16);
  const found = annotate({ name: "x", seq }, {}, { library: false });
  const names = found.map((f) => f.name);
  assert.ok(names.includes("FLAG tag"));
  assert.ok(!names.includes("Enterokinase site"), "the shorter site inside it is not reported as well");
});

test("a feature is copied from an annotated sequence in the library", () => {
  const gene = dna(900, 21);
  const source = { name: "pSOURCE", seq: dna(500, 22) + gene + dna(500, 23), circular: true,
    features: [{ name: "kanR", type: "CDS", start: 500, end: 1400, strand: 1 }] };
  const target = { name: "new", seq: dna(800, 24) + gene + dna(400, 25) };
  const found = annotate(target, { library: [source] }, { motifs: false, peptides: false });
  assert.equal(found.length, 1);
  assert.equal(found[0].name, "kanR");
  assert.equal(found[0].start, 800);
  assert.equal(found[0].end, 1700);
  assert.equal(found[0].strand, 1);
  assert.equal(found[0].from, "pSOURCE");
  assert.equal(found[0].identity, 1);
});

test("a feature copied onto the other strand turns round with it", () => {
  const gene = dna(600, 31);
  const source = { name: "pSOURCE", seq: dna(300, 32) + gene + dna(300, 33),
    features: [{ name: "bla", type: "CDS", start: 300, end: 900, strand: 1 }] };
  const target = { name: "new", seq: dna(400, 34) + revcomp(gene) + dna(400, 35) };
  const [f] = annotate(target, { library: [source] }, { motifs: false, peptides: false });
  assert.equal(f.name, "bla");
  assert.equal(f.strand, -1);
  assert.equal(f.start, 400);
  assert.equal(f.end, 1000);
});

test("a feature that is only half there is not copied over", () => {
  const gene = dna(900, 41);
  const source = { name: "pS", seq: gene, features: [{ name: "gene", type: "CDS", start: 0, end: 900, strand: 1 }] };
  const target = { name: "new", seq: dna(400, 42) + gene.slice(0, 300) + dna(400, 43) };
  assert.deepEqual(annotate(target, { library: [source] }, { motifs: false, peptides: false }), []);
});

test("the letters of a feature come back the right way round", () => {
  const rec = { seq: "AAAACCCCGGGGTTTT", circular: true };
  assert.equal(featureSeq(rec, { start: 4, end: 8, strand: 1 }), "CCCC");
  assert.equal(featureSeq(rec, { start: 4, end: 8, strand: -1 }), "GGGG");
  // one that crosses the origin
  assert.equal(featureSeq(rec, { start: 14, end: 2, strand: 1 }), "TTAA");
});

test("every built-in element says where it came from", () => {
  for (const m of [...DNA_MOTIFS, ...PEPTIDES]) {
    assert.ok(m.name, JSON.stringify(m));
    assert.ok(m.source, `${m.name} has no source`);
    const letters = m.seq || m.aa;
    assert.ok(letters && letters.length >= 5, `${m.name} is too short to mean anything`);
    if (m.seq) assert.match(m.seq, /^[ACGT]+$/, m.name);
    if (m.aa) assert.match(m.aa, /^[ACDEFGHIKLMNPQRSTVWY]+$/, m.name);
  }
});
