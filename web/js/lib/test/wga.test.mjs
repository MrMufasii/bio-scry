// node --test web/js/lib/test/wga.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { parsePafLine, parsePaf, PafReader, FastaScanner, sketchDistance, choosePreset, chainBlocks, mergeIntervals,
  layoutGenomes, toDisplay, fromDisplay, pairStats, uniqueRegions, project, compare, blocksTsv, uniqueTsv, FastaSlicer } from "../wga.js";
import { dna, rng } from "./helpers.mjs";

// a PAF line: query (b) first, then target (a), as minimap2 writes it
const paf = (bc, blen, bs, be, strand, ac, alen, as, ae, match, block, extra = "tp:A:P") =>
  [bc, blen, bs, be, strand, ac, alen, as, ae, match, block, 60, extra].join("\t");

test("a PAF line becomes a hit with the target as a and the query as b", () => {
  const h = parsePafLine(paf("q1", 5000, 100, 2100, "-", "t1", 9000, 300, 2310, 1990, 2010));
  assert.deepEqual(h, { bc: "q1", bs: 100, be: 2100, strand: -1, ac: "t1", as: 300, ae: 2310, match: 1990, alen: 2010 });
  assert.equal(parsePafLine(paf("q1", 5000, 100, 2100, "+", "t1", 9000, 300, 2300, 1990, 2010, "tp:A:S")), null, "secondary");
  assert.equal(parsePafLine("too\tshort"), null);
  assert.equal(parsePafLine(""), null);
});

test("PAF read in pieces that cut lines anywhere gives the same hits", () => {
  const lines = [];
  for (let i = 0; i < 50; i++) lines.push(paf("q" + (i % 3), 1e6, i * 1000, i * 1000 + 900, i % 2 ? "-" : "+", "t", 2e6, i * 2000, i * 2000 + 905, 880, 910));
  const text = lines.join("\n") + "\n";
  const whole = parsePaf(text);
  assert.equal(whole.length, 50);
  const bytes = new TextEncoder().encode(text);
  for (const size of [1, 7, 64, 1000]) assert.deepEqual(parsePaf(bytes, size), whole, `chunks of ${size}`);
  // no newline at the end
  const got = [];
  const r = new PafReader((h) => got.push(h));
  r.push(lines.slice(0, 2).join("\n"));
  r.end();
  assert.equal(got.length, 2);
});

test("FASTA scan: names, lengths, and a distance that follows divergence", () => {
  const scan = (text) => { const s = new FastaScanner(); s.push(new TextEncoder().encode(text)); return s.end(); };
  const g = dna(200000, 3);
  const a = scan(`>chr1 the first\n${g.slice(0, 120000).replace(/(.{60})/g, "$1\n")}\n>p2\r\n${g.slice(120000)}\n`);
  assert.deepEqual(a.contigs, [{ name: "chr1", length: 120000 }, { name: "p2", length: 80000 }]);
  assert.equal(sketchDistance(a.sketch(), scan(">x\n" + g + "\n").sketch()), 0, "same sequence");
  // 2% substitutions
  const r = rng(9);
  const m = g.split("").map((c) => (r() < 0.02 ? "ACGT"[("ACGT".indexOf(c) + 1 + ((r() * 3) | 0)) % 4] : c)).join("");
  const d = sketchDistance(scan(">x\n" + g).sketch(), scan(">y\n" + m).sketch());
  assert.ok(d > 0.01 && d < 0.035, `distance ${d}`);
  assert.equal(sketchDistance(scan(">x\n" + g).sketch(), scan(">y\n" + dna(200000, 77)).sketch()), 1, "unrelated");
  assert.equal(choosePreset(0.001), "asm5");
  assert.equal(choosePreset(0.02), "asm10");
  assert.equal(choosePreset(0.2), "asm20");
});

const H = (ac, as, ae, bc, bs, be, strand = 1, id = 0.99) => ({ ac, as, ae, bc, bs, be, strand, match: Math.round((ae - as) * id), alen: ae - as });

