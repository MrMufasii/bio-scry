// Module worker: genome completeness and contamination with CheckM 1.2.10, plus
// QUAST's assembly metrics, entirely in the browser.
//
// CheckM's own (unmodified) Python runs here in Pyodide (web/py/checkm_shims.py
// replaces its worker processes); biobridge sends its tool runs (prodigal,
// hmmsearch, hmmfetch, hmmalign, pplacer, guppy) to the page, which runs the
// WebAssembly builds. CheckM's data is in the browser's storage: mounted
// read-only at /db here, and handed to tools by the page (tools.js DATA_ROOT).
// QUAST's metrics are computed here by web/js/lib/quast.js (same report.tsv as
// QUAST 5.2.0; tools/checkm/test-quast.sh).
//
// Messages in:  { type: "run", files: File[], args: string[] (CheckM command), data }
// Messages out: { type: "log", text } | { type: "stage", name } | tool requests
//               | { type: "done", code, outputs } | { type: "error", message }
import { INPUT_ROOT, DATA_ROOT } from "./tools.js";
import { createPython, PageClient, ROOT } from "./pyenv.js";
import * as datastore from "./datastore.js";
import { quastBasic, quastReportTsv, quastLabel } from "../lib/quast.js";

const PACKAGES = [{ url: "vendor/checkm/checkm-py.zip", extractDir: "/opt/checkm" }];
const TOOLS = ["prodigal", "hmmsearch", "hmmfetch", "hmmalign", "pplacer", "guppy"];
const BINS = "/work/bins";   // one FASTA per genome, as CheckM wants (<bin>.fna)
const OUT = "/work/out";     // CheckM's output directory
const FASTA_RE = /\.(fasta|fna|fa|fas|fsa|ffn|seq|contigs?|scaffolds?)(\.gz)?$/i;

let client = null;

/** WORKERFS read-ahead (as in bakta-worker.js): one cached window per file. */
function addReadAhead(WORKERFS) {
  const MIN = 64 << 10;
  const MAX = 8 << 20;
  const read = WORKERFS.stream_ops.read;
  WORKERFS.stream_ops.read = function (stream, buffer, offset, length, position) {
    const node = stream.node;
    if (position >= node.size) return 0;
    const c = node.readAhead;
    if (c && position >= c.start && position + length <= c.start + c.data.length) {
      buffer.set(c.data.subarray(position - c.start, position - c.start + length), offset);
      return length;
    }
    if (length >= MAX) return read.call(this, stream, buffer, offset, length, position);
    const sequential = c && position >= c.start && position <= c.start + c.data.length;
    const win = Math.max(length, sequential ? Math.min(MAX, c.win * 2) : MIN);
    const end = Math.min(node.size, position + win);
    const data = new Uint8Array(WORKERFS.reader.readAsArrayBuffer(node.contents.slice(position, end)));
    node.readAhead = { start: position, data, win };
    const n = Math.min(length, data.length);
    buffer.set(data.subarray(0, n), offset);
    return n;
  };
}

// CheckM's step headers ("*** [CheckM - tree] Placing bins in reference genome tree.")
const STAGE_RE = /\[CheckM - (\w+)\]/;

function log(text) {
  for (const line of String(text).split("\n")) {
    const m = STAGE_RE.exec(line);
    if (m) self.postMessage({ type: "stage", name: m[1] });
  }
  self.postMessage({ type: "log", text });
}

/**
 * pplacer (lineage_wf, reduced tree) holds ~14 GB. Browsers report at most 8 GB
 * (navigator.deviceMemory), so less than 8 means it cannot work; then check that
 * this browser grants a 64-bit WebAssembly memory that can grow to 16 GB.
 */
function checkLineageMemory() {
  const gb = self.navigator?.deviceMemory;
  if (gb && gb < 8) {
    throw new Error(`Lineage-specific marker sets need about 14 GB of memory; this computer reports ${gb} GB. ` +
      "Use the Bacteria or Archaea marker set instead.");
  }
  try {
    new WebAssembly.Memory({ initial: 1, maximum: 262144, address: "i64", shared: true }); // 16 GB (64 KB pages)
  } catch (_) {
    try { new WebAssembly.Memory({ initial: 1n, maximum: 262144n, address: "i64", shared: true }); }
    catch (err) { throw new Error("This browser cannot give WebAssembly the 16 GB that pplacer needs: " + err.message); }
  }
  log("Lineage-specific marker sets: pplacer will use about 14 GB of memory (a computer with 16 GB or more).");
}

/** A genome file's text (gzip decompressed). */
async function fileText(file) {
  let stream = file.stream();
  if (/\.gz$/i.test(file.name)) stream = stream.pipeThrough(new DecompressionStream("gzip"));
  return new Response(stream).text();
}

/** Bin names CheckM accepts (its Bin Id), unique. */
function binNames(files) {
  const seen = new Set();
  return files.map((f) => {
    let base = quastLabel(f.name).replace(/[^A-Za-z0-9_.-]/g, "_") || "genome";
    for (let i = 2; seen.has(base); i++) base = base.replace(/_\d+$/, "") + "_" + i;
    seen.add(base);
    return base;
  });
}

