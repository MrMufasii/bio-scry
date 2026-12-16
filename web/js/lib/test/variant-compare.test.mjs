// Comparing variant calls across samples: reading Snippy-style and multi-sample VCFs, the
// variant-by-sample table, the set filters, and SNP distances on the core sites.
import test from "node:test";
import assert from "node:assert/strict";
import {
  parseVcf, buildMatrix, rowFilter, rowStates, coreSites, snpDistances, coreFasta, distancesTsv, matrixTsv,
  sameReference, referenceKey, parseRegion, effectClass, countsBySample, countsByGene, coverReader, variantKind,
} from "../variant-compare.js";

const HEAD = "##fileformat=VCFv4.2\n##contig=<ID=chr,length=1000>\n";
const COLS = "#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\tFORMAT\t";
// one Snippy (freebayes) sample: GT:DP:RO:QR:AO:QA
const snippy = (name, rows) => HEAD + COLS + name + "\n" + rows.map(([pos, ref, alt, q, dp, ao, ann]) =>
  `chr\t${pos}\t.\t${ref}\t${alt}\t${q}\t.\tDP=${dp};AO=${ao};RO=${dp - ao}${ann ? ";ANN=" + ann : ""}\tGT:DP:RO:QR:AO:QA\t1/1:${dp}:${dp - ao}:0:${ao}:0`).join("\n") + "\n";
const ann = (alt, term, gene, p) => `${alt}|${term}|MODERATE|${gene}|${gene}|transcript|t1|protein_coding|1/1|c.1A>T|${p}|||||`;

const A = parseVcf(snippy("A", [[10, "A", "T", 500, 40, 40, ann("T", "missense_variant", "gyrA", "p.Ser83Leu")], [50, "C", "G", 300, 30, 30], [90, "G", "A", 20, 4, 3]])).sets[0];
const B = parseVcf(snippy("B", [[10, "A", "T", 400, 35, 35, ann("T", "missense_variant", "gyrA", "p.Ser83Leu")], [70, "T", "C", 600, 50, 50, ann("C", "stop_gained", "parC", "p.Trp5*")]])).sets[0];
const C = parseVcf(snippy("C", [[10, "A", "T", 450, 33, 33], [50, "C", "G", 280, 25, 25], [120, "AT", "A", 200, 20, 18, ann("A", "frameshift_variant", "acrR", "p.Ile40fs")]])).sets[0];
A.name = "A"; B.name = "B"; C.name = "C";

test("a Snippy VCF: calls with depth, allele fraction and gene effects", () => {
  assert.equal(A.calls.size, 3);
  const c = A.calls.get("chr\t10\tA\tT");
  assert.equal(c.dp, 40);
  assert.equal(c.af, 1);
  assert.equal(c.q, 500);
  const site = A.sites.get("chr\t10\tA\tT");
  assert.equal(site.gene, "gyrA");
  assert.equal(site.cls, "missense");
  assert.equal(site.change, "p.Ser83Leu");
  assert.equal(A.sites.get("chr\t50\tC\tG").cls, "none");
  assert.deepEqual(A.contigs, [{ name: "chr", length: 1000 }]);
  assert.equal(effectClass(["stop_gained", "missense_variant"]), "nonsense");
  assert.equal(effectClass(["intergenic_region"]), "intergenic");
  assert.equal(variantKind("AT", "A"), "del");
});

test("a multi-sample VCF: one set per column, '.' is no call, 0 is the reference", () => {
  const text = HEAD + COLS + "s1\ts2\ts3\n" +
    "chr\t5\t.\tG\tA,C\t99\t.\t.\tGT:AD\t1:0,10,0\t2:1,0,9\t.:.\n" +
    "chr\t8\t.\tT\tG\t99\t.\t.\tGT\t0\t1\t0\n";
  const r = parseVcf(text);
  assert.equal(r.sets.length, 3);
  const m = buildMatrix(r.sets);
  assert.equal(m.rows.length, 3); // 5 G>A, 5 G>C, 8 T>G
  const ga = m.rows.find((x) => x.alt === "A" && x.pos === 5);
  assert.equal(ga.cells[0].af, 1);
  assert.equal(ga.cells[1], 0);   // s2 has the other allele here: not this variant
  assert.equal(ga.cells[2], null); // s3: no call
  const gc = m.rows.find((x) => x.alt === "C");
  assert.equal(gc.cells[1].af, 0.9);
  const tg = m.rows.find((x) => x.pos === 8);
  assert.deepEqual(rowStates(tg), [0, 1, 0]);
});

test("the matrix lines up every variant against every sample", () => {
  const m = buildMatrix([A, B, C]);
  assert.deepEqual(m.names, ["A", "B", "C"]);
  assert.deepEqual(m.rows.map((r) => r.pos), [10, 50, 70, 90, 120]);
  const r10 = m.rows[0];
  assert.ok(r10.cells.every((c) => c && c.dp > 0));
  assert.deepEqual(rowStates(m.rows[1]), [1, 0, 1]);
  // the gene comes from whichever sample's file had the annotation
  assert.equal(m.rows[2].gene, "parC");
});

