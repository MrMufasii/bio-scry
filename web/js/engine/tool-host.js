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
// Messages in (from tools.js on the page):
//   { type: "register", name, base, opts } | { type: "script", name, runner, path }
//   { type: "share", path, stamp, data } | { type: "clear" } | { type: "data", files }
//   { type: "input", id, file }        an input File, sent once, used by id
//   { type: "load", id, name } | { type: "run", id, name, args, stdin, bundle, inputs, env, opts, live }
// Messages out:
//   { type: "result", id, result } | { type: "result", id, error }
//   { type: "line", id, text }         live stderr of run `id`
//   { type: "timing", text }           per-tool timing (for timing runs)
import * as T from "./tools.js";

const inputs = new Map(); // id -> File

self.onmessage = async (e) => {
  const m = e.data;
  switch (m.type) {
    case "register": T.register(m.name, m.base, m.opts); return;
    case "script": T.registerScript(m.name, m.runner, m.path); return;
    case "share": T.shareFile(m.path, m.stamp, m.data); return;
    case "clear": T.clearFileCache(); return;
    case "data": T.setDataFiles(m.files); return;
    case "input": inputs.set(m.id, m.file); return;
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
          onLine, m.env, m.opts);
        const transfer = new Set([result.stdout.buffer, result.stderr.buffer, result.combined.buffer]);
        for (const [, data] of result.changed) if (data) transfer.add(data.buffer);
        self.postMessage({ type: "result", id: m.id, result }, [...transfer]);
      } catch (err) {
        self.postMessage({ type: "result", id: m.id, error: String((err && err.stack) || err) });
      }
      return;
  }
};