async function runCheckM({ files, args, data }) {
  const genomes = files.filter((f) => FASTA_RE.test(f.name));
  if (!genomes.length) throw new Error("Add genome assemblies as FASTA files (.fasta, .fna, .fa, optionally .gz).");
  if (args[0] === "lineage_wf") checkLineageMemory();

  // QUAST metrics first (seconds), from the same text CheckM gets.
  self.postMessage({ type: "stage", name: "quast" });
  const names = binNames(genomes);
  const texts = [];
  const quast = [];
  for (let i = 0; i < genomes.length; i++) {
    texts.push(await fileText(genomes[i]));
    quast.push(quastBasic(texts[i], { label: names[i] }));
    if (quast[i].error) log(`QUAST metrics: ${genomes[i].name}: ${quast[i].error}`);
  }
  log(`Assembly metrics (QUAST 5.2.0 definitions) for ${genomes.length} genome${genomes.length === 1 ? "" : "s"}.`);

  log("Loading Python (Pyodide) and CheckM…");
  const pyodide = await createPython(PACKAGES, log);
  await pyodide.loadPackage(["numpy"], { messageCallback: () => {} });
  const shims = await fetch(ROOT + "py/checkm_shims.py").then((r) => r.text());
  const FS = pyodide.FS;
  FS.writeFile("/opt/checkm_shims.py", shims);
  client = new PageClient(FS, log);
  const WORKERFS = FS.filesystems.WORKERFS;
  addReadAhead(WORKERFS);

  FS.mkdirTree(INPUT_ROOT);
  FS.mount(WORKERFS, { files }, INPUT_ROOT);
  const db = await datastore.filesFor(data);
  if (!db.size) throw new Error("CheckM's data is not installed.");
  FS.mkdirTree(DATA_ROOT);
  FS.mount(WORKERFS, { blobs: [...db].map(([name, blob]) => ({ name, data: blob })) }, DATA_ROOT);
  FS.mkdirTree(BINS);
  FS.mkdirTree("/work/tmp");
  texts.forEach((t, i) => FS.writeFile(`${BINS}/${names[i]}.fna`, t));
  texts.length = 0;

  self.bioRunTool = (name, toolArgs, stdin, cwd) => client.runTool(name, toolArgs, stdin, cwd);
  self.bioRunPipeline = (stages) => client.runPipeline(stages); // (biobridge: tools piped into each other)
  self.bioRunStreamed = (name, args, stdin, cwd) => client.runStreamed(name, args, stdin, cwd); // (stdout read as written)
  { const p = pyodide.toPy(args); pyodide.globals.set("checkm_args", p); p.destroy(); } // (not left to the garbage collector: see pyenv.js)
  { const p = pyodide.toPy(TOOLS); pyodide.globals.set("tool_names", p); p.destroy(); } // (not left to the garbage collector: see pyenv.js)
  const code = await pyodide.runPythonAsync(`
import os, sys
sys.path[:0] = ["/opt", "/opt/checkm"]
os.chdir("/work")
os.environ["CHECKM_DATA_PATH"] = "${DATA_ROOT}"
import biobridge, checkm_shims
biobridge.register_tools(*tool_names)
biobridge.install()
checkm_shims.install(tmpdir="/work/tmp")
checkm_shims.run(checkm_args, "/opt/checkm/checkm-main.py")
`);

  const outputs = {};
  const read = (p) => { try { return FS.readFile(p); } catch (_) { return null; } };
  const table = read("/work/checkm.tsv");
  if (table) outputs["checkm.tsv"] = new Blob([table]);
  for (const [name, p] of [["bin_stats_ext.tsv", `${OUT}/storage/bin_stats_ext.tsv`],
    ["marker_gene_stats.tsv", `${OUT}/storage/marker_gene_stats.tsv`], ["checkm.log", `${OUT}/checkm.log`]]) {
    const b = read(p);
    if (b) outputs[name] = new Blob([b]);
  }
  const tree = read(`${OUT}/storage/tree/concatenated.tre`);
  if (tree) outputs["checkm-tree.tre"] = new Blob([tree]);
  const report = quastReportTsv(quast);
  if (report) outputs["quast-report.tsv"] = new Blob([report]);
  if (table) outputs["quality.tsv"] = new Blob([qualityTable(new TextDecoder().decode(table), quast)]);
  return { code, outputs };
}

/** One row per genome: CheckM's verdict next to QUAST's main metrics. */
function qualityTable(checkmTsv, quast) {
  const lines = checkmTsv.split("\n").filter(Boolean).map((l) => l.split("\t"));
  const head = lines[0] || [];
  const col = (n) => head.indexOf(n);
  const want = ["# contigs", "Largest contig", "Total length", "GC (%)", "N50", "L50", "# N's per 100 kbp"];
  const out = [["Genome", "Marker lineage", "Completeness", "Contamination", "Strain heterogeneity", ...want].join("\t")];
  for (const r of lines.slice(1)) {
    const q = quast.find((x) => x.label === r[col("Bin Id")]);
    const val = (name) => {
      const row = q?.rows.find(([k]) => k === name);
      return row && row[1] !== null ? String(row[1]) : "-";
    };
    out.push([r[col("Bin Id")], r[col("Marker lineage")], r[col("Completeness")], r[col("Contamination")],
      r[col("Strain heterogeneity")], ...want.map(val)].join("\t"));
  }
  return out.join("\n") + "\n";
}

self.onmessage = async (e) => {
  const m = e.data;
  if (client && client.handleReply(m)) return;
  if (m.type !== "run") return;
  try {
    const { code, outputs } = await runCheckM(m);
    self.postMessage({ type: "done", code, outputs });
  } catch (err) {
    self.postMessage({ type: "error", message: String(err && err.stack ? (String(err.stack).includes(String(err.message)) ? err.stack : `${err}\n${err.stack}`) : err) });
  }
};
