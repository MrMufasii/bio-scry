// Run a Python script in Pyodide under Node, with biobridge (web/py/biobridge.py)
// sending registered tool calls to the native tools on PATH. Use it to time or
// check Python code in Pyodide against native CPython on the same files: host
// paths are mounted at the same paths inside Pyodide (NODEFS), so a native tool
// and the Python see the same files. See tools/common/PY-ACCEL.md.
//
//   node tools/common/pyodide-node.mjs [--packages a,b] [--wheel x.whl]... \
//        [--path dir]... [--tools t1,t2] -- script.py [args...]
//
// --packages: Pyodide packages to load (from web/vendor/pyodide).
// --wheel:    extra wheels (e.g. web/vendor/bakta/wheels/pyhmmer-*.whl).
// --path:     directories put in front of sys.path (a tool's Python package,
//             an accel build such as $BUILD_ROOT/dist-web/flye-accel).
// --tools:    command names biobridge sends to native processes.
// Process pools / multiprocessing run inline (biobridge), in this one Python.
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import fs from "node:fs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "../..");
const VENDOR = process.env.VENDOR || path.join(REPO, "web/vendor");
const { loadPyodide } = await import(path.join(VENDOR, "pyodide/pyodide.mjs"));

const argv = process.argv.slice(2);
const packages = [], paths = [], tools = [];
while (argv.length && argv[0] !== "--") {
  const a = argv.shift();
  if (a === "--packages") packages.push(...argv.shift().split(",").filter(Boolean));
  else if (a === "--wheel") packages.push(path.resolve(argv.shift()));
  else if (a === "--path") paths.push(path.resolve(argv.shift()));
  else if (a === "--tools") tools.push(...argv.shift().split(",").filter(Boolean));
  else throw new Error("unknown option " + a);
}
argv.shift();
const [script, ...scriptArgs] = argv;
if (!script) throw new Error("no script given");

const pyodide = await loadPyodide({
  indexURL: path.join(VENDOR, "pyodide/"),
  stdout: (s) => process.stdout.write(s + "\n"),
  stderr: (s) => process.stderr.write(s + "\n"),
});
if (packages.length) await pyodide.loadPackage(packages, { messageCallback: () => {} });
const FS = pyodide.FS;
for (const root of ["/Users", "/private", "/opt/homebrew", "/home", "/var/folders"]) {
  if (!fs.existsSync(root) || FS.analyzePath(root).exists) continue;
  FS.mkdirTree(root);
  FS.mount(FS.filesystems.NODEFS, { root }, root);
}
FS.mkdirTree("/opt");
FS.writeFile("/opt/biobridge.py", fs.readFileSync(path.join(REPO, "web/py/biobridge.py"), "utf8"));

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
globalThis.bioParallelMap = () => { throw new Error("no helper Pythons under Node"); };

pyodide.globals.set("script", path.resolve(script));
pyodide.globals.set("script_args", pyodide.toPy(scriptArgs));
pyodide.globals.set("extra_paths", pyodide.toPy(paths));
pyodide.globals.set("tool_names", pyodide.toPy(tools));
pyodide.globals.set("cwd", process.cwd());
const code = await pyodide.runPythonAsync(`
import os, runpy, sys
sys.path[:0] = ["/opt"] + list(extra_paths)
os.chdir(cwd)
import biobridge
biobridge.register_tools(*tool_names)
biobridge.install()
try:
    import psutil
except ImportError:  # Pyodide has no psutil; pyhmmer asks it for the CPU count
    import types
    psutil = sys.modules["psutil"] = types.ModuleType("psutil")
    psutil.cpu_count = lambda logical=True: 1
sys.argv = [script] + list(script_args)
sys.path.insert(0, os.path.dirname(script))
try:
    runpy.run_path(script, run_name="__main__")
    rc = 0
except SystemExit as e:
    rc = e.code
    if isinstance(rc, str):
        print(rc, file=sys.stderr)
0 if rc is None else (rc if isinstance(rc, int) else 1)
`);
process.exit(code);
