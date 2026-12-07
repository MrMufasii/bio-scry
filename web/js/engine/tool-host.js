// Module worker that hosts the WebAssembly tools (see tools.js).
//
// A tool's threads make every file read and write a synchronous round trip to
// the thread that hosts the tool (Emscripten proxies its filesystem calls there,
// one postMessage each). On the page's main thread those round trips wait behind
// rendering, garbage collection and other workers' messages, and behind Chrome's
// lower priority for tabs in the background: a samtools index that takes 0.9 s on
// an idle page took 45 s in the middle of a Flye run. This worker does nothing
// else, so the round trips are answered at once.
//
// The page may start several (tools.js: pickHost) so that independent runs
// (opts.parallel) don't queue on one thread: Perl runs on its host's thread.
//
// Messages in (from tools.js on the page):
//   { type: "register", name, base, opts } | { type: "script", name, runner, path }
//   { type: "share", path, stamp, data } | { type: "clear" } | { type: "data", files }
//   { type: "input", id, file }        an input File, sent once, used by id
//   { type: "load", id, name } | { type: "run", id, name, args, stdin, bundle, inputs, env, opts, live }
//   { type: "module", url, module }    a compiled tool asked for (see below)
//   { type: "package", url, entries }  an unpacked package asked for
//   { type: "pipeline", id, results } | { type: "pipeline", id, error }   (see below)
//   { type: "worker-error", id, message, filename, lineno }   (Threads outside Chromium)
//   { type: "collect" }                Safari: give finished tools' memory back (tools.js: collectSoon)
//   { type: "forget", files }          drop cached driver files ([path, key]) the driver no longer has
//   { type: "export", id, refs }       driver files this host holds, in shared memory, for
//       a driver's pipeline stages on other hosts (tools.js: runDriverPipeline)
// Messages out:
//   { type: "module", url }            asks the page for a compiled tool
//   { type: "package", url }           asks the page for an unpacked package
//   { type: "result", id, result } | { type: "result", id, error }
//   { type: "line", id, text }         live stderr of run `id`
//   { type: "timing", text }           per-tool timing (for timing runs)
//   { type: "worker", id, url, name, port } | { type: "worker-end", id }   (Threads outside Chromium)
//   { type: "low-memory" }             Safari: a tool here waits for memory; the page tells every host to collect
//   { type: "pipeline", id, stages, parentId, inputs }   a program here runs a
//       pipeline: the page runs its stages at once on hosts of their own
//       (tools.js: runPipedChildren); results null: run them here instead
import * as T from "./tools.js";

const inputs = new Map(); // id -> File

// Threads outside Chromium. A tool starts each of its threads as a worker of
// this worker, and that does not hold up in the other two engines:
// - Firefox (seen in 160): a worker that ends some of its workers and starts
//   others around the same time can stop for good, with no error. Tools here do
//   exactly that whenever one finishes while another starts; Bakta's RNA searches
//   hung on it. Workers started by the page don't have the problem.
// - Safari (seen in WebKit 27.2): Atomics.waitAsync, which a tool's threads use to
//   hear that another thread has work for them, sometimes misses the wake-up, and
//   the thread that asked waits forever (SPAdes stopped in one run of three).
//   Without waitAsync the tools send a message instead; a thread's worker can
//   only be told so before its script loads, which the page's worker does.
// So in both, the page starts the threads' workers (tools.js: startPageWorker)
// and each talks to this host over a message channel (page-worker.js).
const UA = navigator.userAgent;
const CHROMIUM = /\bChrom(e|ium)\//.test(UA);
const FIREFOX = /\bFirefox\//.test(UA);
if (!CHROMIUM && !FIREFOX) Atomics.waitAsync = undefined; // (Safari; before any tool loads)
const pageWorkers = new Map(); // id -> PageWorker
let pageWorkerSeq = 0;
class PageWorker {
  constructor(url, options) {
    const { port1, port2 } = new MessageChannel();
    this.id = ++pageWorkerSeq;
    this.port = port1;
    this.onmessage = null;
    this.onerror = null;
    port1.onmessage = (e) => this.onmessage?.(e);
    pageWorkers.set(this.id, this);
    self.postMessage({ type: "worker", id: this.id, url: String(url), name: options?.name || "", port: port2 }, [port2]);
  }
  postMessage(message, transfer) { this.port.postMessage(message, transfer || []); }
  terminate() {
    if (!pageWorkers.delete(this.id)) return;
    this.port.close();
    self.postMessage({ type: "worker-end", id: this.id });
  }
}
if (!CHROMIUM) self.Worker = PageWorker;

