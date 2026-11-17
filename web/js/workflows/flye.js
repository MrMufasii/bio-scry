// Long-read assembly with Flye.
export const flye = {
  id: "flye",
  name: "Long-read assembly",
  sub: "Flye",
  template: "tpl-flye",
  worker: "js/engine/flye-worker.js",
  // WebAssembly tools the driver calls (run on the page's main thread)
  tools: {
    "flye-modules": "vendor/flye/flye-modules",
    "flye-minimap2": "vendor/flye/flye-minimap2",
    "flye-samtools": "vendor/flye/flye-samtools",
  },
  // Python driver package, and how helper workers prepare for parallel stages
  python: {
    packages: [{ url: "vendor/flye/flye-py.zip", extractDir: "/opt/flye" }],
    helperSetup: `
sys.path[:0] = ["/opt/flye"]
biobridge.register_tools("flye-modules", "flye-minimap2", "flye-samtools")
import flye.utils.utils as _u
_u.which = lambda program: program
`,
  },
  example: {
    url: "vendor/examples/ecoli_500kb_reads.fastq.gz",
    name: "ecoli_500kb_reads.fastq.gz",
    settings: { "read-type": "--pacbio-raw", "genome-size": "500k" },
  },
  stages: [
    { id: "configure", label: "configure" },
    { id: "assembly", label: "assemble" },
    { id: "consensus", label: "consensus" },
    { id: "repeat", label: "repeat graph" },
    { id: "contigger", label: "contigs" },
    { id: "polishing", label: "polish" },
    { id: "finalize", label: "finalize" },
  ],
  outputs: [
    { name: "assembly.fasta", label: "Assembly (FASTA)", primary: true },
    { name: "assembly_graph.gfa", label: "Assembly graph (GFA)" },
    { name: "assembly_info.txt", label: "Contig table" },
    { name: "flye.log", label: "Full log" },
  ],

  /** Environment for the WebAssembly tools. */
  buildEnv(values) {
    return values.lowMemory ? { FLYE_HASH_KMER_COUNTER: "1" } : {};
  },

  /** Flye command-line arguments (without -o) from form values and mounted inputs. */
  buildArgs(values, inputPaths) {
    const args = [values.readType, ...inputPaths, "-t", String(values.threads)];
    if (values.genomeSize) args.push("-g", values.genomeSize);
    if (values.meta) args.push("--meta");
    if (values.iterations !== "" && values.iterations != null) args.push("-i", String(values.iterations));
    return args;
  },
};
