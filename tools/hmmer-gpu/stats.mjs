// Model length statistics of an export and the padded cell counts of the GPU kernels.
import { readFileSync } from 'node:fs';
import { parseExport } from './msv-gpu.mjs';
const x = parseExport(new Uint8Array(readFileSync(process.argv[2])));
const cfg = JSON.parse(process.env.SSV_CFG || '[[4,16],[8,16],[16,16],[32,16],[32,24],[32,32],[32,48],[32,64],[32,96],[32,128]]');
const Ms = x.profiles.map(p => p.M).sort((a, b) => a - b);
const sum = Ms.reduce((a, b) => a + b, 0);
const pad = Ms.reduce((a, M) => { const [G, B] = cfg.find(([G, B]) => G * B >= M); return a + G * B; }, 0);
const R = x.residues.length;
console.log(`profiles ${Ms.length}, M median ${Ms[Ms.length >> 1]}, mean ${(sum / Ms.length).toFixed(0)}, max ${Ms.at(-1)}; ` +
  `residues ${R}, mean L ${(R / x.seqs.length).toFixed(0)}; cells ${(sum * R / 1e9).toFixed(1)} G, padded SSV cells ${(pad * R / 1e9).toFixed(1)} G`);
