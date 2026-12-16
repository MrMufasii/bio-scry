// Module worker: a helper Python (Pyodide) that runs single jobs of a parallel
// stage for a coordinator, e.g. one 1 Mb region of Flye's consensus.
// Started and fed by the page (see pool.js); its tool runs go to the page too.
//
// Messages in:  { type: "init", packages, setup, env, packs? }
//               { type: "job", callId, jobId, module, func, ctx?, externals?, job }
//               { type: "tool-result", ... } (replies to its tool runs)
// Messages out: { type: "ready" } | { type: "log", text }
//               | { type: "job-result", jobId, result } | { type: "job-result", jobId, error }
//               | { type: "tool", ... }
import { createPython, PageClient, ROOT } from "./pyenv.js";
import { mkdirTree } from "./tools.js";

let pyodide = null;
let client = null;
let runJob = null;

const now = () => ((performance.timeOrigin + performance.now()) / 1000).toFixed(2);
const log = (text) => self.postMessage({ type: "log", text });

async function init(m) {
  // A coordinator that fixes its hash seed (Unicycler) wants its helpers to match.
  const seed = m.env && m.env.PYTHONHASHSEED;
  pyodide = await createPython(m.packages, log, seed ? { PYTHONHASHSEED: seed } : undefined, m.packs);
  client = new PageClient(pyodide.FS, () => {}); // helpers don't echo each tool call
  client.env = m.env || {};
  self.bioRunTool = (name, args, stdin) => client.runTool(name, args, stdin);
  self.bioRunStreamed = (name, args, stdin, cwd) => client.runStreamed(name, args, stdin, cwd); // (stdout read as written)
  self.bioRoot = ROOT; // for setup code that fetches files of the site
  await pyodide.runPythonAsync(`
import sys
sys.path[:0] = ["/opt"]
import biobridge
biobridge.install()
` + (m.setup || ""));
  runJob = pyodide.pyimport("biobridge").run_job;
  self.postMessage({ type: "timing", text: `python helper ready | mem ${(pyodide._module.HEAP8.length / 2 ** 20).toFixed(0)} MB at ${now()}..${now()}` });
}

async function job(m) {
  const FS = pyodide.FS;
  if (m.externals) {
    // Files kept on the page (e.g. the BAM): empty placeholders here, so the
    // driver's existence checks pass; tool runs refer to the page's copy.
    client.sync.external.clear();
    for (const [path, stamp] of m.externals) {
      client.sync.external.set(path, { st: null, key: stamp });
      mkdirTree(FS, path.slice(0, path.lastIndexOf("/")) || "/");
      FS.writeFile(path, new Uint8Array(0));
    }
  }
  const t0 = performance.now();
  const out = await runJob.callPromising(m.module, m.func, m.ctx || null, m.callId, m.job);
  // (for memory work: a Python's heap only grows, so this is the most it held)
  self.postMessage({ type: "timing", text: `python helper job ${m.job} | run ${((performance.now() - t0) / 1000).toFixed(2)} s` +
    ` | mem ${(pyodide._module.HEAP8.length / 2 ** 20).toFixed(0)} MB at ${now()}..${now()}` });
  const bytes = out.toJs();
  out.destroy();
  self.postMessage({ type: "timing", text: `python helper job ${m.job} result ${(bytes.length / 2 ** 20).toFixed(1)} MB at ${now()}..${now()}` });
  return bytes;
}

self.onmessage = async (e) => {
  const m = e.data;
  if (client && client.handleReply(m)) return;
  try {
    if (m.type === "init") {
      await init(m);
      self.postMessage({ type: "ready" });
    } else if (m.type === "job") {
      const result = await job(m);
      self.postMessage({ type: "job-result", jobId: m.jobId, result }, [result.buffer]);
    }
  } catch (err) {
    const message = String(err && err.stack ? (String(err.stack).includes(String(err.message)) ? err.stack : `${err}\n${err.stack}`) : err);
    if (m.type === "job") self.postMessage({ type: "job-result", jobId: m.jobId, error: message });
    else self.postMessage({ type: "log", text: "helper failed to start: " + message });
  }
};
