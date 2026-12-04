// Run Unicycler the way the web app does, under Node: its Python in Pyodide (with
// cpp_functions as a Pyodide side module) and every tool it starts as the WebAssembly
// builds in dist-node (racon, makeblastdb, tblastn, spades-hammer, spades-core), each
// run by `node <tool>.js`. spades.py runs inside the same Pyodide, from the SPAdes
// install given (the same Python files the web app ships).
//
// Usage: node tools/unicycler/run-node.mjs <spades.py> -- <unicycler args...>
// Host paths under /Users and /private are visible to Python at the same paths.
import { spawn, spawnSync } from "node:child_process";
import { Worker } from "node:worker_threads";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "../..");
const BUILD_ROOT = process.env.BUILD_ROOT || path.join(os.homedir(), ".cache/bioinfo-universal");
const DIST = path.join(BUILD_ROOT, "dist-node");

function findPyodide() {
  for (const p of [path.join(REPO, "node_modules/pyodide"), path.resolve(REPO, "../../../node_modules/pyodide")]) {
    if (fs.existsSync(path.join(p, "pyodide.mjs"))) return p;
  }
  throw new Error("node_modules/pyodide not found (npm install)");
}

const SPADES_DIST = process.env.SPADES_DIST || path.join(DIST, "spades"); // (to try another build)
const TOOLS = {
  racon: path.join(DIST, "unicycler/racon.js"),
  makeblastdb: path.join(DIST, "unicycler/makeblastdb.js"),
  tblastn: path.join(DIST, "unicycler/tblastn.js"),
  "spades-hammer": path.join(SPADES_DIST, "spades-hammer.js"),
  "spades-core": path.join(SPADES_DIST, "spades-core.js"),
};

const argv = process.argv.slice(2);
const sep = argv.indexOf("--");
const spadesPy = argv[0];
const uniArgs = argv.slice(sep + 1);

const toolTimes = {};
let pyodide;

// A tool run: stdin/stdout/stderr through temp files (NODERAWFS and pipes do not
// mix reliably; see tools/bakta/test-node.sh).
function runTool(name, args, stdin, cwd) {
  const js = TOOLS[name];
  const argList = Array.from(args, String);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "uni-tool-"));
  const inPath = path.join(dir, "in"), outPath = path.join(dir, "out"), errPath = path.join(dir, "err");
  fs.writeFileSync(inPath, stdin ? Buffer.from(stdin.toJs ? stdin.toJs() : stdin) : Buffer.alloc(0));
  const fds = [fs.openSync(inPath, "r"), fs.openSync(outPath, "w"), fs.openSync(errPath, "w")];
  const workdir = cwd || pyodide.FS.cwd();
  const t0 = Date.now();
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [js, ...argList], { cwd: workdir, stdio: fds });
    child.on("close", (code) => {
      fds.forEach((fd) => fs.closeSync(fd));
      const stdout = new Uint8Array(fs.readFileSync(outPath));
      const stderr = new Uint8Array(fs.readFileSync(errPath));
      fs.rmSync(dir, { recursive: true, force: true });
      const secs = (Date.now() - t0) / 1000;
      toolTimes[name] = (toolTimes[name] || 0) + secs;
      if (name.startsWith("spades")) process.stderr.write(`[run-node] ${name} ${secs.toFixed(1)} s\n`);
      const combined = new Uint8Array(stdout.length + stderr.length);
      combined.set(stdout); combined.set(stderr, stdout.length);
      resolve({ code: code ?? 1, stdout, stderr, combined });
    });
  });
}

