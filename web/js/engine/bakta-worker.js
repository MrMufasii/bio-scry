// Module worker: annotates a bacterial genome with Bakta entirely in the browser.
//
// Bakta's own (unmodified) Python runs here in Pyodide, with pyrodigal (gene
// calling, ships with Pyodide) and pyhmmer (built for Pyodide). biobridge sends
// its tool runs (aragorn, pilercr, cmscan, diamond) to the page, which runs the
// WebAssembly builds. The database (Bakta's light DB) is in the browser's own
// storage: mounted read-only here at /db (read from disk on demand, e.g.
// SQLite lookups), and handed to tools by the page (see tools.js DATA_ROOT).
//
// tRNAscan-SE (Perl) runs on the page in the WebAssembly Perl; AMRFinderPlus's
// amrfinder (WebAssembly, JSPI) runs blastp/hmmsearch/its helpers through the
// page's shell; blastn finds oriC/oriT.
//
// Messages in:  { type: "run", files: File[], args: string[], dbName }
//               replies: { type: "tool-result", id, result | error }
// Messages out: { type: "log", text } | { type: "stage", name }
//               | { type: "tool", ... } (requests to the page)
//               | { type: "done", code, outputs: {name: Blob} } | { type: "error", message }
import { INPUT_ROOT, DATA_ROOT } from "./tools.js";
import { createPython, PageClient, ROOT } from "./pyenv.js";
import * as datastore from "./datastore.js";

const PACKAGES = [{ url: "vendor/bakta/bakta-py.zip", extractDir: "/opt/bakta" }];
const PYODIDE_PACKAGES = ["pyrodigal", "biopython", "matplotlib", "pandas", "numpy", "pyyaml", "requests"];
const TOOLS = ["aragorn", "pilercr", "cmscan", "diamond", "tRNAscan-SE", "blastn", "amrfinder"];
const OUT_DIR = "/work/out";

let client = null;

/**
 * Read-ahead for WORKERFS (files read from the browser's storage on demand).
 * WORKERFS reads each request with one synchronous Blob read; HMMER streams the
 * 1 GB Pfam database in small requests, so per-request cost dominated (minutes
 * instead of seconds). Cache one window per file: sequential reads grow it up to
 * 8 MB, random reads (SQLite pages) use 64 KB.
 */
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

// Bakta's progress lines ("predict rRNAs...") become stages.
const STAGE_RE = /^(Parse genome sequences|Start annotation|predict [^.]+|detect [^.]+|apply feature overlap filters|select features|improve annotations|Export annotation results)/;

function log(text) {
  for (const line of String(text).split("\n")) {
    const m = STAGE_RE.exec(line);
    if (m) self.postMessage({ type: "stage", name: m[1] });
  }
  self.postMessage({ type: "log", text });
}

