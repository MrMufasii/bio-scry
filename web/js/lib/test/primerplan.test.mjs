// node --test web/js/lib/test/primerplan.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { scorePrimer, candidates, pickPair, sequencingWalk, batchDesign,
  degenerateFrom, codeFor, orderCsv, scaleFor, purificationFor, QPCR_DEFAULTS } from "../primerplan.js";
import { tm, degeneracy } from "../tm.js";
import { revcomp } from "../../browser/seqtools.js";

function made(n, seed = 7) {
  const bases = "ACGT";
  let x = seed;
  let out = "";
  for (let i = 0; i < n; i++) { x = (x * 1103515245 + 12345) & 0x7fffffff; out += bases[(x >>> 16) % 4]; }
  return out;
}
const rec = (seq, name = "t") => ({ name, type: "dna", seq, circular: false, features: [], description: "" });

test("a primer is refused for the reason a person would refuse it", () => {
  // too cold
  assert.equal(scorePrimer("ATATATATATATATATAT"), null);
  // all one base: a run, and no clamp
  assert.equal(scorePrimer("AAAAAAAAAAAAAAAAAAAA"), null);
  // a reasonable one passes and reports itself
  const ok = scorePrimer("AGGCTGGCTGTTGAATGGTT");
  assert.ok(ok, "a 20-mer at 50% GC with a clean 3' end should pass");
  assert.ok(ok.tm > 55 && ok.tm < 65);
  assert.equal(ok.clamp, 2);
  assert.ok(ok.score >= 0);
  // a hairpin strong enough to matter is refused
  assert.equal(scorePrimer("GGGGCCCCTTTTGGGGCCCC"), null);
  // so is one that pairs with itself: the first half of this is its own complement
  assert.equal(scorePrimer("ACGTACGTACGGCCTTAAGC"), null);
});

test("candidates come back best first and all meet the rules", () => {
  const list = candidates(made(400, 3), 0, 200);
  assert.ok(list.length > 20, `${list.length} candidates`);
  for (let i = 1; i < list.length; i++) assert.ok(list[i].score >= list[i - 1].score, "sorted by score");
  for (const c of list) {
    assert.ok(c.tm >= 55 && c.tm <= 65, `Tm ${c.tm}`);
    assert.ok(c.gc >= 35 && c.gc <= 65);
    assert.ok(c.clamp >= 1);
  }
});

test("a pair is picked around a region, and the product really contains it", () => {
  const template = made(2000, 13);
  const region = { start: 800, end: 1000 };
  const { pairs, why } = pickPair(rec(template), region, { productMin: 300, productMax: 900 });
  assert.ok(pairs.length, why);
  for (const p of pairs) {
    assert.ok(p.left.start < region.start, "the forward primer is in front of the region");
    assert.ok(p.right.end > region.end, "the reverse primer is after it");
    assert.ok(p.productSize >= 300 && p.productSize <= 900, `product ${p.productSize}`);
    assert.ok(Math.abs(p.left.tm - p.right.tm) <= 3, "the two melting temperatures are close");
    // the primer sequences really are in the template
    assert.ok(template.includes(p.left.seq), "the forward primer is template sequence");
    assert.ok(template.includes(revcomp(p.right.seq)), "and the reverse primer is its other strand");
    assert.equal(template.indexOf(p.left.seq), p.left.start);
  }
  // a region too big for the product asked for is refused with a reason, not an empty list
  const no = pickPair(rec(template), { start: 0, end: 1500 }, { productMax: 400 });
  assert.equal(no.pairs.length, 0);
  assert.match(no.why, /does not leave room/);
});

test("qPCR settings give a short amplicon", () => {
  const template = made(2000, 17);
  const { pairs, why } = pickPair(rec(template), { start: 900, end: 940 }, QPCR_DEFAULTS);
  assert.ok(pairs.length, why);
  assert.ok(pairs[0].productSize >= 70 && pairs[0].productSize <= 200, `${pairs[0].productSize} bp`);
});

