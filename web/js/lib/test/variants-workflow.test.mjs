// The parts of the variants tool (web/js/workflows/snippy.js) that need no page:
// which files are what, the reference made from a GenBank or GFF3 file, and the
// command line for each read type.
//   node web/js/lib/test/variants-workflow.test.mjs
import assert from "node:assert/strict";
import { snippy, classifyInputs, prepareReference, READ_TYPES } from "../../workflows/snippy.js";

let passed = 0;
const test = async (name, fn) => {
  try { await fn(); passed++; } catch (e) { console.error(`FAIL ${name}\n`, e); process.exitCode = 1; }
};

const SEQ = "TTGACATTTAATGGCTCTGAAAGAACAGTTTGGCTAACCGGTTAACC";
const GENBANK = `LOCUS       ctg1                      47 bp    DNA     linear   BCT 01-JAN-2026
FEATURES             Location/Qualifiers
     CDS             11..37
                     /gene="geneA"
                     /locus_tag="T_0001"
                     /product="protein A"
ORIGIN
        1 ${SEQ.toLowerCase().match(/.{1,10}/g).join(" ")}
//
`;
const GFF = `##gff-version 3\nctg1\tt\tCDS\t11\t37\t.\t+\t0\tID=T_0001;locus_tag=T_0001;gene=geneA;product=protein A\n`;
const file = (name, text) => new File([text], name);
const gz = async (name, text) => new File([await new Response(new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"))).blob()], name);

await test("files", () => {
  const c = classifyInputs(["s_R1.fastq.gz", "s_R2.fastq.gz", "ref.gbk", "genes.gff3", "ref.fna"]);
  assert.deepEqual([c.ref, c.genbank, c.gff, c.reads], ["ref.fna", "ref.gbk", "genes.gff3", ["s_R1.fastq.gz", "s_R2.fastq.gz"]]);
  assert.equal(classifyInputs(["x.gbff.gz"]).genbank, "x.gbff.gz");
});

await test("reference from GenBank (plain and gzipped)", async () => {
  for (const f of [file("my ref.gbk", GENBANK), await gz("my ref.gbk.gz", GENBANK)]) {
    const r = await prepareReference([file("reads.fastq", ""), f]);
    assert.equal(r.given, false);
    assert.equal(r.refFile.name, "my_ref.ref.fa");
    assert.equal((await r.refFile.text()).toUpperCase(), `>CTG1\n${SEQ}\n`); // (the caller's driver makes it upper case)
    assert.equal(r.annotation.features.length, 1);
    assert.match(r.gffText, /^ctg1\tGenBank\tCDS\t11\t37/m);
  }
  await assert.rejects(prepareReference([file("empty.gbk", GENBANK.replace(/ORIGIN[^]*/, "//\n"))]), /no sequence/);
});

await test("reference from FASTA + GFF3, GFF3 with ##FASTA, FASTA alone", async () => {
  let r = await prepareReference([file("ref.fa", `>ctg1 x\n${SEQ}\n`), file("genes.gff3", GFF)]);
  assert.deepEqual([r.given, r.refFile.name, r.annotation.features.length, r.warning], [true, "ref.fa", 1, ""]);
  r = await prepareReference([file("genes.gff3", GFF + `##FASTA\n>ctg1\n${SEQ}\n`)]);
  assert.deepEqual([r.given, r.refFile.name, await r.refFile.text()], [false, "genes.ref.fa", `>ctg1\n${SEQ}\n`]);
  r = await prepareReference([file("other.fa", `>contig_9\n${SEQ}\n`), file("genes.gff3", GFF)]);
  assert.equal(r.annotation, null);
  assert.match(r.warning, /do not match/);
  await assert.rejects(prepareReference([file("genes.gff3", GFF)]), /no sequence/);
  r = await prepareReference([file("ref.fa", `>ctg1\n${SEQ}\n`)]);
  assert.deepEqual([r.given, r.annotation], [true, null]);
  await assert.rejects(prepareReference([file("reads.fq", "")]), /Add the reference/);
});

await test("command lines", () => {
  const ill = snippy.plan({ threads: 4, readtype: "illumina", mincov: "10", minfrac: "0", minqual: "100" }, "/input/ref.fa", ["/input/a_R1.fq", "/input/a_R2.fq"]);
  assert.equal(ill.tool, "snippy");
  assert.deepEqual(ill.args, ["--cpus", "4", "--outdir", "/work/out", "--prefix", "snps", "--ref", "/input/ref.fa",
    "--R1", "/input/a_R1.fq", "--R2", "/input/a_R2.fq", "--mincov", "10", "--minqual", "100"]);
  const ont = snippy.plan({ threads: 8, readtype: "ont", mincov: "5", minfrac: "0.6", minqual: "30", homopolymer: "4" }, "/input/ref.fa", ["/input/r.fq.gz"]);
  assert.equal(ont.tool, "snippy-long");
  assert.deepEqual(ont.args, ["--ref", "/input/ref.fa", "--outdir", "/work/out", "--prefix", "snps", "--platform", "ont", "--cpus", "8",
    "--reads", "/input/r.fq.gz", "--mincov", "5", "--minfrac", "0.6", "--minqual", "30", "--homopolymer", "4"]);
  assert.equal(snippy.plan({ threads: 1, readtype: "hifi" }, "r", ["x"]).args.includes("--mincov"), false);
  // runs of one base: the rule (strong evidence), leave all out, keep all
  const hp = (hpindels, homopolymer = "4") => snippy.plan({ threads: 1, readtype: "ont", homopolymer, hpindels }, "r", ["x"]).args.slice(-4);
  assert.deepEqual(hp("strong"), ["--homopolymer", "4", "--hpindels", "strong"]);
  assert.deepEqual(hp("drop"), ["--homopolymer", "4", "--hpindels", "drop"]);
  assert.deepEqual(hp("keep").slice(-2), ["--homopolymer", "0"]);
  assert.equal(hp("keep").includes("--hpindels"), false);
  assert.deepEqual([READ_TYPES.ont.homopolymer, READ_TYPES.hifi.minfrac, READ_TYPES.clr.minqual, READ_TYPES.hifi.homopolymer], [4, 0.7, 15, 0]);
  assert.ok(snippy.outputs.some((o) => o.name === "snps.homopolymer.vcf"));
  assert.throws(() => snippy.plan({ threads: 1 }, "r", []), /Add the reads/);
  assert.deepEqual(Object.keys(READ_TYPES), ["illumina", "ont", "hifi", "clr"]);
  for (const id of ["snippy-long", "minimap2", "bcftools", "samtools", "bgzip", "tabix"]) assert.ok(snippy.tools[id], id);
  assert.equal(snippy.stageFromLine("[snippy-long] === step: call"), "call");
  assert.equal(snippy.stageFromLine("[effects] 3 missense"), "effects");
  assert.equal(snippy.stageFromLine("[12:00:00] Running: bwa mem -Y x"), "map");
});

if (!process.exitCode) console.log(`ok: ${passed} test groups passed`);
