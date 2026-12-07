// Module worker: plasmid reconstruction and typing with MOB-suite 3.1.9.
//
// MOB-suite's Python (patched only for pandas 3 and deterministic output; see
// tools/mobsuite) runs here in Pyodide. biobridge sends its tool runs (blastn,
// tblastn, makeblastdb, mash) to the page, which runs the WebAssembly builds. The
// database (tools/mobsuite/make-db.sh) is in the browser's storage: mounted
// read-only at /db for Python (cluster table, taxonomy), and handed to the tools by
// the page (tools.js DATA_ROOT).
//
// Messages in:  { type: "run", files: File[], args: { program, argv: string[][] }, data }
//               replies: { type: "tool-result", id, result | error }
// Messages out: { type: "log", text } | { type: "stage", name } | { type: "tool", ... }
//               | { type: "done", code, outputs: {name: Blob} } | { type: "error", message }
import { INPUT_ROOT, DATA_ROOT } from "./tools.js";
import { createPython, PageClient } from "./pyenv.js";
import * as datastore from "./datastore.js";

const PACKAGES = [{ url: "vendor/mobsuite/mobsuite-py.zip", extractDir: "/opt/mobsuite" }];
const PYODIDE_PACKAGES = ["pandas", "biopython", "numpy", "six", "python-dateutil", "pytz"];
const OUT_DIR = "/work/out";

let client = null;

// MOB-suite's log lines that start a new step become stages.
const STAGE_RE = /(Writing cleaned header|Blasting replicon|Blasting relaxase|Blasting MPF|Blasting orit|Blasting contigs against repetitive|Blasting contigs against reference|Assigning contigs to plasmid groups|Writting contig results|Running Mob-typer|MOB-typer completed|MOB-recon completed)/;

function log(text) {
  for (const line of String(text).split("\n")) {
    const m = STAGE_RE.exec(line);
    if (m) self.postMessage({ type: "stage", name: m[1] });
  }
  self.postMessage({ type: "log", text });
}

/** Every file under dir, by path relative to it. */
function readTree(FS, dir, prefix = "", out = {}) {
  let names = [];
  try { names = FS.readdir(dir); } catch { return out; }
  for (const name of names) {
    if (name === "." || name === "..") continue;
    const p = dir + "/" + name;
    if (FS.isDir(FS.stat(p).mode)) {
      if (name !== "__tmp" && name !== "tmp") readTree(FS, p, prefix + name + "/", out);
    } else {
      out[prefix + name] = new Blob([FS.readFile(p)]);
    }
  }
  return out;
}

async function runMob({ files, args, data }) {
  log("Loading Python (Pyodide) and MOB-suite…");
  const pyodide = await createPython(PACKAGES, log);
  await pyodide.loadPackage(PYODIDE_PACKAGES, { messageCallback: () => {} });
  const FS = pyodide.FS;
  client = new PageClient(FS, log);

  FS.mkdirTree(INPUT_ROOT);
  FS.mount(FS.filesystems.WORKERFS, { files }, INPUT_ROOT);
  const db = await datastore.filesFor(data);
  if (!db.size) throw new Error("The MOB-suite database is not installed.");
  FS.mkdirTree(DATA_ROOT);
  FS.mount(FS.filesystems.WORKERFS, { blobs: [...db].map(([name, blob]) => ({ name, data: blob })) }, DATA_ROOT);
  FS.mkdirTree(OUT_DIR);

  self.bioRunTool = (name, toolArgs, stdin, cwd) => client.runTool(name, toolArgs, stdin, cwd);
  self.bioRunPipeline = (stages) => client.runPipeline(stages); // (biobridge: tools piped into each other)
  self.bioRunStreamed = (name, args, stdin, cwd) => client.runStreamed(name, args, stdin, cwd); // (stdout read as written)

  // One MOB-suite run per entry of args.argv (mob_typer: one per plasmid file).
  pyodide.globals.set("mob_program", args.program);
  { const p = pyodide.toPy(args.argv); pyodide.globals.set("mob_runs", p); p.destroy(); } // (not left to the garbage collector: see pyenv.js)
  const code = await pyodide.runPythonAsync(`
import os, sys
sys.path[:0] = ["/opt", "/opt/mobsuite", "/opt/mobsuite/site"]  # /opt: the page's biobridge
os.chdir("/work")
import mob_bridge
mob_bridge.setup()
rc = 0
for argv in mob_runs:
    argv = list(argv)
    if mob_program == "mob_typer":  # it writes its reports but does not create their folder
        os.makedirs(os.path.dirname(argv[argv.index("-o") + 1]), exist_ok=True)
    rc = mob_bridge.run(mob_program, argv) or rc
rc
`);
  return { code, outputs: readTree(FS, OUT_DIR) };
}

self.onmessage = async (e) => {
  const m = e.data;
  if (client && client.handleReply(m)) return;
  if (m.type !== "run") return;
  try {
    const { code, outputs } = await runMob(m);
    self.postMessage({ type: "done", code, outputs });
  } catch (err) {
    self.postMessage({ type: "error", message: String(err && err.stack ? (String(err.stack).includes(String(err.message)) ? err.stack : `${err}\n${err.stack}`) : err) });
  }
};
