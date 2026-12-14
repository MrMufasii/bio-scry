// node --test web/js/lib/test/genome-summary.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { eachLine, headerCircular, FastaSummer, skewWindows, summarizeAssembly, GffReader, readGff, contigAliases,
  genesByContig, geneDensity, parseLocation, primaryClass, resistanceHits, groupByClass, contigRoles, flyeCircular,
  shortContig, ringOffsets, geneWindow, spreadAngles, resistanceSentence } from "../genome-summary.js";
import { dna } from "./helpers.mjs";

const wrap = (seq, w = 60) => seq.match(new RegExp(`.{1,${w}}`, "g")).join("\n");

test("lines of a blob come out whole however the pieces fall, gzip included", async () => {
  const text = "a\nbb\r\nccc\n\nlast";
  const seen = [];
  await eachLine(new Blob([text]), (l) => { seen.push(l); });
  assert.deepEqual(seen, ["a", "bb", "ccc", "", "last"]);
  const gz = await new Response(new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"))).blob();
  const again = [];
  await eachLine(gz, (l) => { again.push(l); });
  assert.deepEqual(again, seen);
  const some = [];
  await eachLine(new Blob([text]), (l) => { some.push(l); return some.length < 2; });
  assert.deepEqual(some, ["a", "bb"], "stops when asked");
});

test("a FASTA header's circularity is read only when it says so", () => {
  assert.equal(headerCircular("1 length=4641652 depth=1.00x circular=true"), true);
  assert.equal(headerCircular("2 length=5000 circular=false"), false);
  assert.equal(headerCircular("Utg12 LN:i:4641652 RC:i:1520 XO:i:1"), true);
  assert.equal(headerCircular("Utg14 LN:i:4000 RC:i:15 XO:i:0"), false);
  assert.equal(headerCircular("contig_1"), null);
  assert.equal(headerCircular("NZ_CP000001 Escherichia coli chromosome, complete genome"), null);
});

test("an assembly is summed up: lengths longest first, circularity, first bases, skew of the largest", async () => {
  const big = "G".repeat(3000) + "C".repeat(3000); // skew +1 then -1
  const small = dna(1200, 3);
  const fasta = `>small extra words\n${wrap(small)}\n>big circular=true\n${wrap(big, 70)}\n`;
  const sum = await summarizeAssembly(new Blob([fasta]), 4);
  assert.deepEqual(sum.contigs.map((c) => [c.name, c.length, c.circular]), [["big", 6000, true], ["small", 1200, null]]);
  assert.equal(sum.contigs[0].key, "6000:" + "G".repeat(40));
  assert.equal(sum.contigs[1].key, "1200:" + small.slice(0, 40));
  assert.equal(sum.skew.contig, "big");
  assert.deepEqual(sum.skew.values, [1, 1, -1, -1]);
});

test("skew windows join the bins evenly, and are fewer when the bins are few", () => {
  assert.deepEqual(skewWindows([2, 0, 1, 1], [0, 2, 1, 3], 2), [0, -0.3333]);
  assert.deepEqual(skewWindows([1, 0], [0, 0], 360), [1, 0]);
});

test("the summer keeps only the largest sequence's bins", () => {
  const f = new FastaSummer({ bin: 10 });
  f.line(">a");
  f.line("G".repeat(100));
  f.line(">b");
  f.line("C".repeat(30));
  f.line("");
  f.line(">c");
  f.line("A".repeat(50));
  assert.equal(f.best.name, "a");
  const s = f.finish(5);
  assert.deepEqual(s.skew, { contig: "a", values: [1, 1, 1, 1, 1] });
  assert.deepEqual(s.contigs.map((c) => c.length), [100, 50, 30]);
});

const GFF = [
  "##gff-version 3",
  "##sequence-region contig_1 1 6000",
  "contig_1\tBakta\tregion\t1\t6000\t.\t+\t.\tID=contig_1;Name=contig_1",
  "contig_1\tBakta\tgene\t101\t1000\t.\t+\t.\tID=X_1_gene;locus_tag=X_1",
  "contig_1\tBakta\tCDS\t101\t1000\t.\t+\t0\tID=X_1;Name=Chromosomal replication initiator protein DnaA;locus_tag=X_1;gene=dnaA",
  "contig_1\tBakta\tCDS\t2001\t2600\t.\t-\t0\tID=X_2;Name=hypothetical protein;locus_tag=X_2",
  "contig_1\tBakta\ttRNA\t3001\t3076\t.\t+\t.\tID=X_3;Name=tRNA-Ala;locus_tag=X_3;gene=trnA",
  "contig_2\tBakta\tCDS\t11\t871\t.\t-\t0\tID=X_4;Name=blaKPC-3;locus_tag=X_4;product=carbapenem-hydrolyzing%2C class A",
  "##FASTA",
  ">contig_1",
  "ACGTACGTAC" + "G".repeat(50),
  "TTT",
  ">contig_2",
  "CCCC",
];

test("a GFF3 gives its genes (no gene/CDS doubles) and its FASTA's lengths", async () => {
  const r = new GffReader();
  for (const l of GFF) r.line(l);
  const { genes, seqs } = r.finish();
  assert.deepEqual(genes.map((g) => [g.chr, g.start, g.end, g.strand, g.name, g.tag]), [
    ["contig_1", 100, 1000, 1, "dnaA", "X_1"],
    ["contig_1", 2000, 2600, -1, "", "X_2"],
    ["contig_1", 3000, 3076, 1, "trnA", "X_3"],
    ["contig_2", 10, 871, -1, "blaKPC-3", "X_4"],
  ]);
  assert.deepEqual(seqs, [{ name: "contig_1", length: 63, key: "63:ACGTACGTAC" + "G".repeat(30) }, { name: "contig_2", length: 4, key: "4:CCCC" }]);
  const again = await readGff(new Blob([GFF.join("\n")]));
  assert.equal(again.genes.length, 4);
});

test("a GFF of gene lines only still gives genes", () => {
  const r = new GffReader();
  r.line("c1\tx\tgene\t5\t50\t.\t+\t.\tID=g1;Name=abc");
  assert.deepEqual(r.finish().genes.map((g) => g.name), ["abc"]);
});

test("renamed contigs are matched to the assembly's by length and first bases", () => {
  const asm = [{ name: "utg1", key: "63:AAA" }, { name: "utg2", key: "4:CCCC" }, { name: "same", key: "9:T" }];
  const ann = [{ name: "contig_1", key: "63:AAA" }, { name: "contig_2", key: "4:CCCC" }, { name: "same", key: "9:T" }, { name: "x", key: "1:G" }];
  assert.deepEqual([...contigAliases(asm, ann)], [["contig_1", "utg1"], ["contig_2", "utg2"]]);
  const by = genesByContig([{ chr: "contig_2", start: 50 }, { chr: "contig_2", start: 5 }, { chr: "same", start: 1 }], contigAliases(asm, ann));
  assert.deepEqual([...by.keys()], ["utg2", "same"]);
  assert.deepEqual(by.get("utg2").map((g) => g.start), [5, 50]);
});

test("gene density per strand covers each bin by the share genes fill", () => {
  const d = geneDensity([{ start: 0, end: 150, strand: 1 }, { start: 250, end: 300, strand: -1 }], 400, 4);
  assert.deepEqual([...d.plus], [1, 0.5, 0, 0]);
  assert.deepEqual([...d.minus], [0, 0, 0.5, 0]);
});

const TSV = [
  ["Genome", "Gene", "Type", "Class", "Subclass", "% Identity", "% Coverage", "Location", "Method", "Database", "Product"].join("\t"),
  ["KP", "blaKPC-3", "Resistance gene", "BETA-LACTAM", "CARBAPENEM", "100.00", "100.00", "contig_2:11-892 -", "EXACTX", "AMRFinderPlus", "carbapenem-hydrolyzing class A beta-lactamase KPC-3"].join("\t"),
  ["KP", "blaSHV-11", "Resistance gene", "BETA-LACTAM", "BETA-LACTAM", "100.00", "100.00", "contig_1:2001-2861 +", "ALLELEX", "AMRFinderPlus", "class A beta-lactamase SHV-11"].join("\t"),
  ["KP", "aac(6')-Ib-cr5", "Resistance gene", "AMINOGLYCOSIDE/QUINOLONE", "AMIKACIN/KANAMYCIN/QUINOLONE/TOBRAMYCIN", "100.00", "100.00", "contig_2:3001-3600 +", "EXACTX", "AMRFinderPlus", "fluoroquinolone-acetylating aminoglycoside 6'-N-acetyltransferase"].join("\t"),
  ["KP", "gyrA_S83I", "Point mutation", "QUINOLONE", "QUINOLONE", "99.89", "100.00", "contig_1:4001-6628 +", "POINTX", "AMRFinderPlus", "Escherichia coli quinolone resistant GyrA"].join("\t"),
  ["KP", "fimH", "Virulence factor", "", "", "99.0", "100.0", "contig_1:100-500 +", "BLASTX", "AMRFinderPlus", "type 1 fimbrial adhesin"].join("\t"),
  ["KP", "blaKPC-3_1", "Resistance gene", "Beta-lactam", "", "100.00", "100.00", "contig_2:11-892 -", "BLASTN", "abricate resfinder", "blaKPC-3"].join("\t"),
  ["KP", "IncFIB(K)", "Plasmid replicon", "", "", "99", "100", "contig_2:9000-9500 +", "BLASTN", "abricate plasmidfinder", ""].join("\t"),
  ["KP", "sul1", "Resistance gene", "SULFONAMIDE", "SULFONAMIDE", "100", "100", "WP_000259031.1", "EXACTP", "AMRFinderPlus", "sulfonamide-resistant dihydropteroate synthase Sul1"].join("\t"),
].join("\n") + "\n";

test("places and classes of resistance hits", () => {
  assert.deepEqual(parseLocation("contig_2:11-892 -"), { chr: "contig_2", start: 10, end: 892, strand: -1 });
  assert.deepEqual(parseLocation("NODE_1_length_5:892-11"), { chr: "NODE_1_length_5", start: 10, end: 892, strand: 0 });
  assert.equal(parseLocation("WP_000259031.1"), null);
  assert.equal(primaryClass("BETA-LACTAM", "CARBAPENEM"), "carbapenem");
  assert.equal(primaryClass("AMINOGLYCOSIDE/QUINOLONE", "X"), "aminoglycoside");
  assert.equal(primaryClass("Beta-lactam; Aminoglycoside", ""), "beta-lactam");
  assert.equal(primaryClass("", ""), "other");
});

test("the resistance table gives genes and mutations once per place", () => {
  const hits = resistanceHits(TSV);
  assert.deepEqual(hits.map((x) => [x.gene, x.kind, x.cls, x.chr, x.start, x.end]), [
    ["blaKPC-3", "gene", "carbapenem", "contig_2", 10, 892],
    ["blaSHV-11", "gene", "beta-lactam", "contig_1", 2000, 2861],
    ["aac(6')-Ib-cr5", "gene", "aminoglycoside", "contig_2", 3000, 3600],
    ["gyrA_S83I", "mutation", "quinolone", "contig_1", 4000, 6628],
    ["sul1", "gene", "sulfonamide", null, 0, 0],
  ]);
  assert.equal(hits[0].classText, "BETA-LACTAM / CARBAPENEM");
  assert.equal(hits[1].classText, "BETA-LACTAM");
  assert.deepEqual(resistanceHits(""), []);
});

test("hits grouped by class, in the order given, genes before mutations", () => {
  const hits = resistanceHits(TSV);
  const rank = ["carbapenem", "beta-lactam", "aminoglycoside", "quinolone", "sulfonamide"];
  const groups = groupByClass(hits, (a, b) => rank.indexOf(a) - rank.indexOf(b));
  assert.deepEqual(groups.map((g) => [g.cls, g.hits.map((x) => x.gene), g.contigs]), [
    ["carbapenem", ["blaKPC-3"], ["contig_2"]],
    ["beta-lactam", ["blaSHV-11"], ["contig_1"]],
    ["aminoglycoside", ["aac(6')-Ib-cr5"], ["contig_2"]],
    ["quinolone", ["gyrA_S83I"], ["contig_1"]],
    ["sulfonamide", ["sul1"], []],
  ]);
  assert.deepEqual(groupByClass([]), []);
});

test("MOB-suite's contig report says which contigs are plasmids, and which are circular", () => {
  const text = [
    "sample_id\tmolecule_type\tprimary_cluster_id\tsecondary_cluster_id\tcontig_id\tsize\tgc\tmd5\tcircularity_status\trep_type(s)",
    "KP\tchromosome\t-\t-\tcontig_1 len=5000\t5000\t0.5\tx\tnot tested\t-",
    "KP\tplasmid\tAA123\tAA124\tcontig_2\t1200\t0.5\tx\tcircular\tIncFIB",
  ].join("\n");
  const roles = contigRoles(text);
  assert.deepEqual(roles.get("contig_1"), { plasmid: false, chromosome: true, cluster: "", circular: null, size: 5000 });
  assert.deepEqual(roles.get("contig_2"), { plasmid: true, chromosome: false, cluster: "AA123", circular: true, size: 1200 });
  const flye = flyeCircular("#seq_name\tlength\tcov.\tcirc.\trepeat\tmult.\talt_group\tgraph_path\ncontig_1\t5000\t40\tY\tN\t1\t*\t1\ncontig_2\t900\t80\tN\tN\t2\t*\t2\n");
  assert.deepEqual([...flye], [["contig_1", true]]);
});

test("small helpers: short contig names, ring offsets", () => {
  assert.equal(shortContig("NODE_12_length_5321_cov_20.1"), "NODE_12");
  assert.equal(shortContig("contig_3"), "contig_3");
  const r = ringOffsets([{ name: "a", length: 10 }, { name: "b", length: 5 }]);
  assert.deepEqual([...r.offsets], [["a", 0], ["b", 10]]);
  assert.equal(r.total, 15);
});

test("the window around a gene stays on its contig", () => {
  const genes = [{ start: 0, end: 900 }, { start: 5000, end: 6000 }, { start: 30000, end: 31000 }];
  const w = geneWindow({ chr: "c", start: 5000, end: 6000 }, 100000, genes);
  assert.deepEqual([w.chr, w.start, w.end, w.genes.length], ["c", 0, 12000, 2]);
  const mid = geneWindow({ chr: "c", start: 50000, end: 51000 }, 100000, genes);
  assert.deepEqual([mid.start, mid.end, mid.genes.length], [44500, 56500, 0]);
  const end = geneWindow({ chr: "c", start: 99000, end: 99800 }, 100000);
  assert.deepEqual([end.start, end.end], [88000, 100000]);
  const short = geneWindow({ chr: "c", start: 100, end: 800 }, 3000);
  assert.deepEqual([short.start, short.end], [0, 3000]);
});

test("label angles are spread apart and stay in their order", () => {
  const out = spreadAngles([1, 1.01, 1.02, 3], 0.2);
  assert.ok(out[1] - out[0] >= 0.2 - 1e-6 && out[2] - out[1] >= 0.2 - 1e-6);
  assert.ok(Math.abs(out[1] - 1.01) < 0.01, "the middle one stays near its place");
  assert.equal(out[3], 3);
  assert.deepEqual(spreadAngles([2], 0.5), [2]);
  const many = spreadAngles(Array.from({ length: 10 }, () => 0), 1);
  assert.ok(many.every((a) => Number.isFinite(a)));
});

test("the sentence says only what the hits show", () => {
  const hits = resistanceHits(TSV);
  const rank = ["carbapenem", "beta-lactam", "aminoglycoside", "quinolone", "sulfonamide"];
  const groups = groupByClass(hits, (a, b) => rank.indexOf(a) - rank.indexOf(b));
  const place = (chr) => ({ label: chr, plasmid: chr === "contig_2" });
  assert.equal(resistanceSentence(groups, place),
    "4 genes and 1 point mutation linked to resistance in 5 drug classes, among them carbapenem, beta-lactam and aminoglycoside. They are spread over 2 contigs.");
  const two = groupByClass(hits.filter((x) => x.chr === "contig_2"));
  assert.equal(resistanceSentence(two, place), "2 genes linked to aminoglycoside and carbapenem resistance. All of them sit on contig_2, a plasmid.");
  const one = groupByClass(hits.slice(1, 2));
  assert.equal(resistanceSentence(one, place), "1 gene linked to beta-lactam resistance. It sits on contig_1.");
  const most = groupByClass([...hits.slice(0, 3), { ...hits[0], gene: "x", start: 50 }]);
  assert.match(resistanceSentence(most, place), /Most \(3 of 4\) sit on contig_2, a plasmid\.$/);
  assert.equal(resistanceSentence([]), "");
});
