// Diagnostic module worker: runs one WebAssembly tool through BioTools without
// Pyodide. Message { tool, base, args } -> { code, stdout, stderr } | { error }.
import * as BioTools from "./tools.js";

// Report errors from nested (pthread) workers in detail.
const NativeWorker = self.Worker;
self.__workerErrors = [];
self.Worker = class extends NativeWorker {
  constructor(url, opts) {
    super(url, opts);
    this.addEventListener("error", (e) => {
      self.postMessage({ nestedError: { url: String(url), message: e.message, file: e.filename, line: e.lineno } });
    });
    this.addEventListener("messageerror", () => self.postMessage({ nestedError: "messageerror" }));
  }
};

self.onmessage = async (e) => {
  if (e.data.nest) {
    // Can this worker start a nested module worker? (Emscripten threads need it.)
    const inner = new NativeWorker(new URL("./tools.js", import.meta.url), { type: "module" });
    const result = await new Promise((res) => {
      inner.addEventListener("error", (ev) => res({ nestedModuleWorker: "failed", message: ev.message }));
      setTimeout(() => res({ nestedModuleWorker: "ok" }), 1500);
    });
    inner.terminate();
    self.postMessage(result);
    return;
  }
  if (e.data.probe) {
    self.postMessage({ crossOriginIsolated: self.crossOriginIsolated, sab: typeof SharedArrayBuffer });
    return;
  }
  const { tool, base, args } = e.data;
  try {
    BioTools.register(tool, new URL(base, self.location.href).href);
    const res = await BioTools.run(tool, args, null, null, [], null);
    const dec = new TextDecoder();
    self.postMessage({ code: res.code, stdout: dec.decode(res.stdout), stderr: dec.decode(res.stderr) });
  } catch (err) {
    self.postMessage({ error: String(err && err.stack ? (String(err.stack).includes(String(err.message)) ? err.stack : `${err}\n${err.stack}`) : err) });
  }
};
