// node --test web/js/lib/test/seqio.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { fromGenbank, fromFasta, fromText, toGenbank, toFasta, spanOfLocation, seqFileKind } from "../seqio.js";

const GB = `LOCUS       pTest                   40 bp    DNA     circular SYN 05-DEC-2026
DEFINITION  a test plasmid
FEATURES             Location/Qualifiers
     source          1..40
                     /organism="synthetic construct"
     CDS             complement(5..16)
                     /gene="bla"
                     /product="beta-lactamase"
     misc_feature    join(36..40,1..3)
                     /label="across the origin"
ORIGIN
        1 atgcgatcga tcgatcgatc gatcgatcga tcgatcgt
//
`;

test("GenBank in and out", () => {
  const [rec] = fromGenbank(GB);
  assert.equal(rec.name, "pTest");
  assert.equal(rec.circular, true);
  assert.equal(rec.type, "dna");
  assert.equal(rec.seq, "ATGCGATCGATCGATCGATCGATCGATCGATCGATCGT");
  assert.equal(rec.description, "synthetic construct");
  const bla = rec.features.find((f) => f.type === "CDS");
  assert.deepEqual({ s: bla.start, e: bla.end, d: bla.strand }, { s: 4, e: 16, d: -1 });
  assert.equal(bla.name, "bla");
  const across = rec.features.find((f) => f.type === "misc_feature");
  assert.equal(across.name, "across the origin");
  assert.ok(across.start >= across.end, "a feature over the origin keeps start >= end");

  // written out and read back: the same sequence and the same spans
  const again = fromGenbank(toGenbank(rec))[0];
  assert.equal(again.seq, rec.seq);
  assert.equal(again.circular, true);
  assert.deepEqual(again.features.map((f) => [f.name, f.start, f.end, f.strand]),
    rec.features.map((f) => [f.name, f.start, f.end, f.strand]));
});

test("a long qualifier survives the round trip", () => {
  const rec = { name: "x", type: "dna", seq: "ATGC".repeat(20), circular: false,
    features: [{ name: "p", type: "CDS", start: 0, end: 12, strand: 1, color: null,
      q: { product: "a very long product name that will certainly not fit on one line of a GenBank file and must wrap" } }] };
  const back = fromGenbank(toGenbank(rec))[0];
  assert.equal(back.features[0].q.product, rec.features[0].q.product);
});

test("locations", () => {
  assert.deepEqual(spanOfLocation("100..200", 500, false), { start: 99, end: 200, strand: 1 });
  assert.deepEqual(spanOfLocation("complement(100..200)", 500, false), { start: 99, end: 200, strand: -1 });
  assert.deepEqual(spanOfLocation("join(490..500,1..10)", 500, true), { start: 489, end: 10, strand: 1 });
  assert.deepEqual(spanOfLocation("complement(join(490..500,1..10))", 500, true), { start: 489, end: 10, strand: -1 });
  assert.equal(spanOfLocation("J00194.1:100..202", 500, false), null);
});

test("FASTA and pasted text", () => {
  const [a] = fromFasta(">p1 circular\nATGCATGC\n");
  assert.equal(a.seq, "ATGCATGC");
  assert.equal(a.circular, true);
  const [b] = fromText("MKVLATTLLA*", "prot");
  assert.equal(b.type, "protein");
  const [c] = fromText("  atg cga 123 tcg\n", "pasted");
  assert.equal(c.seq, "ATGCGATCG");
  assert.equal(c.name, "pasted");
  assert.deepEqual(fromText("   "), []);
  assert.equal(fromText(GB)[0].name, "pTest");
  assert.equal(toFasta({ name: "n", seq: "AAAA", circular: true }), ">n circular\nAAAA\n");
});

test("file kinds", () => {
  assert.equal(seqFileKind("a.gbk"), "genbank");
  assert.equal(seqFileKind("a.fasta.gz"), "fasta");
  assert.equal(seqFileKind("pUC19.dna"), "snapgene");
  assert.equal(seqFileKind("read.ab1"), "abif");
  assert.equal(seqFileKind("x.bam"), null);
});
