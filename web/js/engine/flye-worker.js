// Module worker: runs the Flye assembler entirely in the browser.
//
// Flye's own (unmodified) Python driver runs here in Pyodide. Its calls to
// flye-modules / flye-minimap2 / flye-samtools are routed by biobridge.py to
// bioRunTool(), which sends the tool's input files to the page; the page runs the
// WebAssembly tool (see tools.js serveTools) and returns the files it changed.
// JSPI lets the synchronous Python wait for that reply without blocking this
// worker's event loop.
//
// Messages in:  { type: "run", files: File[], args: string[], env?: {} }
//               { type: "tool-result", id, result | error }
// Messages out: { type: "log", text } | { type: "stage", name }
//               | { type: "tool", id, name, args, stdin, bundle }
//               | { type: "done", code, outputs: {name: Blob} } | { type: "error", message }
import { INPUT_ROOT, collectFiles, applyChanges } from "./tools.js";
import { loadPyodide } from "../../vendor/pyodide/pyodide.mjs";

const ROOT = new URL("../../", import.meta.url).href; // web/
const TOOLS = ["flye-modules", "flye-minimap2", "flye-samtools"];
const OUT_DIR = "/work/out";
const OUTPUT_FILES = ["assembly.fasta", "assembly_graph.gfa", "assembly_graph.gv",
  "assembly_info.txt", "flye.log", "params.json"];

function log(text) {
  const m = /^.*>>>STAGE: (\S+)/.exec(text);
  if (m) self.postMessage({ type: "stage", name: m[1] });
  self.postMessage({ type: "log", text });
}

// --- tool calls via the page ---------------------------------------------------------
let nextId = 1;
const pending = new Map();

let toolEnv = {};

function requestTool(name, args, stdin, bundle) {
  const id = nextId++;
  const transfer = bundle.files.map(([, data]) => data.buffer);
  if (stdin) transfer.push(stdin.buffer);
  self.postMessage({ type: "tool", id, name, args, stdin, bundle, env: toolEnv }, transfer);
  return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
}

async function runFlye(files, flyeArgs) {
  log("Loading Python (Pyodide)…");
  const pyodide = await loadPyodide({
    indexURL: ROOT + "vendor/pyodide/",
    stdout: log,
    stderr: log,
  });
  const FS = pyodide.FS;

  log("Loading Flye…");
  const [pkg, bridge] = await Promise.all([
    fetch(ROOT + "vendor/flye/flye-py.zip").then((r) => r.arrayBuffer()),
    fetch(ROOT + "py/biobridge.py").then((r) => r.text()),
  ]);
  pyodide.unpackArchive(pkg, "zip", { extractDir: "/opt/flye" });
  FS.writeFile("/opt/biobridge.py", bridge);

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

  // Python -> JS bridge for tool calls (awaited from Python via JSPI run_sync).
  self.bioRunTool = async (name, args, stdin) => {
    const argv = Array.from(args, String);
    log("$ " + name + " " + argv.join(" "));
    const bundle = collectFiles(FS, argv);
    const res = await requestTool(name, argv, stdin ? new Uint8Array(stdin) : null, bundle);
    applyChanges(FS, res.changed);
    return { code: res.code, stdout: res.stdout, stderr: res.stderr };
  };

  pyodide.globals.set("flye_argv", pyodide.toPy(["flye", ...flyeArgs, "-o", OUT_DIR]));
  pyodide.globals.set("tool_names", pyodide.toPy(TOOLS));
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
  if (m.type === "tool-result") {
    const p = pending.get(m.id);
    pending.delete(m.id);
    if (!p) return;
    if (m.error) p.reject(new Error(m.error));
    else p.resolve(m.result);
    return;
  }
  if (m.type !== "run") return;
  try {
    toolEnv = m.env || {};
    const { code, outputs } = await runFlye(m.files, m.args);
    self.postMessage({ type: "done", code, outputs });
  } catch (err) {
    self.postMessage({ type: "error", message: String((err && err.stack) || err) });
  }
};
