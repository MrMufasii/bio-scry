// A clone check is only worth having if the positions, the effects and the coverage are
// right, so every test here works the answer out by hand first and then asks for it.
import test from "node:test";
import assert from "node:assert/strict";
import { verify, verdict, unread, toVariant, annotationOf } from "../verify.js";
import { revcomp } from "../../browser/seqtools.js";
import { dna } from "./helpers.mjs";

const CODON = { M: "ATG", A: "GCG", K: "AAA", L: "CTG", V: "GTG", W: "TGG", G: "GGT", R: "CGT" };
const protein = "MAKLVWGRMAKLVWGRMAKLVWGR";
const cds = [...protein].map((c) => CODON[c]).join("") + "TAA";
const CDS_AT = 1000;

/**
 * A plasmid with one CDS in the middle of it, in known sequence. Its name has a space in
 * it on purpose: GenBank's LOCUS line has none, so a difference looked up under the
 * record's own name would come back as falling in no feature at all.
 */
function plasmid(seed = 7) {
  const seq = dna(CDS_AT, seed) + cds + dna(1000, seed + 1);
  return { name: "pBS test", seq, circular: true,
    features: [{ name: "gfp", type: "CDS", start: CDS_AT, end: CDS_AT + cds.length, strand: 1 }] };
}
const change = (seq, at, to) => seq.slice(0, at) + to + seq.slice(at + 1);

test("a read that matches the reference is placed where it came from", () => {
  const ref = plasmid();
  const out = verify(ref, [{ name: "fwd", seq: ref.seq.slice(900, 1500) }]);
  const [read] = out.reads;
  assert.equal(read.note, undefined);
  assert.equal(read.strand, 1);
  assert.equal(read.start, 900);
  assert.equal(read.end, 1500);
  assert.equal(read.identity, 1);
  assert.deepEqual(out.differences, []);
  assert.equal(out.covered.bases, 600);
});

test("a read the other way round is placed on the forward strand's coordinates", () => {
  const ref = plasmid(11);
  const out = verify(ref, [{ name: "rev", seq: revcomp(ref.seq.slice(1400, 2000)) }]);
  const [read] = out.reads;
  assert.equal(read.strand, -1);
  assert.equal(read.start, 1400);
  assert.equal(read.end, 2000);
  assert.equal(read.identity, 1);
  assert.deepEqual(out.differences, []);
});

test("a read over the plasmid's origin is one read, not two", () => {
  const ref = plasmid(13);
  const n = ref.seq.length;
  const out = verify(ref, [{ name: "junction", seq: ref.seq.slice(n - 300) + ref.seq.slice(0, 300) }]);
  assert.equal(out.reads.length, 1);
  assert.equal(out.reads[0].note, undefined);
  assert.equal(out.reads[0].identity, 1);
  assert.equal(out.reads[0].wraps, true);
  assert.equal(out.covered.bases, 600);
  assert.deepEqual(out.differences, []);
  // and the coverage really is at both ends of the sequence
  assert.ok(out.coverage[0] > 0 && out.coverage[n - 1] > 0);
});

test("a base change in a CDS comes back with its position, its codon and its residue", () => {
  const ref = plasmid(17);
  // codon 2 of the CDS is bases 1003-1005; GCG codes for alanine
  assert.equal(ref.seq.slice(CDS_AT + 3, CDS_AT + 6), "GCG");
  const mutated = change(ref.seq, CDS_AT + 3, "C");          // GCG -> CCG, Ala -> Pro
  const out = verify(ref, [{ name: "clone", seq: mutated.slice(900, 1600) }]);
  assert.equal(out.differences.length, 1);
  const d = out.differences[0];
  assert.equal(d.pos, CDS_AT + 4, "one-based position in the reference");
  assert.equal(d.kind, "substitution");
  assert.equal(d.ref, "G");
  assert.equal(d.alt, "C");
  assert.equal(d.hgvsC, "c.4G>C");
  assert.equal(d.hgvsP, "p.Ala2Pro");
  assert.equal(d.effect, "missense_variant");
  assert.equal(d.impact, "MODERATE");
  assert.equal(d.feature, "gfp");
});

