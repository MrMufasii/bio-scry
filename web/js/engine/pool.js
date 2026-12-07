// Page side of parallel Python stages. The coordinator worker (e.g. Flye's
// driver) asks for a "pmap": N jobs of one Python function. The page starts
// helper workers (py-helper-worker.js) on first use, gives each idle helper the
// next job, returns results in job order, and ends the helpers (see pmap).
//
// Helpers are started by the page, not by the coordinator, because nested
// workers (a worker starting workers) are not reliable in every browser.
import { serveTools, shareFile } from "./tools.js";

const HELPER_URL = new URL("./py-helper-worker.js", import.meta.url);

/**
 * @param {Worker} coordinator
 * @param {{inputs: File[], onLine: (s: string) => void,
 *          packages: {url: string, extractDir: string}[], setup: string}} opts
 * @returns {{terminate: () => void}}
 */
export function servePython(coordinator, { inputs, onLine, packages, setup }) {
  const helpers = [];
  let callSeq = 0;

  function spawn(env) {
    const worker = new Worker(HELPER_URL, { type: "module" });
    serveTools(worker, { inputs, onLine: () => {} });
    const h = { worker, pending: new Map(), seenCall: -1 };
    h.ready = new Promise((resolve, reject) => {
      worker.addEventListener("message", (e) => {
        const m = e.data;
        if (m.type === "ready") resolve();
        else if (m.type === "log" && /failed to start/.test(m.text)) reject(new Error(m.text));
        else if (m.type === "timing") console.debug("[timing] " + m.text);
        else if (m.type === "job-result") {
          const p = h.pending.get(m.jobId);
          h.pending.delete(m.jobId);
          if (p) m.error ? p.reject(new Error(m.error)) : p.resolve(m.result);
        }
      });
      worker.addEventListener("error", (e) => reject(new Error(e.message || "helper worker error")));
    });
    worker.postMessage({ type: "init", packages, setup, env });
    helpers.push(h);
    return h;
  }

  function runOn(h, msg) {
    return new Promise((resolve, reject) => {
      h.pending.set(msg.jobId, { resolve, reject });
      h.worker.postMessage(msg);
    });
  }

  async function pmap(m) {
    const callId = ++callSeq;
    const n = Math.max(1, Math.min(m.workers, m.njobs));
    while (helpers.length < n) spawn(m.env);
    const pool = helpers.slice(0, n);
    await Promise.all(pool.map((h) => h.ready));

    const results = new Array(m.njobs);
    let next = 0;
    let jobSeq = 0;
    const t0 = performance.now();
    await Promise.all(pool.map(async (h) => {
      while (next < m.njobs) {
        const job = next++;
        const first = h.seenCall !== callId;
        h.seenCall = callId;
        results[job] = await runOn(h, {
          type: "job", jobId: ++jobSeq, callId, module: m.module, func: m.func, job,
          // context and file references only once per helper per stage
          ctx: first ? m.ctx : null,
          externals: first ? m.externals : null,
        });
      }
    }));
    onLine(`Parallel stage done: ${m.njobs} jobs on ${n} workers in ${((performance.now() - t0) / 1000).toFixed(1)} s`);
    // The helpers go when their stage is done, and the next stage starts new ones
    // (a few seconds). A Python's memory only grows: each helper keeps the most
    // it ever held (a region's alignments, parsed), and eight of them kept for the
    // whole run held ~4 GB on a 480 Mb read set between stages, where nothing
    // needs them. Results do not depend on which helper ran a job.
    for (const h of pool) h.worker.terminate();
    helpers.splice(0, helpers.length, ...helpers.filter((h) => !pool.includes(h)));
    return results;
  }

  coordinator.addEventListener("message", async (e) => {
    const m = e.data;
    if (m.type === "share") {
      shareFile(m.path, m.stamp, m.data);
    } else if (m.type === "pmap-warm") {
      // start helpers ahead of the first parallel stage (they load Pyodide meanwhile)
      while (helpers.length < m.workers) spawn(m.env);
    } else if (m.type === "pmap") {
      try {
        const result = await pmap(m);
        coordinator.postMessage({ type: "pmap-result", id: m.id, result }, result.map((r) => r.buffer));
      } catch (err) {
        coordinator.postMessage({ type: "pmap-result", id: m.id, error: String(err && err.stack ? (String(err.stack).includes(String(err.message)) ? err.stack : `${err}\n${err.stack}`) : err) });
      }
    }
  });

  return {
    terminate() {
      for (const h of helpers) h.worker.terminate();
      helpers.length = 0;
    },
  };
}
