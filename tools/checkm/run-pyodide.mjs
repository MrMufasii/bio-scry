// Run CheckM's Python in Pyodide under Node, as the browser does, with its tools
// (prodigal, hmmsearch, hmmfetch, hmmalign, pplacer, guppy) as the Node
// WebAssembly builds. Python reaches the host file system through NODEFS mounts
// at the same paths, so each tool (a child `node <tool>.js`, NODERAWFS) sees the
// same files. Tool calls go through the browser's own bridge (web/py/biobridge.py:
// subprocess -> bioRunTool, awaited with JSPI) and CheckM shims (web/py/checkm_shims.py).
//
// Usage: node run-pyodide.mjs --dist <dist-node/checkm> --site <checkm python dir>
//          --data <checkm db> --mount <dir> [--mount <dir>...] [--cwd <dir>] -- <checkm args>
import { spawn } from "node:child_process";
import { openSync, closeSync, readFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "../..");

const opts = { mount: [] };
const argv = process.argv.slice(2);
let i = 0;
for (; i < argv.length && argv[i] !== "--"; i += 2) {
  const k = argv[i].replace(/^--/, "");
  if (k === "mount") opts.mount.push(path.resolve(argv[i + 1]));
  else opts[k] = argv[i + 1];
}
const checkmArgs = argv.slice(i + 1);
const cwd = path.resolve(opts.cwd || process.cwd());

const pyodideDir = process.env.PYODIDE_DIR || path.join(REPO, "node_modules/pyodide");
const { loadPyodide } = await import(pathToFileURL(path.join(pyodideDir, "pyodide.mjs")).href);

const TOOLS = ["prodigal", "hmmsearch", "hmmfetch", "hmmalign", "pplacer", "guppy"];
const toolTimes = {};
const toolCalls = {};
const LOG_TOOLS = !!process.env.CHECKM_LOG_TOOLS;

/** Run a Node WebAssembly tool; stdin/stdout/stderr through files (NODERAWFS + pipes are unreliable). */
function runTool(name, args, stdin, toolCwd) {
  const t0 = Date.now();
  const dir = mkdtempSync(path.join(tmpdir(), "checkm-tool-"));
  const files = ["in", "out", "err"].map((n) => path.join(dir, n));
  writeFileSync(files[0], stdin ? Buffer.from(stdin) : Buffer.alloc(0));
  const fds = [openSync(files[0], "r"), openSync(files[1], "w"), openSync(files[2], "w")];
  const argList = Array.from(args, String);
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [path.join(opts.dist, name + ".js"), ...argList],
      { cwd: toolCwd || cwd, stdio: fds });
    p.on("error", reject);
    p.on("close", (code, signal) => {
      fds.forEach(closeSync);
      const stdout = new Uint8Array(readFileSync(files[1]));
      const stderr = new Uint8Array(readFileSync(files[2]));
      rmSync(dir, { recursive: true, force: true });
      toolTimes[name] = (toolTimes[name] || 0) + (Date.now() - t0);
      toolCalls[name] = (toolCalls[name] || 0) + 1;
      if (LOG_TOOLS) console.error(`[tool] ${name} ${argList.join(" ")} (${Date.now() - t0} ms)`);
      resolve({ code: code ?? (signal ? 128 : 1), stdout, stderr });
    });
  });
}

const t0 = Date.now();
const pyodide = await loadPyodide({ indexURL: pyodideDir + "/" });
await pyodide.loadPackage(["numpy"], { messageCallback: () => {} });
const FS = pyodide.FS;
for (const dir of [...new Set([...opts.mount, path.resolve(opts.site), path.resolve(opts.data), cwd])]) {
  FS.mkdirTree(dir);
  FS.mount(FS.filesystems.NODEFS, { root: dir }, dir);
}
FS.mkdirTree("/opt/bridge");
FS.writeFile("/opt/bridge/biobridge.py", readFileSync(path.join(REPO, "web/py/biobridge.py")));
FS.writeFile("/opt/bridge/checkm_shims.py", readFileSync(path.join(REPO, "web/py/checkm_shims.py")));
globalThis.bioRunTool = runTool;
globalThis.navigator ??= {};

pyodide.globals.set("checkm_args", pyodide.toPy(checkmArgs));
pyodide.globals.set("tool_names", pyodide.toPy(TOOLS));
pyodide.globals.set("site_dir", path.resolve(opts.site));
pyodide.globals.set("data_dir", path.resolve(opts.data));
pyodide.globals.set("work_dir", cwd);
const rc = await pyodide.runPythonAsync(`
import os, sys
sys.path[:0] = ["/opt/bridge", site_dir]
os.chdir(work_dir)
os.environ["CHECKM_DATA_PATH"] = data_dir
import biobridge, checkm_shims
biobridge.register_tools(*tool_names)
biobridge.install()
checkm_shims.install(tmpdir=os.path.join(work_dir, ".tmp"))
checkm_shims.run(checkm_args, os.path.join(site_dir, "checkm-main.py"))
`);
const secs = (ms) => (ms / 1000).toFixed(1) + " s";
console.error(`[pyodide] checkm exit ${rc}, ${secs(Date.now() - t0)} total; tools: ` +
  Object.entries(toolTimes).map(([k, v]) => `${k} ${secs(v)} (${toolCalls[k]}×)`).join(", "));
process.exit(rc);
