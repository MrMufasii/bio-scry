// node --test web/js/lib/test/cloning.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { cut, ligate, gibson, goldenGate, pcr, asFragment, endsMatch } from "../cloning.js";
import { insertAt, deleteRange, reverseComplement, setOrigin, slice, featureLength } from "../seqedit.js";
import { dna } from "./helpers.mjs";
import { revcomp } from "../../browser/seqtools.js";

const rec = (seq, { name = "x", circular = false, features = [] } = {}) => ({ name, type: "dna", seq, circular, features, description: "" });

// --- editing -------------------------------------------------------------------------------
test("insert and delete carry features", () => {
  const r = rec("AAAACCCCGGGG", { features: [
    { name: "f1", type: "misc", start: 0, end: 4, strand: 1 },
    { name: "f2", type: "misc", start: 4, end: 8, strand: 1 },
    { name: "f3", type: "misc", start: 8, end: 12, strand: -1 }] });
  const a = insertAt(r, 6, "TT");
  assert.equal(a.seq, "AAAACCTTCCGGGG");
  assert.deepEqual(a.features.map((f) => [f.start, f.end]), [[0, 4], [4, 10], [10, 14]]);
  const b = deleteRange(a, 4, 10);
  assert.equal(b.seq, r.seq.slice(0, 4) + r.seq.slice(8));
  assert.deepEqual(b.features.map((f) => f.name), ["f1", "f3"], "the feature wholly inside the cut is gone");
  assert.deepEqual(b.features.map((f) => [f.start, f.end]), [[0, 4], [4, 8]]);
});

test("reverse complement, origin and slice", () => {
  const r = rec("AAAACCCCGGGGTTTT", { circular: true, features: [{ name: "f", type: "misc", start: 2, end: 6, strand: 1 }] });
  const rc = reverseComplement(r);
  assert.equal(rc.seq, revcomp(r.seq));
  assert.deepEqual([rc.features[0].start, rc.features[0].end, rc.features[0].strand], [10, 14, -1]);
  const moved = setOrigin(r, 4);
  assert.equal(moved.seq, "CCCCGGGGTTTTAAAA");
  assert.deepEqual([moved.features[0].start, moved.features[0].end], [14, 2], "the feature now spans the origin");
  assert.equal(featureLength(moved.features[0], 16), 4);
  const back = setOrigin(moved, 12);
  assert.equal(back.seq, r.seq);
  assert.deepEqual([back.features[0].start, back.features[0].end], [2, 6]);
  // a piece across the origin of a circle
  const piece = slice(r, 12, 4);
  assert.equal(piece.seq, "TTTTAAAA");
  assert.equal(piece.circular, false);
});

// --- cutting -------------------------------------------------------------------------------
test("EcoRI on a linear and a circular molecule", () => {
  // G^AATTC: a 5' AATT overhang
  const seq = "TTTT" + "GAATTC" + "AAAAAAAA" + "GAATTC" + "CCCC";
  const lin = cut(rec(seq), ["EcoRI"]);
  assert.equal(lin.fragments.length, 3);
  // a fragment's bases include its overhangs, so the three come to 28 + 2 x 4
  assert.deepEqual(lin.fragments.map((f) => f.seq.length), [9, 18, 9]);
  assert.equal(lin.fragments[0].seq, "TTTTGAATT");
  assert.equal(lin.fragments[0].right.overhang, "AATT");
  assert.equal(lin.fragments[0].right.kind, "5'");
  assert.equal(lin.fragments[1].left.overhang, "AATT");
  assert.equal(lin.fragments[0].left.kind, "blunt");
  // every fragment's bases, minus the overhang each join shares, rebuild the molecule
  assert.equal(ligate(lin.fragments, { circular: false }).seq, seq);

  const circ = cut(rec(seq, { circular: true }), ["EcoRI"]);
  assert.equal(circ.fragments.length, 2);
  const back = ligate(circ.fragments, { circular: true });
  assert.equal(back.seq.length, seq.length);
  assert.equal(back.circular, true);
  assert.ok((back.seq + back.seq).includes(seq), "the circle rebuilt is the same molecule, read from another base");
});

