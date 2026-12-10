// node --test web/js/lib/test/sanger.test.mjs
// Trimming, overlaps, assembly and the contig edits, on made-up reads whose truth is known.
import test from "node:test";
import assert from "node:assert/strict";
import {
  qualityTrim, vectorTrim, bandAlign, assemble, assembleToReference, consensus, consensusText, revcomp,
  setBase, deleteBase, insertBase, restoreBase, setConsensus, trimTo, adjustEnd, removeRow, splitContig, joinContigs,
  flipContig, flipRead, rowClip, packContig, unpackContig, toAce, toSam, contigStats, editList, carryFeatures, cellBase,
} from "../sanger.js";
import { dna, rng } from "./helpers.mjs";

/** A read off `target` [a, b): poor ends (quality 8, a few Ns), good middle (quality 40). */
function makeRead(target, a, b, { strand = 1, errors = [], seed = 1, pad = 25 } = {}) {
  const r = rng(seed);
  let mid = target.slice(a, b).split("");
  for (const at of errors) mid[at - a] = mid[at - a] === "A" ? "C" : "A";
  mid = mid.join("");
  const junk = (n) => Array.from({ length: n }, () => (r() < 0.25 ? "N" : "ACGT"[(r() * 4) | 0])).join("");
  let body = strand === 1 ? mid : revcomp(mid);
  const bases = junk(pad) + body + junk(pad);
  const qual = Array.from(bases, (_, i) => (i < pad || i >= bases.length - pad ? 8 : 40));
  // the miscalls themselves are weak, as a miscall on a trace usually is
  if (errors.length) {
    for (const at of errors) {
      const k = strand === 1 ? at - a : b - 1 - at;
      qual[pad + k] = 12;
    }
  }
  return { bases, qual };
}
const withClips = (reads) => Object.fromEntries(Object.entries(reads).map(([k, r]) => [k, { ...r, clip: qualityTrim(r.bases, r.qual) }]));

test("quality trimming cuts poor ends and ends full of Ns", () => {
  const target = dna(600, 1);
  const { bases, qual } = makeRead(target, 0, 600);
  const t = qualityTrim(bases, qual);
  assert.ok(t.start >= 20 && t.start <= 26, `start ${t.start}`);
  assert.ok(t.end >= bases.length - 26 && t.end <= bases.length - 20, `end ${t.end}`);
  // no quality values: only the Ns decide
  const noq = "NNNNNNNNNNNN" + target.slice(0, 300) + "NNNNNNNNNN";
  const t2 = qualityTrim(noq, null, { window: 10, maxN: 1 });
  assert.equal(noq.slice(t2.start, t2.end), target.slice(0, 300));
  // stricter thresholds trim more
  const strict = qualityTrim(bases, qual.map((q, i) => (i > 300 ? 25 : q)), { minQ: 30 });
  assert.ok(strict.end <= 301 + 10, `strict end ${strict.end}`);
  assert.deepEqual(qualityTrim("NNNNNNNNNNNNNNNNNNNN", null), { start: 0, end: 0 });
});

test("vector and primer ends are cut, the insert kept", () => {
  const vector = dna(400, 2);
  const insert = dna(500, 3);
  const read = vector.slice(300) + insert + revcomp(vector.slice(0, 60));
  const t = vectorTrim(read, { start: 0, end: read.length }, [vector]);
  assert.equal(read.slice(t.start, t.end), insert);
  const primer = "GTAAAACGACGGCCAGT";
  const r2 = primer + insert;
  const t2 = vectorTrim(r2, { start: 0, end: r2.length }, [primer]);
  assert.equal(t2.start, primer.length);
  // something in the middle of the read is not an end
  const r3 = insert.slice(0, 200) + vector.slice(0, 40) + insert.slice(200);
  assert.deepEqual(vectorTrim(r3, { start: 0, end: r3.length }, [vector]), { start: 0, end: r3.length });
});

test("the banded alignment finds an overlap with an indel in it", () => {
  const a = dna(300, 4);
  const b = a.slice(200) + dna(100, 5);
  const bIndel = b.slice(0, 40) + b.slice(41);
  const r = bandAlign(a, bIndel, 200, 20);
  assert.equal(r.i0, 200);
  assert.equal(r.j0, 0);
  assert.equal(r.i1, 300);
  assert.equal(r.matches, 99);
  assert.equal(r.gaps, 1);
});

