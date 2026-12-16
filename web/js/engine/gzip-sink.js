// `tool ... | gzip > file` for workflows on the page: the tool's stdout goes
// through a pipe (pipe.js) to a worker that compresses it into a Blob as it is
// written. Natively the kept reads of a read filter are never in memory at all;
// captured whole they were (and again, as the copy handed to gzip).
import { createPipe, breakPipe } from "./pipe.js";

/**
 * @returns {{ pipe: SharedArrayBuffer, blob: Promise<Blob>, cancel: () => void } | null}
 *   pipe: give it to tools.run as opts.pipeOut; blob: the gzipped output once
 *   the tool has ended; cancel: when the tool could not run. null where pipes
 *   are not available (no cross-origin isolation): capture the output instead.
 */
export function gzipSink() {
  if (!globalThis.crossOriginIsolated) return null;
  const pipe = createPipe();
  const worker = new Worker(new URL("./gzip-sink-worker.js", import.meta.url), { type: "module", name: "gzip-sink" });
  const blob = new Promise((resolve, reject) => {
    worker.onmessage = (e) => {
      worker.terminate();
      const st = e.data.stats; // (timing runs: see dev-autorun.js)
      if (st && globalThis.bioTimings) {
        (globalThis.bioMarks ||= []).push([st.end / 1000, `gzip sink: ${(st.bytes / 1e6).toFixed(1)} MB in ${st.writes} reads, ` +
          `${((st.end - st.start) / 1000).toFixed(2)} s from ${(st.start / 1000).toFixed(3)}: waited ${(st.waitTool / 1000).toFixed(2)} s for the tool, ` +
          `${(st.waitGzip / 1000).toFixed(2)} s for gzip, ${(e.data.blob?.size / 1e6).toFixed(1)} MB out`]);
      }
      e.data.error ? reject(new Error(e.data.error)) : resolve(e.data.blob);
    };
    worker.onerror = (e) => { worker.terminate(); reject(new Error(e.message || "gzip worker failed")); };
  });
  blob.catch(() => {}); // (the caller may never ask, after a failed tool)
  worker.postMessage({ pipe });
  return { pipe, blob, cancel: () => { breakPipe(pipe); worker.terminate(); } };
}
