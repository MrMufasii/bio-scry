// Module worker: runs the SPAdes assembler entirely in the browser.
//
// SPAdes' own (unmodified) pipeline, spades.py, runs here in Pyodide from a copy
// of a SPAdes install at /opt/spades. biobridge routes its steps to the page:
// spades-hammer (read error correction) and spades-core (one run per k) run as
// WebAssembly with OpenMP threads (tools.js); its helper scripts (copy_files.py,
// breaking_scaffolds_script.py) run in this Python.
//
// SPAdes' tools find their files through config files under the output
// directory, so the whole output directory is synced to every tool run (only
// changed files cross). The page keeps every tool output; large ones (the
// corrected reads) stay there and the Python side gets a placeholder.
//
// Messages in:  { type: "run", files: File[], args: string[], env?: {} }
//               replies: { type: "tool-result", id, result | error }
// Messages out: { type: "log", text } | { type: "stage", name }
//               | { type: "tool", ... } (requests to the page)
//               | { type: "done", code, outputs: {name: Blob} } | { type: "error", message }
import { INPUT_ROOT } from "./tools.js";
import { createPython, PageClient } from "./pyenv.js";

export const SPADES_PACKAGES = [{ url: "vendor/spades/spades-py.zip", extractDir: "/opt/spades" }];
const TOOLS = ["spades-hammer", "spades-core"];
const OUT_DIR = "/work/out";
const OUTPUT_FILES = ["contigs.fasta", "scaffolds.fasta", "assembly_graph_with_scaffolds.gfa",
  "assembly_graph.fastg", "contigs.paths", "scaffolds.paths", "spades.log", "params.txt",
  "warnings.log"];

let client = null;

function log(text) {
  for (const line of String(text).split("\n")) {
    const m = /^===== (.+?) started\./.exec(line);
    if (m) self.postMessage({ type: "stage", name: m[1] });
  }
  self.postMessage({ type: "log", text });
}

async function runSpades({ files, args, env }) {
  log("Loading Python (Pyodide)…");
  const pyodide = await createPython(SPADES_PACKAGES, log);
  const FS = pyodide.FS;
  client = new PageClient(FS, log);
  client.env = env || {};
  client.syncRoots = [OUT_DIR];
  client.toolOpts = { liveStdout: true, keepOutputs: true };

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

  self.bioRunTool = (name, toolArgs, stdin, cwd) => client.runTool(name, toolArgs, stdin, cwd);
  self.bioRunPipeline = (stages) => client.runPipeline(stages); // (biobridge: tools piped into each other)
  self.bioRunStreamed = (name, args, stdin, cwd) => client.runStreamed(name, args, stdin, cwd); // (stdout read as written)

  { const p = pyodide.toPy([...args, "-o", OUT_DIR]); pyodide.globals.set("spades_args", p); p.destroy(); } // (not left to the garbage collector: see pyenv.js)
  { const p = pyodide.toPy(TOOLS); pyodide.globals.set("tool_names", p); p.destroy(); } // (not left to the garbage collector: see pyenv.js)
  const code = await pyodide.runPythonAsync(`
import logging, os, runpy, sys
sys.path[:0] = ["/opt"]
os.chdir("/work")
import biobridge
biobridge.register_tools(*tool_names)
biobridge.install()

# spades.py finds its install from its own location (bin/ next to share/spades).
SPADES = "/opt/spades/bin/spades.py"
sys.path[:0] = ["/opt/spades/bin", "/opt/spades/share/spades"]

# Tool output is shown live by the page; SPAdes relays it to its logger once the
# tool ends. Keep that copy in spades.log only, not on the console a second time.
from spades_pipeline import support as _support
_sys_call = _support.sys_call

class _Mute(logging.Filter):
    def filter(self, record):
        return False

def _quiet_sys_call(cmd, logger_instance=None, cwd=None):
    handlers = [h for h in (logger_instance.handlers if logger_instance else [])
                if type(h) is logging.StreamHandler]
    mute = _Mute()
    for h in handlers:
        h.addFilter(mute)
    try:
        return _sys_call(cmd, logger_instance, cwd)
    finally:
        for h in handlers:
            h.removeFilter(mute)

_support.sys_call = _quiet_sys_call

sys.argv = [SPADES] + list(spades_args)
try:
    runpy.run_path(SPADES, run_name="__main__")
    rc = 0
except SystemExit as e:
    rc = e.code
rc = 0 if rc is None else (rc if isinstance(rc, int) else 1)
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
    const { code, outputs } = await runSpades(m);
    self.postMessage({ type: "done", code, outputs });
  } catch (err) {
    self.postMessage({ type: "error", message: String(err && err.stack ? (String(err.stack).includes(String(err.message)) ? err.stack : `${err}\n${err.stack}`) : err) });
  }
};