test("a 3' overhang and a blunt cut", () => {
  // KpnI GGTAC^C leaves a four-base 3' overhang
  const three = cut(rec("TTTT" + "GGTACC" + "TTTT"), ["KpnI"]).fragments;
  assert.equal(three.length, 2);
  assert.equal(three[0].right.kind, "3'");
  assert.equal(three[0].right.overhang, "GTAC");
  assert.equal(three[1].left.overhang, "GTAC");
  assert.equal(ligate(three, { circular: false }).seq, "TTTTGGTACCTTTT");
  const blunt = cut(rec("TTTT" + "GTTAAC" + "TTTT"), ["HpaI"]).fragments; // GTT^AAC
  assert.equal(blunt.length, 2);
  assert.equal(blunt[0].right.kind, "blunt");
  assert.equal(blunt[0].seq, "TTTTGTT");
  assert.equal(ligate(blunt, { circular: false }).seq, "TTTTGTTAACTTTT");
});

test("a fragment that does not fit says so", () => {
  const a = cut(rec("TTTTGAATTCTTTT"), ["EcoRI"]).fragments[0];      // AATT 5'
  const b = cut(rec("TTTTAAGCTTTTTT"), ["HindIII"]).fragments[1];    // AGCT 5'
  assert.equal(endsMatch(a.right, b.left), false);
  assert.throws(() => ligate([a, b], { circular: false }), /do not fit/);
});

test("an insert goes in either way round", () => {
  const vector = cut(rec("AAAA" + "GAATTC" + "GGGGGGGG" + "GAATTC" + "AAAA", { circular: true, name: "vector" }), ["EcoRI"]).fragments;
  const backbone = vector.find((f) => f.seq.includes("AAAA"));
  const insert = cut(rec("CC" + "GAATTC" + "TTTTCCCCTTTT" + "GAATTC" + "CC", { name: "insert" }), ["EcoRI"]).fragments[1];
  const forward = ligate([backbone, insert], { circular: true });
  const flipped = ligate([backbone, { ...reverseComplement(insert), left: insert.right, right: insert.left }], { circular: true });
  assert.equal(forward.seq.length, flipped.seq.length);
  assert.ok(forward.seq.includes("TTTTCCCCTTTT"));
  assert.ok(flipped.seq.includes(revcomp("TTTTCCCCTTTT")));
});

// --- Gibson --------------------------------------------------------------------------------
test("Gibson joins three fragments into a circle", () => {
  const core = [dna(300, 7), dna(300, 11), dna(300, 13)];
  const overlap = 25;
  const parts = core.map((s, i) => {
    const next = core[(i + 1) % core.length];
    return asFragment(rec(s + next.slice(0, overlap), { name: "part " + (i + 1) }));
  });
  const { product, joins } = gibson(parts, { minOverlap: 20 });
  assert.equal(product.circular, true);
  assert.equal(product.seq.length, 900);
  assert.equal(joins.length, 3);
  assert.deepEqual([...new Set(joins.map((j) => j.overlap))], [overlap]);
  assert.ok((product.seq + product.seq).includes(core.join("")));
  // a fragment given the other way round is flipped to fit
  const mixed = [parts[0], { ...reverseComplement(parts[1]), left: parts[1].right, right: parts[1].left }, parts[2]];
  assert.equal(gibson(mixed, { minOverlap: 20 }).product.seq.length, 900);
  // and with no overlap it says what to check
  assert.throws(() => gibson([parts[0], asFragment(rec(dna(200, 99), { name: "stranger" }))], { minOverlap: 20 }), /overlaps the end of/);
});

