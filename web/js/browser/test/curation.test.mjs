// Hand corrections kept as a list of changes (curation.js): the coordinate maths of turning,
// rotating and reordering contigs, edits applied and undone, edits that no longer fit an
// annotation made again, and the curated GFF3, GenBank and FASTA.
//
//   node --test web/js/browser/test/curation.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import * as C from "../curation.js";
import { parseFeatures } from "../data/features.js";
import { revcomp } from "../seqtools.js";

// a small genome: one circular contig of 40 bases and one linear of 12
const SEQ1 = "ATGAAACCCGGGTTTTAACCCCCCCCCCATGCCCTAAGGG"; // 40
const SEQ2 = "ACGTACGTACGT";
const contigs = [{ name: "c1", length: 40, circular: true }, { name: "c2", length: 12, circular: false }];
const GFF = [
  "##gff-version 3",
  "# Annotated by a test",
  "##sequence-region c1 1 40",
  "c1\tBakta\tregion\t1\t40\t.\t+\t.\tID=c1;Name=c1;Is_circular=true",
  "c1\tPyrodigal\tCDS\t1\t18\t.\t+\t0\tID=T_0001;Name=Alpha protein;locus_tag=T_0001;product=Alpha protein;gene=alpA",
  "c1\tPyrodigal\tCDS\t29\t37\t.\t+\t0\tID=T_0002;Name=hypothetical protein;locus_tag=T_0002;product=hypothetical protein",
  "c2\tPyrodigal\tCDS\t2\t10\t.\t-\t0\tID=T_0003;Name=Beta;locus_tag=T_0003;product=Beta",
  "##FASTA",
  ">c1",
  SEQ1,
  ">c2",
  SEQ2,
  "",
].join("\n");
const features = () => parseFeatures(GFF, "gff3").features;
const byKey = (list, key) => list.find((f) => f._key === key && !f._tail);
const seqs = { c1: SEQ1, c2: SEQ2 };
const seqOf = async (c) => C.shownSequence(seqs[c.orig], c);
const text = (parts) => parts.join("");

// --- coordinates -------------------------------------------------------------------------------

test("positions map both ways for every reading of a contig", () => {
  const L = 40;
  for (const e of [{ start: 0, rc: false }, { start: 7, rc: false }, { start: 0, rc: true }, { start: 13, rc: true }, { start: 39, rc: true }]) {
    for (let x = 0; x < L; x++) assert.equal(C.posToOriginal(L, e, C.posToShown(L, e, x)), x);
    for (let s = 0; s < L; s += 3) {
      const back = C.toOriginal(L, e, ...Object.values(C.toShown(L, e, s, s + 5, "+")));
      assert.deepEqual({ ...back, start: C.mod(back.start, L) }, { start: s, end: s + 5, strand: "+" });
    }
  }
});

test("the sequence as shown agrees with the position maths", () => {
  for (const e of [{ start: 5, rc: false }, { start: 0, rc: true }, { start: 22, rc: true }]) {
    const shown = C.shownSequence(SEQ1, e);
    assert.equal(shown.length, SEQ1.length);
    for (let y = 0; y < shown.length; y++) {
      const b = SEQ1[C.posToOriginal(40, e, y)];
      assert.equal(shown[y], e.rc ? revcomp(b) : b, `y=${y}`);
    }
  }
});

test("turning a contig round is its reverse complement, and twice is the original", () => {
  const once = C.reversed(40, { start: 0, rc: false });
  assert.equal(C.shownSequence(SEQ1, once), revcomp(SEQ1));
  const twice = C.reversed(40, once);
  assert.equal(C.shownSequence(SEQ1, twice), SEQ1);
  // a feature on + at 0..18 is on - at 22..40
  assert.deepEqual(C.toShown(40, once, 0, 18, "+"), { start: 22, end: 40, strand: "-" });
});

test("starting a circular contig at a gene puts the gene at 1; a minus-strand gene is turned to read forward", () => {
  const e = C.startingAt(40, { start: 0, rc: false }, 28);
  assert.equal(C.shownSequence(SEQ1, e).slice(0, 9), SEQ1.slice(28, 37));
  assert.deepEqual(C.toShown(40, e, 28, 37, "+"), { start: 0, end: 9, strand: "+" });
  // a gene on the minus strand at 2..10: its first base read on its own strand is 9
  const turn = C.startingAt(40, { start: 0, rc: false }, 9, true);
  assert.deepEqual(C.toShown(40, turn, 1, 10, "-"), { start: 0, end: 9, strand: "+" });
  assert.equal(C.shownSequence(SEQ1, turn).slice(0, 9), revcomp(SEQ1.slice(1, 10)));
});

