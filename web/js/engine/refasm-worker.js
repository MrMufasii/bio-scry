// Module worker: reference-guided scaffolding of a draft assembly with RagTag 2.1.0.
//
// RagTag (Python, unmodified) runs in Pyodide through the driver the native
// validation runs too (tools/refasm/py/refasm_scaffold.py, shipped in
// vendor/refasm/refasm.zip): its scripts run in this interpreter
// (refasm_ragtag.py), `import pysam` finds a small pure-Python FastaFile
// stand-in, and its minimap2 runs go to the page as WebAssembly tool runs.
// tools/refasm/test-node.sh compares this with native RagTag (real pysam).
//
// Started by web/js/workflows/refasm.js (not by the runner: the workflow's other
// mode runs on the page), which serves its tool requests with tools.js: serveTools.
//
// Messages in:  { type: "run", files: File[], args: { ref, contigs, name, threads,
//                 correct, inferGaps, minUnique, minMapq, minGrouping } }
//               replies: { type: "tool-result", id, result | error }
// Messages out: { type: "log", text } | { type: "tool", ... }
//               | { type: "done", code, outputs: {name: Blob} } | { type: "error", message }
import { INPUT_ROOT } from "./tools.js";
import { createPython, PageClient, ROOT } from "./pyenv.js";

const PACKAGE = { url: "vendor/refasm/refasm.zip", extractDir: "/opt/refasm" };
// RagTag's `correct` imports numpy and intervaltree at the top of its script
const CORRECT_WHEELS = ["intervaltree-3.2.1-py2.py3-none-any.whl", "sortedcontainers-2.4.0-py2.py3-none-any.whl"];
const OUT = "/work/out";

let client = null;
const log = (text) => self.postMessage({ type: "log", text });

async function runScaffold({ files, args }) {
  log("[refasm] Loading Python (Pyodide) and RagTag…");
  const pyodide = await createPython([PACKAGE], log);
  if (args.correct) {
    await pyodide.loadPackage(["numpy", ...CORRECT_WHEELS.map((w) => ROOT + "vendor/refasm/wheels/" + w)],
      { messageCallback: () => {} });
  }
  const FS = pyodide.FS;
  FS.mkdirTree(INPUT_ROOT);
  FS.mount(FS.filesystems.WORKERFS, { files }, INPUT_ROOT);
  FS.mkdirTree(OUT);
  client = new PageClient(FS, log);
  self.bioRunTool = (name, toolArgs, stdin, cwd) => client.runTool(name, toolArgs, stdin, cwd);
  self.bioRunPipeline = (stages) => client.runPipeline(stages); // (biobridge: tools piped into each other)
  self.bioRunStreamed = (name, args, stdin, cwd) => client.runStreamed(name, args, stdin, cwd); // (stdout read as written)

  const argv = ["--ref", args.ref, "--contigs", args.contigs, "--outdir", OUT, "--name", args.name,
    "--threads", String(args.threads || 1), "--min-unique", String(args.minUnique ?? 1000),
    "--min-mapq", String(args.minMapq ?? 10), "--min-grouping", String(args.minGrouping ?? 0.2)];
  if (args.correct) argv.push("--correct");
  if (args.inferGaps) argv.push("--infer-gaps");
  { const p = pyodide.toPy(argv); pyodide.globals.set("driver_args", p); p.destroy(); } // (not left to the garbage collector: see pyenv.js)
  const code = await pyodide.runPythonAsync(`
import os, sys
sys.path[:0] = ["/opt", "/opt/refasm/py"]
os.chdir("/work")
import refasm_scaffold
refasm_scaffold.main(list(driver_args))
`);
  // the files of the output folder itself (RagTag's own folders stay behind,
  // except its alignments and logs, which are small and useful)
  const outputs = {};
  for (const name of FS.readdir(OUT)) {
    const path = OUT + "/" + name;
    if (name === "." || name === ".." || FS.isDir(FS.stat(path).mode)) continue;
    if (name === "reference.fasta" || name === "contigs.fasta") continue; // unzipped copies of the inputs
    outputs[name] = new Blob([FS.readFile(path)]);
  }
  for (const [name, path] of [["ragtag.scaffold.asm.paf", OUT + "/ragtag_scaffold/ragtag.scaffold.asm.paf"],
    ["ragtag.scaffold.confidence.txt", OUT + "/ragtag_scaffold/ragtag.scaffold.confidence.txt"]]) {
    try { outputs[name] = new Blob([FS.readFile(path)]); } catch (_) { /* not written */ }
  }
  return { code: code || 0, outputs };
}

self.onmessage = async (e) => {
  const m = e.data;
  if (client && client.handleReply(m)) return;
  if (m.type !== "run") return;
  try {
    const { code, outputs } = await runScaffold(m);
    self.postMessage({ type: "done", code, outputs });
  } catch (err) {
    self.postMessage({ type: "error", message: String(err && err.stack ? (String(err.stack).includes(String(err.message)) ? err.stack : `${err}\n${err.stack}`) : err) });
  }
};
