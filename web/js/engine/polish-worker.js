// Module worker: polishes a long-read assembly with short reads, as Polypolish's
// and pypolca's authors recommend (Polypolish first, then pypolca --careful).
//
//   Polypolish 0.7.1 (Rust, WebAssembly): bwa mem -a for each read file, then
//     polypolish filter (pairs) and polypolish polish. Driven from here.
//   pypolca 0.5.0 (Python, unmodified) in Pyodide: biobridge sends its bwa,
//     samtools and freebayes runs to the page (web/py/pypolca_bridge.py).
//
// The same commands as tools/polish/test-node.sh, which compares them with native.
// Large intermediate files (SAM/BAM) stay on the page (keepOutputs): Python only
// holds empty placeholders for them.
//
// Messages in:  { type: "run", files: File[], args: { assembly, reads, threads, careful, pypolca } }
//               replies: { type: "tool-result", id, result | error }
// Messages out: { type: "log", text } | { type: "stage", name } | { type: "tool", ... }
//               | { type: "done", code, outputs: {name: Blob} } | { type: "error", message }
import { INPUT_ROOT } from "./tools.js";
import { blobOf } from "../lib/bytes.js";
import { createPython, PageClient, ROOT } from "./pyenv.js";

const PYODIDE_PACKAGES = ["biopython", "pyyaml"];
const WHEELS = "vendor/polish/wheels/";
const TOOLS = ["bwa", "samtools", "freebayes"];
const PP = "/work/polypolish";
const decoder = new TextDecoder();

let client = null;
const logLines = [];

// pypolca's log lines (loguru) to stages
const STAGES = [
  [/pypolca:run:\d+ - Creating BWA index|Aligning reads with BWA|Sorting and indexing/, "pypolca-map"],
  [/Calling variants\./, "pypolca-call"],
  [/POLCA has found/, "pypolca-fix"],
];

function log(text) {
  logLines.push(text);
  for (const [re, name] of STAGES) if (re.test(text)) self.postMessage({ type: "stage", name });
  self.postMessage({ type: "log", text });
}
const stage = (name) => self.postMessage({ type: "stage", name });

async function tool(name, args) {
  const res = await client.runTool(name, args, null, "/work");
  if (res.code !== 0) throw new Error(`${name} ${args[0]} failed (exit code ${res.code}): ${decoder.decode(res.stderr).slice(-2000)}`);
  return res;
}

async function readInput(FS, path) {
  const data = FS.readFile(path);
  if (!/\.gz$/i.test(path)) return data;
  const s = blobOf(data).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Uint8Array(await new Response(s).arrayBuffer());
}

