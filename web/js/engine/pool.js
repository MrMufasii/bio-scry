// Page side of parallel Python stages. The coordinator worker (e.g. Flye's
// driver) asks for a "pmap": N jobs of one Python function. The page starts
// helper workers (py-helper-worker.js) on first use, gives each idle helper the
// next job, returns results in job order, and ends the helpers (see pmap).
//
// Helpers are started by the page, not by the coordinator, because nested
// workers (a worker starting workers) are not reliable in every browser.
import { serveTools, shareFile, reportTiming } from "./tools.js";
import { bytecodePacks } from "./pyc-packs.js";

const HELPER_URL = new URL("./py-helper-worker.js", import.meta.url);
const IDLE_MS = 2000; // kept helpers end when no parallel stage comes within this (see pmap)

/**
 * @param {Worker} coordinator
 * @param {{inputs: File[], onLine: (s: string) => void,
 *          packages: {url: string, extractDir: string}[], setup: string}} opts
 * @returns {{terminate: () => void}}
 */
export function servePython(coordinator, { inputs, onLine, packages, setup }) {
  const helpers = [];
  let callSeq = 0;
  // The packages' bytecode packs (pyenv.js), fetched once for every helper: a
  // Blob sent to a worker is the same data, where each helper's own fetch would
  // be one more copy (Bakta: seven helpers).
  let packs = null;

  function spawn(env) {
    const worker = new Worker(HELPER_URL, { type: "module" });
    serveTools(worker, { inputs, onLine: () => {} });
    const h = { worker, pending: new Map(), seenCall: -1 };
    h.ready = new Promise((resolve, reject) => {
      worker.addEventListener("message", (e) => {
        const m = e.data;
        if (m.type === "ready") resolve();
        else if (m.type === "log" && /failed to start/.test(m.text)) reject(new Error(m.text));
        else if (m.type === "timing") reportTiming(m.text);
        else if (m.type === "job-result") {
          const p = h.pending.get(m.jobId);
          h.pending.delete(m.jobId);
          if (p) m.error ? p.reject(new Error(m.error)) : p.resolve(m.result);
        }
      });
      worker.addEventListener("error", (e) => reject(new Error(e.message || "helper worker error")));
    });
    packs ||= bytecodePacks(packages);
    packs.then((blobs) => worker.postMessage({ type: "init", packages, setup, env, packs: blobs }));
    helpers.push(h);
    return h;
  }

  function runOn(h, msg) {
    return new Promise((resolve, reject) => {
      h.pending.set(msg.jobId, { resolve, reject });
      h.worker.postMessage(msg);
    });
  }

  /** End a helper now: its memory goes with it (a Python's memory only grows). */
  function end(h) {
    h.worker.terminate();
    const i = helpers.indexOf(h);
    if (i >= 0) helpers.splice(i, 1);
  }

  // Helpers that ran a stage and may run the next one (keep, below), and when
  // they go if none comes.
  let idleTimer = 0;
  function endUsed() {
    clearTimeout(idleTimer);
    for (const h of [...helpers]) if (h.used && !h.pending.size) end(h);
  }

  async function pmap(m) {
    clearTimeout(idleTimer);
    const callId = ++callSeq;
    const n = Math.max(1, Math.min(m.workers, m.njobs));
    while (helpers.length < n) spawn(m.env);
    const pool = helpers.slice(0, n);
    await Promise.all(pool.map((h) => h.ready));

    // A Python's memory only grows: each helper keeps the most it ever held (a
    // region's alignments, parsed: 1.8 to 2.8 GB each in Flye's bubbles stage on
    // 1.3 Gbp of reads). So by default (Flye's consensus and bubbles, Bakta's
    // sORF filter) each helper ends as soon as no job is left for it, as a process
    // of the tool's own does, not when the slowest job is done (the others held
    // 5.5 GB for 6 s more in Flye). A driver whose stages come in long runs of
    // like size asks to keep its helpers (m.keep: Unicycler's alignment rounds):
    // a new set started while the last one is still being freed held both
    // (Unicycler: 3.7 -> 4.6 GB), where the same helpers reuse the memory they
    // have. Not for every driver: kept helpers carry the largest stage's memory
    // into the next, and through the driver's own work between (Bakta, a heavy
    // stage then a light one: 3.8 -> 4.1 GB). Kept helpers end when the driver
    // runs a tool, or when no stage comes within IDLE_MS. Results do not depend
    // on which helper ran a job.
    const keep = m.keep === true;
    const results = new Array(m.njobs);
    let next = 0;
    let jobSeq = 0;
    const t0 = performance.now();
    try {
      await Promise.all(pool.map(async (h) => {
        h.used = true;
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
        if (!keep) end(h);
      }));
    } catch (err) {
      for (const h of pool) end(h); // (the others' jobs would be thrown away)
      throw err;
    }
    onLine(`Parallel stage done: ${m.njobs} jobs on ${n} workers in ${((performance.now() - t0) / 1000).toFixed(1)} s`);
    if (keep) idleTimer = setTimeout(endUsed, IDLE_MS);
    return results;
  }

  coordinator.addEventListener("message", async (e) => {
    const m = e.data;
    if (m.type === "timing") {
      reportTiming(m.text);
    } else if (m.type === "share") {
      shareFile(m.path, m.stamp, m.data);
    } else if (m.type === "tool" || m.type === "tool-pipe") {
      endUsed(); // (the driver goes on to a tool: no stage follows at once)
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
      clearTimeout(idleTimer);
      for (const h of helpers) h.worker.terminate();
      helpers.length = 0;
      packs = null;
    },
  };
}
