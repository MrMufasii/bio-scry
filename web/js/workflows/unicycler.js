// Hybrid assembly with Unicycler 0.5.1: an Illumina assembly graph (SPAdes) bridged
// with long reads (miniasm + Racon, and long-read alignment), or short reads alone.
// Runs in a worker (Unicycler's Python in Pyodide; see engine/unicycler-worker.js).
import { pairReads } from "./spades.js";

// Unicycler's FASTA headers: ">1 length=4641652 depth=1.00x circular=true"
/** Contig records from Unicycler's assembly.fasta. */
export function parseUnicyclerContigs(text) {
  const rows = [];
  for (const line of text.split("\n")) {
    if (!line.startsWith(">")) continue;
    const [name, ...tags] = line.slice(1).trim().split(/\s+/);
    const tag = (t) => (tags.find((x) => x.startsWith(t + "=")) || "").slice(t.length + 1);
    rows.push({
      name,
      length: Number(tag("length")) || 0,
      coverage: parseFloat(tag("depth")) || 0,
      circular: tag("circular") === "true",
      repeat: false,
    });
  }
  return rows.sort((a, b) => b.length - a.length);
}

export const unicycler = {
  id: "hybrid",
  name: "Hybrid assembly",
  sub: "Unicycler",
  template: "tpl-unicycler",
  worker: "js/engine/unicycler-worker.js",
  busyLabel: "Assembling…",
  againLabel: "Assemble again",
  addHint: "Add Illumina pairs (and long reads)",
  tools: {
    "spades-hammer": "vendor/spades/spades-hammer",
    "spades-core": "vendor/spades/spades-core",
    racon: "vendor/unicycler/racon",
    makeblastdb: "vendor/unicycler/makeblastdb",
    tblastn: "vendor/unicycler/tblastn",
  },
  // Helper Pythons align long reads and finalise long-read bridges in parallel (see
  // tools/unicycler/py/unicycler_web.py); each needs Unicycler and its C++ library.
  python: {
    packages: [{ url: "vendor/unicycler/unicycler-py.zip", extractDir: "/opt/unicycler" }],
    helperSetup: `
sys.path[:0] = ["/opt/unicycler"]
import unicycler_web
unicycler_web.setup_helper()
import js
from pyodide.http import pyfetch
_so = await (await pyfetch(str(js.bioRoot) + "vendor/unicycler/cpp_functions.so")).bytes()
with open("/opt/unicycler/unicycler/cpp_functions.so", "wb") as _f:
    _f.write(_so)
`,
  },
  example: {
    files: [
      { url: "vendor/unicycler/examples/short_reads_1.fastq.gz", name: "short_reads_1.fastq.gz" },
      { url: "vendor/unicycler/examples/short_reads_2.fastq.gz", name: "short_reads_2.fastq.gz" },
      { url: "vendor/unicycler/examples/long_reads_low_depth.fastq.gz", name: "long_reads_low_depth.fastq.gz" },
    ],
    settings: {},
  },
  // Unicycler's section headers, mapped to progress lanes.
  stages: [
    { id: "spades", label: "short-read graph (SPAdes)" },
    { id: "graph", label: "clean graph" },
    { id: "miniasm", label: "long-read assembly (miniasm, Racon)" },
    { id: "align", label: "align long reads" },
    { id: "bridge", label: "bridge" },
    { id: "finish", label: "rotate, finish" },
  ],
  stageFor(name) {
    if (/^(Starting|SPAdes|Choosing)/.test(name)) return "spades";
    if (/^(Determining graph multiplicity|Cleaning graph|Loading reads|Overlap|Graph)/i.test(name)) return "graph";
    if (/miniasm|Racon|string graph/i.test(name)) return "miniasm";
    if (/^(Determining low score|Aligning reads|Read alignment)/i.test(name)) return "align";
    if (/bridg/i.test(name)) return "bridge";
    if (/^(Rotating|Assembly complete)/.test(name)) return "finish";
    return null;
  },
  outputs: [
    { name: "assembly.fasta", label: "Assembly (FASTA)", primary: true },
    { name: "assembly.gfa", label: "Assembly graph (GFA)" },
    { name: "002_depth_filter.gfa", label: "SPAdes graph, depth-filtered (GFA)" },
    { name: "unicycler.log", label: "Full log" },
  ],
  coverageLabel: "Depth (relative to chromosome)",

  async contigs(outputs) {
    return outputs["assembly.fasta"] ? parseUnicyclerContigs(await outputs["assembly.fasta"].text()) : null;
  },

  buildEnv() {
    return {};
  },

  /**
   * Unicycler arguments (without -o): the Illumina pair (matched by name) and the
   * long reads (the other file). Unicycler takes one of each; extra files are left out.
   */
  buildArgs(values, inputPaths) {
    const { pairs, singles } = pairReads(inputPaths);
    const args = [];
    if (pairs.length) args.push("-1", pairs[0][0], "-2", pairs[0][1]);
    if (singles.length) args.push("-l", singles[0]);
    // (SPAdes inside runs out of memory past 12 threads: see spades.js)
    args.push("-t", String(Math.min(values.threads, 8)));
    if (values["uni-mode"]) args.push("--mode", values["uni-mode"]);
    if (values["uni-no-rotate"]) args.push("--no_rotate");
    return args;
  },
};
