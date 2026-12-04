// Run the scaffolding driver (tools/refasm/py/refasm_scaffold.py: RagTag 2.1.0 and
// the result tables) in Pyodide under Node, as the browser does: biobridge
// (web/py/biobridge.py) replaces subprocess, RagTag's scripts run in the same
// interpreter (refasm_ragtag.py) with the pysam stand-in (py/pysam), and minimap2
// is the Node WebAssembly build, started as a child process. Pyodide sees the host
// directories it needs through NODEFS at their real paths.
//
// Usage: node tools/refasm/ragtag-node.mjs <minimap2.js> <ragtag dir> <wheel dir> <mount>... -- <driver args>
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "../..");
const require = createRequire(import.meta.url);

const argv = process.argv.slice(2);
const sep = argv.indexOf("--");
const [minimap2, ragtagDir, wheelDir, ...mounts] = argv.slice(0, sep);
const driverArgs = argv.slice(sep + 1);

// node_modules/pyodide of this checkout, or of the main checkout (worktrees)
function pyodideDir() {
  for (const base of [REPO, process.env.PYODIDE_ROOT || ""]) {
    const p = path.join(base, "node_modules/pyodide");
    if (base && fs.existsSync(p)) return p;
  }
  return path.dirname(require.resolve("pyodide/package.json", { paths: [REPO, process.cwd()] }));
}
const { loadPyodide } = await import(path.join(pyodideDir(), "pyodide.mjs"));

/** One tool run as a child process; stdout/stderr through temp files (NODERAWFS and pipes). */
function runTool(name, args, stdin, cwd) {
  if (name !== "minimap2") return Promise.reject(new Error("no such tool: " + name));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "refasm-"));
  const outPath = path.join(tmp, "out");
  const errPath = path.join(tmp, "err");
  const inPath = path.join(tmp, "in");
  fs.writeFileSync(inPath, stdin ? Buffer.from(stdin) : Buffer.alloc(0));
  const fds = [fs.openSync(inPath, "r"), fs.openSync(outPath, "w"), fs.openSync(errPath, "w")];
  const t0 = performance.now();
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [minimap2, ...args], { cwd: cwd || process.cwd(), stdio: fds });
    child.on("error", reject);
    child.on("exit", (code, signal) => {
      fds.forEach((fd) => fs.closeSync(fd));
      const stdout = new Uint8Array(fs.readFileSync(outPath));
      const stderr = new Uint8Array(fs.readFileSync(errPath));
      fs.rmSync(tmp, { recursive: true, force: true });
      process.stderr.write(`[tool] ${name} ${args.slice(0, 2).join(" ")}: ${((performance.now() - t0) / 1000).toFixed(1)} s\n`);
      resolve({ code: signal ? 128 : code, stdout, stderr });
    });
  });
}

const pyodide = await loadPyodide({
  stdout: (s) => process.stdout.write(s + "\n"),
  stderr: (s) => process.stderr.write(s + "\n"),
});
const FS = pyodide.FS;
for (const dir of [...mounts, HERE, ragtagDir]) {
  if (mounts.some((m) => m !== dir && dir.startsWith(m + "/"))) continue; // inside a mount already
  FS.mkdirTree(dir);
  FS.mount(FS.filesystems.NODEFS, { root: dir }, dir);
}
// `correct` imports numpy and intervaltree (as RagTag does at the top of the script)
const needsCorrect = driverArgs.includes("--correct");
if (needsCorrect) {
  const wheels = fs.readdirSync(wheelDir).filter((f) => f.endsWith(".whl")).map((f) => path.join(wheelDir, f));
  await pyodide.loadPackage(["numpy", ...wheels], { messageCallback: () => {} });
}
FS.mkdirTree("/opt");
FS.writeFile("/opt/biobridge.py", fs.readFileSync(path.join(REPO, "web/py/biobridge.py")));

globalThis.bioRunTool = (name, args, stdin, cwd) => runTool(name, Array.from(args, String), stdin, cwd);
pyodide.globals.set("driver_args", pyodide.toPy(driverArgs));
pyodide.globals.set("work_dir", process.cwd());
pyodide.globals.set("py_dir", path.join(HERE, "py"));
pyodide.globals.set("ragtag_dir", ragtagDir);
const code = await pyodide.runPythonAsync(`
import os, sys
os.environ["REFASM_RAGTAG_DIR"] = ragtag_dir
sys.path[:0] = ["/opt", py_dir]
os.chdir(work_dir)
import refasm_scaffold
refasm_scaffold.main(list(driver_args))
`);
process.exit(code);
