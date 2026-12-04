// Run Bakta's Python in Pyodide under Node, the way web/js/engine/bakta-worker.js
// runs it in the browser, but with the external tools (aragorn, cmscan, diamond,
// tRNAscan-SE, blastn, amrfinder, ...) run natively. So the time difference to a
// native Bakta run is the cost of Python in WebAssembly, nothing else.
//
//   node tools/bakta/pyodide-node.mjs [--profile out.txt] [--accel dir] [--helpers n]
//        [--script file.py] -- <bakta args | script args>
//
// Host paths are mounted at the same paths inside Pyodide (NODEFS), so the native
// tools and Bakta see the same files. Tools are looked up on PATH. Progress lines
// are printed with the elapsed time ("[  12.3] predict rRNAs..."). --accel puts a
// directory with bakta_accel (a Pyodide build, tools/bakta/build-accel.sh) on
// sys.path and installs it. --profile writes cProfile statistics (by self time).
// --script file.py runs that script (sys.argv = [file, <args>]) instead of Bakta,
// e.g. tools/bakta/accel/check_equiv.py.
// --helpers n: n helper Pythons in worker threads, as the browser's
// py-helper-worker.js: process pools run there (biobridge), and with --accel each
// hmmsearch is split across them (bakta_fast.split_hmmsearch). Without it, process
// pools run inline in the one Python.
import { spawn } from "node:child_process";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { fileURLToPath } from "node:url";
import path from "node:path";
import fs from "node:fs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "../..");
const VENDOR = process.env.VENDOR || path.join(REPO, "web/vendor");
const { loadPyodide } = await import(path.join(VENDOR, "pyodide/pyodide.mjs"));

const t0 = Date.now();
const stamp = () => ((Date.now() - t0) / 1000).toFixed(1).padStart(6);
const out = (s) => process.stdout.write(`[${stamp()}] ${s}\n`);

globalThis.bioRunTool = (name, args, stdin, cwd) => new Promise((resolve, reject) => {
  const p = spawn(name, Array.from(args, String), { cwd: cwd || process.cwd(), stdio: ["pipe", "pipe", "pipe"] });
  const o = [], e = [], c = [];
  p.stdout.on("data", (d) => { o.push(d); c.push(d); });
  p.stderr.on("data", (d) => { e.push(d); c.push(d); });
  p.on("error", reject);
  p.on("close", (code) => resolve({
    code: code ?? 1,
    stdout: new Uint8Array(Buffer.concat(o)), stderr: new Uint8Array(Buffer.concat(e)),
    combined: new Uint8Array(Buffer.concat(c)),
  }));
  if (stdin) p.stdin.end(Buffer.from(stdin)); else p.stdin.end();
});

/** Pyodide with Bakta's packages, host paths mounted, biobridge at /opt. */
async function startPython(packages, log) {
  const pyodide = await loadPyodide({ indexURL: path.join(VENDOR, "pyodide/"), stdout: log, stderr: log });
  const wheels = JSON.parse(fs.readFileSync(path.join(VENDOR, "bakta/wheels.json"), "utf8"));
  await pyodide.loadPackage([...packages, ...wheels.map((w) => path.join(VENDOR, "bakta/wheels", w))],
    { messageCallback: () => {} });
  const FS = pyodide.FS;
  for (const root of ["/Users", "/private", "/opt/homebrew"]) {
    if (!fs.existsSync(root)) continue;
    FS.mkdirTree(root);
    FS.mount(FS.filesystems.NODEFS, { root }, root);
  }
  FS.mkdirTree("/opt/bakta");
  pyodide.unpackArchive(new Uint8Array(fs.readFileSync(path.join(VENDOR, "bakta/bakta-py.zip"))), "zip",
    { extractDir: "/opt/bakta" });
  FS.writeFile("/opt/biobridge.py", fs.readFileSync(path.join(REPO, "web/py/biobridge.py"), "utf8"));
  return pyodide;
}

