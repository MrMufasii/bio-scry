// Module worker: runs the Unicycler assembler (0.5.1) entirely in the browser.
//
// Unicycler's Python runs here in Pyodide, with its C++ library (cpp_functions:
// SeqAn alignment, minimap, miniasm) as a Pyodide side module loaded by ctypes, as
// natively. biobridge routes the programs it starts to the page: spades.py runs in
// this same Python (from the SPAdes package), and spades-hammer, spades-core, racon,
// makeblastdb and tblastn run as WebAssembly tools (tools.js). See
// tools/unicycler/py/unicycler_web.py for the few things set up for a Python without
// processes or threads.
//
// Messages in:  { type: "run", files: File[], args: string[], env?: {}, pythonWorkers?: n }
//               replies: { type: "tool-result" | "pmap-result", id, result | error }
// Messages out: { type: "log", text } | { type: "stage", name }
//               | { type: "tool" | "share", ... } (requests to the page)
//               | { type: "done", code, outputs: {name: Blob} } | { type: "error", message }
import { INPUT_ROOT } from "./tools.js";
import { createPython, PageClient, ROOT } from "./pyenv.js";

export const UNICYCLER_PACKAGES = [
  { url: "vendor/spades/spades-py.zip", extractDir: "/opt/spades" },
  { url: "vendor/unicycler/unicycler-py.zip", extractDir: "/opt/unicycler" },
];
const CPP_FUNCTIONS = "vendor/unicycler/cpp_functions.so";
const OUT_DIR = "/work/out";
const HASH_SEED = "0";
const OUTPUT_FILES = ["assembly.fasta", "assembly.gfa", "unicycler.log", "002_depth_filter.gfa",
  "001_spades_graph_k", "miniasm_assembly/12_unitig_graph.gfa", "miniasm_assembly/13_racon_polished.gfa"];
// Tools whose arguments are relative to the directory Unicycler changed into
// (it builds a BLAST database of each circular contig in a temporary directory).
const CWD_TOOLS = new Set(["makeblastdb", "tblastn"]);

let client = null;

// Unicycler's section headers: "Bridged assembly graph (2026-12-04 10:43:18)".
const HEADER = /^([A-Z][A-Za-z0-9 ,+/'-]+?) \(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\)$/;

function log(text) {
  for (const line of String(text).split("\n")) {
    const m = HEADER.exec(line);
    if (m) self.postMessage({ type: "stage", name: m[1] });
  }
  self.postMessage({ type: "log", text });
}

async function runUnicycler({ files, args, env, pythonWorkers }) {
  log("Loading Python (Pyodide)…");
  const [pyodide, so] = await Promise.all([
    // As natively (tools/unicycler/test-node.sh): the same string-hash seed, so set
    // iteration orders match. Helper Pythons get it through client.env.
    createPython(UNICYCLER_PACKAGES, log, { PYTHONHASHSEED: HASH_SEED }),
    fetch(ROOT + CPP_FUNCTIONS).then((r) => {
      if (!r.ok) throw new Error(`Not available: ${CPP_FUNCTIONS} (${r.status})`);
      return r.arrayBuffer();
    }),
  ]);
  const FS = pyodide.FS;
  FS.writeFile("/opt/unicycler/unicycler/cpp_functions.so", new Uint8Array(so));
  client = new PageClient(FS, log);
  client.env = { ...(env || {}), PYTHONHASHSEED: HASH_SEED };
  // SPAdes' tools find their files through config files under its output
  // directory: sync that whole directory (only changed files cross).
  client.syncRoots = [OUT_DIR + "/spades_assembly"];
  client.toolOpts = { liveStdout: false, keepOutputs: true };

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

  self.bioRunTool = (name, toolArgs, stdin, cwd) => {
    const dir = cwd || FS.cwd();
    if (!CWD_TOOLS.has(name)) return client.runTool(name, toolArgs, stdin, dir);
    const roots = client.syncRoots;
    client.syncRoots = [...roots, dir]; // the files it names relative to dir
    try {
      return client.runTool(name, toolArgs, stdin, dir); // collects files before its first await
    } finally {
      client.syncRoots = roots;
    }
  };

  // Unicycler's parallel stages come in long runs of like size (its alignment
  // rounds): the same helper Pythons run them all (keep, see pool.js).
  self.bioParallelMap = (module, func, ctx, njobs, shared, workers, keep) =>
    client.parallelMap(module, func, ctx, njobs, shared, workers, keep ?? true);

  { const p = pyodide.toPy([...args, "-o", OUT_DIR]); pyodide.globals.set("uni_args", p); p.destroy(); } // (not left to the garbage collector: see pyenv.js)
  pyodide.globals.set("python_workers", pythonWorkers || 1);
  const code = await pyodide.runPythonAsync(`
import os, sys
sys.path[:0] = ["/opt", "/opt/unicycler"]
os.chdir("/work")
import unicycler_web
unicycler_web.setup("/opt/spades/bin/spades.py")
unicycler_web.enable_parallel(python_workers)  # helper Pythons (long-read alignment, bridges)
unicycler_web.run(list(uni_args))
`);

  const outputs = {};
  for (const name of OUTPUT_FILES) {
    let path = OUT_DIR + "/" + name;
    if (name.endsWith("_k")) { // the largest k-mer's SPAdes graph
      const k = FS.readdir(OUT_DIR).filter((f) => f.startsWith(name)).sort().pop();
      if (!k) continue;
      path = OUT_DIR + "/" + k;
    }
    try {
      outputs[path.slice(OUT_DIR.length + 1)] = new Blob([FS.readFile(path)]);
    } catch (_) { /* not produced */ }
  }
  return { code, outputs };
}

self.onmessage = async (e) => {
  const m = e.data;
  if (client && client.handleReply(m)) return;
  if (m.type !== "run") return;
  try {
    const { code, outputs } = await runUnicycler(m);
    self.postMessage({ type: "done", code, outputs });
  } catch (err) {
    self.postMessage({ type: "error", message: String(err && err.stack ? (String(err.stack).includes(String(err.message)) ? err.stack : `${err}\n${err.stack}`) : err) });
  }
};
