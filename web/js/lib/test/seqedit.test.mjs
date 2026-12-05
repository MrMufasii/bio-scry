// Editing a record carries its features along. The cases below are the ones that
// go wrong quietly: an edit that keeps the length, and an edit at a feature's edge.
import test from "node:test";
import assert from "node:assert/strict";
import { insertAt, deleteRange, replaceRange, reverseComplement, featureLength } from "../seqedit.js";

const rec = (seq, features = [], circular = false) => ({ name: "test", type: "dna", seq, circular, features });
const f = (name, start, end, strand = 1) => ({ name, type: "CDS", start, end, strand });
const named = (r, n) => r.features.find((x) => x.name === n);

test("replacing a piece with one of the same length leaves the features alone", () => {
  const before = rec("AAAACCCCGGGGTTTT", [f("gene", 4, 12), f("other", 0, 4)]);
  const after = replaceRange(before, 4, 12, "ACGTACGT");
  assert.equal(after.seq, "AAAAACGTACGTTTTT");
  assert.equal(after.seq.length, before.seq.length);
  assert.deepEqual(after.features, before.features);
});

test("a feature that covers exactly the piece replaced is kept, and takes its new length", () => {
  const before = rec("AAAACCCCGGGG", [f("gene", 4, 8)]);
  const longer = replaceRange(before, 4, 8, "TTTTTT");
  assert.equal(longer.seq, "AAAATTTTTTGGGG");
  assert.deepEqual(named(longer, "gene"), f("gene", 4, 10));
  const shorter = replaceRange(before, 4, 8, "TT");
  assert.equal(shorter.seq, "AAAATTGGGG");
  assert.deepEqual(named(shorter, "gene"), f("gene", 4, 6));
});

test("a feature wholly inside the piece replaced goes, and the ones after it move", () => {
  const before = rec("AAAACCCCGGGG", [f("inside", 5, 7), f("after", 8, 12)]);
  const after = replaceRange(before, 4, 8, "TT");
  assert.equal(named(after, "inside"), undefined);
  assert.deepEqual(named(after, "after"), f("after", 6, 10));
});

test("a feature that overlaps an edge keeps the part outside", () => {
  const before = rec("AAAACCCCGGGG", [f("across the start", 2, 6), f("across the end", 6, 10)]);
  const after = replaceRange(before, 4, 8, "TTTTTT");
  assert.deepEqual(named(after, "across the start"), f("across the start", 2, 4));
  assert.deepEqual(named(after, "across the end"), f("across the end", 10, 12));
  assert.equal(after.seq, "AAAATTTTTTGGGG");
});

test("inserting and deleting still move the features", () => {
  const before = rec("AAAACCCCGGGG", [f("gene", 4, 8)]);
  assert.deepEqual(named(insertAt(before, 0, "TT"), "gene"), f("gene", 6, 10));
  assert.deepEqual(named(insertAt(before, 6, "TT"), "gene"), f("gene", 4, 10));  // inside: it grows
  assert.deepEqual(named(deleteRange(before, 0, 2), "gene"), f("gene", 2, 6));
  assert.equal(named(deleteRange(before, 4, 8), "gene"), undefined);
});

test("a feature across the origin of a circle survives a replacement", () => {
  const before = rec("AAAACCCCGGGGTTTT", [f("across the origin", 14, 2)], true);
  assert.equal(featureLength(before.features[0], 16), 4);
  const after = replaceRange(before, 4, 8, "ACGT");
  assert.deepEqual(after.features, before.features);
  assert.equal(after.seq, "AAAAACGTGGGGTTTT");
});

test("the other strand turns the features round", () => {
  const before = rec("AAAACCCCGGGG", [f("gene", 4, 8, 1)]);
  const after = reverseComplement(before);
  assert.equal(after.seq, "CCCCGGGGTTTT");
  assert.deepEqual(named(after, "gene"), f("gene", 4, 8, -1));
});