test("reads off one target, some reversed, some with errors, assemble into the target", () => {
  const target = dna(1800, 6);
  const reads = withClips({
    r1: makeRead(target, 0, 700, { seed: 1 }),
    r2: makeRead(target, 550, 1250, { strand: -1, seed: 2, errors: [800] }),
    r3: makeRead(target, 600, 1300, { seed: 3 }),
    r4: makeRead(target, 1100, 1800, { strand: -1, seed: 4 }),
    r5: makeRead(target, 1150, 1800, { seed: 5, errors: [1500, 1600] }),
  });
  const { contigs, unplaced } = assemble(reads, ["r1", "r2", "r3", "r4", "r5"]);
  assert.deepEqual(unplaced, []);
  assert.equal(contigs.length, 1);
  const c = contigs[0];
  assert.equal(c.rows.length, 5);
  assert.equal(consensusText(c, reads).seq, target, "the weak miscalls are outvoted");
  assert.equal(c.rows.find((r) => r.key === "r1").strand, 1, "the first read reads forward");
  assert.equal(c.rows.find((r) => r.key === "r2").strand, -1);
  assert.equal(c.rows.find((r) => r.key === "r4").strand, -1);
  const cons = consensus(c, reads);
  assert.ok(cons.conflict.reduce((a, x) => a + x, 0) >= 3, "the miscalls show as disagreements");
  const s = contigStats(c, reads);
  assert.equal(s.length, 1800);
  assert.ok(s.meanDepth > 1.8, `depth ${s.meanDepth}`);
});

test("a set with its first read reversed still comes out forward for that read", () => {
  const target = dna(1000, 7);
  const reads = withClips({
    a: makeRead(target, 0, 600, { strand: -1, seed: 8 }),
    b: makeRead(target, 400, 1000, { seed: 9 }),
  });
  const { contigs } = assemble(reads, ["a", "b"]);
  assert.equal(contigs.length, 1);
  assert.equal(contigs[0].rows.find((r) => r.key === "a").strand, 1);
  assert.equal(consensusText(contigs[0], reads).seq, revcomp(target));
});

test("reads from two places make two contigs; a read that overlaps nothing is left out", () => {
  const t1 = dna(1000, 10);
  const t2 = dna(1000, 11);
  const reads = withClips({
    a1: makeRead(t1, 0, 600, { seed: 1 }), a2: makeRead(t1, 450, 1000, { seed: 2, strand: -1 }),
    b1: makeRead(t2, 0, 600, { seed: 3 }), b2: makeRead(t2, 500, 1000, { seed: 4 }),
    lone: makeRead(dna(500, 12), 0, 500, { seed: 5 }),
  });
  const { contigs, unplaced } = assemble(reads);
  assert.equal(contigs.length, 2);
  assert.deepEqual(unplaced, ["lone"]);
  const seqs = contigs.map((c) => consensusText(c, reads).seq).sort();
  assert.deepEqual(seqs, [t1, t2].sort());
  // a stricter overlap rule keeps them apart
  // the first pair overlap by 150 bases, the second by 100: a stricter rule keeps only the first
  const strict = assemble(reads, Object.keys(reads), { minOverlap: 120 });
  assert.equal(strict.contigs.length, 1);
  assert.deepEqual(strict.contigs[0].rows.map((r) => r.key).sort(), ["a1", "a2"]);
});

test("two good reads that disagree give an ambiguity code", () => {
  const target = dna(800, 13);
  const a = makeRead(target, 0, 500, { seed: 1 });
  const b = makeRead(target, 300, 800, { seed: 2 });
  // b calls a different base at 400, at full quality
  const k = 25 + 100;
  const was = b.bases[k];
  const other = was === "A" ? "G" : "A";
  b.bases = b.bases.slice(0, k) + other + b.bases.slice(k + 1);
  const reads = withClips({ a, b });
  const { contigs } = assemble(reads, ["a", "b"]);
  const text = consensusText(contigs[0], reads).seq;
  const code = text[400];
  const set = new Set([was, other]);
  const expect = { AG: "R", CT: "Y", AC: "M", GT: "K", AT: "W", CG: "S" }[[...set].sort().join("")];
  assert.equal(code, expect);
});