if (!isMainThread) {
  // --- helper Python (as py-helper-worker.js with Bakta's helperSetup) -------------
  const pyodide = await startPython(["biopython"], (s) => process.stderr.write(s + "\n"));
  pyodide.globals.set("accel_dir", workerData.accel);
  await pyodide.runPythonAsync(`
import sys, types
sys.path[:0] = ["/opt", "/opt/bakta"] + ([accel_dir] if accel_dir else [])
import biobridge
biobridge.install()
psutil = types.ModuleType("psutil")
psutil.cpu_count = lambda logical=True: 1
sys.modules["psutil"] = psutil
`);
  const runJob = pyodide.pyimport("biobridge").run_job;
  parentPort.on("message", async (m) => {
    const t = Date.now();
    const r = await runJob.callPromising(m.module, m.func, m.ctx, m.callId, m.job);
    const bytes = r.toJs();
    r.destroy();
    parentPort.postMessage({ job: m.job, bytes, ms: Date.now() - t }, [bytes.buffer]);
  });
  parentPort.postMessage({ ready: true });
} else {
  // --- coordinator --------------------------------------------------------------------
  const argv = process.argv.slice(2);
  let profile = null, accel = null, script = null, nhelpers = 1;
  while (argv.length && argv[0] !== "--") {
    const a = argv.shift();
    if (a === "--profile") profile = path.resolve(argv.shift());
    else if (a === "--accel") accel = path.resolve(argv.shift());
    else if (a === "--script") script = path.resolve(argv.shift());
    else if (a === "--helpers") nhelpers = Number(argv.shift());
    else throw new Error("unknown option " + a);
  }
  argv.shift();
  const baktaArgs = argv;

  // helpers start with the run, as the browser warms them (pmap-warm)
  const helpers = [];
  for (let i = 1; nhelpers > 1 && i <= nhelpers; i++) {
    const w = new Worker(fileURLToPath(import.meta.url), { workerData: { accel } });
    const h = { w, ready: new Promise((r) => w.once("message", r)) };
    helpers.push(h);
  }
  let callSeq = 0;
  globalThis.bioParallelMap = async (module, func, ctx, njobs) => {
    const callId = ++callSeq;
    const data = new Uint8Array(ctx); // copy out of the Python heap
    await Promise.all(helpers.map((h) => h.ready));
    const t = Date.now();
    const results = new Array(njobs);
    const times = [];
    let next = 0;
    await Promise.all(helpers.slice(0, njobs).map(async (h) => {
      while (next < njobs) {
        const job = next++;
        const r = await new Promise((resolve) => {
          h.w.once("message", resolve);
          h.w.postMessage({ module, func, ctx: data, callId, job });
        });
        results[job] = r.bytes;
        times.push(r.ms / 1000);
      }
    }));
    out(`(helpers: ${njobs} jobs in ${((Date.now() - t) / 1000).toFixed(2)} s; ` +
      `slowest job ${Math.max(...times).toFixed(2)} s)`);
    return results;
  };

  const pyodide = await startPython(["pyrodigal", "biopython", "matplotlib", "pandas", "numpy", "pyyaml",
    "requests"], out);
  pyodide.globals.set("bakta_args", pyodide.toPy(baktaArgs));
  pyodide.globals.set("cwd", process.cwd());
  pyodide.globals.set("profile_path", profile);
  pyodide.globals.set("accel_dir", accel);
  pyodide.globals.set("script", script);
  pyodide.globals.set("python_workers", nhelpers);
  const code = await pyodide.runPythonAsync(`
import os, sys, types
sys.path[:0] = ["/opt", "/opt/bakta"]
os.chdir(cwd)
import biobridge
biobridge.register_tools("aragorn", "pilercr", "cmscan", "diamond", "tRNAscan-SE", "blastn", "amrfinder")
biobridge.install()
biobridge.enable_parallel(python_workers)
psutil = types.ModuleType("psutil")
psutil.cpu_count = lambda logical=True: 8
sys.modules["psutil"] = psutil
import pyhmmer
_hmmsearch = pyhmmer.hmmsearch
def _hmmsearch_1cpu(*a, **k):
    k["cpus"] = 1
    return _hmmsearch(*a, **k)
pyhmmer.hmmsearch = _hmmsearch_1cpu
if accel_dir:
    sys.path.insert(0, accel_dir)
    if not script:
        import bakta_fast
        assert bakta_fast.install()
        if python_workers > 1:
            bakta_fast.split_hmmsearch(python_workers)
def run_main():
    if script:
        import runpy
        sys.argv = [script] + list(bakta_args)
        runpy.run_path(script, run_name="__main__")
        return
    sys.argv = ["bakta"] + list(bakta_args)
    import bakta.main
    bakta.main.main()
prof = None
if profile_path:
    import cProfile
    prof = cProfile.Profile(); prof.enable()
try:
    run_main()
    rc = 0
except SystemExit as e:
    rc = e.code
    if isinstance(rc, str):
        print(rc, file=sys.stderr)
if prof:
    prof.disable()
    import pstats, io
    s = io.StringIO()
    pstats.Stats(prof, stream=s).sort_stats("tottime").print_stats(60)
    s.write("\\n")
    pstats.Stats(prof, stream=s).sort_stats("cumulative").print_stats(80)
    open(profile_path, "w").write(s.getvalue())
rc = 0 if rc is None else (rc if isinstance(rc, int) else 1)
rc
`);
  out(`exit ${code}`);
  process.exit(code);
}
