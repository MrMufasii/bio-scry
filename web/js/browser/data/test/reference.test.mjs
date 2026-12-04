// reference.js against `samtools faidx`, on E. coli K-12 from the build cache and on
// the small FASTA files of the browser's own tests.
//   node web/js/browser/data/test/reference.test.mjs
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { join } from "node:path";
import { openReference } from "../reference.js";
import { parseFeatures } from "../features.js";
import { test, summary, cached, first, blobOf, tmp, run, here, SAMTOOLS, BGZIP } from "./common.mjs";

const dir = tmp();
const lambda = readFileSync(join(here, "../../test/data/lambda.fasta"), "utf8");
const puc = readFileSync(join(here, "../../test/data/pUC19.fasta"), "utf8");
const plain = (fa) => fa.replace(/^>.*$/gm, "").replace(/\s+/g, "").toUpperCase();
const faidx = (path, chr, s, e) => plain(run(SAMTOOLS, ["faidx", path, `${chr}:${s + 1}-${e}`]));

// a Blob stand-in that counts what is read from it
function counting(blob) {
  const c = { slices: 0, bytes: 0, size: blob.size, name: blob.name };
  c.slice = (a, b) => { c.slices++; c.bytes += Math.min(b ?? blob.size, blob.size) - a; return blob.slice(a, b); };
  c.stream = () => blob.stream();
  c.text = () => blob.text();
  c.arrayBuffer = () => blob.arrayBuffer();
  return c;
}

const ecoli = first(cached("data/MG1655.fasta"), cached("snippy-native/ref.fa"));

await test("E. coli K-12: seq() = samtools faidx, index built here = samtools' .fai", async () => {
  if (!ecoli || !SAMTOOLS) return "skip";
  const copy = join(dir, "ecoli.fa");
  writeFileSync(copy, readFileSync(ecoli));
  run(SAMTOOLS, ["faidx", copy]);
  const fai = readFileSync(copy + ".fai", "utf8");
  const t = performance.now();
  const ref = await openReference(await blobOf(copy));
  const opened = performance.now() - t;
  assert.equal(ref.fai, fai);
  assert.equal(ref.inMemory, false);
  const [chr, len, , lb] = fai.split("\t").map((x, i) => (i ? +x : x));
  assert.deepEqual(ref.contigs, [{ name: chr, length: len }]);
  assert.equal(ref.length(chr), len);
  const regions = [[0, 1], [0, 100], [lb - 1, lb + 1], [lb, 2 * lb], [len - 1, len], [len - 500, len], [1234567, 1244567], [262144 - 30, 262144 + 30], [2000000, 3500000], [0, len]];
  for (const [s, e] of regions) assert.equal(await ref.seq(chr, s, e), faidx(copy, chr, s, e), `${s}-${e}`);
  // clipping
  assert.equal(await ref.seq(chr, -50, 10), faidx(copy, chr, 0, 10));
  assert.equal(await ref.seq(chr, len - 10, len + 1000), faidx(copy, chr, len - 10, len));
  assert.equal(await ref.seq(chr, 500, 500), "");
  assert.equal(await ref.seq(chr, len + 5, len + 10), "");
  await assert.rejects(ref.seq("nope", 0, 10), /no sequence named "nope"/);
  // with the .fai given, only the blocks holding the range are read, and once
  const blob = counting(await blobOf(copy));
  const viaFai = await openReference(blob, { fai, name: "ecoli.fa" });
  const before = blob.bytes;
  assert.ok(before <= 128, `opening with a .fai read ${before} bytes`);
  assert.equal(await viaFai.seq(chr, 3000000, 3002000), faidx(copy, chr, 3000000, 3002000));
  assert.equal(blob.bytes - before, 262144);
  const slices = blob.slices;
  assert.equal(await viaFai.seq(chr, 3001000, 3004000), faidx(copy, chr, 3001000, 3004000));
  assert.equal(blob.slices, slices, "second read came from the cache");
  // a .fai Blob works like the text; a .fai of another file is not trusted
  const viaBlob = await openReference(await blobOf(copy), { fai: await blobOf(copy + ".fai") });
  assert.equal(await viaBlob.seq(chr, 777, 999), faidx(copy, chr, 777, 999));
  const wrong = await openReference(new Blob([puc]), { fai });
  assert.equal(wrong.contigs[0].length, plain(puc).length);
  let t2 = performance.now();
  for (let i = 0; i < 200; i++) await ref.seq(chr, (i * 20011) % (len - 5000), (i * 20011) % (len - 5000) + 5000);
  t2 = (performance.now() - t2) / 200;
  return `open (index built) ${opened.toFixed(0)} ms; a 5 kb read ${t2.toFixed(2)} ms`;
});