test("a sequencing walk covers the whole piece, and says where it does not", () => {
  const plasmid = made(5000, 23);
  const walk = sequencingWalk(rec(plasmid, "pUC"), { spacing: 600, readLength: 800, bothStrands: false });
  assert.ok(walk.primers.length >= 7, `${walk.primers.length} primers for 5 kb at 600 bp spacing`);
  // every primer is really in the sequence, and in order
  let lastStart = -1;
  for (const p of walk.primers) {
    assert.equal(plasmid.indexOf(p.seq), p.start, `${p.name} is at the position it claims`);
    assert.ok(p.start > lastStart, "the walk goes forwards");
    lastStart = p.start;
    assert.ok(p.tm >= 55 && p.tm <= 65);
    assert.ok(p.reads.end > p.reads.start);
  }
  // the reads overlap, so there is nothing left unread in the middle
  const middleGaps = walk.gaps.filter((g) => g.start > 200 && g.end < 4500);
  assert.deepEqual(middleGaps, [], JSON.stringify(walk.gaps));
  // the start, before the first primer, is not covered, and the walk admits it
  assert.ok(walk.gaps.some((g) => g.start === 0), JSON.stringify(walk.gaps));
  // both strands gives reverse primers too
  const both = sequencingWalk(rec(plasmid, "pUC"), { spacing: 900, bothStrands: true });
  assert.ok(both.primers.some((p) => p.strand === -1), "reverse primers were placed");
  for (const p of both.primers.filter((x) => x.strand === -1)) {
    assert.ok(plasmid.includes(revcomp(p.seq)), `${p.name} reads the other strand`);
  }
  assert.throws(() => sequencingWalk(rec(plasmid), { spacing: 10 }), /spacing/);
});

test("a batch keeps a row for every target, failures included", () => {
  const targets = [
    { name: "gene A", rec: rec(made(1500, 31)), region: { start: 600, end: 700 } },
    { name: "gene B", rec: rec(made(1500, 32)), region: { start: 600, end: 700 } },
    { name: "too big", rec: rec(made(1500, 33)), region: { start: 100, end: 1400 } },
  ];
  const rows = batchDesign(targets, { productMin: 200, productMax: 800 });
  assert.equal(rows.length, 3, "no target is dropped");
  assert.equal(rows[0].ok, true);
  assert.equal(rows[1].ok, true);
  assert.equal(rows[2].ok, false);
  assert.ok(rows[2].problem, "and the one that failed says why");
  assert.ok(rows[0].forward && rows[0].reverse && rows[0].productSize);
});

test("a degenerate primer covers every sequence it was built from", () => {
  assert.equal(codeFor("AG"), "R");
  assert.equal(codeFor("ACGT"), "N");
  assert.equal(codeFor("CG"), "S");
  const rows = ["ACGTACGTACGTACGTACGT", "ACGTACGAACGTACGTACGT", "ACGTACGCACGTACGTACGT"];
  const d = degenerateFrom(rows);
  assert.equal(d.seq.length, 20);
  assert.deepEqual(d.columns, [7]);
  assert.equal(d.degeneracy, 3);
  assert.equal(d.seq[7], "H", "T, A and C together are H");
  assert.equal(degeneracy(d.seq), 3);
  // every original sequence is one of the oligos the degenerate one stands for
  const matches = (code, base) => ({ A: "A", C: "C", G: "G", T: "T", R: "AG", Y: "CT", S: "CG", W: "AT",
    K: "GT", M: "AC", B: "CGT", D: "AGT", H: "ACT", V: "ACG", N: "ACGT" }[code] || "").includes(base);
  for (const row of rows) for (let i = 0; i < 20; i++) assert.ok(matches(d.seq[i], row[i]), `${row} at ${i}`);
  // too much variety is refused rather than ordered
  assert.throws(() => degenerateFrom(["ACGTACGTAC", "TGCATGCATG"], { maxDegeneracy: 64 }), /different oligos/);
});

test("the order sheet is proper CSV", () => {
  const csv = orderCsv([
    { name: "p1", seq: "ACGTACGTACGGCCTTAAGC", note: "for gene A, forward" },
    { name: "p2 long", seq: "A".repeat(70), note: "" },
  ]);
  const lines = csv.trim().split("\n");
  assert.equal(lines.length, 3);
  assert.match(lines[0], /^Name,/);
  // a note with a comma in it is quoted, so the columns survive
  assert.ok(lines[1].includes('"for gene A, forward"'), lines[1]);
  assert.equal(lines[1].split(",").length - 1 >= 7, true);
  assert.ok(lines[2].includes("100 nmol"), "a 70-mer is ordered at a bigger scale");
  assert.ok(lines[2].includes("PAGE"), "and purified harder");
  assert.equal(scaleFor(20), "25 nmol");
  assert.equal(purificationFor(20), "desalted");
});
