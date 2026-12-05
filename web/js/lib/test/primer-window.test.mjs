// The window the sequence editor hands Primer3, and putting its answers back on a
// record. Primer3's own chemistry is not under test here (browser/test covers the
// input and output format); what is under test is the turning of a circle.
import test from "node:test";
import assert from "node:assert/strict";
import { templateFor, placePairs } from "../primer-window.js";
import { rng, dna } from "./helpers.mjs";

const rec = (seq, circular = false) => ({ name: "test", type: "dna", seq, circular, features: [] });
const opts = { productMin: 100, productMax: 300, sizeMin: 18, sizeMax: 25, mode: "flank" };

test("a linear template is the region with room for primers either side", () => {
  const seq = dna(2000, rng(1));
  const t = templateFor(rec(seq), { start: 900, length: 100 }, opts);
  assert.equal(t.shift, 0);
  // room is the largest product less the region
  assert.equal(t.tplStart, 900 - 200);
  assert.equal(t.text, seq.slice(700, 1200));
  assert.deepEqual(t.target, [200, 100]);
  assert.equal(t.text.slice(t.target[0], t.target[0] + t.target[1]), seq.slice(900, 1000));
});

test("the template is clamped at the ends of a linear sequence", () => {
  const seq = dna(400, rng(2));
  const t = templateFor(rec(seq), { start: 10, length: 50 }, opts);
  assert.equal(t.tplStart, 0);
  assert.equal(t.text.slice(t.target[0], t.target[0] + t.target[1]), seq.slice(10, 60));
});

test("a circle is turned so the region is whole and has room before it", () => {
  const seq = dna(3000, rng(3));
  // a region that runs across the origin: the last 40 bases and the first 60
  const t = templateFor(rec(seq, true), { start: 2960, length: 100 }, opts);
  assert.equal(t.shift, (2960 - 300 + 3000) % 3000);
  const want = (seq + seq).slice(2960, 3060);
  assert.equal(t.text.slice(t.target[0], t.target[0] + t.target[1]), want);
  // and the template around it is the real sequence, read round the circle
  assert.ok((seq + seq + seq).includes(t.text));
});

test("a region that is still whole on a circle is not cut short", () => {
  const seq = dna(5000, rng(4));
  const t = templateFor(rec(seq, true), { start: 100, length: 200 }, opts);
  assert.equal(t.text.slice(t.target[0], t.target[0] + t.target[1]), seq.slice(100, 300));
  assert.equal(t.text.length, Math.min(5000, 200 + 2 * (300 - 200)));
});

test("a region longer than the largest product is refused in plain words", () => {
  const seq = dna(3000, rng(5));
  assert.throws(() => templateFor(rec(seq), { start: 100, length: 900 }, opts), /too long to fit in a product/);
  assert.throws(() => templateFor(rec(seq), { start: 100, length: 50 }, { ...opts, mode: "inside" }),
    /shorter than the smallest product/);
});

test("positions come back onto the record, round the origin if need be", () => {
  const len = 3000;
  const shift = 2660;
  const pairs = [{ rank: 1, productSize: 240, start: 0, end: 240,
    left: { seq: "ACGT", pos: 0, len: 20, start: 300, end: 320 },
    right: { seq: "TGCA", pos: 0, len: 20, start: 520, end: 540 }, internal: null }];
  const [p] = placePairs(pairs, { shift, len });
  assert.equal(p.left.start, (300 + shift) % len);   // 2960: before the origin
  assert.equal(p.left.end, p.left.start + 20);
  assert.equal(p.right.start, (520 + shift) % len);  // 180: after it
  assert.equal(p.right.end, p.right.start + 20);
  assert.equal(p.start, p.left.start);
});

test("a linear record's positions are left alone", () => {
  const pairs = [{ rank: 1, productSize: 100, start: 0, end: 100,
    left: { seq: "A", pos: 0, len: 20, start: 40, end: 60 },
    right: { seq: "T", pos: 0, len: 22, start: 118, end: 140 }, internal: null }];
  const [p] = placePairs(pairs, { shift: 0, len: 1000 });
  assert.equal(p.left.start, 40);
  assert.equal(p.right.start, 118);
  assert.equal(p.right.end, 140);
});
