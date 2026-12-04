// Run MOB-suite in Pyodide under Node, with its tools (blastn, tblastn, makeblastdb,
// mash) as the Node WebAssembly builds: the same Python and the same tools the
// browser runs, for byte-for-byte comparison with native.
//
// Usage: node run-pyodide.mjs <mob_recon|mob_typer> [args...]
// Env:   BUILD_ROOT (default ~/.cache/bioinfo-universal), PYODIDE_DIR (Pyodide with
//        its packages: web/vendor/pyodide after tools/web/stage.sh)
//
// The host directories under BUILD_ROOT and the current directory are mounted at
// the same paths inside Pyodide, so the tools (separate Node processes) see the
// same files.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "../..");
const BUILD_ROOT = process.env.BUILD_ROOT || path.join(os.homedir(), ".cache/bioinfo-universal");
const PYODIDE_DIR = process.env.PYODIDE_DIR || path.join(REPO, "web/vendor/pyodide");
const DIST = path.join(BUILD_ROOT, "dist-node");
const TOOL_JS = {
  blastn: path.join(DIST, "blast/blastn.js"),
  tblastn: path.join(DIST, "blast/tblastn.js"),
  makeblastdb: path.join(DIST, "blast/makeblastdb.js"),
  mash: path.join(DIST, "mash/mash.js"),
};

const [program, ...args] = process.argv.slice(2);
const { loadPyodide } = await import(path.join(PYODIDE_DIR, "pyodide.mjs"));
const py = await loadPyodide({ indexURL: PYODIDE_DIR + "/" });
await py.loadPackage(["pandas", "biopython", "numpy", "six", "python-dateutil", "pytz"], { messageCallback: () => {} });

// Pure-Python packages and MOB-suite (+ biobridge, mob_bridge) on sys.path
const site = "/opt/mobsuite";
py.FS.mkdirTree(site);
const pkg = path.join(BUILD_ROOT, "dist-node/mobsuite/mobsuite-py.zip");
py.unpackArchive(new Uint8Array(fs.readFileSync(pkg)), "zip", { extractDir: site });

// Host directories at their own paths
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
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mobtool-"));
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

py.globals.set("mob_program", program);
py.globals.set("mob_args", py.toPy(args));
const rc = await py.runPythonAsync(`
import sys
sys.path[:0] = ["${site}", "${site}/site"]
import mob_bridge
mob_bridge.setup()
mob_bridge.run(mob_program, list(mob_args))
`);
process.exitCode = rc;
