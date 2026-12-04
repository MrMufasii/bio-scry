// Run the WebGPU MSV filter on an msvharness export under Node (Dawn).
//   node bench.mjs <export.bin> <out.res> <out.surv> [repeats] [ssv|msv]
// out.res: one byte per (profile, sequence) pair, profile-major (xJ, 255 = overflow)
// out.surv: u32 nprof, u32 nsurv, then nsurv (profile, sequence) pairs
import { readFileSync, writeFileSync } from 'node:fs';
import { create, globals } from 'webgpu';
import { MsvGpu, parseExport } from './msv-gpu.mjs';

Object.assign(globalThis, globals);
const [exp, resOut, survOut, reps = '3', mode = 'ssv'] = process.argv.slice(2);
const t0 = performance.now();
const x = parseExport(new Uint8Array(readFileSync(exp)));
const t1 = performance.now();
const msv = await MsvGpu.create(create([]));
msv.loadProfiles(x.Kp, x.profiles);
const t2 = performance.now();
for (const k of msv.pipelinesFor(mode)) msv.pipeline(k);
const t3 = performance.now();
const cells = msv.cells * x.residues.length;
console.log(`profiles ${x.profiles.length}, sequences ${x.seqs.length}, residues ${x.residues.length}, ` +
  `cells ${(cells / 1e9).toFixed(2)} G; parse ${(t1 - t0).toFixed(0)} ms, profile upload ${(t2 - t1).toFixed(0)} ms, ` +
  `shader compile ${(t3 - t2).toFixed(0)} ms`);
let first;
const times = [];
for (let i = 0; i < Number(reps); i++) {
  const a = performance.now();
  const out = await msv.run(x.seqs, x.residues, { mode, wantBytes: i === 0 });
  times.push(performance.now() - a);
  if (process.env.VERBOSE) console.log(`  run ${i}: first kernel ${out.tFirst.toFixed(0)} ms, total ${(performance.now() - a).toFixed(0)} ms`);
  if (i === 0) first = out;
}
const rest = times.length > 1 ? times.slice(1) : times;
const med = [...rest].sort((a, b) => a - b)[Math.floor(rest.length / 2)];
console.log(`gpu-${mode}: runs ${times.map(t => t.toFixed(0)).join(' ')} ms (first: with compile of MSV list kernels and ` +
  `the per-pair bytes readback), median of the rest ${med.toFixed(0)} ms, ${(cells / med / 1e6).toFixed(0)} GCUPS; ` +
  `MSV pairs ${first.nmsv}; survivors ${first.survivors.length / 2} of ${x.profiles.length * x.seqs.length} pairs`);
writeFileSync(resOut, first.bytes);
const hdr = new Uint32Array([x.profiles.length, first.survivors.length / 2]);
writeFileSync(survOut, Buffer.concat([Buffer.from(hdr.buffer), Buffer.from(first.survivors.buffer)]));
msv.device.destroy();
process.exit(0);