test("hits in the same order join into one block across small gaps; a jump or a strand change starts another", () => {
  const hits = [
    H("A", 0, 5000, "B", 0, 5000),
    H("A", 5300, 9000, "B", 5100, 8800), // small gap: same block
    H("A", 9000, 12000, "B", 40000, 43000), // jump on b: new block
    H("A", 20000, 30000, "B", 20000, 30000, -1), // other strand
    H("A", 30500, 31000, "B", 19000, 19500, -1), // reverse strand, next in order (b goes down)
    H("A", 50000, 50400, "B", 60000, 60400), // short: dropped with minLen 1000
  ];
  const blocks = chainBlocks(hits, { maxGap: 2000, minLen: 1000 });
  assert.equal(blocks.length, 3);
  const [b1, b2, b3] = blocks;
  assert.deepEqual([b1.as, b1.ae, b1.bs, b1.be, b1.hits.length], [0, 9000, 0, 8800, 2]);
  assert.deepEqual([b2.as, b2.bs], [9000, 40000]);
  assert.deepEqual([b3.strand, b3.as, b3.ae, b3.bs, b3.be, b3.hits.length], [-1, 20000, 31000, 19000, 30000, 2]);
  assert.ok(Math.abs(b1.identity - 0.99) < 0.001);
  // with no limit on gaps, the jump on b is a long insertion inside one block
  assert.equal(chainBlocks(hits, { maxGap: 1e9, minLen: 0 }).length, 2);
});

test("intervals merge", () => {
  assert.deepEqual(mergeIntervals([[5, 10], [0, 3], [2, 6], [20, 25], [25, 30], [40, 40]]), [[0, 10], [20, 30]]);
});

// Two complete genomes of 100 kb: b has a inverted in 40-60 kb and lacks a's 80-90 kb
function twoGenomes() {
  const genomes = [{ name: "ref", contigs: [{ name: "r", length: 100000 }] }, { name: "other", contigs: [{ name: "o", length: 90000 }] }];
  const hits = [H("r", 0, 40000, "o", 0, 40000), H("r", 40000, 60000, "o", 40000, 60000, -1), H("r", 60000, 80000, "o", 60000, 80000), H("r", 90000, 100000, "o", 80000, 90000)];
  return { genomes, pairs: [{ a: 0, b: 1, hits }] };
}

test("pair numbers: aligned share, identity, inversions, breakpoints", () => {
  const { genomes, pairs } = twoGenomes();
  const res = compare(genomes, pairs, { minLen: 1000, maxGap: 5000, minUnique: 1000 });
  const s = res.pairs[0].stats;
  assert.equal(s.alignedA, 90000);
  assert.equal(s.alignedB, 90000);
  assert.equal(s.fracB, 1);
  assert.ok(Math.abs(s.identity - 0.99) < 0.001);
  assert.equal(s.inversions, 1);
  // the 10 kb gap on r is over maxGap: four blocks
  assert.equal(s.blocks, 4);
  assert.equal(s.breakpoints, 2, "into and out of the inversion");
  assert.deepEqual(res.unique.map((u) => [u.g, u.contig, u.start, u.end]), [[0, "r", 80000, 90000]]);
  assert.equal(res.totals.uniqueBp[0], 10000);
  assert.equal(res.totals.uniqueBp[1], 0);
});

test("unique regions honour the minimum length and the contig ends", () => {
  const genomes = [{ name: "x", contigs: [{ name: "c1", length: 10000 }, { name: "c2", length: 3000 }] }, { name: "y", contigs: [{ name: "d", length: 10000 }] }];
  const pairs = [{ a: 0, b: 1, hits: [H("c1", 500, 6000, "d", 0, 5500), H("c1", 6200, 9000, "d", 5600, 8400)] }];
  pairs[0].blocks = chainBlocks(pairs[0].hits, { minLen: 100, maxGap: 1000 });
  const u = uniqueRegions(genomes, pairs, 400);
  assert.deepEqual(u.map((x) => [x.g, x.contig, x.start, x.end]), [[0, "c1", 0, 500], [0, "c1", 9000, 10000], [0, "c2", 0, 3000], [1, "d", 8400, 10000]]);
});

