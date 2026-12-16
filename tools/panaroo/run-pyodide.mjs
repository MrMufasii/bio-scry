// Run Panaroo in Pyodide under Node, with cd-hit and cd-hit-est as the Node
// WebAssembly builds: the same Python and the same tools the browser runs, for
// comparison with native.
//
// Usage: node run-pyodide.mjs [panaroo args...]
// Env:   BUILD_ROOT (default ~/.cache/bioinfo-universal), PYODIDE_DIR (Pyodide with
//        its packages: web/vendor/pyodide after tools/web/stage.sh),
//        PYTHONHASHSEED (passed to the Python, as for the native run), TIMES=1,
//        PANAROO_DIST (another build of dist-node/panaroo), PANAROO_FAST=0,
//        PROFILE=<file> (cProfile of the whole run, written there; the top 40 printed)
//
// BUILD_ROOT and the current directory are mounted at the same paths inside
// Pyodide, so the tools (separate Node processes) see the same files.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "../..");
const BUILD_ROOT = process.env.BUILD_ROOT || path.join(os.homedir(), ".cache/bioinfo-universal");
const PYODIDE_DIR = process.env.PYODIDE_DIR || path.join(REPO, "web/vendor/pyodide");
const DIST = process.env.PANAROO_DIST || path.join(BUILD_ROOT, "dist-node/panaroo");
const TOOL_JS = { "cd-hit": path.join(DIST, "cd-hit.js"), "cd-hit-est": path.join(DIST, "cd-hit-est.js") };

const args = process.argv.slice(2);
const { loadPyodide } = await import(path.join(PYODIDE_DIR, "pyodide.mjs"));
const env = process.env.PYTHONHASHSEED ? { PYTHONHASHSEED: process.env.PYTHONHASHSEED } : {};
if (process.env.PANAROO_FAST) env.PANAROO_FAST = process.env.PANAROO_FAST;   // 0: without tools/panaroo/accel; check: both, compared
// TIMES=1: seconds since the start in front of every line (which stage takes how long)
const T0 = Date.now();
const stamp = (s) => (process.env.TIMES ? `[${((Date.now() - T0) / 1000).toFixed(1).padStart(6)}] ` : "") + s + "\n";
const py = await loadPyodide({ indexURL: PYODIDE_DIR + "/", env,
  stdout: (s) => process.stdout.write(stamp(s)), stderr: (s) => process.stderr.write(stamp(s)) });
const wheels = fs.readdirSync(DIST).filter((f) => f.endsWith(".whl")).map((f) => path.join(DIST, f));
await py.loadPackage(["networkx", "scipy", "joblib", "tqdm", "biopython", "numpy", "simplejson", ...wheels],
  { messageCallback: () => {} });

const site = "/opt/panaroo";
py.FS.mkdirTree(site);
py.unpackArchive(new Uint8Array(fs.readFileSync(path.join(DIST, "panaroo-py.zip"))), "zip", { extractDir: site });
py.FS.writeFile("/opt/biobridge.py", fs.readFileSync(path.join(REPO, "web/py/biobridge.py"), "utf8"));

const mount = (dir) => {
  py.FS.mkdirTree(dir);
  py.FS.mount(py.FS.filesystems.NODEFS, { root: dir }, dir);
};
const cwd = process.cwd();
mount(BUILD_ROOT);
if (!cwd.startsWith(BUILD_ROOT + "/") && cwd !== BUILD_ROOT) mount(cwd);
py.FS.chdir(cwd);

/** Run a tool as its own Node process; stdout/stderr through files (not pipes). */
globalThis.bioRunTool = (name, argv, stdin, runCwd) => new Promise((resolve, reject) => {
  const js = TOOL_JS[name];
  if (!js) return reject(new Error("unknown tool " + name));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pantool-"));
  const files = ["in", "out", "err"].map((f) => path.join(tmp, f));
  fs.writeFileSync(files[0], stdin ? Buffer.from(stdin.toJs ? stdin.toJs() : stdin) : "");
  const fds = [fs.openSync(files[0], "r"), fs.openSync(files[1], "w"), fs.openSync(files[2], "w")];
  const list = argv.toJs ? argv.toJs() : Array.from(argv);
  const p = spawn(process.execPath, ["--stack-size=8000", js, ...list], { cwd: runCwd || py.FS.cwd(), stdio: fds });
  p.on("error", reject);
  p.on("close", (code) => {
    fds.forEach((fd) => fs.closeSync(fd));
    const stdout = new Uint8Array(fs.readFileSync(files[1]));
    const stderr = new Uint8Array(fs.readFileSync(files[2]));
    fs.rmSync(tmp, { recursive: true, force: true });
    resolve({ code: code ?? 1, stdout, stderr });
  });
});
globalThis.bioParallelMap = () => { throw new Error("no helper Pythons under Node"); };

py.globals.set("panaroo_args", py.toPy(args));
const rc = await py.runPythonAsync(`
import sys
sys.path[:0] = ["/opt", "${site}", "${site}/site"]
import panaroo_bridge
panaroo_bridge.setup()
${process.env.PROFILE ? `
import cProfile, pstats
_pr = cProfile.Profile()
_rc = _pr.runcall(panaroo_bridge.run, list(panaroo_args))
_pr.dump_stats("${process.env.PROFILE}")
pstats.Stats(_pr).sort_stats("tottime").print_stats(40)
_rc` : "panaroo_bridge.run(list(panaroo_args))"}
`);
process.exit(rc);