async function runPolish({ files, args }) {
  const { assembly, reads, careful } = args;
  const threads = String(args.threads || 1);
  log("Loading Python (Pyodide) and pypolca…");
  const pyodide = await createPython([], log);
  const wheels = ["click-8.5.1-py3-none-any.whl", "loguru-0.8.0-py3-none-any.whl", "pypolca-0.5.0-py3-none-any.whl"];
  const [bridge] = await Promise.all([
    fetch(ROOT + "py/pypolca_bridge.py").then((r) => r.text()),
    pyodide.loadPackage([...PYODIDE_PACKAGES, ...wheels.map((w) => ROOT + WHEELS + w)], { messageCallback: () => {} }),
  ]);
  const FS = pyodide.FS;
  FS.writeFile("/opt/pypolca_bridge.py", bridge);
  FS.mkdirTree(INPUT_ROOT);
  FS.mount(FS.filesystems.WORKERFS, { files }, INPUT_ROOT);
  client = new PageClient(FS, log);
  client.toolOpts = { keepOutputs: true }; // SAM/BAM files stay on the page
  client.env = { NO_COLOR: "1" }; // Polypolish's log without terminal colours
  const outputs = {};

  // --- Polypolish ---------------------------------------------------------------------
  // Each SAM file in its own directory: a tool run gets the other files of the
  // directories it names, and these are hundreds of MB.
  const draft = PP + "/draft.fasta";
  for (const d of [PP, PP + "/a1", PP + "/a2", PP + "/f1", PP + "/f2"]) FS.mkdirTree(d);
  FS.writeFile(draft, await readInput(FS, assembly));
  stage("index");
  await tool("bwa", ["index", draft]);
  stage("map");
  const sams = [];
  for (const [i, r] of reads.entries()) {
    const sam = `${PP}/a${i + 1}/alignments_${i + 1}.sam`;
    await tool("bwa", ["mem", "-t", threads, "-a", "-o", sam, draft, r]);
    sams.push(sam);
  }
  let filtered = sams;
  const ppLog = [];
  if (sams.length === 2) {
    stage("filter");
    filtered = [PP + "/f1/filtered_1.sam", PP + "/f2/filtered_2.sam"];
    const f = await tool("polypolish", ["filter", "--in1", sams[0], "--in2", sams[1],
      "--out1", filtered[0], "--out2", filtered[1]]);
    ppLog.push(decoder.decode(f.stderr));
  }
  stage("polish");
  const p = await tool("polypolish", ["polish", draft, ...filtered]);
  ppLog.push(decoder.decode(p.stderr));
  FS.writeFile("/work/polypolish.fasta", p.stdout);
  outputs["polypolish.fasta"] = new Blob([p.stdout]);
  outputs["polypolish.log"] = new Blob([ppLog.join("\n")]);

  // --- pypolca ------------------------------------------------------------------------
  let code = 0;
  if (args.pypolca !== false) {
    stage("pypolca-map");
    const pyArgs = ["run", "-a", "/work/polypolish.fasta", "-1", reads[0]];
    if (reads[1]) pyArgs.push("-2", reads[1]);
    // -m: samtools sort memory per thread (allocated up front; pypolca's 2G x
    // threads is more than a tab can have). Output does not depend on it.
    pyArgs.push("-t", threads, "-m", "128M", "-o", "/work/pypolca");
    if (careful) pyArgs.push("--careful");
    { const p = pyodide.toPy(pyArgs); pyodide.globals.set("pypolca_args", p); p.destroy(); } // (not left to the garbage collector: see pyenv.js)
    { const p = pyodide.toPy(TOOLS); pyodide.globals.set("tool_names", p); p.destroy(); } // (not left to the garbage collector: see pyenv.js)
    self.bioRunTool = (name, toolArgs, stdin, cwd) => client.runTool(name, toolArgs, stdin, cwd);
    self.bioRunPipeline = (stages) => client.runPipeline(stages); // (biobridge: tools piped into each other)
    self.bioRunStreamed = (name, args, stdin, cwd) => client.runStreamed(name, args, stdin, cwd); // (stdout read as written)
    code = await pyodide.runPythonAsync(`
import os, sys
sys.path[:0] = ["/opt"]
os.chdir("/work")
import pypolca_bridge
pypolca_bridge.run(pypolca_args, tool_names)
`);
    const read = (p) => { try { return FS.readFile(p); } catch (_) { return null; } };
    for (const [name, path] of [["polished.fasta", "/work/pypolca/pypolca_corrected.fasta"],
      ["pypolca.report", "/work/pypolca/pypolca.report"], ["pypolca.vcf", "/work/pypolca/pypolca.vcf"]]) {
      const data = read(path);
      if (data) outputs[name] = blobOf(data);
    }
  } else {
    outputs["polished.fasta"] = outputs["polypolish.fasta"];
  }
  outputs["polish.log"] = new Blob([logLines.join("\n") + "\n"]);
  return { code, outputs };
}

self.onmessage = async (e) => {
  const m = e.data;
  if (client && client.handleReply(m)) return;
  if (m.type !== "run") return;
  try {
    const { code, outputs } = await runPolish(m);
    self.postMessage({ type: "done", code, outputs });
  } catch (err) {
    self.postMessage({ type: "error", message: String(err && err.stack ? (String(err.stack).includes(String(err.message)) ? err.stack : `${err}\n${err.stack}`) : err) });
  }
};
