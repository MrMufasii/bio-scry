// A helper Python for run-node.mjs (a worker thread with its own Pyodide), as the
// web app's helper workers (web/js/engine/py-helper-worker.js): runs single jobs of a
// parallel stage with biobridge.run_job.
import fs from "node:fs";
import path from "node:path";
import { parentPort, workerData } from "node:worker_threads";

const { pyodideDir, biobridge, zip, glueDir, cppSo } = workerData;
const { loadPyodide } = await import(path.join(pyodideDir, "pyodide.mjs"));
const pyodide = await loadPyodide({ env: { PYTHONHASHSEED: "0" } });
const FS = pyodide.FS;
FS.mkdirTree("/opt/unicycler");
FS.writeFile("/opt/biobridge.py", fs.readFileSync(biobridge, "utf8"));
pyodide.unpackArchive(new Uint8Array(fs.readFileSync(zip)), "zip", { extractDir: "/opt/unicycler" });
for (const f of fs.readdirSync(glueDir)) FS.writeFile("/opt/unicycler/" + f, fs.readFileSync(path.join(glueDir, f), "utf8"));
FS.writeFile("/opt/unicycler/unicycler/cpp_functions.so", new Uint8Array(fs.readFileSync(cppSo)));
await pyodide.runPythonAsync(`
import sys
sys.path[:0] = ["/opt", "/opt/unicycler"]
import biobridge
biobridge.install()
import unicycler_web
unicycler_web.setup_helper()
`);
const runJob = pyodide.pyimport("biobridge").run_job;
parentPort.on("message", (m) => {
  try {
    const out = runJob(m.module, m.func, m.ctx || null, m.callId, m.job);
    const bytes = out.toJs();
    out.destroy();
    parentPort.postMessage({ jobId: m.jobId, result: bytes }, [bytes.buffer]);
  } catch (err) {
    parentPort.postMessage({ jobId: m.jobId, error: String((err && err.stack) || err) });
  }
});
parentPort.postMessage({ ready: true });