const t0 = Date.now();
const { loadPyodide } = await import(path.join(findPyodide(), "pyodide.mjs"));
pyodide = await loadPyodide({
  env: { PYTHONHASHSEED: "0", HOME: "/home/pyodide" },
  stdout: (s) => process.stdout.write(s + "\n"),
  stderr: (s) => process.stderr.write(s + "\n"),
});
const FS = pyodide.FS;
for (const root of ["/Users", "/private"]) {
  FS.mkdirTree(root);
  FS.mount(FS.filesystems.NODEFS, { root }, root);
}
FS.mkdirTree("/opt");
FS.writeFile("/opt/biobridge.py", fs.readFileSync(path.join(REPO, "web/py/biobridge.py"), "utf8"));
// The package on the host (seen through NODEFS), so that tools run by Node (tblastn
// reads Unicycler's start_genes.fasta) see it too; the glue from this checkout.
const PKG = fs.mkdtempSync(path.join(BUILD_ROOT, "uni-pkg-"));
spawnSync("unzip", ["-q", path.join(DIST, "unicycler/unicycler-py.zip"), "-d", PKG], { stdio: "inherit" });
for (const f of fs.readdirSync(path.join(HERE, "py"))) fs.copyFileSync(path.join(HERE, "py", f), path.join(PKG, f));
globalThis.bioRunTool = runTool;

// Helper Pythons (worker threads), as the web app's helper workers: HELPERS=n.
const HELPERS = Number(process.env.HELPERS || 0);
const helpers = [];
let jobSeq = 0;
function helper() {
  const w = new Worker(path.join(HERE, "run-node-helper.mjs"), { workerData: {
    pyodideDir: findPyodide(), biobridge: path.join(REPO, "web/py/biobridge.py"),
    zip: path.join(DIST, "unicycler/unicycler-py.zip"), glueDir: path.join(HERE, "py"),
    cppSo: path.join(DIST, "unicycler/cpp_functions.so") } });
  const h = { w, pending: new Map(), seen: -1 };
  h.ready = new Promise((resolve) => w.on("message", (m) => {
    if (m.ready) return resolve();
    const p = h.pending.get(m.jobId); h.pending.delete(m.jobId);
    m.error ? p.reject(new Error(m.error)) : p.resolve(m.result);
  }));
  helpers.push(h);
  return h;
}
let callSeq = 0;
globalThis.bioParallelMap = async (module, func, ctx, njobs, _externals, workers) => {
  const callId = ++callSeq;
  const n = Math.max(1, Math.min(workers, njobs));
  while (helpers.length < n) helper();
  const pool = helpers.slice(0, n);
  await Promise.all(pool.map((h) => h.ready));
  const ctxBytes = new Uint8Array(ctx);
  const results = new Array(njobs);
  let next = 0;
  const t1 = Date.now();
  await Promise.all(pool.map(async (h) => {
    while (next < njobs) {
      const job = next++;
      const first = h.seen !== callId; h.seen = callId;
      const jobId = ++jobSeq;
      results[job] = await new Promise((resolve, reject) => {
        h.pending.set(jobId, { resolve, reject });
        h.w.postMessage({ jobId, module, func, ctx: first ? ctxBytes : null, callId, job });
      });
    }
  }));
  process.stderr.write(`[run-node] parallel stage: ${njobs} jobs on ${n} helpers in ${((Date.now() - t1) / 1000).toFixed(1)} s\n`);
  return results;
};

const cwd = process.cwd();
pyodide.globals.set("uni_args", pyodide.toPy(uniArgs));
pyodide.globals.set("spades_py", spadesPy);
pyodide.globals.set("cpp_so", path.join(DIST, "unicycler/cpp_functions.so"));
pyodide.globals.set("host_cwd", cwd);
pyodide.globals.set("pkg", PKG);
pyodide.globals.set("helpers", HELPERS);
let code;
try {
  code = await pyodide.runPythonAsync(`
import os, sys
sys.path[:0] = ["/opt", pkg]
os.chdir(host_cwd)
import unicycler_web
unicycler_web.setup(spades_py, cpp_so)
if helpers > 1:
    unicycler_web.enable_parallel(helpers)
unicycler_web.run(uni_args)
`);
} finally {
  fs.rmSync(PKG, { recursive: true, force: true });
  for (const h of helpers) h.w.terminate();
}
const total = (Date.now() - t0) / 1000;
const tt = Object.entries(toolTimes).map(([k, v]) => `${k} ${v.toFixed(1)} s`).join(", ");
process.stderr.write(`[run-node] exit ${code}, ${total.toFixed(1)} s (tools: ${tt})\n`);
process.exit(code);