await test("several sequences, CRLF, a last line without newline", async () => {
  const two = lambda + puc.trimEnd();
  for (const text of [two, two.replace(/\n/g, "\r\n")]) {
    const ref = await openReference(new Blob([text]));
    assert.equal(ref.inMemory, false);
    assert.deepEqual(ref.contigs.map((c) => c.length), [plain(lambda).length, plain(puc).length]);
    const [a, b] = ref.contigs.map((c) => c.name);
    assert.equal(await ref.seq(a, 0, 1e9), plain(lambda));
    assert.equal(await ref.seq(b, 0, 1e9), plain(puc));
    assert.equal(await ref.seq(b, 2600, 2686), plain(puc).slice(2600));
    assert.equal(await ref.seq(a, 48000, 48502), plain(lambda).slice(48000));
  }
  if (SAMTOOLS) {
    const path = join(dir, "two.fa");
    writeFileSync(path, two);
    run(SAMTOOLS, ["faidx", path]);
    assert.equal((await openReference(new Blob([two]))).fai, readFileSync(path + ".fai", "utf8"));
  }
  const small = await openReference(new Blob([two]), { blockSize: 1000, cacheBlocks: 3 }); // blocks smaller than the reads
  const name = small.contigs[0].name;
  for (const [s, e] of [[0, 5000], [990, 1010], [2999, 3001], [100, 2500], [40000, 48502]]) assert.equal(await small.seq(name, s, e), plain(lambda).slice(s, e));
});

await test("lines of uneven length: read into memory once", async () => {
  const seq = plain(puc);
  const uneven = `>plasmid some description\n${seq.slice(0, 70)}\n${seq.slice(70, 100)}\n${seq.slice(100, 1000).toLowerCase()}\n\n${seq.slice(1000)}\n>second\nACGTNNNN\nAC\nGGGG\n`;
  const ref = await openReference(new Blob([uneven]), { name: "odd.fasta" });
  assert.equal(ref.inMemory, true);
  assert.equal(ref.fai, null);
  assert.deepEqual(ref.contigs, [{ name: "plasmid", length: seq.length }, { name: "second", length: 14 }]);
  assert.equal(await ref.seq("plasmid", 0, seq.length), seq);
  assert.equal(await ref.seq("plasmid", 60, 1100), seq.slice(60, 1100));
  assert.equal(await ref.seq("second", 6, 100), "NNACGGGG");
});

await test("gzip and bgzip FASTA, FASTA text, GenBank", async () => {
  const want = plain(lambda);
  const gz = await openReference(new Blob([gzipSync(lambda)]), { name: "lambda.fasta.gz" });
  assert.equal(await gz.seq(gz.contigs[0].name, 100, 48000), want.slice(100, 48000));
  if (BGZIP) {
    const path = join(dir, "lambda.fa");
    writeFileSync(path, lambda);
    run(BGZIP, ["-k", "-f", path]);
    const bg = await openReference(await blobOf(path + ".gz"));
    assert.equal(await bg.seq(bg.contigs[0].name, 0, 48502), want);
  }
  const fromText = await openReference(lambda);
  assert.equal(await fromText.seq(fromText.contigs[0].name, 48400, 48502), want.slice(48400));
  await assert.rejects(openReference(new Blob(["this is not\na fasta\n"])), /not a FASTA/);
  const gbk = first(cached("bakta-native-plasmid/NC_002127.1.gbff"), cached("bakta-native-full/mg1655.gbff"));
  const gff = first(cached("bakta-native-plasmid/NC_002127.1.gff3"), cached("bakta-native-full/mg1655.gff3"));
  if (!gbk || !gff) return "GenBank part skipped (no Bakta output in the cache)";
  const ref = await openReference(await blobOf(gbk), { name: "annotation.gbff" });
  const set = parseFeatures(readFileSync(gff, "utf8"), "gff3"); // Bakta's GFF3 of the same run carries the same sequence
  const byGff = await openReference(set.fasta);
  assert.deepEqual(ref.contigs, byGff.contigs);
  for (const c of ref.contigs) assert.equal(await ref.seq(c.name, 0, c.length), await byGff.seq(c.name, 0, c.length));
  // and its features come along
  const fromGbk = parseFeatures(ref.gff, "gff3");
  assert.equal(fromGbk.features.filter((f) => f.type === "CDS").length, set.features.filter((f) => f.type === "CDS").length);
  // sniffed without a name
  const sniffed = await openReference(new Blob([readFileSync(gbk)]));
  assert.deepEqual(sniffed.contigs, ref.contigs);
  return `${ref.contigs.length} GenBank record(s), ${ref.contigs.reduce((a, c) => a + c.length, 0)} bp`;
});

summary("reference.test");
