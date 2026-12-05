// The .zip writer and the reader that goes with it.
import test from "node:test";
import assert from "node:assert/strict";
import { zip, unzip } from "../zip.js";
import { rng, dna } from "./helpers.mjs";

test("what goes into an archive comes back out", async () => {
  const entries = [
    { path: "one.fasta", blob: new Blob([">a\nACGT\n"]) },
    { path: "folder/two.gb", blob: new Blob(["LOCUS       two\n//\n"]) },
    { path: "big.txt", blob: new Blob([dna(50000, rng(5))]) },
  ];
  const archive = await zip(entries);
  const { files, skipped } = await unzip(archive);
  assert.deepEqual(skipped, []);
  assert.deepEqual(files.map((f) => f.path), ["one.fasta", "folder/two.gb", "big.txt"]);
  for (let i = 0; i < files.length; i++) {
    assert.equal(await files[i].blob.text(), await entries[i].blob.text(), entries[i].path);
  }
});

test("a deflated entry is inflated", async () => {
  // what another program writes: the same archive layout, but compressed
  const body = new TextEncoder().encode(">a\n" + "ACGT".repeat(500) + "\n");
  const deflated = new Uint8Array(await new Response(
    new Blob([body]).stream().pipeThrough(new CompressionStream("deflate-raw"))).arrayBuffer());
  const name = new TextEncoder().encode("deflated.fasta");
  const crc = (() => {
    const t = new Uint32Array(256).map((_, n) => {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      return c >>> 0;
    });
    let c = 0xffffffff;
    for (const b of body) c = t[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  })();
  const head = new DataView(new ArrayBuffer(30));
  head.setUint32(0, 0x04034b50, true);
  head.setUint16(4, 20, true);
  head.setUint16(8, 8, true);              // deflate
  head.setUint32(14, crc, true);
  head.setUint32(18, deflated.length, true);
  head.setUint32(22, body.length, true);
  head.setUint16(26, name.length, true);
  const cen = new DataView(new ArrayBuffer(46));
  cen.setUint32(0, 0x02014b50, true);
  cen.setUint16(10, 8, true);
  cen.setUint32(16, crc, true);
  cen.setUint32(20, deflated.length, true);
  cen.setUint32(24, body.length, true);
  cen.setUint16(28, name.length, true);
  cen.setUint32(42, 0, true);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, 1, true);
  end.setUint16(10, 1, true);
  end.setUint32(12, 46 + name.length, true);
  end.setUint32(16, 30 + name.length + deflated.length, true);
  const archive = new Blob([head, name, deflated, cen, name, end]);
  const { files } = await unzip(archive);
  assert.equal(files.length, 1);
  assert.equal(files[0].path, "deflated.fasta");
  assert.equal(await files[0].blob.text(), new TextDecoder().decode(body));
});

test("something that is not an archive is refused", async () => {
  await assert.rejects(() => unzip(new Blob(["ACGTACGT"])), /does not look like a .zip/);
});