// Compiled tools and unpacked packages come from the page, which makes each once
// for all hosts (packages in shared memory).
const asked = new Map(); // "module url" / "package url" -> Promise
const waiting = new Map(); // same keys -> { resolve, reject }
function fromPage(type, url) {
  const key = type + " " + url;
  if (!asked.has(key)) {
    asked.set(key, new Promise((resolve, reject) => waiting.set(key, { resolve, reject })));
    self.postMessage({ type, url });
  }
  return asked.get(key);
}
function answer(type, m, value) {
  const key = type + " " + m.url;
  const req = waiting.get(key);
  waiting.delete(key);
  if (m.error) asked.delete(key);
  if (req) m.error ? req.reject(new Error(m.error)) : req.resolve(value);
}
T.setModuleSource((url) => fromPage("module", url));
T.setPackageSource((url) => fromPage("package", url));

const pipelines = new Map(); // id -> { resolve, reject }
let pipelineSeq = 0;
T.setPipelineRunner((stages, runtime) => new Promise((resolve, reject) => {
  const id = ++pipelineSeq;
  pipelines.set(id, { resolve, reject });
  self.postMessage({ type: "pipeline", id, stages, parentId: runtime.callId, inputs: runtime.inputIds || [] });
}));

self.onmessage = async (e) => {
  const m = e.data;
  switch (m.type) {
    case "register": T.register(m.name, m.base, m.opts); return;
    case "script": T.registerScript(m.name, m.runner, m.path); return;
    case "share": T.shareFile(m.path, m.stamp, m.data); return;
    case "clear": T.clearFileCache(); inputs.clear(); return;
    case "forget": T.forgetFiles(m.files); return; // (a driver's files it no longer has)
    case "data": T.setDataFiles(m.files); return;
    case "input": inputs.set(m.id, m.file); return;
    case "module": answer("module", m, m.module); return;
    case "package": answer("package", m, m.entries); return;
    case "collect": T.collectSoon(); return; // (Safari: another host waits for memory)
    case "worker-error": { // a thread's worker failed (the page reports it)
      const w = pageWorkers.get(m.id);
      try { w?.onerror?.({ message: m.message, filename: m.filename, lineno: m.lineno }); } catch { /* the handler rethrows */ }
      return;
    }
    case "pipeline": {
      const p = pipelines.get(m.id);
      pipelines.delete(m.id);
      if (m.error) p?.reject(new Error(m.error)); else p?.resolve(m.results);
      return;
    }
    case "export": // files a driver's pipeline stages name (tools.js: runDriverPipeline)
      try {
        self.postMessage({ type: "result", id: m.id, result: T.exportShared(m.refs) });
      } catch (err) {
        self.postMessage({ type: "result", id: m.id, error: String(err && err.stack || err) });
      }
      return;
    case "load":
      try {
        await T.load(m.name);
        self.postMessage({ type: "result", id: m.id, result: null });
      } catch (err) {
        self.postMessage({ type: "result", id: m.id, error: String(err && err.stack ? (String(err.stack).includes(String(err.message)) ? err.stack : `${err}\n${err.stack}`) : err) });
      }
      return;
    case "run":
      try {
        const onLine = m.live ? (text) => self.postMessage({ type: "line", id: m.id, text }) : null;
        const result = await T.run(m.name, m.args, m.stdin, m.bundle, m.inputs.map((i) => inputs.get(i)),
          onLine, m.env, { ...m.opts, callId: m.id, inputIds: m.inputs });
        const transfer = new Set([result.stdout.buffer, result.stderr.buffer]);
        for (const [, data] of result.changed) if (data?.buffer instanceof ArrayBuffer) transfer.add(data.buffer);
        self.postMessage({ type: "result", id: m.id, result }, [...transfer]);
      } catch (err) {
        self.postMessage({ type: "result", id: m.id, error: String(err && err.stack ? (String(err.stack).includes(String(err.message)) ? err.stack : `${err}\n${err.stack}`) : err) });
      }
      return;
  }
};