test("a feature across the new origin is shown in two pieces and written as a join", async () => {
  // start at base 10 (inside the first gene, 0..18): the gene now runs 30..48 of 40
  let ov = C.editContig(C.empty(), contigs[0], { start: 10 });
  const { features: shown } = C.applyOverlay(features(), ov, contigs);
  const g = byKey(shown, "T_0001");
  assert.equal(g.start, 30);
  assert.equal(g.end, 40);
  assert.equal(g.fullEnd, 48);
  assert.ok(g.wraps);
  const tail = shown.find((f) => f._tail && f._key === "T_0001");
  assert.deepEqual([tail.start, tail.end], [0, 8]);
  const gb = text(await C.curatedGenbank(ov, features(), contigs, seqOf));
  assert.match(gb, /CDS {13}join\(31\.\.40,1\.\.8\)/);
  const gff = text(await C.curatedGff3(GFF, ov, features(), contigs));
  assert.match(gff, /c1\tPyrodigal\tCDS\t31\t48\t/);
});

test("the order of the contigs is kept, and a stale contig edit is not applied", () => {
  let ov = C.setOrder(C.empty(), ["c2", "c1"], ["c1", "c2"]);
  assert.deepEqual(C.shownContigs(contigs, ov).map((c) => c.orig), ["c2", "c1"]);
  assert.equal(C.setOrder(ov, ["c1", "c2"], ["c1", "c2"]).order, null);
  ov = C.editContig(ov, contigs[1], { name: "plasmid_1", role: "plasmid" });
  assert.deepEqual(C.shownContigs(contigs, ov).map((c) => c.name), ["plasmid_1", "c1"]);
  // the contig is a different length now: the rename is not applied, and is reported
  const changed = [{ ...contigs[0] }, { name: "c2", length: 15 }];
  assert.deepEqual(C.shownContigs(changed, ov).map((c) => c.name), ["c2", "c1"]);
  assert.equal(C.staleContigs(changed, ov).length, 1);
});

// --- feature edits -------------------------------------------------------------------------------

test("an edit is applied on read, and reverting it gives the original back", () => {
  const f = features()[0];
  let ov = C.editFeature(C.empty(), f, { gene: "dnaA" });
  ov = C.editFeature(ov, f, { product: "Chromosomal replication initiator protein DnaA" });
  const shown = byKey(C.applyOverlay(features(), ov, contigs).features, "T_0001");
  assert.equal(shown.gene, "dnaA");
  assert.equal(shown.cur, "edited");
  assert.equal(shown.log.length, 2);
  assert.equal(f.gene, "alpA", "the original feature is not changed");
  const back = C.revertFeature(ov, "T_0001");
  assert.ok(C.isEmpty(back));
  assert.equal(byKey(C.applyOverlay(features(), back, contigs).features, "T_0001").gene, "alpA");
  // setting a field back to what it was drops it from the edit
  assert.ok(C.isEmpty(C.editFeature(C.editFeature(C.empty(), f, { gene: "x" }), f, { gene: "alpA" })));
});

test("moved ends, strand and type follow the contig's reading", () => {
  const f = features()[0];
  let ov = C.editFeature(C.empty(), f, { start: 3, end: 18 });
  ov = C.editContig(ov, contigs[0], { rc: true, start: 39 }); // the reverse complement of c1
  const g = byKey(C.applyOverlay(features(), ov, contigs).features, "T_0001");
  assert.deepEqual([g.start, g.end, g.strand], [22, 37, "-"]);
});

test("removing and adding features; an added feature can be edited and removed", () => {
  const [a, b] = features();
  let ov = C.deleteFeature(C.empty(), b);
  let res = C.applyOverlay(features(), ov, contigs);
  assert.equal(byKey(res.features, "T_0002").cur, "deleted");
  ov = C.restoreFeature(ov, b);
  assert.ok(C.isEmpty(ov));
  const added = C.addFeature(C.empty(), { chr: "c1", start: 20, end: 26, strand: "+", type: "CDS", gene: "newG", from: "an ORF" });
  ov = added.ov;
  res = C.applyOverlay(features(), ov, contigs);
  const g = byKey(res.features, added.key);
  assert.deepEqual([g.cur, g.start, g.end, g.gene], ["added", 20, 26, "newG"]);
  ov = C.editFeature(ov, { _key: added.key, ...ov.added[0] }, { product: "made up" });
  assert.equal(ov.added[0].product, "made up");
  assert.equal(ov.added[0].log.length, 2);
  ov = C.deleteFeature(ov, { _key: added.key });
  assert.equal(ov.added.length, 0);
  assert.equal(C.counts(C.deleteFeature(C.empty(), a)).deleted, 1);
});

