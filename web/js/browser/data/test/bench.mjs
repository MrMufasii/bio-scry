// Timings of bam.js under Node on the BAMs of the build cache (about 115 MB each,
// E. coli at about 40x Illumina and 26x nanopore):
//   node web/js/browser/data/test/bench.mjs [more.bam ...]
// "cold" is the first call on a freshly opened file (the operating system's file
// cache is warm, the reader's is empty); "warm" repeats it with the blocks cached.
import { statSync } from "node:fs";
import { openBam } from "../bam.js";
import { cached, first, blobOf } from "./common.mjs";

const files = [
  ["Illumina", cached("test-refasm-node/native/illumina/illumina.bam")],
  ["nanopore", cached("test-refasm-node/native/ont/ont.bam")],
  ...process.argv.slice(2).map((p) => [p, p]),
].filter(([, p]) => p);
if (!files.length) { console.log("bench: no BAM in the build cache"); process.exit(0); }

const time = async (fn) => { const t = performance.now(); const r = await fn(); return [performance.now() - t, r]; };
const ms = (t) => (t < 10 ? t.toFixed(1) : t.toFixed(0)) + " ms";

for (const [label, path] of files) {
  const blob = await blobOf(path);
  const baiPath = first(path + ".bai");
  console.log(`\n${label}: ${path} (${(statSync(path).size / 1048576).toFixed(0)} MB)`);
  let bam;
  if (baiPath) {
    const [tOpen, b] = await time(async () => openBam(blob, await blobOf(baiPath)));
    bam = b;
    console.log(`  open with .bai                         ${ms(tOpen)}`);
  }
  const [tBuild, built] = await time(() => openBam(blob));
  console.log(`  open without .bai (index + depth)      ${ms(tBuild)}   [${built.refs.reduce((a, r) => a + r.mapped + r.unmapped, 0) + built.unplaced} records]`);
  const [tBuildJs] = await time(() => openBam(blob, null, { inflate: "js" }));
  console.log(`    the same with the JavaScript inflater ${ms(tBuildJs)}   (where DecompressionStream is missing)`);
  const [tBuildNoProfile] = await time(() => openBam(blob, null, { profile: false }));
  console.log(`    the same, index only                  ${ms(tBuildNoProfile)}`);
  bam ||= built;
  const ref = bam.refs.reduce((a, r) => (r.mapped > a.mapped ? r : a));
  // the deepest 100 kb of the reference
  const cov = (await built.coverage(ref.name, 0, ref.length, Math.floor(ref.length / 100000))).depth;
  let deep = 0;
  for (let i = 0; i < cov.length; i++) if (cov[i] > cov[deep]) deep = i;
  const s = deep * 100000;
  console.log(`  deepest 100 kb: ${ref.name}:${s + 1}-${s + 100000}, mean depth ${cov[deep].toFixed(0)}`);
  for (const span of [10000, 100000]) {
    const fresh = baiPath ? await openBam(blob, await blobOf(baiPath)) : built;
    const [cold, reads] = await time(() => fresh.reads(ref.name, s, s + span));
    const [warm] = await time(() => fresh.reads(ref.name, s, s + span));
    const [bare] = await time(() => fresh.reads(ref.name, s, s + span, { withSeq: false }));
    const [capped, some] = await time(() => fresh.reads(ref.name, s, s + span, { maxReads: 2000, withSeq: false }));
    console.log(`  reads() ${String(span / 1000).padStart(3)} kb: cold ${ms(cold)}, warm ${ms(warm)}, without seq/qual ${ms(bare)}, maxReads 2000 ${ms(capped)}   [${reads.length} records${some.downsampled ? `, ${some.length} kept` : ""}]`);
  }
  {
    const fresh = baiPath ? await openBam(blob, await blobOf(baiPath)) : built;
    const [cold] = await time(() => fresh.pileup(ref.name, s, s + 20000));
    const [warm] = await time(() => fresh.pileup(ref.name, s, s + 20000));
    console.log(`  pileup() 20 kb: cold ${ms(cold)}, warm ${ms(warm)}`);
    const [c10] = await time(() => fresh.coverage(ref.name, s + 30000, s + 40000, 1000));
    console.log(`  coverage() 10 kb window, exact from reads: ${ms(c10)}`);
  }
  if (baiPath) {
    const fresh = await openBam(blob, await blobOf(baiPath));
    const [est, r] = await time(() => fresh.coverage(ref.name, 0, ref.length, 2000));
    const [est2] = await time(() => fresh.coverage(ref.name, 0, ref.length, 2000));
    console.log(`  coverage() whole contig, 2000 bins, with .bai: ${ms(est)} (${r.method}, estimate), again ${ms(est2)}`);
    const [prof] = await time(() => fresh.buildProfile(ref.name));
    const [ex, r2] = await time(() => fresh.coverage(ref.name, 0, ref.length, 2000));
    console.log(`  buildProfile() (exact depth, reads the whole contig once): ${ms(prof)}; then coverage() ${ms(ex)} (${r2.method}, exact)`);
  }
  const [ex] = await time(() => built.coverage(ref.name, 0, ref.length, 2000));
  console.log(`  coverage() whole contig after a JS index build: ${ms(ex)} (exact)`);
  const mem = process.memoryUsage();
  console.log(`  memory: rss ${(mem.rss / 1048576).toFixed(0)} MB, heap ${(mem.heapUsed / 1048576).toFixed(0)} MB, buffers ${(mem.arrayBuffers / 1048576).toFixed(0)} MB`);
}