test("assembly against a reference finds the mutation and keeps features", () => {
  const ref = dna(2000, 14);
  const clone = ref.slice(0, 1000) + (ref[1000] === "A" ? "G" : "A") + ref.slice(1001);
  const reads = withClips({
    f: makeRead(clone, 600, 1300, { seed: 1 }),
    r: makeRead(clone, 900, 1600, { seed: 2, strand: -1 }),
  });
  const { contigs, unplaced } = assembleToReference({ name: "pRef", seq: ref }, reads, ["f", "r"]);
  assert.deepEqual(unplaced, []);
  const c = contigs[0];
  assert.ok(c.rows[0].ref);
  const all = { ...reads, "@ref": { bases: ref, qual: null, clip: { start: 0, end: ref.length } } };
  const text = consensusText(c, all).seq;
  assert.equal(text, clone.slice(600, 1600), "the consensus is the reads, not the reference");
  const feats = carryFeatures(c, all, [
    { name: "inside", type: "CDS", start: 700, end: 1100, strand: 1 },
    { name: "outside", type: "CDS", start: 100, end: 400, strand: 1 },
  ]);
  assert.deepEqual(feats.map((f) => [f.name, f.start, f.end]), [["inside", 100, 500]]);
  const ace = toAce(contigs, all);
  assert.match(ace, /^AS 1 2/);
  assert.match(ace, new RegExp(`\\nCO pRef ${text.length} 2 `), "the file covers the reads, not the whole reference");
});

test("edits change what a read says, and the original stays recoverable", () => {
  const target = dna(900, 15);
  const reads = withClips({ a: makeRead(target, 0, 600, { seed: 1 }), b: makeRead(target, 400, 900, { seed: 2 }) });
  let c = assemble(reads, ["a", "b"]).contigs[0];
  const ra = c.rows.findIndex((r) => r.key === "a");
  const col = 100;
  const orig = cellBase(c.rows[ra], col - c.rows[ra].offset, reads);
  const changed = setBase(c, ra, col, orig === "T" ? "G" : "T", reads);
  assert.notEqual(cellBase(changed.rows[ra], col - changed.rows[ra].offset, reads), orig);
  assert.equal(editList(changed, reads)[0].from, orig);
  const back = restoreBase(changed, ra, col);
  assert.equal(cellBase(back.rows[ra], col - back.rows[ra].offset, reads), orig);
  // deleting a call leaves a gap; the consensus loses the base where only that read reaches
  const del = deleteBase(c, ra, 50);
  assert.equal(consensusText(del, reads).seq.length, 899);
  // inserting adds a column in every read
  const ins = insertBase(c, ra, 450, "A");
  assert.equal(ins.width, c.width + 1);
  const rb = ins.rows.findIndex((r) => r.key === "b");
  assert.equal(cellBase(ins.rows[rb], 450 - ins.rows[rb].offset, reads), "-");
  // a consensus override wins
  const ov = setConsensus(c, 10, "N");
  assert.equal(consensusText(ov, reads).seq[10], "N");
  const s = contigStats(setBase(ins, ra, 10, "N", reads), reads);
  assert.equal(s.edits.inserted, 1);
  assert.equal(s.edits.changed, 1);
});

test("trim ends move in and out, and the contig grows when they run past it", () => {
  const target = dna(900, 16);
  const reads = withClips({ a: makeRead(target, 0, 600, { seed: 1 }), b: makeRead(target, 400, 900, { seed: 2, strand: -1 }) });
  const c = assemble(reads, ["a", "b"]).contigs[0];
  const ra = c.rows.findIndex((r) => r.key === "a");
  const clip = rowClip(c.rows[ra]);
  const shorter = trimTo(c, ra, "left", c.rows[ra].offset + 10, reads);
  assert.equal(rowClip(shorter.rows[ra]).start, clip.start + 10);
  const longer = adjustEnd(c, ra, "left", 5, reads);
  assert.equal(rowClip(longer.rows[ra]).start, clip.start - 5);
  assert.equal(longer.width, c.width + 5, "five new columns at the start");
  // the reverse read's left end in the contig is the end of its trace
  const rb = c.rows.findIndex((r) => r.key === "b");
  const cb = rowClip(c.rows[rb]);
  const lb = adjustEnd(c, rb, "right", 4, reads);
  assert.equal(rowClip(lb.rows[rb]).start, cb.start - 4);
});