// --- Golden Gate ---------------------------------------------------------------------------
test("Golden Gate with BsaI puts three parts in order", () => {
  // Each part: a BsaI site with its one spacer base, a four-base overhang, the
  // payload, then the next part's overhang and an inward-facing BsaI site.
  const OH = ["AATG", "TTCT", "GCAA"];
  const bsaI = "GGTCTCA";
  const part = (i, payload) => rec(
    "TT" + bsaI + OH[i] + payload + OH[(i + 1) % 3] + revcomp(bsaI) + "TT",
    { name: "part " + (i + 1) });
  // (seeds chosen so no payload carries a BsaI site of its own)
  const payloads = [dna(120, 1), dna(140, 1), dna(160, 1)];
  const parts = payloads.map((p, i) => part(i, p));
  const { product, pieces } = goldenGate(parts, { enzyme: "BsaI" });
  assert.equal(pieces.length, 3);
  assert.equal(product.circular, true);
  // the product is the three payloads with one copy of each overhang between them
  const expect = OH[0] + payloads[0] + OH[1] + payloads[1] + OH[2] + payloads[2];
  assert.equal(product.seq.length, expect.length);
  assert.ok((product.seq + product.seq).includes(expect));
  // no BsaI site is left in the product
  assert.equal(cut(product, ["BsaI"]).fragments.length, 0);
  // a part with only one site is refused, with a message naming it
  const oneSite = rec("TT" + bsaI + "AATG" + dna(50, 2) + "TT", { name: "half a part" });
  assert.throws(() => goldenGate([oneSite, parts[1]], { enzyme: "BsaI" }), /has 1 BsaI site/);
  // a part with a site of its own inside the payload is named, not quietly mis-cut
  const extra = rec("TT" + bsaI + OH[0] + dna(60, 3) + "GGTCTCA" + dna(60, 4) + OH[1] + revcomp(bsaI) + "TT", { name: "undomesticated" });
  assert.throws(() => goldenGate([extra, parts[1]], { enzyme: "BsaI" }), /undomesticated has 3 BsaI sites/);
  assert.throws(() => goldenGate(parts, { enzyme: "EcoRI" }), /cuts inside its site/);
});

// --- PCR -----------------------------------------------------------------------------------
test("PCR with tails, on a linear and a circular template", () => {
  const template = rec(dna(1000, 21), { name: "t" });
  const f = "ACGTACGTTT" + template.seq.slice(100, 125);
  const r = "TTGCATGCAT" + revcomp(template.seq.slice(400, 425));
  const p = pcr(template, f, r);
  assert.equal(p.seq, f + template.seq.slice(125, 400) + revcomp(r));
  assert.equal(p.seq.length, 35 + 275 + 35);
  assert.equal(p.seq.slice(0, f.length), f);
  assert.equal(p.seq.slice(-r.length), revcomp(r));
  // around the origin of a plasmid
  const plasmid = rec(dna(600, 31), { name: "p", circular: true });
  const pf = plasmid.seq.slice(560, 585);
  const pr = revcomp(plasmid.seq.slice(30, 55));
  const around = pcr(plasmid, pf, pr);
  assert.equal(around.seq, plasmid.seq.slice(560) + plasmid.seq.slice(0, 55));
  assert.throws(() => pcr(template, template.seq.slice(400, 425), revcomp(template.seq.slice(100, 125))), /face away/);
  assert.throws(() => pcr(template, "ACGT", "ACGTACGTACGTACGTACGT"), /at least/);
  assert.throws(() => pcr(template, "TTTTTTTTTTTTTTTTTTTT", r), /would not bind/);
});

test("features ride along into a cloning product", () => {
  const insert = rec("CC" + "GAATTC" + "TTTT" + "ATGAAAGGGTAA" + "TTTT" + "GAATTC" + "CC", { name: "insert",
    features: [{ name: "gfp", type: "CDS", start: 12, end: 24, strand: 1, color: null, q: { gene: "gfp" } }] });
  const vector = cut(rec("AAAAAAAA" + "GAATTC" + "GGGGGGGGGGGG" + "GAATTC" + "AAAAAAAA", { circular: true, name: "vector",
    features: [{ name: "ori", type: "rep_origin", start: 0, end: 8, strand: 0, color: null, q: {} }] }), ["EcoRI"]).fragments;
  const backbone = vector.find((f) => f.seq.includes("AAAAAAAA"));
  const piece = cut(insert, ["EcoRI"]).fragments[1];
  const product = ligate([backbone, piece], { circular: true });
  const names = product.features.map((f) => f.name);
  assert.ok(names.includes("gfp"), "the gene is in the product");
  assert.ok(names.includes("ori"), "so is the vector's origin");
  const gfp = product.features.find((f) => f.name === "gfp");
  assert.equal(product.seq.slice(gfp.start, gfp.end), "ATGAAAGGGTAA", "and it still sits on its own bases");
});
