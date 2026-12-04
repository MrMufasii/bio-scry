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
// Messages out:
//   { type: "module", url }            asks the page for a compiled tool
//   { type: "package", url }           asks the page for an unpacked package
//   { type: "result", id, result } | { type: "result", id, error }
//   { type: "line", id, text }         live stderr of run `id`
//   { type: "timing", text }           per-tool timing (for timing runs)
//   { type: "pipeline", id, stages, parentId, inputs }   a program here runs a
//       pipeline: the page runs its stages at once on hosts of their own
//       (tools.js: runPipedChildren); results null: run them here instead
import * as T from "./tools.js";

const inputs = new Map(); // id -> File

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
    case "data": T.setDataFiles(m.files); return;
    case "input": inputs.set(m.id, m.file); return;
    case "module": answer("module", m, m.module); return;
    case "package": answer("package", m, m.entries); return;
    case "pipeline": {
      const p = pipelines.get(m.id);
      pipelines.delete(m.id);
      if (m.error) p?.reject(new Error(m.error)); else p?.resolve(m.results);
      return;
    }
    case "load":
      try {
        await T.load(m.name);
        self.postMessage({ type: "result", id: m.id, result: null });
      } catch (err) {
        self.postMessage({ type: "result", id: m.id, error: String((err && err.stack) || err) });
      }
      return;
    case "run":
      try {
        const onLine = m.live ? (text) => self.postMessage({ type: "line", id: m.id, text }) : null;
        const result = await T.run(m.name, m.args, m.stdin, m.bundle, m.inputs.map((i) => inputs.get(i)),
          onLine, m.env, { ...m.opts, callId: m.id, inputIds: m.inputs });
        const transfer = new Set([result.stdout.buffer, result.stderr.buffer, result.combined.buffer]);
        for (const [, data] of result.changed) if (data?.buffer instanceof ArrayBuffer) transfer.add(data.buffer);
        self.postMessage({ type: "result", id: m.id, result }, [...transfer]);
      } catch (err) {
        self.postMessage({ type: "result", id: m.id, error: String((err && err.stack) || err) });
      }
      return;
  }
};
