// bgzf.js: the JavaScript inflater against zlib, and the block reader on real files.
//   node web/js/browser/data/test/bgzf.test.mjs
import assert from "node:assert/strict";
import { deflateRawSync, gzipSync, gunzipSync, constants } from "node:zlib";
import { readFileSync } from "node:fs";
import { BgzfReader, inflateRaw, gunzipBytes, readWhole, readText, bgzfBlockSize, voff, voffC, voffU } from "../bgzf.js";
import { openBam } from "../bam.js";
import { test, summary, cached, first, blobOf } from "./common.mjs";

const rnd = (() => { let s = 99; return () => (s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff; })();
const samples = () => {
  const random = Buffer.alloc(200000);
  for (let i = 0; i < random.length; i++) random[i] = Math.floor(rnd() * 256);
  const dna = Buffer.alloc(300000);
  for (let i = 0; i < dna.length; i++) dna[i] = "ACGT".charCodeAt(Math.floor(rnd() * 4));
  const text = Buffer.from(Array.from({ length: 5000 }, (_, i) => `read_${i}\t${i * 37}\t${"IIIIFFFF".repeat(1 + (i % 7))}\n`).join(""));
  return { empty: Buffer.alloc(0), one: Buffer.from("A"), short: Buffer.from("hello hello hello hello"), zeros: Buffer.alloc(100000), random, dna, text };
};

await test("inflateRaw = zlib, every compression level and strategy", () => {
  let n = 0;
  for (const [name, data] of Object.entries(samples())) {
    for (const level of [0, 1, 6, 9]) {
      for (const strategy of [constants.Z_DEFAULT_STRATEGY, constants.Z_FIXED, constants.Z_HUFFMAN_ONLY, constants.Z_RLE]) {
        const raw = deflateRawSync(data, { level, strategy });
        const known = inflateRaw(raw, data.length, true);
        assert.equal(Buffer.compare(known, data), 0, `${name} level ${level} strategy ${strategy}`);
        assert.equal(known.consumed, raw.length);
        const unknown = inflateRaw(raw);
        assert.equal(Buffer.compare(unknown, data), 0, `${name} level ${level}, size not known`);
        n++;
      }
    }
  }
  assert.throws(() => inflateRaw(deflateRawSync(Buffer.from("abcabcabcabc")).subarray(0, 3), 12, true), /deflate/);
  assert.throws(() => inflateRaw(deflateRawSync(Buffer.alloc(5000, 65)), 10, true), /stated size/);
  return `${n} streams`;
});

await test("gunzipBytes: several members, header fields", () => {
  const { text, dna } = samples();
  const joined = Buffer.concat([gzipSync(text), gzipSync(dna, { level: 1 }), gzipSync(Buffer.alloc(0))]);
  assert.equal(Buffer.compare(gunzipBytes(joined), Buffer.concat([text, dna])), 0);
  // a member with FNAME and FCOMMENT set
  const plain = gzipSync(text);
  const named = Buffer.concat([plain.subarray(0, 3), Buffer.from([0x18]), plain.subarray(4, 10), Buffer.from("file.txt\0a comment\0"), plain.subarray(10)]);
  assert.equal(Buffer.compare(gunzipBytes(named), text), 0);
  assert.throws(() => gunzipBytes(Buffer.from("plain text")), /not gzip/);
});

await test("readWhole / readText: plain, gzip and BGZF blobs", async () => {
  const { text } = samples();
  assert.equal(await readText(new Blob([text])), text.toString());
  assert.equal(await readText(new Blob([gzipSync(text)])), text.toString());
  const vcfgz = first(cached("snippy-native/snps.vcf.gz"), cached("test-snippy-node/native/sample/snps.vcf.gz"));
  if (vcfgz) assert.equal(Buffer.compare(await readWhole(await blobOf(vcfgz)), gunzipSync(readFileSync(vcfgz))), 0);
  assert.deepEqual([voffC(voff(123456789, 4321)), voffU(voff(123456789, 4321))], [123456789, 4321]);
  assert.deepEqual([voffC(voff(2 ** 36, 65535)), voffU(voff(2 ** 36, 65535))], [2 ** 36, 65535]);
});

const bamPath = first(cached("test-refasm-node/native/options/options.bam"), cached("snippy-native/snps.bam"));

await test("BgzfReader on a BAM: both inflaters agree with zlib, cache, bounded reads", async () => {
  if (!bamPath) return "skip";
  const blob = await blobOf(bamPath);
  const head = readFileSync(bamPath).subarray(0, 4 << 20);
  // the first blocks, inflated by zlib one at a time
  const want = [];
  for (let p = 0; want.length < 40;) {
    const size = bgzfBlockSize(head, p);
    assert.ok(size > 0);
    want.push({ coffset: p, csize: size, data: gunzipSync(head.subarray(p, p + size)) });
    p += size;
  }
  for (const inflate of ["js", "stream", "auto"]) {
    const r = new BgzfReader(blob, { inflate });
    assert.equal(await r.isBgzf(), true);
    const got = await r.readBlocks(0, want[39].coffset, 1 << 24);
    assert.equal(got.length, 40);
    for (let i = 0; i < 40; i++) {
      assert.deepEqual([got[i].coffset, got[i].csize], [want[i].coffset, want[i].csize]);
      assert.equal(Buffer.compare(got[i].data, want[i].data), 0, `${inflate} block ${i}`);
    }
    // again: served from the cache, nothing read
    const reads = r.stats.blobReads;
    const again = await r.readBlocks(want[5].coffset, want[20].coffset, 1 << 24);
    assert.equal(again.length, 16);
    assert.equal(r.stats.blobReads, reads);
    assert.ok(r.stats.cacheHits >= 16);
    // one block asked: one block's worth of file read
    const one = new BgzfReader(blob, { inflate });
    const [b] = await one.readBlocks(want[7].coffset);
    assert.equal(Buffer.compare(b.data, want[7].data), 0);
    assert.ok(one.stats.bytesRead <= 65536);
    // sequential reads across blocks
    const s = r.sequential(voff(want[3].coffset, 100));
    const chunk = await s.read(150000);
    const flat = Buffer.concat(want.slice(3, 8).map((x) => x.data)).subarray(100, 150100);
    assert.equal(Buffer.compare(chunk, flat), 0);
  }
  // a small cache evicts
  const small = new BgzfReader(blob, { cacheBytes: 200000 });
  await small.readBlocks(0, want[39].coffset, 1 << 24);
  assert.ok(small.cache.size <= 4 && small.cached <= 200000 + 70000);
  await assert.rejects(new BgzfReader(blob).readBlocks(5), /not a BGZF block/);
  await assert.rejects(new BgzfReader(blob.slice(0, want[2].coffset + 100)).readBlocks(0, 1 << 30, 1 << 24), /truncated/);
});

await test("BAM reads are the same with the JavaScript inflater as with DecompressionStream", async () => {
  if (!bamPath) return "skip";
  const blob = await blobOf(bamPath);
  const a = await openBam(blob, null, { inflate: "js" });
  const b = await openBam(blob, null, { inflate: "stream" });
  assert.deepEqual(a.refs, b.refs);
  const name = a.refs[0].name;
  const mid = a.refs[0].length >> 1;
  const ra = await a.reads(name, mid, mid + 20000);
  const rb = await b.reads(name, mid, mid + 20000);
  assert.ok(ra.length > 0);
  assert.deepEqual(ra, rb);
  assert.deepEqual((await a.coverage(name, 0, a.refs[0].length, 500)).depth, (await b.coverage(name, 0, a.refs[0].length, 500)).depth);
  return `${ra.length} records`;
});

summary("bgzf.test");
