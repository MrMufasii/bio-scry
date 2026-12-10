// Module worker: runs the Flye assembler entirely in the browser.
//
// Flye's own (unmodified) Python driver runs here in Pyodide. biobridge routes
// its tool calls (flye-modules, flye-minimap2, flye-samtools) to the page, which
// runs the WebAssembly builds (tools.js), and its parallel Python stages
// (consensus, bubbles) to helper Pyodide workers started by the page (pool.js).
// JSPI lets the synchronous Python wait for those replies without blocking
// this worker's event loop.
//
// Messages in:  { type: "run", files: File[], args: string[], env?: {}, pythonWorkers?: n }
//               replies: { type: "tool-result" | "pmap-result", id, result | error }
// Messages out: { type: "log", text } | { type: "stage", name }
//               | { type: "tool" | "pmap" | "share", ... } (requests to the page)
//               | { type: "done", code, outputs: {name: Blob} } | { type: "error", message }
import { INPUT_ROOT } from "./tools.js";
import { createPython, PageClient } from "./pyenv.js";

export const FLYE_PACKAGES = [{ url: "vendor/flye/flye-py.zip", extractDir: "/opt/flye" }];
const TOOLS = ["flye-modules", "flye-minimap2", "flye-samtools"];
const OUT_DIR = "/work/out";
const OUTPUT_FILES = ["assembly.fasta", "assembly_graph.gfa", "assembly_graph.gv",
  "assembly_info.txt", "flye.log", "params.json"];

let client = null;

function log(text) {
  const m = /^.*>>>STAGE: (\S+)/.exec(text);
  if (m) self.postMessage({ type: "stage", name: m[1] });
  self.postMessage({ type: "log", text });
}

async function runFlye({ files, args, env, pythonWorkers }) {
  log("Loading Python (Pyodide)…");
  const pyodide = await createPython(FLYE_PACKAGES, log);
  const FS = pyodide.FS;
  client = new PageClient(FS, log);
  client.env = env || {};

  // Inputs: mounted read-only from the user's files when possible (no copy).
  FS.mkdirTree(INPUT_ROOT);
  const WORKERFS = FS.filesystems && FS.filesystems.WORKERFS;
  if (WORKERFS) {
    FS.mount(WORKERFS, { files }, INPUT_ROOT);
  } else {
    for (const f of files) {
      FS.writeFile(INPUT_ROOT + "/" + f.name, new Uint8Array(await f.arrayBuffer()));
    }
  }
  FS.mkdirTree("/work");

  // Python -> JS bridges (awaited from Python via JSPI run_sync).
  self.bioRunTool = (name, toolArgs, stdin) => client.runTool(name, toolArgs, stdin);
  self.bioRunPipeline = (stages) => client.runPipeline(stages); // (biobridge: tools piped into each other)
  self.bioRunStreamed = (name, args, stdin, cwd) => client.runStreamed(name, args, stdin, cwd); // (stdout read as written)
  self.bioParallelMap = (module, func, ctx, njobs, shared, workers, keep) =>
    client.parallelMap(module, func, ctx, njobs, shared, workers, keep).then((r) => {
      self.postMessage({ type: "timing", text: `python driver after ${func} | mem ${(pyodide._module.HEAP8.length / 2 ** 20).toFixed(0)} MB at ${((performance.timeOrigin + performance.now()) / 1000).toFixed(2)}..${((performance.timeOrigin + performance.now()) / 1000).toFixed(2)}` });
      return r;
    });

  { const p = pyodide.toPy(["flye", ...args, "-o", OUT_DIR]); pyodide.globals.set("flye_argv", p); p.destroy(); } // (not left to the garbage collector: see pyenv.js)
  { const p = pyodide.toPy(TOOLS); pyodide.globals.set("tool_names", p); p.destroy(); } // (not left to the garbage collector: see pyenv.js)
  pyodide.globals.set("python_workers", pythonWorkers || 1);
  const code = await pyodide.runPythonAsync(`
import sys, os
sys.path[:0] = ["/opt", "/opt/flye"]
os.chdir("/work")
import biobridge
biobridge.register_tools(*tool_names)
biobridge.install()

# Flye looks its helpers up on PATH; in the browser they are registered tools.
import flye.utils.utils as _u
_u.which = lambda program: program

sys.argv = list(flye_argv)
from flye.main import main
biobridge.enable_parallel(python_workers)
# C versions of the consensus and bubble loops (same results; see tools/flye/accel)
import flye_fast
print("flye_accel:", "on" if flye_fast.install() else "not available")
try:
    rc = main()
except SystemExit as e:
    rc = e.code
rc = 0 if rc is None else int(rc)
rc
`);

  const outputs = {};
  for (const name of OUTPUT_FILES) {
    try {
      outputs[name] = new Blob([FS.readFile(OUT_DIR + "/" + name)]);
    } catch (_) { /* not produced */ }
  }
  return { code, outputs };
}

self.onmessage = async (e) => {
  const m = e.data;
  if (client && client.handleReply(m)) return;
  if (m.type !== "run") return;
  try {
    const { code, outputs } = await runFlye(m);
    self.postMessage({ type: "done", code, outputs });
  } catch (err) {
    self.postMessage({ type: "error", message: String(err && err.stack ? (String(err.stack).includes(String(err.message)) ? err.stack : `${err}\n${err.stack}`) : err) });
  }
};