test("set filters: all, A and not B, unique, differs, thresholds, effect, gene, region", () => {
  const m = buildMatrix([A, B, C]);
  const pos = (f) => m.rows.filter(rowFilter(f)).map((r) => r.pos);
  assert.deepEqual(pos({}), [10, 50, 70, 90, 120]);
  assert.deepEqual(pos({ mode: "all" }), [10]);
  assert.deepEqual(pos({ mode: "unique" }), [70, 90, 120]);
  assert.deepEqual(pos({ mode: "differs" }), [50, 70, 90, 120]);
  assert.deepEqual(pos({ mode: "ab", A: [0, 2], B: [1] }), [50]);
  assert.deepEqual(pos({ mode: "ab", A: [], B: [1] }), []);
  // a call below a threshold is no call: 90 (QUAL 20, depth 4) goes
  assert.deepEqual(pos({ minQual: 100 }), [10, 50, 70, 120]);
  assert.deepEqual(pos({ minDepth: 10 }), [10, 50, 70, 120]);
  assert.deepEqual(pos({ minAF: 0.8 }), [10, 50, 70, 120]);
  // ... and so is not "called as the reference" for set B
  assert.deepEqual(pos({ mode: "ab", A: [1], B: [0], minQual: 100 }), [70]);
  assert.deepEqual(pos({ classes: ["missense", "nonsense"] }), [10, 70]);
  assert.deepEqual(pos({ text: "par" }), [70]);
  assert.deepEqual(pos({ region: parseRegion("chr:40-100") }), [50, 70, 90]);
  assert.deepEqual(pos({ region: parseRegion("100-200") }), [120]);
  assert.deepEqual(parseRegion("chr:1,000-2,000"), { chr: "chr", start: 1000, end: 2000 });
  assert.equal(parseRegion("  "), null);
});

test("SNP distances on core sites; places without a call in any sample are left out", () => {
  const m = buildMatrix([A, B, C]);
  const core = coreSites(m, m.rows);
  // SNPs at 10, 50, 70, 90 (120 is a deletion)
  assert.deepEqual(core.sites.map((s) => s.pos), [10, 50, 70, 90]);
  assert.equal(core.dropped, 0);
  const d = snpDistances(core, 3);
  // A: T G T(ref)... per site: 10 T,T,T  50 G,C,G  70 T,C,T  90 A,G,G
  assert.deepEqual(d, [[0, 3, 1], [3, 0, 2], [1, 2, 0]]);
  assert.equal(coreFasta(m.names, core), ">A\nTGTA\n>B\nTCCG\n>C\nTGTG\n");
  assert.equal(distancesTsv(m.names, d).split("\n")[1], "A\t0\t3\t1");
  // B not covered at 50: that site leaves the core
  const B2 = { ...B, noCover: new Set(["chr\t50"]) };
  const m2 = buildMatrix([A, B2, C]);
  const core2 = coreSites(m2, m2.rows);
  assert.deepEqual(core2.sites.map((s) => s.pos), [10, 70, 90]);
  assert.equal(core2.dropped, 1);
  // a call below the thresholds also takes its site out
  const core3 = coreSites(m, m.rows, { minDepth: 10 });
  assert.deepEqual(core3.sites.map((s) => s.pos), [10, 50, 70]);
});

test("counts per sample and per gene, and the TSV", () => {
  const m = buildMatrix([A, B, C]);
  const c = countsBySample(m, m.rows);
  assert.deepEqual(c.map((x) => x.total), [3, 2, 3]);
  assert.equal(c[1].by.nonsense, 1);
  const g = countsByGene(m.rows);
  // one variant each: the gene more samples share first, then by name
  assert.deepEqual(g.map((x) => x.gene), ["gyrA", "acrR", "parC"]);
  assert.equal(g.find((x) => x.gene === "gyrA").samples, 3);
  const tsv = matrixTsv(m, m.rows).split("\n");
  assert.equal(tsv[0].split("\t").length, 10 + 9);
  assert.match(tsv[1], /^chr\t10\tA\tT\tsnp\tgyrA\tMissense/);
});

test("same reference: by sequences and lengths", () => {
  assert.ok(sameReference([{ name: "a", length: 5 }, { name: "b", length: 7 }], [{ name: "b", length: 7 }, { name: "a", length: 5 }]));
  assert.ok(!sameReference([{ name: "a", length: 5 }], [{ name: "a", length: 6 }]));
  assert.ok(!sameReference([{ name: "a", length: 5 }], [{ name: "x", length: 5 }]));
  // a VCF without ##contig lines: its sequence names must be among the other's
  assert.ok(sameReference([{ name: "a", length: 0 }], [{ name: "a", length: 5 }, { name: "b", length: 7 }]));
  assert.ok(!sameReference([{ name: "z", length: 0 }], [{ name: "a", length: 5 }]));
  assert.equal(referenceKey([{ name: "b", length: 7 }, { name: "a", length: 5 }]), "a:5|b:7");
});

test("Snippy's aligned FASTA: '-' and 'N' are places without a call", () => {
  const r = coverReader(new Map([["chr", [3, 6, 11]], ["x", [1]]]));
  for (const l of [">chr", "ACG-A", "NTTTA", "Ac", ">x", "-"]) r.line(l);
  assert.deepEqual([...r.result()].sort(), ["chr\t6", "x\t1"]);
});
