// Module worker: pan-genome of annotated genomes with Panaroo 1.8.1.
//
// Panaroo's own (unmodified) Python runs here in Pyodide, with networkx, scipy,
// joblib, tqdm and Biopython from Pyodide, edlib and intbitset built for Pyodide,
// and gffutils (tools/panaroo). biobridge sends its tool runs (cd-hit, cd-hit-est)
// to the page, which runs the WebAssembly builds. joblib's parallel calls run one
// after another in this Python (tools/panaroo/panaroo_bridge.py). No gene
// alignments: MAFFT is not part of this build, so Panaroo runs without -a.
//
// Messages in:  { type: "run", files: File[], args: string[] }
//               replies: { type: "tool-result", id, result | error }
// Messages out: { type: "log", text } | { type: "stage", name } | { type: "tool", ... }
//               | { type: "done", code, outputs: {name: Blob} } | { type: "error", message }
import { INPUT_ROOT } from "./tools.js";
import { createPython, PageClient, ROOT } from "./pyenv.js";

const PACKAGES = [{ url: "vendor/panaroo/panaroo-py.zip", extractDir: "/opt/panaroo" }];
// networkx is loaded by its file, not by name: Pyodide lists matplotlib (and so
// Pillow, fonttools, …) among its requirements, and Panaroo's graph code needs none.
const PYODIDE_PACKAGES = ["scipy", "joblib", "tqdm", "biopython", "numpy", "simplejson"];
const OUT_DIR = "/work/out";
// What the app offers of Panaroo's output folder (the rest are its working files).
const KEEP = ["gene_presence_absence.csv", "gene_presence_absence.Rtab", "gene_presence_absence_roary.csv",
  "summary_statistics.txt", "pan_genome_reference.fa", "final_graph.gml", "struct_presence_absence.Rtab"];

let client = null;
const logLines = [];

// Panaroo's progress lines (it prints them when verbose) become stages.
const STAGE_RE = /^(pre-processing gff3 files|running cmd: cd-hit |generating initial network|Processing paralogs|collapse mistranslations|collapse gene families with refound genes|collapse gene families|trimming contig ends|refinding genes|writing output)/;

function log(text) {
  for (let line of String(text).split("\n")) {
    // tqdm redraws its bar with carriage returns: keep the last state of each line
    if (line.includes("\r")) line = line.split("\r").filter(Boolean).pop() || "";
    const m = STAGE_RE.exec(line);
    if (m) self.postMessage({ type: "stage", name: m[1] });
    logLines.push(line);
    self.postMessage({ type: "log", text: line });
  }
}

async function runPanaroo({ files, args }) {
  logLines.length = 0;
  log("panaroo " + args.join(" "));
  // Panaroo reads the genome from the GFF3 itself (Bakta's .gff3, Prokka's .gff)
  for (const f of files) {
    if (!/\.gff3?$/i.test(f.name)) continue;
    if (!(await f.text()).includes("##FASTA")) {
      throw new Error(`${f.name} has no ##FASTA section. Panaroo needs GFF3 files with the genome sequence ` +
        "embedded, as Bakta (.gff3) and Prokka (.gff) write them.");
    }
  }
  log("Loading Python (Pyodide) and Panaroo…");
  // A fixed hash seed: Panaroo writes the genes of a cluster in set order, which
  // would otherwise change from run to run (tools/panaroo/compare-outputs.py).
  const pyodide = await createPython(PACKAGES, log, { PYTHONHASHSEED: "0" });
  const wheels = await fetch(ROOT + "vendor/panaroo/wheels.json").then((r) => r.json());
  await pyodide.loadPackage([...PYODIDE_PACKAGES,
    ROOT + "vendor/pyodide/" + pyodide.lockfile.packages.networkx.file_name,
    ...wheels.map((w) => ROOT + "vendor/panaroo/" + w)], { messageCallback: () => {} });
  const FS = pyodide.FS;
  client = new PageClient(FS, log);

  FS.mkdirTree(INPUT_ROOT);
  FS.mount(FS.filesystems.WORKERFS, { files }, INPUT_ROOT);
  FS.mkdirTree(OUT_DIR);

  self.bioRunTool = (name, toolArgs, stdin, cwd) => client.runTool(name, toolArgs, stdin, cwd);
  self.bioRunPipeline = (stages) => client.runPipeline(stages); // (biobridge: tools piped into each other)
  self.bioRunStreamed = (name, args, stdin, cwd) => client.runStreamed(name, args, stdin, cwd); // (stdout read as written)

  { const p = pyodide.toPy(args); pyodide.globals.set("panaroo_args", p); p.destroy(); } // (not left to the garbage collector: see pyenv.js)
  const code = await pyodide.runPythonAsync(`
import os, sys, traceback
sys.path[:0] = ["/opt", "/opt/panaroo", "/opt/panaroo/site"]  # /opt: the page's biobridge
os.chdir("/work")
import panaroo_bridge
panaroo_bridge.setup()
try:
    rc = panaroo_bridge.run(list(panaroo_args))
except Exception:
    traceback.print_exc()
    rc = 1
rc
`);
  const outputs = {};
  for (const name of KEEP) {
    try { outputs[name] = new Blob([FS.readFile(OUT_DIR + "/" + name)]); } catch { /* not written */ }
  }
  outputs["panaroo.log"] = new Blob([logLines.join("\n") + "\n"], { type: "text/plain" });
  return { code, outputs };
}

self.onmessage = async (e) => {
  const m = e.data;
  if (client && client.handleReply(m)) return;
  if (m.type !== "run") return;
  try {
    const { code, outputs } = await runPanaroo(m);
    self.postMessage({ type: "done", code, outputs });
  } catch (err) {
    self.postMessage({ type: "error", message: String(err && err.stack ? (String(err.stack).includes(String(err.message)) ? err.stack : `${err}\n${err.stack}`) : err) });
  }
};