test("edits whose feature moved or went are kept and flagged, never applied", () => {
  const f = features()[0];
  const ov = C.editFeature(C.editFeature(C.empty(), f, { gene: "dnaA" }), features()[1], { product: "kept" });
  // the annotation made again: T_0001 now starts elsewhere, T_0002 is gone
  const again = GFF.replace("CDS\t1\t18", "CDS\t4\t18").replace(/^c1\tPyrodigal\tCDS\t29.*\n/m, "");
  const res = C.applyOverlay(parseFeatures(again, "gff3").features, ov, contigs);
  assert.equal(res.stale.length, 2);
  assert.deepEqual(res.stale.map((s) => s.key).sort(), ["T_0001", "T_0002"]);
  assert.equal(byKey(res.features, "T_0001").gene, "alpA", "a stale edit is not applied");
  assert.ok(ov.features.T_0001, "and it is still in the overlay");
  assert.ok(C.isEmpty(C.dropEdits(ov, ["T_0001", "T_0002"])));
});

// --- exports -------------------------------------------------------------------------------------

test("the curated GFF3 carries the edits, leaves out what was removed, and keeps the rest", async () => {
  const [a, b] = features();
  let ov = C.editFeature(C.empty(), a, { gene: "dnaA", product: "Replication; initiator", note: "checked by hand" });
  ov = C.deleteFeature(ov, b);
  ov = C.addFeature(ov, { chr: "c2", start: 0, end: 6, strand: "+", type: "CDS", product: "added" }).ov;
  ov = C.editContig(ov, contigs[1], { name: "pX", role: "plasmid" });
  const gff = text(await C.curatedGff3(GFF, ov, features(), contigs, { fasta: seqOf }));
  assert.match(gff, /^##gff-version 3\n/);
  assert.match(gff, /##sequence-region pX 1 12/);
  assert.match(gff, /c1\tPyrodigal\tCDS\t1\t18\t\.\t\+\t0\tID=T_0001;Name=Replication%3B initiator;locus_tag=T_0001;product=Replication%3B initiator;gene=dnaA;Note=checked by hand/);
  assert.doesNotMatch(gff, /T_0002/);
  assert.match(gff, /pX\tPyrodigal\tCDS\t2\t10\t\.\t-/);
  assert.match(gff, /pX\tmanual\tCDS\t1\t6\t\.\t\+\t0\tID=added_1;Name=added;product=added/);
  assert.match(gff, /##FASTA\n>c1\n/);
  assert.match(gff, />pX\nACGTACGTACGT\n/);
  assert.match(text(await C.curatedFasta(ov, contigs, seqOf)), />c1 \[topology=circular\]\n[^]*>pX \[location=plasmid\]\n/);
  // it reads back as an annotation, with the edits
  const back = parseFeatures(gff, "gff3");
  assert.equal(back.features.find((f) => f.id === "T_0001").gene, "dnaA");
  assert.equal(back.features.length, 3);
});

test("a contig turned round is written turned round, in GFF3, GenBank and FASTA", async () => {
  const ov = C.editContig(C.empty(), contigs[1], { rc: true, start: 11 });
  const gff = text(await C.curatedGff3(GFF, ov, features(), contigs));
  // T_0003 was 2..10 (-) of 12: now 3..11 (+)
  assert.match(gff, /c2\tPyrodigal\tCDS\t3\t11\t\.\t\+\t/);
  const fa = text(await C.curatedFasta(ov, contigs, seqOf));
  assert.match(fa, new RegExp(`>c2\\n${revcomp(SEQ2)}\\n`));
  const gb = text(await C.curatedGenbank(ov, features(), contigs, seqOf));
  assert.match(gb, /CDS {13}3\.\.11\n/);
  assert.match(gb, /\/locus_tag="T_0003"/);
  assert.match(gb, /ORIGIN\n {8}1 acgtacgtac gt\n\/\/\n/);
});

test("contigs left out of exports are not written; the GenBank translates the CDS", async () => {
  const ov = C.editContig(C.empty(), contigs[1], { role: "exclude" });
  const fa = text(await C.curatedFasta(ov, contigs, seqOf));
  assert.doesNotMatch(fa, />c2/);
  assert.match(text(await C.curatedFasta(ov, contigs, seqOf, { all: true })), />c2/);
  const gb = text(await C.curatedGenbank(ov, features(), contigs, seqOf));
  assert.doesNotMatch(gb, /LOCUS {7}c2/);
  assert.match(gb, /\/translation="MKPGF"/);
  assert.match(gb, /LOCUS {7}c1 {26} {8}40 bp {4}DNA {5}circular BCT/);
});

test("circular contigs are read from the GFF3 and FASTA headers", () => {
  assert.deepEqual([...C.circularInGff(GFF)], ["c1"]);
  assert.deepEqual([...C.circularInFasta(">a [gcode=11] [topology=circular]\nAC\n>b [topology=linear]\nAC\n")], ["a"]);
});
