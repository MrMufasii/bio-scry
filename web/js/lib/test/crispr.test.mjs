// Guides and off-targets, on sequences built so the right answer is known.
import test from "node:test";
import assert from "node:assert/strict";
import { findGuides, offTargets, matchesPattern, mismatches, guideOligos, NUCLEASES } from "../crispr.js";
import { revcomp } from "../../browser/seqtools.js";
import { rng, dna, mutate } from "./helpers.mjs";

test("IUPAC patterns", () => {
  assert.ok(matchesPattern("AGG", "NGG"));
  assert.ok(!matchesPattern("AGT", "NGG"));
  assert.ok(matchesPattern("TTTA", "TTTV"));
  assert.ok(!matchesPattern("TTTT", "TTTV"));   // V is A, C or G
  assert.ok(matchesPattern("CAGAAT", "NNGRRT"));
  assert.ok(!matchesPattern("AG", "NGG"));      // a different length never matches
});

test("a guide on the forward strand sits where it was put", () => {
  const spacer = "ACGTACGTACGTACGTACGT";
  const seq = "TTTT" + spacer + "AGG" + "TTTT";
  const guides = findGuides(seq, { strands: "forward" });
  const mine = guides.filter((g) => g.spacer === spacer);
  assert.equal(mine.length, 1);
  const g = mine[0];
  assert.equal(g.start, 4);
  assert.equal(g.end, 24);
  assert.equal(g.pam, "AGG");
  assert.equal(g.strand, 1);
  assert.equal(g.cutAt, 21);                    // 3 bases in from the PAM
  assert.equal(g.gc, 0.5);
});

test("a guide on the other strand is reported in guide orientation", () => {
  const spacer = "ACGTACGTACGTACGTACGT";
  // the minus strand reads spacer+PAM, so the plus strand holds the reverse complement
  const seq = "GGGG" + revcomp(spacer + "TGG") + "GGGG";
  const g = findGuides(seq, { strands: "reverse" }).find((x) => x.spacer === spacer);
  assert.ok(g, "the guide was not found on the reverse strand");
  assert.equal(g.strand, -1);
  assert.equal(g.pam, "TGG");
  // the protospacer on the forward strand starts after the PAM's three bases
  assert.equal(seq.slice(g.start, g.end), revcomp(spacer));
  assert.equal(g.cutAt, g.start + 3);
});

test("both strands are searched by default, and a region narrows it", () => {
  const seq = dna(400, rng(7));
  const all = findGuides(seq);
  assert.ok(all.length > 5, `expected guides in 400 random bases, got ${all.length}`);
  assert.ok(all.some((g) => g.strand === 1) && all.some((g) => g.strand === -1));
  const some = findGuides(seq, { region: [100, 200] });
  assert.ok(some.length < all.length);
  for (const g of some) assert.ok(g.start >= 100 && g.end <= 200, `${g.start}-${g.end} is outside the region`);
  // every guide really is next to its PAM
  for (const g of all) {
    const onStrand = g.strand === 1 ? seq : revcomp(seq);
    const at = g.strand === 1 ? g.start : seq.length - g.end;
    assert.equal(onStrand.slice(at, at + 20), g.spacer);
    assert.equal(onStrand.slice(at + 20, at + 23), g.pam);
  }
});

test("a circular sequence has guides across the origin, and only one of each", () => {
  const seq = dna(300, rng(11));
  const linear = findGuides(seq);
  const circular = findGuides(seq, { circular: true });
  assert.ok(circular.length >= linear.length);
  const keys = circular.map((g) => `${g.start}/${g.strand}`);
  assert.equal(new Set(keys).size, keys.length, "the same guide was reported twice");
  for (const g of circular) assert.ok(g.start < seq.length);
  // a guide made to cross the origin is found
  const spacer = "ACGTACGTACGTACGTACGT";
  const crossing = (spacer + "AGG").slice(10) + dna(100, rng(3)) + (spacer + "AGG").slice(0, 10);
  const found = findGuides(crossing, { circular: true, strands: "forward" }).find((g) => g.spacer === spacer);
  assert.ok(found, "a guide across the origin was not found");
  assert.equal(found.start, crossing.length - 10);
});

test("the warnings are the ones people look for", () => {
  const poly = findGuides("ACGTTTTTACGTACGTACGT" + "AGG", { strands: "forward" })[0];
  assert.ok(poly.warnings.some((w) => w.includes("four Ts")));
  assert.ok(poly.fit < 1);
  const at = findGuides("ATATATATATATATATATAT" + "AGG", { strands: "forward" })[0];
  assert.ok(at.warnings.some((w) => w.includes("30%")));
  const clean = findGuides("ACGTACGTACGTACGTACGT" + "AGG", { strands: "forward" })[0];
  assert.deepEqual(clean.warnings, []);
  assert.equal(clean.fit, 1);
});

test("Cas12a reads its PAM in front of the protospacer", () => {
  const spacer = "ACGTACGTACGTACGTACGTACG";       // 23 bases
  const seq = "CCCC" + "TTTA" + spacer + "CCCC";
  const g = findGuides(seq, { nuclease: "ascas12a", strands: "forward" }).find((x) => x.spacer === spacer);
  assert.ok(g, "no Cas12a guide found");
  assert.equal(g.pam, "TTTA");
  assert.equal(g.start, 8);
  assert.equal(g.end, 31);
  assert.equal(g.cutAt, 8 + NUCLEASES.ascas12a.cutBefore);
});

test("off-targets are counted by mismatches, and the seed is told apart", () => {
  const spacer = "ACGTACGTACGTACGTACGT";
  const filler = dna(200, rng(23));
  const exact = filler + spacer + "AGG" + filler;
  // one mismatch far from the PAM, two next to it
  const far = "T" + spacer.slice(1);
  const near = spacer.slice(0, 18) + "AA";   // the last two bases, G and T, both change
  const target = { name: "plasmid", seq: exact + far + "TGG" + dna(50, rng(5)) + near + "CGG" };
  const hits = offTargets(spacer, [target]);
  assert.equal(hits[0].mismatches, 0);
  assert.equal(hits[0].seed, 0);
  const one = hits.find((h) => h.spacer === far);
  const two = hits.find((h) => h.spacer === near);
  assert.equal(one.mismatches, 1);
  assert.equal(one.seed, 0, "a mismatch at the far end is not in the seed");
  assert.equal(two.mismatches, 2);
  assert.equal(two.seed, 2, "mismatches next to the PAM are in the seed");
  // four mismatches are beyond the default
  const four = { name: "other", seq: mutate(spacer, 4, rng(2)) + "AGG" };
  assert.equal(offTargets(spacer, [four], { maxMismatch: 3 }).filter((h) => h.mismatches > 3).length, 0);
  assert.equal(mismatches("AAAA", "AATA").length, 1);
});

test("the oligos carry the cloning overhangs and a G to start", () => {
  const o = guideOligos("ACGTACGTACGTACGTACGT");
  assert.ok(o.top.endsWith("GACGTACGTACGTACGTACGT"));
  assert.ok(o.top.startsWith("CACC"));
  assert.ok(o.bottom.startsWith("AAAC"));
  assert.equal(o.bottom, "AAAC" + revcomp("G" + "ACGTACGTACGTACGTACGT") + "C");
  // a guide that already starts with G keeps its length
  const g = guideOligos("GCGTACGTACGTACGTACGT");
  assert.ok(g.top.endsWith("GCGTACGTACGTACGTACGT"));
  assert.equal(g.top.length, 4 + 20);
});