async function runBakta({ files, args, data, pythonWorkers, concurrentRna }) {
  log("Loading Python (Pyodide) and Bakta…");
  if (pythonWorkers > 1) self.postMessage({ type: "pmap-warm", workers: pythonWorkers, env: {} });
  const pyodide = await createPython(PACKAGES, log);
  const wheels = await fetch(ROOT + "vendor/bakta/wheels.json").then((r) => r.json());
  await pyodide.loadPackage([...PYODIDE_PACKAGES, ...wheels.map((w) => ROOT + "vendor/bakta/wheels/" + w)],
    { messageCallback: () => {} });
  const FS = pyodide.FS;
  client = new PageClient(FS, log);
  const WORKERFS = FS.filesystems.WORKERFS;
  addReadAhead(WORKERFS);

  // Inputs and the database, read-only and read from disk on demand.
  FS.mkdirTree(INPUT_ROOT);
  FS.mount(WORKERFS, { files }, INPUT_ROOT);
  const db = await datastore.filesFor(data);
  if (!db.size) throw new Error("The Bakta database is not installed.");
  FS.mkdirTree(DATA_ROOT);
  FS.mount(WORKERFS, { blobs: [...db].map(([name, data]) => ({ name, data })) }, DATA_ROOT);
  FS.mkdirTree("/work/tmp");

  self.bioRunTool = (name, toolArgs, stdin, cwd) => client.runTool(name, toolArgs, stdin, cwd);
  // Process pools (the sORF overlap filter) run in helper Pythons on the page.
  self.bioParallelMap = (module, func, ctx, njobs, shared, workers) =>
    client.parallelMap(module, func, ctx, njobs, shared, workers);

  pyodide.globals.set("bakta_args", pyodide.toPy(args));
  pyodide.globals.set("tool_names", pyodide.toPy(TOOLS));
  pyodide.globals.set("python_workers", pythonWorkers || 1);
  pyodide.globals.set("concurrent_rna", concurrentRna !== false);
  const code = await pyodide.runPythonAsync(`
import os, sys, types
sys.path[:0] = ["/opt", "/opt/bakta"]
os.chdir("/work")
import biobridge
biobridge.register_tools(*tool_names)
biobridge.install()
biobridge.enable_parallel(python_workers)

# pyhmmer asks psutil for the CPU count; Pyodide has no psutil.
psutil = types.ModuleType("psutil")
psutil.cpu_count = lambda logical=True: biobridge.cpu_count()
sys.modules["psutil"] = psutil

# Python cannot start threads here: run pyhmmer's searches on this thread.
import pyhmmer
_hmmsearch = pyhmmer.hmmsearch
def _hmmsearch_1cpu(*a, **k):
    k["cpus"] = 1
    return _hmmsearch(*a, **k)
pyhmmer.hmmsearch = _hmmsearch_1cpu

sys.argv = ["bakta"] + list(bakta_args)
import bakta.main

# The RNA gene and CRISPR predictions (and gene prediction) only read the genome
# and write their own files: the first one asked for starts all of them at once
# (asyncio tasks; JSPI lets each wait for its tool run on its own stack), and each
# returns its own result when Bakta asks for it, in Bakta's order. Same results,
# less waiting.
if concurrent_rna:
    import asyncio
    from pyodide.ffi import run_sync
    import bakta.config as _cfg
    import bakta.features.t_rna, bakta.features.tm_rna, bakta.features.r_rna
    import bakta.features.nc_rna, bakta.features.nc_rna_region, bakta.features.crispr
    _rna = [("skip_trna", bakta.features.t_rna, "predict_t_rnas"),
            ("skip_tmrna", bakta.features.tm_rna, "predict_tm_rnas"),
            ("skip_rrna", bakta.features.r_rna, "predict_r_rnas"),
            ("skip_ncrna", bakta.features.nc_rna, "predict_nc_rnas"),
            ("skip_ncrna_region", bakta.features.nc_rna_region, "predict_nc_rna_regions"),
            ("skip_crispr", bakta.features.crispr, "predict_crispr")]
    _rna_orig = {name: getattr(mod, name) for _, mod, name in _rna}
    _rna_tasks = {}
    _rna_started = []
    def _rna_start(data, sequences_path):
        _rna_started.append(True)
        async def call(f):
            return f(data, sequences_path)
        for skip, _, name in _rna:
            if not getattr(_cfg, skip):
                _rna_tasks[name] = asyncio.ensure_future(call(_rna_orig[name]))
        # gene prediction (pyrodigal, in Python) comes next in Bakta: it runs on
        # this thread while the RNA tools run on the page
        if not _cfg.skip_cds:
            async def cds():
                return _cds_orig(data)
            _rna_tasks["cds"] = asyncio.ensure_future(cds())
    def _rna_wrap(name):
        def predict(data, sequences_path):
            if not _rna_started:
                _rna_start(data, sequences_path)
            task = _rna_tasks.pop(name, None)
            return run_sync(task) if task is not None else _rna_orig[name](data, sequences_path)
        return predict
    for _, mod, name in _rna:
        setattr(mod, name, _rna_wrap(name))
    import bakta.features.cds
    _cds_orig = bakta.features.cds.predict
    def _cds_predict(data):
        task = _rna_tasks.pop("cds", None)
        return run_sync(task) if task is not None else _cds_orig(data)
    bakta.features.cds.predict = _cds_predict

try:
    bakta.main.main()
    rc = 0
except SystemExit as e:
    rc = e.code
    if isinstance(rc, str):
        print(rc, file=sys.stderr)  # sys.exit("ERROR: ...") prints only at interpreter exit
rc = 0 if rc is None else (rc if isinstance(rc, int) else 1)
rc
`);

  const outputs = {};
  try {
    for (const name of FS.readdir(OUT_DIR)) {
      if (name === "." || name === "..") continue;
      const p = OUT_DIR + "/" + name;
      if (!FS.isDir(FS.stat(p).mode)) outputs[name] = new Blob([FS.readFile(p)]);
    }
  } catch (_) { /* no output directory */ }
  return { code, outputs };
}

self.onmessage = async (e) => {
  const m = e.data;
  if (client && client.handleReply(m)) return;
  if (m.type !== "run") return;
  try {
    const { code, outputs } = await runBakta(m);
    self.postMessage({ type: "done", code, outputs });
  } catch (err) {
    self.postMessage({ type: "error", message: String((err && err.stack) || err) });
  }
};
