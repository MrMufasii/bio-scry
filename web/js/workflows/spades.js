// Short-read (Illumina) assembly with SPAdes.
import { parseSpadesContigs } from "../lib/assembly.js";

/**
 * Pair read files by name: x_R1/x_R2 or x_1/x_2 (before .fastq/.fq[.gz]).
 * Returns { pairs: [[r1, r2]], singles: [path] }, paths in input order.
 */
export function pairReads(paths) {
  const RE = /^(.*?)(_R?)([12])((?:_\d+)?\.(?:fastq|fq|fasta|fa)(?:\.gz)?)$/i;
  const byKey = new Map();
  const singles = [];
  for (const p of paths) {
    const m = RE.exec(p);
    if (!m) { singles.push(p); continue; }
    const key = m[1] + m[2] + "#" + m[4];
    if (!byKey.has(key)) byKey.set(key, {});
    byKey.get(key)[m[3]] = p;
  }
  const pairs = [];
  for (const mates of byKey.values()) {
    if (mates[1] && mates[2]) pairs.push([mates[1], mates[2]]);
    else singles.push(mates[1] || mates[2]);
  }
  return { pairs, singles };
}

export const spades = {
  id: "short-asm",
  name: "Short-read assembly",
  sub: "SPAdes",
  template: "tpl-spades",
  worker: "js/engine/spades-worker.js",
  tools: {
    "spades-hammer": "vendor/spades/spades-hammer",
    "spades-core": "vendor/spades/spades-core",
  },
  python: {
    packages: [{ url: "vendor/spades/spades-py.zip", extractDir: "/opt/spades" }],
  },
  example: {
    files: [
      { url: "vendor/examples/ecoli_1K_1.fq.gz", name: "ecoli_1K_1.fq.gz" },
      { url: "vendor/examples/ecoli_1K_2.fq.gz", name: "ecoli_1K_2.fq.gz" },
    ],
    settings: { mode: "" },
  },
  // Stage names SPAdes logs ("===== K21 started.") mapped to progress lanes.
  stages: [
    { id: "setup", label: "check reads" },
    { id: "correct", label: "error correction" },
    { id: "assemble", label: "assemble (k-mer rounds)" },
    { id: "scaffold", label: "contigs + scaffolds" },
    { id: "finish", label: "finish" },
  ],
  stageFor(name) {
    if (/^Before start/.test(name)) return "setup";
    if (/error correction|reads compression/i.test(name)) return "correct";
    if (/^(Assembling|K\d+)/.test(name)) return "assemble";
    if (/^(Copy files|Breaking scaffolds|Mismatch correction)/.test(name)) return "scaffold";
    if (/^Terminate/.test(name)) return "finish";
    return name;
  },
  outputs: [
    { name: "contigs.fasta", label: "Contigs (FASTA)", primary: true },
    { name: "scaffolds.fasta", label: "Scaffolds (FASTA)" },
    { name: "assembly_graph_with_scaffolds.gfa", label: "Assembly graph (GFA)" },
    { name: "spades.log", label: "Full log" },
  ],
  browse: [{ name: "contigs.fasta" }, { name: "assembly_graph_with_scaffolds.gfa" }],
  circularity: false,
  coverageLabel: "Mean k-mer coverage",

  async contigs(outputs) {
    return outputs["contigs.fasta"] ? parseSpadesContigs(await outputs["contigs.fasta"].text()) : null;
  },

  buildEnv() {
    return {};
  },

  /** spades.py arguments (without -o). */
  buildArgs(values, inputPaths) {
    const { pairs, singles } = pairReads(inputPaths);
    const args = [];
    pairs.forEach(([r1, r2], i) => args.push(`--pe${i + 1}-1`, r1, `--pe${i + 1}-2`, r2));
    singles.forEach((s, i) => args.push(`--s${i + 1}`, s));
    if (values.mode) args.push(values.mode);
    if (values.kmers) args.push("-k", values.kmers.replace(/\s+/g, ""));
    // SPAdes gives every thread ~560 MB of k-mer buffers up front; in WebAssembly that is
    // real memory, and past 12 threads it runs out (lost k-mers, then mmap failures).
    args.push("-t", String(Math.min(values.threads, 8)), "-m", String(values.memory || 12));
    // Corrected reads stay uncompressed: gzip in the browser's Python only costs time.
    args.push("--disable-gzip-output");
    return args;
  },
};