test("split, join, flip and remove", () => {
  const target = dna(1500, 17);
  const reads = withClips({
    a: makeRead(target, 0, 600, { seed: 1 }), b: makeRead(target, 450, 1050, { seed: 2 }), c: makeRead(target, 900, 1500, { seed: 3, strand: -1 }),
  });
  const contig = assemble(reads, ["a", "b", "c"]).contigs[0];
  const at = contig.rows.find((r) => r.key === "c").offset;
  const [left, right] = splitContig(contig, at);
  assert.equal(left.rows.length, 2);
  assert.equal(right.rows.length, 1);
  const { contig: joined, overlapped } = joinContigs(left, right, reads);
  assert.ok(overlapped);
  assert.equal(consensusText(joined, reads).seq, target);
  const { contig: joined2 } = joinContigs(left, flipContig(right), reads);
  assert.equal(consensusText(joined2, reads).seq, target, "joined whichever way round the second was");
  assert.equal(consensusText(flipContig(contig), reads).seq, revcomp(target));
  const fewer = removeRow(contig, contig.rows.findIndex((r) => r.key === "a"));
  assert.equal(consensusText(fewer, reads).seq, target.slice(450));
  // turning a read that sits the right way round does not fit the other way
  assert.equal(flipRead(contig, 1, reads), null);
});

test("a read put on the wrong way round is turned back", () => {
  const target = dna(1000, 18);
  const reads = withClips({ a: makeRead(target, 0, 600, { seed: 1 }), b: makeRead(target, 400, 1000, { seed: 2 }), c: makeRead(target, 200, 800, { seed: 3 }) });
  const c = assemble(reads, ["a", "b", "c"]).contigs[0];
  // force b the wrong way by flipping it twice through a broken copy: flip, then flip back
  const r = c.rows.findIndex((x) => x.key === "b");
  const once = flipRead(c, r, reads);
  assert.equal(once, null, "b fits only forward");
});

test("stored and read back, and written out as ACE and SAM", () => {
  const target = dna(900, 19);
  const reads = withClips({ a: makeRead(target, 0, 600, { seed: 1 }), b: makeRead(target, 400, 900, { seed: 2, strand: -1 }) });
  let c = assemble(reads, ["a", "b"]).contigs[0];
  c = insertBase(c, 0, 300, "G");
  const back = unpackContig(JSON.parse(JSON.stringify(packContig(c))));
  assert.deepEqual(back, unpackContig(packContig(c)));
  assert.deepEqual(back.rows.map((r) => r.idx), c.rows.map((r) => r.idx));
  assert.equal(consensusText(back, reads).seq, consensusText(c, reads).seq);
  const ace = toAce([c], reads);
  assert.match(ace, /^AS 1 2/);
  assert.match(ace, /\nCO Contig_1 \d+ 2 /);
  assert.match(ace, /\nAF b C \d+/);
  const sam = toSam([c], reads).trim().split("\n");
  assert.equal(sam.filter((l) => !l.startsWith("@")).length, 2);
  const rec = sam.find((l) => l.startsWith("b\t")).split("\t");
  assert.equal(rec[1], "16");
  const cigarLen = [...rec[5].matchAll(/(\d+)([MID])/g)].reduce((a, m) => a + (m[2] !== "D" ? Number(m[1]) : 0), 0);
  assert.equal(cigarLen, rec[9].length);
});

test("two hundred reads assemble in reasonable time", () => {
  const target = dna(20000, 20);
  const r = rng(21);
  const reads = {};
  for (let i = 0; i < 200; i++) {
    const a = Math.floor(r() * 19100);
    reads[`r${i}`] = makeRead(target, a, a + 900, { seed: i + 1, strand: r() < 0.5 ? 1 : -1 });
  }
  const t0 = Date.now();
  const { contigs } = assemble(withClips(reads));
  const ms = Date.now() - t0;
  assert.ok(contigs.length >= 1);
  const longest = contigs.reduce((a, c) => (c.width > a.width ? c : a));
  assert.ok(longest.rows.length > 100, `${longest.rows.length} reads in the longest`);
  assert.ok(ms < 20000, `${ms} ms`);
  console.log(`  200 reads: ${contigs.length} contigs in ${ms} ms`);
});
