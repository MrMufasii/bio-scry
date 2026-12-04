// Check web/js/engine/zstd.js (the WebAssembly decoder as a TransformStream)
// against the original file: node tools/zstd/test-node.mjs <file.zst> <original>
import fs from "node:fs";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { zstdDecompressionStream } from "../../web/js/engine/zstd.js";

const [zst, orig] = process.argv.slice(2);
const url = path.join(process.env.BUILD_ROOT || path.join(os.homedir(), ".cache/bioinfo-universal"),
  "dist-web/zstd/zstd-stream.js");
const t0 = performance.now();
const body = Readable.toWeb(fs.createReadStream(zst, { highWaterMark: 1 << 20 }));
const hash = crypto.createHash("sha256");
let n = 0;
for await (const chunk of body.pipeThrough(await zstdDecompressionStream(url))) {
  hash.update(chunk);
  n += chunk.length;
}
const got = hash.digest("hex");
const want = crypto.createHash("sha256").update(fs.readFileSync(orig)).digest("hex");
console.log(`${n} bytes in ${((performance.now() - t0) / 1000).toFixed(1)} s: ${got === want ? "identical" : "DIFFERENT"}`);
process.exitCode = got === want ? 0 : 1;
