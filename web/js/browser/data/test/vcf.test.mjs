// vcf.js against the native bcftools, on Snippy's VCFs from the build cache and on
// `bcftools mpileup | bcftools call` output made here from Snippy's BAM.
//   node web/js/browser/data/test/vcf.test.mjs
import assert from "node:assert/strict";
import { readFileSync, existsSync, copyFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { join } from "node:path";
import { openVcf, parseVcf, queryVcf } from "../vcf.js";
import { test, summary, cached, first, blobOf, tmp, run, BCFTOOLS } from "./common.mjs";

const dir = tmp();
const snippy = first(cached("snippy-native"), cached("test-snippy-node/native/sample"));
const bcf = (...args) => run(BCFTOOLS, args);
const numOrNull = (s) => (s === "." ? null : Number(s));

// every record of a VCF as bcftools reads it
function bcftoolsRecords(path, fields) {
  const fmt = "%CHROM\\t%POS\\t%ID\\t%REF\\t%ALT\\t%QUAL\\t%FILTER" + fields.map((f) => "\\t" + f).join("") + "\\n";
  return bcf("query", "-f", fmt, path).split("\n").filter(Boolean).map((l) => l.split("\t"));
}

function sameAsBcftools(vcf, rows, label) {
  assert.equal(vcf.records.length, rows.length, `${label}: ${vcf.records.length} records, bcftools has ${rows.length}`);
  for (const [i, r] of vcf.records.entries()) {
    const [chr, pos, id, ref, alt, qual, filter] = rows[i];
    const where = `${label} ${chr}:${pos}`;
    assert.equal(r.chr, chr, where);
    assert.equal(r.pos, +pos - 1, where);
    assert.equal(r.id, id === "." ? null : id, where);
    assert.equal(r.ref, ref, where);
    assert.deepEqual(r.alts, alt === "." ? [] : alt.split(","), where);
    if (qual === ".") assert.equal(r.qual, null, where);
    else assert.ok(Math.abs(r.qual - +qual) <= 1e-4 * Math.max(1, Math.abs(+qual)), `${where} QUAL ${r.qual} vs ${qual}`);
    assert.equal(r.filter, filter === "." ? null : filter, where);
    assert.equal(r.end, r.pos + ref.length, where);
  }
}

await test("Snippy snps.vcf: records, types and read counts as bcftools reads them", async () => {
  if (!snippy || !BCFTOOLS) return "skip";
  const path = join(snippy, "snps.vcf");
  const vcf = await openVcf(await blobOf(path));
  const rows = bcftoolsRecords(path, ["%INFO/TYPE", "%INFO/DP", "%INFO/AO", "%INFO/RO", "[%GT\\t%DP\\t%AO\\t%RO]"]);
  sameAsBcftools(vcf, rows, "snps.vcf");
  const types = {};
  for (const [i, r] of vcf.records.entries()) {
    const [, , , , , , , type, dp, ao, ro, gt, sdp, sao, sro] = rows[i];
    assert.equal(r.type, type.split(",")[0]);
    assert.equal(r.info.DP, +dp);
    assert.deepEqual(r.info.AO, ao.split(",").map(Number));
    assert.equal(r.info.RO, +ro);
    assert.deepEqual(r.info.TYPE, type.split(","));
    assert.equal(r.sample.GT, gt);
    assert.deepEqual(r.genotype, {
      gt, dp: +sdp, ro: +sro, ao: sao.split(",").map(Number),
      af: sao.split(",").map((a) => +a / (+sro + sao.split(",").reduce((x, y) => x + +y, 0))),
    });
    types[r.type] = (types[r.type] || 0) + 1;
  }
  assert.deepEqual(vcf.samples, bcf("query", "-l", path).trim().split("\n"));
  const fai = readFileSync(join(snippy, "ref.fa.fai"), "utf8").trim().split("\n").map((l) => l.split("\t"));
  assert.deepEqual(vcf.contigs, fai.map((c) => ({ name: c[0], length: +c[1] })));
  assert.equal(vcf.info.AO.number, "A");
  assert.equal(vcf.format.DP.type, "Integer");
  // Snippy's own table lists the same variants
  const tab = readFileSync(join(snippy, "snps.tab"), "utf8").trim().split("\n").slice(1).map((l) => l.split("\t"));
  assert.equal(tab.length, vcf.records.length);
  for (const [i, t] of tab.entries()) assert.deepEqual([vcf.records[i].pos + 1, vcf.records[i].type, vcf.records[i].ref, vcf.records[i].alts[0]], [+t[1], t[2], t[3], t[4]]);
  return JSON.stringify(types);
});

await test("the same VCF bgzipped, gzipped, with CRLF line ends", async () => {
  if (!snippy) return "skip";
  const text = readFileSync(join(snippy, "snps.vcf"), "utf8");
  const plain = parseVcf(text);
  const strip = (v) => JSON.stringify(v.records);
  assert.equal(strip(await openVcf(await blobOf(join(snippy, "snps.vcf.gz")))), strip(plain));
  assert.equal(strip(await openVcf(new Blob([gzipSync(text)]))), strip(plain));
  assert.equal(strip(parseVcf(text.replace(/\n/g, "\r\n"))), strip(plain));
});

await test("Snippy snps.raw.vcf (freebayes, every INFO field)", async () => {
  if (!snippy || !BCFTOOLS) return "skip";
  const path = join(snippy, "snps.raw.vcf");
  const vcf = await openVcf(await blobOf(path));
  const rows = bcftoolsRecords(path, ["%INFO/AF", "%INFO/MQM", "%INFO/CIGAR", "%INFO/SAF", "[%GT\\t%AD]"]);
  sameAsBcftools(vcf, rows, "snps.raw.vcf");
  for (const [i, r] of vcf.records.entries()) {
    const [, , , , , , , af, mqm, cigar, saf, gt, ad] = rows[i];
    assert.deepEqual(r.info.AF, af.split(",").map(Number));
    assert.deepEqual(r.info.MQM, mqm.split(",").map(Number));
    assert.deepEqual(r.info.CIGAR, cigar.split(","));
    assert.deepEqual(r.info.SAF, saf.split(",").map(Number));
    assert.equal(r.genotype.gt, gt);
    assert.deepEqual(r.sample.AD, ad.split(",").map(numOrNull));
    assert.equal(r.alts.length, r.genotype.ao.length);
  }
  return `${vcf.records.length} records`;
});

let callPath = null;
await test("bcftools mpileup | call output: variants, and every site of a window", async () => {
  if (!snippy || !BCFTOOLS) return "skip";
  const fai = readFileSync(join(snippy, "ref.fa.fai"), "utf8").split("\t");
  const chr = fai[0];
  const pile = join(dir, "pile.bcf");
  run(BCFTOOLS, ["mpileup", "-f", join(snippy, "ref.fa"), "-r", `${chr}:1-400000`, "-a", "AD,DP", "-O", "u", "-o", pile, join(snippy, "snps.bam")]);
  callPath = join(dir, "call.vcf");
  run(BCFTOOLS, ["call", "-mv", "--ploidy", "1", "-o", callPath, pile]);
  const vcf = await openVcf(await blobOf(callPath));
  const rows = bcftoolsRecords(callPath, ["%TYPE", "%INFO/DP", "%INFO/DP4", "%INFO/MQ", "[%GT\\t%AD]"]);
  sameAsBcftools(vcf, rows, "bcftools call -mv");
  assert.ok(vcf.records.length > 10);
  for (const [i, r] of vcf.records.entries()) {
    const [, , , ref, alt, , , type, dp, dp4, mq, gt, ad] = rows[i];
    assert.equal(r.info.DP, +dp);
    assert.deepEqual(r.info.DP4, dp4.split(",").map(Number));
    assert.equal(r.info.MQ, numOrNull(mq));
    assert.equal(r.genotype.gt, gt);
    const counts = ad.split(",").map(Number);
    assert.deepEqual([r.genotype.ro, r.genotype.ao], [counts[0], counts.slice(1)]);
    assert.ok(r.genotype.af.every((f) => f >= 0 && f <= 1));
    // bcftools' own %TYPE says SNP / MNP / INDEL / ...
    const mine = { snp: "SNP", mnp: "MNP", ins: "INDEL", del: "INDEL", complex: "OTHER" }[r.type];
    if (type !== "OTHER" && !type.includes(",")) assert.equal(mine, type, `${ref}>${alt}`);
    if (r.info.INDEL) assert.ok(r.type === "ins" || r.type === "del" || r.type === "complex");
  }
  // without -v: every site, most of them with no ALT
  const allPath = join(dir, "all.vcf");
  run(BCFTOOLS, ["call", "-m", "--ploidy", "1", "-t", `${chr}:5000-9000`, "-o", allPath, pile]);
  const all = await openVcf(await blobOf(allPath));
  sameAsBcftools(all, bcftoolsRecords(allPath, []), "bcftools call -m");
  assert.ok(all.records.filter((r) => r.type === "ref" && r.alts.length === 0).length > 3000);
  // no FORMAT AD here, so the counts come from DP4
  const noAd = join(dir, "noad.vcf");
  run(BCFTOOLS, ["annotate", "-x", "FORMAT/AD", "-o", noAd, callPath]);
  const v2 = await openVcf(await blobOf(noAd));
  for (const r of v2.records) {
    const d = r.info.DP4;
    assert.deepEqual([r.genotype.ro, r.genotype.ao], [d[0] + d[1], [d[2] + d[3]]]);
  }
  return `${vcf.records.length} variants, ${all.records.length} sites`;
});

await test("region queries = bcftools view -r, including deletions that reach into the region", async () => {
  if (!snippy || !BCFTOOLS) return "skip";
  let gz = join(snippy, "snps.vcf.gz");
  if (!existsSync(gz + ".csi") && !existsSync(gz + ".tbi")) {
    gz = join(dir, "snps.vcf.gz");
    copyFileSync(join(snippy, "snps.vcf.gz"), gz);
    run(BCFTOOLS, ["index", gz]);
  }
  const vcf = await openVcf(await blobOf(gz));
  const chr = vcf.contigs[0].name;
  const L = vcf.contigs[0].length;
  const regions = [[0, L], [0, 1], [L - 1, L], [0, 100000], [1000000, 1300000], [2000000, 2000001]];
  for (const r of vcf.records.filter((x) => x.ref.length > 1).slice(0, 12)) {
    regions.push([r.pos + 1, r.pos + 2], [r.end - 1, r.end], [r.end, r.end + 1], [r.pos - 1, r.pos], [r.pos, r.pos + 1]);
  }
  for (const r of vcf.records.slice(0, 40)) regions.push([r.pos, r.pos + 1], [r.pos + 1, r.pos + 500]);
  let hits = 0;
  for (const [s, e] of regions) {
    const theirs = bcf("view", "-H", "--regions-overlap", "1", "-r", `${chr}:${s + 1}-${e}`, gz).split("\n").filter(Boolean).map((l) => l.split("\t").slice(0, 5).join(" "));
    const mine = queryVcf(vcf, chr, s, e).map((r) => [r.chr, r.pos + 1, r.id ?? ".", r.ref, r.alts.join(",")].join(" "));
    assert.deepEqual(mine, theirs, `${chr}:${s + 1}-${e}`);
    hits += mine.length;
  }
  assert.deepEqual(vcf.query("nope", 0, 1e9), []);
  const third = vcf.records[2];
  assert.equal(vcf.next(chr, vcf.records[1].pos), third);
  assert.equal(vcf.prev(chr, third.pos), vcf.records[1]);
  assert.equal(vcf.prev(chr, vcf.records[0].pos), null);
  assert.equal(vcf.next(chr, vcf.records.at(-1).pos), null);
  return `${regions.length} regions, ${hits} hits`;
});

await test("hand-made cases: several ALTs, no sample, flags, symbolic ALT, unsorted input, BCF", async () => {
  const text = [
    "##fileformat=VCFv4.2",
    "##contig=<ID=chr2,length=5000>",
    "##contig=<ID=chr1,length=9000>",
    '##INFO=<ID=DP,Number=1,Type=Integer,Description="Depth, total">',
    '##INFO=<ID=AF,Number=A,Type=Float,Description="Allele frequency">',
    '##INFO=<ID=DB,Number=0,Type=Flag,Description="In dbSNP">',
    '##INFO=<ID=END,Number=1,Type=Integer,Description="End">',
    '##INFO=<ID=ANN,Number=.,Type=String,Description="Annotation: \'a | b\', with a comma">',
    "#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO",
    "chr1\t500\trs1\tA\tG,T\t50\tPASS\tDP=20;AF=0.25,0.5;DB;ANN=G|missense,T|stop;XX=7",
    "chr1\t100\t.\tACGT\tA\t.\tq10;s50\tDP=.",
    "chr1\t100\t.\tA\tAGG\t9.5\t.\t.",
    "chr2\t10\t.\tN\t<DEL>\t.\tPASS\tEND=400",
    "chr3\t7\t.\tAT\tGC\t3\tPASS\tDP=4",
    "chr3\t9\t.\tATG\tCA\t3\tPASS\tDP=4",
  ].join("\n");
  const vcf = parseVcf(text);
  assert.deepEqual(vcf.contigs, [{ name: "chr2", length: 5000 }, { name: "chr1", length: 9000 }, { name: "chr3", length: null }]);
  assert.deepEqual(vcf.samples, []);
  assert.deepEqual(vcf.records.map((r) => `${r.chr}:${r.pos}:${r.type}`), ["chr2:9:sv", "chr1:99:del", "chr1:99:ins", "chr1:499:snp", "chr3:6:mnp", "chr3:8:complex"]);
  const multi = vcf.records[3];
  assert.deepEqual(multi.info, { DP: 20, AF: [0.25, 0.5], DB: true, ANN: ["G|missense", "T|stop"], XX: "7" });
  assert.deepEqual(multi.genotype, { gt: null, dp: 20, ro: null, ao: null, af: [0.25, 0.5] });
  assert.equal(multi.sample, null);
  assert.deepEqual([vcf.records[1].qual, vcf.records[1].filter, vcf.records[1].info.DP, vcf.records[1].end], [null, "q10;s50", null, 103]);
  assert.equal(vcf.records[0].end, 400);
  assert.deepEqual(vcf.query("chr2", 300, 301).length, 1);
  assert.deepEqual(vcf.query("chr1", 101, 102).map((r) => r.type), ["del"]);
  assert.equal(vcf.info.ANN.description, "Annotation: 'a | b', with a comma");
  assert.throws(() => parseVcf("just some text\nthat is not a VCF\n"), /not a VCF/);
  if (BCFTOOLS && callPath) {
    const b = join(dir, "x.bcf");
    run(BCFTOOLS, ["view", "-O", "b", "-o", b, callPath]);
    await assert.rejects(openVcf(await blobOf(b)), /BCF \(binary\)/);
  }
});

summary("vcf.test");