test("a draft's contigs are put in order and orientation along the first genome", () => {
  const genomes = [
    { name: "ref", contigs: [{ name: "r", length: 100000 }] },
    { name: "draft", contigs: [{ name: "c1", length: 30000 }, { name: "c2", length: 50000 }, { name: "c3", length: 5000 }] },
  ];
  // c2 lies at r:0-50k reversed; c1 at r:60-90k forward; c3 aligns nowhere
  const pairs = [{ a: 0, b: 1, hits: [H("r", 0, 50000, "c2", 0, 50000, -1), H("r", 60000, 90000, "c1", 0, 30000)] }];
  pairs[0].blocks = chainBlocks(pairs[0].hits);
  const lay = layoutGenomes(genomes, pairs, [0, 1]);
  assert.deepEqual(lay[1].contigs.map((c) => [c.name, c.offset, c.flip]), [["c2", 0, true], ["c1", 50000, false], ["c3", 80000, false]]);
  assert.deepEqual(toDisplay(lay[1], "c2", 0, 1000), [49000, 50000]);
  assert.deepEqual(fromDisplay(lay[1], 49500), { contig: "c2", pos: 500 });
  assert.deepEqual(fromDisplay(lay[1], 50010), { contig: "c1", pos: 10 });
  // with the draft first, the reference is laid out along it
  const back = layoutGenomes(genomes, pairs, [1, 0]);
  assert.deepEqual(back[1].contigs.map((c) => c.name), ["c1", "c2", "c3"]);
  assert.equal(back[0].contigs[0].flip, true, "more of it aligns reversed (50 kb) than forward (30 kb)");
});

test("a stretch of one genome is found in the others through the hits", () => {
  const { genomes, pairs } = twoGenomes();
  const res = compare(genomes, pairs, { minLen: 1000, maxGap: 5000 });
  const fwd = project(res.pairs, 0, "r", 10000, 20000);
  assert.deepEqual(fwd.get(1), [{ c: "o", s: 10000, e: 20000 }]);
  const rev = project(res.pairs, 0, "r", 41000, 42000);
  assert.deepEqual(rev.get(1), [{ c: "o", s: 58000, e: 59000 }], "inverted: counted from the other end");
  assert.deepEqual(project(res.pairs, 1, "o", 85000, 86000).get(0), [{ c: "r", s: 95000, e: 96000 }]);
  assert.equal(project(res.pairs, 0, "r", 82000, 88000).size, 0, "unique: nowhere else");
});

test("TSV tables and FASTA pieces", () => {
  const { genomes, pairs } = twoGenomes();
  const res = compare(genomes, pairs, { minLen: 1000, maxGap: 5000 });
  const tsv = blocksTsv(genomes, res.pairs).trim().split("\n");
  assert.equal(tsv.length, 5);
  assert.equal(tsv[2], ["ref", "r", 40001, 60000, "other", "o", 40001, 60000, "-", 20000, "99.00", "yes"].join("\t"));
  assert.equal(uniqueTsv(genomes, res.unique).trim().split("\n")[1], "ref\tr\t80001\t90000\t10000");
  const seq = dna(1000, 5);
  const sl = new FastaSlicer([{ contig: "c", start: 55, end: 130 }, { contig: "c", start: 990, end: 1000 }, { contig: "z", start: 0, end: 5 }]);
  const text = `>a\nAAAA\n>c desc\n${seq.replace(/(.{60})/g, "$1\n")}\n`;
  for (let i = 0; i < text.length; i += 37) sl.push(text.slice(i, i + 37));
  const out = sl.end();
  assert.equal(out.find((x) => x.start === 55).seq, seq.slice(55, 130));
  assert.equal(out.find((x) => x.start === 990).seq, seq.slice(990));
  assert.equal(out.find((x) => x.contig === "z").seq, "");
});

test("real-sized input: 400 hits chain and summarise quickly", () => {
  const hits = [];
  const r = rng(4);
  let a = 0, b = 0;
  for (let i = 0; i < 400; i++) {
    const len = 2000 + ((r() * 20000) | 0);
    hits.push(H("A", a, a + len, "B", b, b + len, 1, 0.9 + r() * 0.1));
    a += len + ((r() * 3000) | 0);
    b += len + ((r() * 3000) | 0);
  }
  const genomes = [{ name: "a", contigs: [{ name: "A", length: a }] }, { name: "b", contigs: [{ name: "B", length: b }] }];
  const t0 = Date.now();
  const res = compare(genomes, [{ a: 0, b: 1, hits }], { minLen: 1000, maxGap: 10000 });
  assert.ok(Date.now() - t0 < 500);
  assert.equal(res.pairs[0].blocks.length, 1, "one collinear block");
  assert.equal(res.pairs[0].stats.breakpoints, 0);
  assert.ok(pairStats(res.pairs[0], genomes).fracA > 0.8);
});
