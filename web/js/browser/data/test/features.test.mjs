// features.js on Bakta's real GFF3 and GenBank output (build cache), on BED files
// from the cache, and on small hand-written NCBI RefSeq-style GFF3 / GenBank / BED12
// texts (no RefSeq download is in the cache; the fixtures follow NCBI's layout:
// gene -> CDS with the product on the CDS, a pseudogene's CDS in two parts under
// one ID, gene -> tRNA -> exon).
//   node web/js/browser/data/test/features.test.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { parseFeatures, openFeatures, parseBed, featureFormat } from "../features.js";
import { buildIntervalIndex } from "../intervals.js";
import { test, summary, cached, first, blobOf } from "./common.mjs";

const rnd = (() => { let s = 7; return () => (s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff; })();
const brute = (items, s, e) => items.filter((f) => f.start < e && Math.max(f.end, f.start + 1) > s);

await test("interval index = brute force, with very long and zero-length items", () => {
  const items = [];
  for (let i = 0; i < 3000; i++) { const s = Math.floor(rnd() * 100000); items.push({ start: s, end: s + Math.floor(rnd() * 400), i }); }
  items.push({ start: 0, end: 100000, i: -1 }, { start: 50000, end: 99000, i: -2 }, { start: 777, end: 777, i: -3 });
  const idx = buildIntervalIndex(items);
  for (let k = 0; k < 2000; k++) {
    const s = Math.floor(rnd() * 100000), e = s + 1 + Math.floor(rnd() * (k % 10 ? 300 : 30000));
    const want = brute(idx.items, s, e);
    assert.deepEqual(idx.query(s, e), want);
    assert.equal(idx.count(s, e), want.length);
  }
  assert.deepEqual(idx.query(5, 5), []);
  assert.equal(idx.next(99999.5), null);
  assert.equal(idx.prev(0), null);
  assert.equal(idx.next(776).start, 777);
  assert.equal(buildIntervalIndex([]).query(0, 10).length, 0);
});

const baktaGff = first(cached("bakta-native-full/mg1655.gff3"), cached("test-bakta-node/native/genome.gff3"));
const baktaGbk = first(cached("bakta-native-full/mg1655.gbff"), cached("test-bakta-node/native/genome.gbff"));
let gffSet = null;

await test("Bakta GFF3 (with ##FASTA): every row, parents, lengths, embedded sequence", async () => {
  if (!baktaGff) return "skip";
  const text = readFileSync(baktaGff, "utf8");
  const t = performance.now();
  gffSet = await openFeatures(await blobOf(baktaGff), "mg1655.gff3");
  const ms = performance.now() - t;
  // the rows of the file, counted without the parser
  const rows = text.slice(0, text.indexOf("\n##FASTA")).split("\n").filter((l) => l && l[0] !== "#").map((l) => l.split("\t"));
  const types = {};
  for (const r of rows) if (r[2] !== "region") types[r[2]] = (types[r[2]] || 0) + 1;
  assert.deepEqual(gffSet.types, types);
  assert.equal(gffSet.all.length, rows.length - rows.filter((r) => r[2] === "region").length);
  const regions = rows.filter((r) => r[2] === "region");
  assert.deepEqual(gffSet.contigs, regions.map((r) => ({ name: r[0], length: +r[4] })));
  // coordinates and attributes of every row
  const byId = new Map(rows.map((r) => [/ID=([^;]+)/.exec(r[8])[1], r]));
  for (const f of gffSet.all) {
    const r = byId.get(f.id);
    assert.deepEqual([f.chr, f.start, f.end, f.type], [r[0], +r[3] - 1, +r[4], r[2]], f.id);
    assert.equal(f.strand, r[6] === "+" || r[6] === "-" ? r[6] : ".");
    assert.equal(f.attributes.ID, f.id);
  }
  // CRISPR arrays hold their repeats and spacers; nothing else has a parent
  const withParent = rows.filter((r) => /Parent=/.test(r[8])).length;
  assert.equal(gffSet.all.length - gffSet.features.length, withParent);
  for (const f of gffSet.features.filter((x) => x.type === "CRISPR")) {
    assert.ok(f.children.length > 2);
    assert.ok(f.children.every((c) => c.parent === f.id && c.start >= f.start && c.end <= f.end && /^crispr-/.test(c.type)));
    assert.equal(gffSet.get(f.children[0].id), f.children[0]);
  }
  assert.ok(withParent > 0);
  // sorted, per contig
  for (let i = 1; i < gffSet.features.length; i++) {
    const a = gffSet.features[i - 1], b = gffSet.features[i];
    assert.ok(a.chr !== b.chr || a.start <= b.start);
  }
  // escapes are decoded
  const crispr = gffSet.features.find((x) => x.type === "CRISPR");
  assert.ok(crispr.product.includes(", consensus"));
  // the embedded FASTA
  assert.ok(gffSet.fasta.startsWith(">" + regions[0][0]));
  assert.equal(gffSet.fasta.split("\n").slice(1).join("").replace(/>.*/s, "").length >= +regions[0][4], true);
  // labels: the gene name when there is one, never the long product
  const named = gffSet.features.find((f) => f.gene);
  assert.equal(named.label, named.gene);
  const anon = gffSet.features.find((f) => f.type === "CDS" && !f.gene);
  assert.equal(anon.label, anon.locusTag);
  return `${gffSet.all.length} features parsed and indexed in ${ms.toFixed(0)} ms`;
});

await test("Bakta GFF3: region queries = brute force; next / prev; type filter", () => {
  if (!gffSet) return "skip";
  const chr = gffSet.contigs[0].name;
  const L = gffSet.contigs[0].length;
  const mine = gffSet.features.filter((f) => f.chr === chr);
  const regions = [[0, 1], [0, 5000], [L - 3000, L], [L - 1, L], [0, L]];
  for (let k = 0; k < 500; k++) { const s = Math.floor(rnd() * L); regions.push([s, s + 1 + Math.floor(rnd() * (k % 5 ? 20000 : 500000))]); }
  let t = performance.now();
  let hits = 0;
  for (const [s, e] of regions) hits += gffSet.query(chr, s, e).length;
  t = performance.now() - t;
  for (const [s, e] of regions) assert.deepEqual(gffSet.query(chr, s, e), brute(mine, s, e), `${s}-${e}`);
  assert.deepEqual(gffSet.query(chr, 0, L, { types: ["tRNA"] }), mine.filter((f) => f.type === "tRNA"));
  assert.deepEqual(gffSet.query("nope", 0, 10), []);
  const f = mine[100];
  assert.equal(gffSet.next(chr, mine[99].start).start > mine[99].start, true);
  assert.equal(gffSet.prev(chr, f.start).start < f.start, true);
  return `${regions.length} queries, ${hits} hits, ${(t * 1000 / regions.length).toFixed(1)} us each`;
});

await test("Bakta GFF3: search ranks exact > prefix > substring", () => {
  if (!gffSet) return "skip";
  const gene = gffSet.features.find((f) => f.gene && f.gene.length === 4 && gffSet.features.filter((g) => g.gene.toLowerCase().startsWith(f.gene.slice(0, 3).toLowerCase())).length > 2);
  const exact = gffSet.search(gene.gene.toUpperCase());
  assert.deepEqual([exact[0].feature, exact[0].match, exact[0].field, exact[0].value], [gene, "exact", "gene", gene.gene]);
  const stem = gene.gene.slice(0, 3);
  const res = gffSet.search(stem, 5000);
  const order = { exact: 0, prefix: 1, substring: 2 };
  for (let i = 1; i < res.length; i++) assert.ok(order[res[i - 1].match] <= order[res[i].match]);
  const prefixes = res.filter((r) => r.match === "prefix" && r.field === "gene");
  assert.ok(prefixes.length > 2 && prefixes.every((r) => r.feature.gene.toLowerCase().startsWith(stem.toLowerCase())));
  // everything that contains the text is found, nothing else
  const want = gffSet.features.filter((f) => [f.gene, f.name, f.locusTag, f.id, f.product].some((v) => v.toLowerCase().includes(stem.toLowerCase())));
  assert.equal(res.length, want.length);
  assert.deepEqual(new Set(res.map((r) => r.feature)), new Set(want));
  // gene-name prefixes come before products that merely contain the text
  const firstProduct = res.findIndex((r) => r.field === "product" && r.match === "substring");
  const lastGenePrefix = res.findLastIndex((r) => r.field === "gene" && r.match === "prefix");
  if (firstProduct >= 0) assert.ok(lastGenePrefix < firstProduct);
  // locus tags, products, several words, limits
  const tag = gffSet.features[1234].locusTag;
  assert.equal(gffSet.search(tag)[0].feature, gffSet.features[1234]);
  assert.equal(gffSet.search(tag.slice(0, -2)).every((r) => r.match === "prefix" && r.field === "locusTag"), true);
  const words = gffSet.search("synthase threonine");
  assert.ok(words.length > 0 && words.every((r) => /synthase/i.test(r.feature.product) && /threonine/i.test(r.feature.product)));
  assert.equal(gffSet.search("trna", 7).length, 7);
  assert.deepEqual(gffSet.search("   "), []);
  assert.deepEqual(gffSet.search("zzzzqqqq"), []);
  let t = performance.now();
  for (let i = 0; i < 50; i++) gffSet.search("transport");
  t = (performance.now() - t) / 50;
  return `"${stem}": ${res.length} hits; a search takes ${t.toFixed(2)} ms`;
});

await test("Bakta GenBank = Bakta GFF3 (same annotation, two formats)", async () => {
  if (!baktaGbk || !gffSet) return "skip";
  const set = await openFeatures(await blobOf(baktaGbk), "mg1655.gbff");
  assert.equal(set.format, "genbank");
  assert.deepEqual(set.contigs, gffSet.contigs);
  const key = (f) => `${f.chr}:${f.start}-${f.end}${f.strand}`;
  for (const type of ["CDS", "tRNA", "rRNA", "tmRNA"]) {
    const a = set.all.filter((f) => f.type === type).map(key).sort();
    const b = gffSet.all.filter((f) => f.type === type).map(key).sort();
    assert.deepEqual(a, b, type);
  }
  // locus tags, genes and products agree feature by feature
  const byTag = new Map(gffSet.features.filter((f) => f.type === "CDS").map((f) => [f.locusTag, f]));
  // GenBank wraps long values, and a wrapped word cannot always be told from two
  // words: a few products may differ from the GFF3 by one space, nothing more
  let n = 0, spaces = 0;
  for (const f of set.features.filter((x) => x.type === "CDS")) {
    const g = byTag.get(f.locusTag);
    assert.deepEqual([f.gene, f.start, f.end], [g.gene, g.start, g.end], f.locusTag);
    if (f.product !== g.product) { spaces++; assert.equal(f.product.replace(/ /g, ""), g.product.replace(/ /g, ""), f.locusTag); }
    n++;
  }
  assert.ok(spaces <= n / 1000, `${spaces} products differ by a space`);
  // the sequence is the one in the GFF3
  const seq = (fa) => fa.replace(/^>.*$/gm, "").replace(/\s+/g, "").toUpperCase();
  assert.equal(seq(set.fasta), seq(gffSet.fasta));
  return `${n} CDS compared, ${spaces} products differ by one space`;
});

await test("NCBI RefSeq-style GFF3: gene -> CDS, split CDS as blocks, gene -> tRNA -> exon", async () => {
  const gff = [
    "##gff-version 3",
    "#!gff-spec-version 1.21",
    "##sequence-region NC_000913.3 1 4641652",
    "##species https://www.ncbi.nlm.nih.gov/Taxonomy/Browser/wwwtax.cgi?id=511145",
    "NC_000913.3\tRefSeq\tregion\t1\t4641652\t.\t+\t.\tID=NC_000913.3:1..4641652;Dbxref=taxon:511145;Is_circular=true;Name=ANONYMOUS;gbkey=Src;genome=chromosome;mol_type=genomic DNA;strain=K-12;substrain=MG1655",
    "NC_000913.3\tRefSeq\tgene\t190\t255\t.\t+\t.\tID=gene-b0001;Dbxref=ASAP:ABE-0000006,ECOCYC:EG11277,GeneID:944742;Name=thrL;gbkey=Gene;gene=thrL;gene_biotype=protein_coding;gene_synonym=ECK0001;locus_tag=b0001",
    "NC_000913.3\tRefSeq\tCDS\t190\t255\t.\t+\t0\tID=cds-NP_414542.1;Parent=gene-b0001;Dbxref=UniProtKB/Swiss-Prot:P0AD86,GenBank:NP_414542.1;Name=NP_414542.1;gbkey=CDS;gene=thrL;locus_tag=b0001;orig_transcript_id=gnl|b0001|mrna.NP_414542;product=thr operon leader peptide;protein_id=NP_414542.1;transl_table=11",
    "NC_000913.3\tRefSeq\tgene\t337\t2799\t.\t+\t.\tID=gene-b0002;Name=thrA;gbkey=Gene;gene=thrA;gene_biotype=protein_coding;locus_tag=b0002",
    "NC_000913.3\tRefSeq\tCDS\t337\t2799\t.\t+\t0\tID=cds-NP_414543.1;Parent=gene-b0002;Name=NP_414543.1;gbkey=CDS;gene=thrA;locus_tag=b0002;product=fused aspartate kinase/homoserine dehydrogenase 1;protein_id=NP_414543.1;transl_table=11",
    "NC_000913.3\tRefSeq\tpseudogene\t19811\t20508\t.\t-\t.\tID=gene-b4412;Name=yaaX;gbkey=Gene;gene=yaaX;gene_biotype=protein_coding;locus_tag=b4412;pseudo=true",
    "NC_000913.3\tRefSeq\tCDS\t20233\t20508\t.\t-\t0\tID=cds-b4412;Parent=gene-b4412;Note=pseudogene%2C IS1 interrupted%3B frameshift;gbkey=CDS;gene=yaaX;locus_tag=b4412;pseudo=true;transl_table=11",
    "NC_000913.3\tRefSeq\tCDS\t19811\t20100\t.\t-\t0\tID=cds-b4412;Parent=gene-b4412;Note=pseudogene%2C IS1 interrupted%3B frameshift;gbkey=CDS;gene=yaaX;locus_tag=b4412;pseudo=true;transl_table=11",
    "NC_000913.3\tRefSeq\tgene\t225381\t225457\t.\t+\t.\tID=gene-b0201;Name=ileV;gbkey=Gene;gene=ileV;gene_biotype=tRNA;locus_tag=b0201",
    "NC_000913.3\tRefSeq\ttRNA\t225381\t225457\t.\t+\t.\tID=rna-b0201;Parent=gene-b0201;gbkey=tRNA;gene=ileV;locus_tag=b0201;product=tRNA-Ile",
    "NC_000913.3\tRefSeq\texon\t225381\t225457\t.\t+\t.\tID=exon-b0201-1;Parent=rna-b0201;gbkey=tRNA;product=tRNA-Ile",
    "NC_000913.3\tRefSeq\tmobile_genetic_element\t19796\t20563\t.\t.\t.\tID=id-NC_000913.3:19796..20563;gbkey=mobile_element;mobile_element_type=insertion sequence:IS1A",
    "NC_000913.3\tRefSeq\tCDS\t30000\t30100\t.\t+\t0\tID=cds-orphan;Parent=gene-missing;product=orphan",
    "###",
  ].join("\n") + "\n";
  for (const set of [parseFeatures(gff, "gff3"), await openFeatures(new Blob([gzipSync(gff)]), "GCF_000005845.2_ASM584v2_genomic.gff.gz"), await openFeatures(new Blob([gff]))]) {
    assert.equal(set.format, "gff3");
    assert.deepEqual(set.contigs, [{ name: "NC_000913.3", length: 4641652 }]);
    assert.equal(set.fasta, null);
    assert.deepEqual(set.features.map((f) => f.id), ["gene-b0001", "gene-b0002", "id-NC_000913.3:19796..20563", "gene-b4412", "cds-orphan", "gene-b0201"]);
    const thrL = set.get("gene-b0001");
    assert.deepEqual([thrL.start, thrL.end, thrL.strand, thrL.type, thrL.name, thrL.gene, thrL.locusTag, thrL.label], [189, 255, "+", "gene", "thrL", "thrL", "b0001", "thrL"]);
    assert.equal(thrL.product, "thr operon leader peptide"); // from its CDS
    assert.equal(thrL.children.length, 1);
    const cds = thrL.children[0];
    assert.deepEqual([cds.type, cds.parent, cds.phase, cds.attributes.protein_id, cds.blocks], ["CDS", "gene-b0001", 0, "NP_414542.1", undefined]);
    const pseudo = set.get("gene-b4412");
    assert.equal(pseudo.type, "pseudogene");
    assert.equal(pseudo.children.length, 1);
    assert.deepEqual(pseudo.children[0].blocks, [{ start: 19810, end: 20100 }, { start: 20232, end: 20508 }]);
    assert.deepEqual([pseudo.children[0].start, pseudo.children[0].end, pseudo.children[0].strand], [19810, 20508, "-"]);
    assert.equal(pseudo.product, "pseudogene, IS1 interrupted; frameshift");
    const ileV = set.get("gene-b0201");
    assert.equal(ileV.product, "tRNA-Ile");
    assert.equal(ileV.children[0].children[0].type, "exon");
    assert.deepEqual([ileV.children[0].children[0].gene, ileV.children[0].children[0].locusTag], ["ileV", "b0201"]); // inherited
    assert.equal(set.all.length, 11);
    assert.deepEqual(set.types, { gene: 3, CDS: 4, pseudogene: 1, tRNA: 1, exon: 1, mobile_genetic_element: 1 });
    assert.deepEqual(set.query("NC_000913.3", 20150, 20160).map((f) => f.id), ["id-NC_000913.3:19796..20563", "gene-b4412"]);
    assert.deepEqual(set.search("thr").map((r) => [r.feature.gene, r.match, r.field]), [["thrL", "prefix", "gene"], ["thrA", "prefix", "gene"]]); // same rank and length: genome order
    assert.deepEqual(set.search("b0002").map((r) => [r.feature.id, r.match]), [["gene-b0002", "exact"]]);
    assert.deepEqual(set.search("kinase").map((r) => [r.feature.id, r.match, r.field]), [["gene-b0002", "substring", "product"]]);
    assert.equal(set.search("NP_414543.1").length, 0); // (the gene is listed, not its CDS; protein IDs are attributes)
  }
});

await test("GenBank: join(), complement(join()), several features with one locus tag, two records", () => {
  const gb = [
    "LOCUS       REC1                     120 bp    DNA     linear   BCT 01-JAN-2026",
    "DEFINITION  test.",
    "FEATURES             Location/Qualifiers",
    "     source          1..120",
    '                     /organism="Test"',
    "     gene            10..90",
    '                     /gene="abcD"',
    '                     /locus_tag="T_0001"',
    "     CDS             join(10..30,50..90)",
    '                     /gene="abcD"',
    '                     /locus_tag="T_0001"',
    '                     /product="a very long product name that is continued',
    '                     on the next line"',
    '                     /translation="MKK"',
    "     sig_peptide     10..30",
    '                     /locus_tag="T_0001"',
    "     misc_feature    15..20",
    '                     /locus_tag="T_0001"',
    '                     /note="first"',
    "     misc_feature    60..70",
    '                     /locus_tag="T_0001"',
    '                     /note="second"',
    "     CDS             complement(join(95..100,",
    "                     105..118))",
    '                     /locus_tag="T_0002"',
    '                     /product="minus strand"',
    "     tRNA            <1..>8",
    '                     /product="tRNA-Ala"',
    "ORIGIN",
    "        1 acgtacgtac gtacgtacgt acgtacgtac gtacgtacgt acgtacgtac gtacgtacgt",
    "       61 acgtacgtac gtacgtacgt acgtacgtac gtacgtacgt acgtacgtac gtacgtacgt",
    "//",
    "LOCUS       REC2                      20 bp    DNA     circular BCT 01-JAN-2026",
    "FEATURES             Location/Qualifiers",
    "     CDS             3..11",
    '                     /locus_tag="T_0003"',
    "ORIGIN",
    "        1 ttttttttta aaaaaaaaaa",
    "//",
  ].join("\n") + "\n";
  const set = parseFeatures(gb, "genbank");
  assert.equal(featureFormat("", gb), "genbank");
  assert.deepEqual(set.contigs, [{ name: "REC1", length: 120 }, { name: "REC2", length: 20 }]);
  const cds = set.features.find((f) => f.type === "CDS" && f.locusTag === "T_0001");
  assert.deepEqual([cds.start, cds.end, cds.strand, cds.gene, cds.label], [9, 90, "+", "abcD", "abcD"]);
  assert.deepEqual(cds.blocks, [{ start: 9, end: 30 }, { start: 49, end: 90 }]);
  assert.equal(cds.product, "a very long product name that is continued on the next line");
  const minus = set.features.find((f) => f.locusTag === "T_0002");
  assert.deepEqual([minus.start, minus.end, minus.strand, minus.blocks], [94, 118, "-", [{ start: 94, end: 100 }, { start: 104, end: 118 }]]);
  // the two misc_features of one locus tag stay two features
  const misc = set.features.filter((f) => f.type === "misc_feature");
  assert.deepEqual(misc.map((f) => [f.start, f.end, f.blocks, f.attributes.note]), [[14, 20, undefined, "first"], [59, 70, undefined, "second"]]);
  assert.equal(new Set(set.all.map((f) => f.id)).size, set.all.length);
  assert.deepEqual(set.features.filter((f) => f.type === "tRNA").map((f) => [f.start, f.end, f.product]), [[0, 8, "tRNA-Ala"]]);
  assert.equal(set.features.some((f) => f.type === "gene" || f.type === "source"), false); // the gene duplicates its CDS
  assert.deepEqual(set.query("REC2", 0, 20).map((f) => [f.start, f.end, f.locusTag]), [[2, 11, "T_0003"]]);
  assert.ok(set.fasta.startsWith(">REC1\nACGTACGT".toLowerCase()) || set.fasta.toUpperCase().startsWith(">REC1\nACGTACGT"));
});

await test("BED: 3, 6 and 12 columns, track lines, real BED files from the cache", async () => {
  const bed = [
    "browser position chr1:1-1000",
    'track name="test" description="a track"',
    "# a comment",
    "chr1\t100\t200",
    "chr1\t150\t400\tfeatB\t960\t-",
    "chr1\t1000\t5000\tgeneC\t0\t+\t1200\t4800\t255,0,0\t3\t100,200,300\t0,1500,3700",
    "chr2\t0\t10\t.\t.\t.",
    "chr1\t50\t60\tspaced name",
  ].join("\n") + "\n";
  const set = parseFeatures(bed, "bed");
  assert.equal(set.format, "bed");
  assert.deepEqual(set.features.map((f) => [f.chr, f.start, f.end, f.name, f.strand, f.score]), [
    ["chr1", 50, 60, "spaced name", ".", null], ["chr1", 100, 200, "", ".", null], ["chr1", 150, 400, "featB", "-", 960],
    ["chr1", 1000, 5000, "geneC", "+", 0], ["chr2", 0, 10, "", ".", null],
  ]);
  const c = set.features[3];
  assert.deepEqual(c.blocks, [{ start: 1000, end: 1100 }, { start: 2500, end: 2700 }, { start: 4700, end: 5000 }]);
  assert.deepEqual(c.attributes, { score: "0", thickStart: "1200", thickEnd: "4800", itemRgb: "255,0,0" });
  assert.deepEqual(set.query("chr1", 199, 200).map((f) => f.name), ["", "featB"]);
  assert.deepEqual(set.search("geneC").map((r) => r.match), ["exact"]);
  assert.deepEqual(set.contigs, [{ name: "chr1", length: null }, { name: "chr2", length: null }]);
  assert.equal(parseBed("chr1 5 9 x\n")[0].name, "x"); // spaces instead of tabs
  let n = 0;
  for (const path of [cached("snippy-native/snps.bed"), cached("test-refasm-node/native/kleb/kleb.placement.bed"), cached("test-refasm-node/native/ont/ont.changes.bed")]) {
    if (!path) continue;
    const lines = readFileSync(path, "utf8").split("\n").filter((l) => l && !l.startsWith("#") && !l.startsWith("track"));
    const real = await openFeatures(await blobOf(path), path);
    assert.equal(real.features.length, lines.length, path);
    const want = lines.map((l) => l.split("\t")).map((x) => `${x[0]}:${x[1]}-${x[2]}`).sort();
    assert.deepEqual(real.features.map((f) => `${f.chr}:${f.start}-${f.end}`).sort(), want);
    n += lines.length;
  }
  return `${n} real BED lines`;
});

await test("formats: detection, GTF refused, unknown refused", async () => {
  assert.equal(featureFormat("x.gff3"), "gff3");
  assert.equal(featureFormat("x.gff.gz"), "gff3");
  assert.equal(featureFormat("x.gbk"), "genbank");
  assert.equal(featureFormat("x.bed"), "bed");
  assert.equal(featureFormat("", "chr1\t1\t2\n"), "bed");
  assert.equal(featureFormat("", "c\tsrc\tCDS\t1\t9\t.\t+\t0\tID=x\n"), "gff3");
  const gtf = 'chr1\tsrc\texon\t1\t9\t.\t+\t.\tgene_id "g1"; transcript_id "t1";\n';
  assert.throws(() => parseFeatures(gtf, "gff3"), /GTF/);
  await assert.rejects(openFeatures(new Blob(["hello world\n"]), "notes.txt"), /not an annotation file/);
  assert.throws(() => parseFeatures("", "wig"), /unknown annotation format/);
});

summary("features.test");