test("a lost base is a frameshift, anchored the way a VCF anchors it", () => {
  const ref = plasmid(19);
  const at = CDS_AT + 10;                                     // inside codon 4
  const out = verify(ref, [{ name: "clone", seq: (ref.seq.slice(0, at) + ref.seq.slice(at + 1)).slice(900, 1600) }]);
  assert.equal(out.differences.length, 1, JSON.stringify(out.differences));
  const d = out.differences[0];
  assert.equal(d.kind, "deletion");
  assert.equal(d.pos, at + 1);
  assert.equal(d.ref, ref.seq[at]);
  // the variant carries the base before the deletion, as VCF wants
  assert.equal(d.variant.pos, at);
  assert.equal(d.variant.ref, ref.seq[at - 1] + ref.seq[at]);
  assert.equal(d.variant.alt, ref.seq[at - 1]);
  assert.equal(d.effect, "frameshift_variant");
  assert.equal(d.impact, "HIGH");
  assert.equal(d.hgvsP, "p.Leu4fs");
});

test("three extra bases in a CDS are an insertion that keeps the frame", () => {
  const ref = plasmid(23);
  const at = CDS_AT + 10;
  const out = verify(ref, [{ name: "clone", seq: (ref.seq.slice(0, at) + "GGG" + ref.seq.slice(at)).slice(900, 1600) }]);
  assert.equal(out.differences.length, 1, JSON.stringify(out.differences));
  const d = out.differences[0];
  assert.equal(d.kind, "insertion");
  assert.equal(d.alt, "GGG");
  assert.equal(d.variant.ref, ref.seq[at - 1]);
  assert.equal(d.variant.alt, ref.seq[at - 1] + "GGG");
  assert.equal(d.impact, "MODERATE");
  assert.ok(/inframe_insertion/.test(d.effect), d.effect);
});

test("a difference one read of three sees is reported, and marked as that", () => {
  const ref = plasmid(29);
  const at = 1200;
  const odd = change(ref.seq, at, ref.seq[at] === "T" ? "G" : "T");
  const out = verify(ref, [
    { name: "a", seq: ref.seq.slice(1100, 1400) },
    { name: "b", seq: ref.seq.slice(1100, 1400) },
    { name: "c", seq: odd.slice(1100, 1400) },
  ]);
  assert.equal(out.differences.length, 1);
  const d = out.differences[0];
  assert.equal(d.pos, at + 1);
  assert.equal(d.support, 1);
  assert.equal(d.depth, 3);
  assert.equal(d.agreed, false);
  assert.deepEqual(d.reads, ["c"]);
  // and the verdict does not call it a difference from the reference
  const v = verdict(out);
  assert.ok(/single read/.test(v.text), v.text);
  assert.ok(/No differences/.test(v.text), v.text);
});

test("a difference every read over it agrees on is agreed", () => {
  const ref = plasmid(31);
  const at = 1210;
  const mutated = change(ref.seq, at, ref.seq[at] === "A" ? "C" : "A");
  const out = verify(ref, [
    { name: "a", seq: mutated.slice(1100, 1300) },
    { name: "b", seq: revcomp(mutated.slice(1150, 1350)) },
  ]);
  assert.equal(out.differences.length, 1);
  assert.equal(out.differences[0].support, 2);
  assert.equal(out.differences[0].depth, 2);
  assert.equal(out.differences[0].agreed, true);
  assert.equal(verdict(out).ok, false);
});

