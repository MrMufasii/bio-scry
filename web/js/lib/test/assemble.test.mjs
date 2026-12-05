// Assembly is judged by the sequence that comes out, the reads that went in, and
// whether the places where they disagree are the places they really disagree.
import test from "node:test";
import assert from "node:assert/strict";
import { assemble, callColumns } from "../assemble.js";
import { revcomp } from "../../browser/seqtools.js";
import { dna } from "./helpers.mjs";

const reads = (target, cuts) => cuts.map(([a, b], i) => ({ name: `read${i + 1}`, seq: target.slice(a, b) }));

test("overlapping reads come back as the sequence they came from", () => {
  const target = dna(1200, 71);
  const r = assemble(reads(target, [[0, 500], [400, 900], [800, 1200]]));
  assert.equal(r.unplaced.length, 0);
  assert.equal(r.placed.length, 3);
  assert.equal(r.seq, target);
  assert.deepEqual(r.disagreements, []);
});

test("a read that is the other way round is turned round", () => {
  const target = dna(900, 72);
  const list = [{ name: "fwd", seq: target.slice(0, 500) }, { name: "rev", seq: revcomp(target.slice(400, 900)) }];
  const r = assemble(list);
  assert.equal(r.seq, target);
  assert.equal(r.rows.find((x) => x.name === "rev").strand, -1);
  assert.equal(r.unplaced.length, 0);
});

test("a read that overlaps nothing is left out and named", () => {
  const target = dna(800, 73);
  const list = [...reads(target, [[0, 400], [300, 800]]), { name: "stranger", seq: dna(400, 999) }];
  const r = assemble(list);
  assert.equal(r.seq, target);
  assert.deepEqual(r.unplaced, ["stranger"]);
  assert.equal(r.placed.length, 2);
});

test("reads that barely touch are not joined", () => {
  // Ten shared bases are not evidence of anything: in six hundred bases of sequence,
  // chance offers a better-looking match than that.
  const target = dna(600, 74);
  const r = assemble([{ name: "a", seq: target.slice(0, 310) }, { name: "b", seq: target.slice(300, 600) }]);
  assert.deepEqual(r.unplaced, ["b"]);
  assert.equal(r.seq, target.slice(0, 310));
  // forty shared bases are
  const real = assemble([{ name: "a", seq: target.slice(0, 340) }, { name: "b", seq: target.slice(300, 600) }]);
  assert.deepEqual(real.unplaced, []);
  assert.equal(real.seq, target);
});

test("a disagreement between two reads is reported where it is", () => {
  const target = dna(900, 75);
  const bad = target.slice(400, 900).split("");
  bad[100] = bad[100] === "A" ? "C" : "A";          // a difference at target position 500
  const r = assemble([{ name: "a", seq: target.slice(0, 600) }, { name: "b", seq: bad.join("") }]);
  assert.equal(r.disagreements.length, 1);
  assert.equal(r.disagreements[0].at, 500);
  assert.equal(r.disagreements[0].depth, 2);
  assert.deepEqual(r.disagreements[0].calls.sort(), [target[500], bad[100]].sort());
});

test("quality settles a disagreement, and a poor base does not raise one", () => {
  const target = dna(400, 76);
  const wrong = target.split("");
  wrong[200] = wrong[200] === "G" ? "T" : "G";
  const good = { name: "good", seq: target, qual: new Array(400).fill(50) };
  const poor = { name: "poor", seq: wrong.join(""), qual: new Array(400).fill(5) };
  const r = assemble([good, poor]);
  assert.equal(r.seq, target, "the trustworthy read wins the call");
  assert.deepEqual(r.disagreements, [], "a base nobody trusts is not a disagreement");
});

test("an insertion in one read opens a column in the others", () => {
  const target = dna(700, 77);
  const withExtra = target.slice(300, 700).split("");
  withExtra.splice(50, 0, "A", "A", "A");           // three bases only this read has
  const r = assemble([{ name: "a", seq: target.slice(0, 500) }, { name: "b", seq: withExtra.join("") }]);
  assert.equal(r.rows.length, 2);
  assert.equal(r.rows[0].seq.length, r.rows[1].seq.length, "the rows stay the same width");
  assert.ok(r.width >= target.length, `width ${r.width}`);
  assert.ok(r.rows[0].seq.includes("-"), "the read without the insertion has gaps where it is");
});

test("one read on its own is a contig of one read", () => {
  const seq = dna(300, 78);
  const r = assemble([{ name: "only", seq }]);
  assert.equal(r.seq, seq);
  assert.deepEqual(r.unplaced, []);
  assert.equal(r.rows.length, 1);
});

test("nothing in, nothing out", () => {
  const r = assemble([]);
  assert.equal(r.seq, "");
  assert.deepEqual(r.placed, []);
  const tiny = assemble([{ name: "x", seq: "ACGT" }]);
  assert.deepEqual(tiny.unplaced, ["x"]);
});

test("a column is called by weight, and a tie is ambiguous", () => {
  const rows = [
    { name: "a", seq: "ACGT", qual: [40, 40, 40, 40] },
    { name: "b", seq: "ACGT", qual: [40, 40, 40, 40] },
    { name: "c", seq: "AGGT", qual: [40, 40, 40, 40] },
  ];
  const cols = callColumns(rows);
  assert.equal(cols.map((c) => c.base).join(""), "ACGT");
  assert.equal(cols[1].disagrees, true);
  assert.equal(cols[1].depth, 3);
  assert.ok(Math.abs(cols[1].support - 2 / 3) < 1e-9);
  const tied = callColumns([{ name: "a", seq: "A", qual: [40] }, { name: "b", seq: "C", qual: [40] }]);
  assert.equal(tied[0].base, "n");
});

test("five noisy reads off a plasmid still give the sequence back", () => {
  const target = dna(2000, 81);
  const noise = (seq, seed) => {
    const r = (() => { let x = seed >>> 0; return () => { x = (x + 0x6d2b79f5) >>> 0; let t = x;
      t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; })();
    return [...seq].map((c) => (r() < 0.004 ? "ACGT"[(r() * 4) | 0] : c)).join("");
  };
  const list = [[0, 600], [450, 1050], [900, 1500], [1350, 2000]].map(([a, b], i) =>
    ({ name: `read${i + 1}`, seq: i % 2 ? revcomp(noise(target.slice(a, b), 90 + i)) : noise(target.slice(a, b), 90 + i) }));
  const r = assemble(list);
  assert.deepEqual(r.unplaced, []);
  assert.equal(r.placed.length, 4);
  assert.ok(Math.abs(r.seq.length - target.length) <= 4, `${r.seq.length} against ${target.length}`);
  // the called sequence agrees with the target nearly everywhere
  let same = 0;
  for (let i = 0; i < Math.min(r.seq.length, target.length); i++) if (r.seq[i] === target[i]) same++;
  assert.ok(same / target.length > 0.99, `${((100 * same) / target.length).toFixed(2)}% agree`);
  // and the reads disagree in a handful of places, as noisy reads do
  assert.ok(r.disagreements.length > 0 && r.disagreements.length < 60, `${r.disagreements.length} disagreements`);
});
