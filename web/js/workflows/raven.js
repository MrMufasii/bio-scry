// Fast long-read assembly with Raven 1.8.3 (overlap-layout assembly with two
// rounds of Racon polishing built in). Runs on the page as one WebAssembly tool.
import { run as runTool } from "../engine/tools.js";
import { blobOf } from "../lib/bytes.js";

const READS_RE = /\.(fastq|fq|fasta|fa|fna)(\.gz)?$/i;

// Raven names contigs "Utg<n>" and puts length, read count and circularity in the
// header: >Utg123 LN:i:4641652 RC:i:1520 XO:i:1. The read count is of the reads
// left in the layout (contained reads are removed first), so it is not a coverage.

/** Contig records from Raven's FASTA. */
export function parseRavenContigs(text) {
  const rows = [];
  for (const line of text.split("\n")) {
    if (!line.startsWith(">")) continue;
    const name = line.slice(1).split(/\s/)[0];
    const tag = (t) => Number((new RegExp(`\\b${t}:i:(\\d+)`).exec(line) || [])[1] || 0);
    const length = tag("LN");
    rows.push({
      name, length, coverage: 0,
      circular: tag("XO") === 1,
      repeat: false,
    });
  }
  return rows.sort((a, b) => b.length - a.length);
}

export const raven = {
  id: "raven",
  name: "Fast long-read assembly",
  sub: "Raven",
  template: "tpl-raven",
  busyLabel: "Assembling…",
  againLabel: "Assemble again",
  tools: { raven: "vendor/raven/raven" },
  example: {
    url: "vendor/examples/ecoli_500kb_reads.fastq.gz",
    name: "ecoli_500kb_reads.fastq.gz",
    settings: {},
  },
  stages: [
    { id: "overlap", label: "overlap reads" },
    { id: "graph", label: "assembly graph" },
    { id: "polish", label: "polish (Racon)" },
  ],
  // Raven's log lines, e.g. "[raven::Graph::Construct] ..." and "[raven::Polish] ..."
  stageFromLine(line) {
    if (/\[raven::Graph::Construct\]/.test(line)) return "overlap";
    if (/\[raven::Graph::Assemble\]/.test(line)) return "graph";
    if (/\[raven::Graph::Polish|\[racon|\[raven::Polish/i.test(line)) return "polish";
    return null;
  },
  outputs: [
    { name: "assembly.fasta", label: "Assembly (FASTA)", primary: true },
    { name: "assembly.gfa", label: "Assembly graph (GFA)" },
    { name: "raven.log", label: "Full log" },
  ],
  browse: [{ name: "assembly.fasta" }, { name: "assembly.gfa" }],
  coverage: false,

  async contigs(outputs) {
    return outputs["assembly.fasta"] ? parseRavenContigs(await outputs["assembly.fasta"].text()) : null;
  },

  buildEnv() { return {}; },

  async runOnPage({ files, inputPaths, values, onLine }) {
    const reads = inputPaths.filter((p) => READS_RE.test(p));
    if (!reads.length) throw new Error("Add long reads as FASTQ or FASTA (gzipped or not).");
    const log = [];
    const say = (line) => { log.push(line); onLine(line); };
    const args = ["-t", String(values.threads), "-p", String(values["raven-polish"] ?? 2),
      "--graphical-fragment-assembly", "/work/assembly.gfa", "--disable-checkpoints"];
    if (values["raven-min-length"]) args.push("--min-unitig-size", String(values["raven-min-length"]));
    args.push(...reads);
    say("$ raven " + args.join(" "));
    say(">>> stage overlap");
    const res = await runTool("raven", args, null, { files: [], dirs: ["/work"] }, files, say, {}, { cwd: "/work" });
    const outputs = {};
    if (res.code === 0) outputs["assembly.fasta"] = new Blob([res.stdout]);
    for (const [path, data] of res.changed) if (path === "/work/assembly.gfa") outputs["assembly.gfa"] = blobOf(data);
    outputs["raven.log"] = new Blob([log.join("\n") + "\n"]);
    return { code: res.code, outputs };
  },
};