test("what nobody read is named, not passed over", () => {
  const ref = plasmid(37);
  const n = ref.seq.length;
  const out = verify(ref, [{ name: "one", seq: ref.seq.slice(500, 1500) }]);
  assert.equal(out.covered.bases, 1000);
  assert.ok(Math.abs(out.covered.fraction - 1000 / n) < 1e-9);
  assert.deepEqual(out.gaps, [{ start: 0, end: 500, length: 500 }, { start: 1500, end: n, length: n - 1500 }]);
  // the CDS was read, so the verdict is a yes even though most of the plasmid was not
  const v = verdict(out, { features: ref.features });
  assert.equal(v.ok, true);
  assert.ok(/was not read/.test(v.text), v.text);
  // a feature outside the read stretch is called out by name
  const other = verdict(out, { features: [...ref.features, { name: "bla", type: "CDS", start: 1600, end: 1900, strand: 1 }] });
  assert.equal(other.ok, false);
  assert.ok(/bla was not read/.test(other.text), other.text);
});

test("a sequence that is not this construct is said so, not aligned anyway", () => {
  const ref = plasmid(41);
  const out = verify(ref, [{ name: "stranger", seq: dna(600, 4242) }, { name: "stub", seq: "ACGTACGTAC" }]);
  assert.ok(/does not match/.test(out.reads[0].note), out.reads[0].note);
  assert.ok(/too short/.test(out.reads[1].note), out.reads[1].note);
  assert.deepEqual(out.differences, []);
  assert.equal(verdict(out).ok, false);
  assert.ok(/None of the reads/.test(verdict(out).text));
});

test("noisy reads give the differences they carry and no more", () => {
  const ref = plasmid(43);
  const noisy = (from, to, seed) => {
    let x = seed >>> 0;
    const r = () => { x = (x + 0x6d2b79f5) >>> 0; let t = x;
      t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
    return [...ref.seq.slice(from, to)].map((c) => (r() < 0.004 ? "ACGT"[(r() * 4) | 0] : c)).join("");
  };
  const out = verify(ref, [
    { name: "r1", seq: noisy(0, 700, 91) },
    { name: "r2", seq: noisy(600, 1300, 92) },
    { name: "r3", seq: noisy(1200, 1900, 93) },
  ]);
  assert.equal(out.reads.filter((r) => r.note).length, 0);
  assert.ok(out.covered.bases >= 1890, String(out.covered.bases));
  // a handful of single-read differences, as noise gives, and none of them agreed on
  assert.ok(out.differences.length > 0 && out.differences.length < 30, String(out.differences.length));
  assert.ok(out.differences.every((d) => d.support === 1));
});

test("the reference's own feature names reach the effects", () => {
  const ref = plasmid(47);
  const a = annotationOf(ref);
  assert.equal(a.features.length, 1);
  assert.equal(a.features[0].gene, "gfp");
  assert.equal(a.features[0].start, CDS_AT, "zero-based, as the annotation keeps it");
  assert.equal(a.features[0].end, CDS_AT + cds.length);
  assert.ok(a.circular.has("pBS_test"), "the plasmid is known to be circular");
});

test("the pieces nobody read are found in a coverage array, including both ends", () => {
  assert.deepEqual(unread(Int32Array.from([0, 0, 1, 1, 0, 2, 0])),
    [{ start: 0, end: 2, length: 2 }, { start: 4, end: 5, length: 1 }, { start: 6, end: 7, length: 1 }]);
  assert.deepEqual(unread(Int32Array.from([1, 1, 1])), []);
  assert.deepEqual(unread(Int32Array.from([0, 0])), [{ start: 0, end: 2, length: 2 }]);
});

test("an indel at base one of a plasmid anchors on the last base", () => {
  const refSeq = "ACGTACGTAC";
  assert.deepEqual(toVariant({ kind: "deletion", at: 0, ref: "A", alt: "" }, refSeq, "p"),
    { chrom: "p", pos: 10, ref: "CA", alt: "C" });
  assert.deepEqual(toVariant({ kind: "insertion", at: 0, ref: "", alt: "TT" }, refSeq, "p"),
    { chrom: "p", pos: 10, ref: "C", alt: "CTT" });
  assert.deepEqual(toVariant({ kind: "substitution", at: 3, ref: "T", alt: "G" }, refSeq, "p"),
    { chrom: "p", pos: 4, ref: "T", alt: "G" });
});
