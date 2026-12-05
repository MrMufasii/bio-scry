// node --test web/js/lib/test/align.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { align, alignmentStats, columns, consensusOf, identityMatrix, locate, DNA_SCORES,
  coverage, raggedEnds, gappyColumns, trimColumns, emptyRows } from "../align.js";
import { dna, mutate } from "./helpers.mjs";
import { revcomp } from "../../browser/seqtools.js";


// A plain Needleman-Wunsch with one cost per gap base, to check the affine code
// against something simple: with gapOpen === gapExtend the two agree.
function plainNw(a, b, { match, mismatch, gap }) {
  const n = a.length, m = b.length;
  const d = Array.from({ length: n + 1 }, () => new Float64Array(m + 1));
  for (let i = 1; i <= n; i++) d[i][0] = i * gap;
  for (let j = 1; j <= m; j++) d[0][j] = j * gap;
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      d[i][j] = Math.max(d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? match : mismatch), d[i - 1][j] + gap, d[i][j - 1] + gap);
    }
  }
  return d[n][m];
}
function plainSw(a, b, { match, mismatch, gap }) {
  const n = a.length, m = b.length;
  const d = Array.from({ length: n + 1 }, () => new Float64Array(m + 1));
  let best = 0;
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      d[i][j] = Math.max(0, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? match : mismatch), d[i - 1][j] + gap, d[i][j - 1] + gap);
      if (d[i][j] > best) best = d[i][j];
    }
  }
  return best;
}


test("global scores match a plain Needleman-Wunsch when the gap cost is linear", () => {
  const linear = { match: 2, mismatch: -1, gapOpen: -2, gapExtend: -2 };
  for (let seed = 1; seed <= 12; seed++) {
    const a = dna(40 + seed, seed);
    const b = mutate(a, 8, seed * 7);
    const got = align(a, b, { mode: "global", ...linear });
    const want = plainNw(a, b, { match: 2, mismatch: -1, gap: -2 });
    assert.equal(got.score, want, `seed ${seed}`);
    // the rows, with the gaps taken out, are the inputs again
    assert.equal(got.a.replace(/-/g, ""), a);
    assert.equal(got.b.replace(/-/g, ""), b);
    assert.equal(got.a.length, got.b.length);
  }
});

test("local scores match a plain Smith-Waterman when the gap cost is linear", () => {
  const linear = { match: 2, mismatch: -1, gapOpen: -2, gapExtend: -2 };
  for (let seed = 1; seed <= 12; seed++) {
    const core = dna(60, seed);
    const a = dna(25, seed + 100) + core + dna(25, seed + 200);
    const b = dna(20, seed + 300) + mutate(core, 4, seed) + dna(20, seed + 400);
    const got = align(a, b, { mode: "local", ...linear });
    assert.equal(got.score, plainSw(a, b, { match: 2, mismatch: -1, gap: -2 }), `seed ${seed}`);
    assert.ok(got.identity > 0.8, "the piece found is the one they share");
    assert.equal(a.slice(got.aStart, got.aEnd), got.a.replace(/-/g, ""));
    assert.equal(b.slice(got.bStart, got.bEnd), got.b.replace(/-/g, ""));
  }
});

test("affine gaps: one long gap beats several short ones", () => {
  const a = "ACGTACGTACGT" + "TTTTTTTTTT" + "ACGTACGTACGT";
  const b = "ACGTACGTACGT" + "ACGTACGTACGT";
  const r = align(a, b, { mode: "global" });
  assert.equal(r.a.replace(/-/g, ""), a);
  assert.equal(r.b.replace(/-/g, ""), b);
  assert.match(r.b, /-{10}/, "the ten missing bases are one gap, not several");
  assert.equal(r.gaps, 10);
  assert.equal(r.mismatches, 0);
  // the score is the matches plus one gap of ten
  assert.equal(r.score, 24 * DNA_SCORES.match + DNA_SCORES.gapOpen + 9 * DNA_SCORES.gapExtend);
});

test("exact and simple cases", () => {
  const same = align("ACGTACGTAC", "ACGTACGTAC");
  assert.equal(same.identity, 1);
  assert.equal(same.score, 10 * DNA_SCORES.match);
  assert.equal(same.gaps, 0);
  const oneOff = align("ACGTACGTAC", "ACGTTCGTAC");
  assert.equal(oneOff.mismatches, 1);
  assert.equal(oneOff.matches, 9);
  assert.equal(Math.round(oneOff.identity * 100), 90);
  assert.throws(() => align("", "ACGT"), /need letters/);
});

test("fit mode places a short read inside a long reference", () => {
  const ref = dna(3000, 5);
  const read = mutate(ref.slice(1200, 1700), 6, 3);
  const r = align(ref, read, { mode: "fit" });
  assert.ok(r.identity > 0.95, `identity ${r.identity}`);
  assert.equal(r.b.replace(/-/g, ""), read, "the whole read is used");
  assert.ok(Math.abs(r.aStart - 1200) < 20, `starts near 1200, got ${r.aStart}`);
  assert.ok(Math.abs(r.aEnd - 1700) < 20, `ends near 1700, got ${r.aEnd}`);
  assert.ok(r.a.length < read.length + 30, "and no run of reference outside it");
});

