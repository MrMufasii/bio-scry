// Boulder-IO inputs for tools/primer3/test-node.sh, written by the same code the
// genome browser uses (web/js/browser/primers.js) on regions of a real genome,
// and a check of Primer3's answers once both builds have run.
//
//   node make-inputs.mjs write <genome.fasta> <outdir>     writes <outdir>/gb-*.in
//   node make-inputs.mjs check <genome.fasta> <outdir>     reads <outdir>/gb-*.out
import { readFileSync, writeFileSync } from "node:fs";
import { parseFasta, revcomp } from "../../web/js/browser/seqtools.js";
import { designWindow, designInput, checkInput, parseBoulder, primerPairs } from "../../web/js/browser/primers.js";

const [mode, fasta, dir] = process.argv.slice(2);
const contig = parseFasta(readFileSync(fasta, "utf8"))[0];
const seq = contig.seq;

// name, region (0-based, half-open), options of the design form
const CASES = [
  ["flank-gene", { start: 336, end: 2799 }, { productMin: 2500, productMax: 3200 }],        // thrA
  ["flank-short", { start: 189, end: 255 }, { productMin: 100, productMax: 400 }],           // thrL
  ["inside-1kb", { start: 100000, end: 101000 }, { mode: "inside" }],
  ["inside-qpcr-probe", { start: 2000000, end: 2003000 }, { mode: "inside", productMin: 70, productMax: 150, probe: true, numReturn: 10 }],
  ["flank-strict", { start: 3000000, end: 3000200 }, { productMin: 250, productMax: 600, tmMin: 59, tmOpt: 60, tmMax: 61, gcMin: 40, gcMax: 60, gcClamp: 1, numReturn: 20 }],
  ["inside-10kb", { start: 4000000, end: 4010000 }, { mode: "inside", productMin: 500, productMax: 1500, numReturn: 3 }],
  ["flank-origin", { start: 0, end: 150 }, { productMin: 150, productMax: 500 }],            // at the contig's start: room on one side only
  ["salt", { start: 1500000, end: 1501500 }, { mode: "inside", saltMono: 100, saltDiv: 3, dntp: 0.8, dnaConc: 200 }],
];

if (mode === "write") {
  for (const [name, region, opts] of CASES) {
    const w = designWindow(region, seq.length, opts);
    writeFileSync(`${dir}/gb-${name}.in`, designInput(seq.slice(w.tplStart, w.tplEnd), { ...opts, id: name, target: w.target }));
  }
  // "check my primers": a pair, and a single primer
  writeFileSync(`${dir}/gb-check-pair.in`, checkInput("ATGCGAGTGTTGAAGTTCGG", "TCAGACTCCTAACTTCCATGAGAG"));
  writeFileSync(`${dir}/gb-check-one.in`, checkInput("GGGGCCCCGGGGCCCCATAT", ""));
  console.log(`wrote ${CASES.length + 2} inputs`);
} else {
  let pairsSeen = 0;
  for (const [name, region, opts] of CASES) {
    const w = designWindow(region, seq.length, opts);
    const rec = parseBoulder(readFileSync(`${dir}/gb-${name}.out`, "utf8"))[0];
    const pairs = primerPairs(rec, { chr: contig.name, tplStart: w.tplStart });
    if (!pairs.length && name !== "flank-origin") throw new Error(`${name}: Primer3 returned no pairs (${rec.PRIMER_ERROR || rec.PRIMER_PAIR_EXPLAIN})`);
    for (const p of pairs) {
      // the primers must be where the parsed coordinates say they are
      if (seq.slice(p.left.start, p.left.end) !== p.left.seq) throw new Error(`${name}: forward primer not at ${p.left.start}`);
      if (revcomp(seq.slice(p.right.start, p.right.end)) !== p.right.seq) throw new Error(`${name}: reverse primer not at ${p.right.start}`);
      if (p.end - p.start !== p.productSize) throw new Error(`${name}: product size`);
      if (p.internal && seq.slice(p.internal.start, p.internal.end) !== p.internal.seq) throw new Error(`${name}: probe position`);
      if (opts.mode !== "inside" && (p.left.end > region.start || p.right.start < region.end)) throw new Error(`${name}: the product does not contain the region`);
      pairsSeen++;
    }
  }
  const chk = parseBoulder(readFileSync(`${dir}/gb-check-pair.out`, "utf8"))[0];
  if (!(Number(chk.PRIMER_LEFT_0_TM) > 40) || !(Number(chk.PRIMER_RIGHT_0_TM) > 40)) throw new Error("check_primers gave no melting temperatures");
  console.log(`checked ${pairsSeen} primer pairs: sequences, positions and product sizes agree with the genome`);
}
