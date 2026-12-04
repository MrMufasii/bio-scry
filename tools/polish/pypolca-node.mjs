// Run pypolca 0.5.0 in Pyodide under Node, as the browser does: biobridge
// (web/py/biobridge.py) replaces subprocess, and its tool runs (bwa, samtools,
// freebayes) go to the Node WebAssembly builds (node <dist>/<tool>.js), started as
// child processes. Pyodide sees the host directories it needs through NODEFS at
// their real paths, so tools and Python share the same files.
//
// Usage: node tools/polish/pypolca-node.mjs <tool dist dir> <wheel dir> <mount>... -- <pypolca args>
//   e.g. ... ~/.cache/bioinfo-universal/dist-node/snippy ~/.cache/.../polish-wheels /Users/me/.cache -- run -a ...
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
const [dist, wheelDir, ...mounts] = argv.slice(0, sep);
const pypolcaArgs = argv.slice(sep + 1);

// node_modules/pyodide of this checkout, or of the main checkout (worktrees)
function pyodideDir() {
  for (const base of [REPO, process.env.PYODIDE_ROOT || ""]) {
    const p = path.join(base, "node_modules/pyodide");
    if (base && fs.existsSync(p)) return p;
  }
  return path.dirname(require.resolve("pyodide/package.json", { paths: [REPO, process.cwd()] }));
}
const { loadPyodide } = await import(path.join(pyodideDir(), "pyodide.mjs"));

const TOOLS = ["bwa", "samtools", "freebayes"];

/** One tool run as a child process; stdout/stderr through temp files (NODERAWFS and pipes). */
function runTool(name, args, stdin, cwd) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pypolca-"));
  const outPath = path.join(tmp, "out");
  const errPath = path.join(tmp, "err");
  const inPath = path.join(tmp, "in");
  fs.writeFileSync(inPath, stdin ? Buffer.from(stdin) : Buffer.alloc(0));
  const fds = [fs.openSync(inPath, "r"), fs.openSync(outPath, "w"), fs.openSync(errPath, "w")];
  const t0 = performance.now();
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(dist, name + ".js"), ...args],
      { cwd: cwd || process.cwd(), stdio: fds });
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
for (const dir of mounts) {
  FS.mkdirTree(dir);
  FS.mount(FS.filesystems.NODEFS, { root: dir }, dir);
}
const wheels = fs.readdirSync(wheelDir).filter((f) => f.endsWith(".whl")).map((f) => path.join(wheelDir, f));
await pyodide.loadPackage(["biopython", "pyyaml", ...wheels], { messageCallback: () => {} });
FS.mkdirTree("/opt");
FS.writeFile("/opt/biobridge.py", fs.readFileSync(path.join(REPO, "web/py/biobridge.py")));
FS.writeFile("/opt/pypolca_bridge.py", fs.readFileSync(path.join(REPO, "web/py/pypolca_bridge.py")));

globalThis.bioRunTool = (name, args, stdin, cwd) => runTool(name, Array.from(args, String), stdin, cwd);
pyodide.globals.set("pypolca_args", pyodide.toPy(pypolcaArgs));
pyodide.globals.set("tool_names", pyodide.toPy(TOOLS));
pyodide.globals.set("work_dir", process.cwd());
const code = await pyodide.runPythonAsync(`
import os, sys
sys.path[:0] = ["/opt"]
os.chdir(work_dir)
import pypolca_bridge
pypolca_bridge.run(pypolca_args, tool_names)
`);
process.exit(code);