test("protein alignment uses BLOSUM62", () => {
  const r = align("MKVLATTLLAAGLLA", "MKVLASTILAAGLIA", { protein: true });
  assert.equal(r.gaps, 0);
  assert.equal(r.matches, 12);
  assert.ok(r.score > 50, `score ${r.score}`);
  // identical residues score their diagonal: W against W is 11
  assert.equal(align("W", "W", { protein: true }).score, 11);
  assert.equal(align("W", "A", { protein: true }).score, -3);
});

test("locate finds a read's place and strand in a reference", () => {
  const ref = dna(40000, 11);
  const contigs = [{ name: "chr", seq: ref }];
  const read = mutate(ref.slice(25000, 25600), 5, 2);
  const f = locate(contigs, read);
  assert.ok(f, "found");
  assert.equal(f.strand, 1);
  assert.ok(f.start <= 25000 && f.end >= 25600, `window ${f.start}-${f.end}`);
  const r = locate(contigs, revcomp(read));
  assert.equal(r.strand, -1);
  assert.equal(locate(contigs, dna(400, 999)), null, "an unrelated read is not placed");
  // the window is small enough to align in
  const fit = align(f.window, read, { mode: "fit" });
  assert.ok(fit.identity > 0.95);
});

test("alignment columns, consensus and identity matrix", () => {
  const rows = [
    { name: "a", seq: "ACGTACGT" },
    { name: "b", seq: "ACGTACGT" },
    { name: "c", seq: "ACGTTCGT" },
    { name: "d", seq: "ACG-ACGT" },
  ];
  const cols = columns(rows);
  assert.equal(cols.length, 8);
  assert.equal(cols[0].identical, true);
  assert.equal(cols[3].identical, false, "a gap means the column is not identical");
  assert.equal(cols[3].gaps, 1);
  assert.equal(cols[4].top, "A");
  assert.equal(Math.round(cols[4].support * 100), 75);
  assert.equal(consensusOf(rows), "ACGTACGT");
  assert.equal(consensusOf(rows, { threshold: 0.9 })[4], "n", "no base holds a 90% majority there");
  const m = identityMatrix(rows);
  assert.equal(m[0][1], 100);
  assert.equal(Math.round(m[0][2]), 88);
  assert.deepEqual(alignmentStats("AC-GT", "ACGGT"), { matches: 4, mismatches: 0, gaps: 1, identity: 1, columns: 5 });
});

test("the ragged ends of an alignment are found", () => {
  const rows = [
    { name: "a", seq: "--ACGTACGT--" },
    { name: "b", seq: "---CGTACG---" },
    { name: "c", seq: "ACGACGTACGTA" },
  ];
  const { from, to } = raggedEnds(rows);
  assert.equal(from, 2);     // two rows of three reach column 2
  assert.equal(to, 10);
  assert.deepEqual([...coverage(rows)], [1, 1, 2, 3, 3, 3, 3, 3, 3, 2, 1, 1]);
});

test("columns that are mostly gap are listed", () => {
  const rows = [
    { name: "a", seq: "ACGTTTACGT" },
    { name: "b", seq: "AC---TACGT" },
    { name: "c", seq: "AC---TACGT" },
    { name: "d", seq: "AC---TACGT" },
  ];
  assert.deepEqual(gappyColumns(rows, { maxGaps: 0.5 }), [2, 3, 4]);
  assert.deepEqual(gappyColumns(rows, { maxGaps: 0.9 }), []);
});

test("trimming takes columns out and leaves the rows the same length", () => {
  const rows = [
    { name: "a", seq: "AAGGTTCC" },
    { name: "b", seq: "AA--TTCC" },
  ];
  const cut = trimColumns(rows, { drop: [2, 3] });
  assert.equal(cut.removed, 2);
  assert.equal(cut.width, 6);
  assert.deepEqual(cut.rows.map((r) => r.seq), ["AATTCC", "AATTCC"]);
  const window = trimColumns(rows, { keep: { from: 4, to: 8 } });
  assert.deepEqual(window.rows.map((r) => r.seq), ["TTCC", "TTCC"]);
  assert.equal(window.removed, 4);
  // both at once
  const both = trimColumns(rows, { keep: { from: 0, to: 6 }, drop: [0, 1] });
  assert.deepEqual(both.rows.map((r) => r.seq), ["GGTT", "--TT"]);
});

test("a row left with nothing in it is named", () => {
  const rows = [{ name: "a", seq: "AC--" }, { name: "b", seq: "--GT" }];
  const cut = trimColumns(rows, { keep: { from: 0, to: 2 } });
  assert.deepEqual(emptyRows(cut.rows), ["b"]);
  assert.deepEqual(emptyRows(rows), []);
});
