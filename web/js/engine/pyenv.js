// Shared setup for workers that run Python drivers (the coordinator and helpers):
// a Pyodide instance with biobridge and the driver's package, plus a client that
// sends tool runs (and parallel stages) to the page and waits for the replies.
import { FileSync, collectFiles, applyChanges, fileStamp } from "./tools.js";
import { loadPyodide } from "../../vendor/pyodide/pyodide.mjs";

export const ROOT = new URL("../../", import.meta.url).href; // web/

/**
 * Start Pyodide with biobridge at /opt and each package zip extracted.
 * @param {{url: string, extractDir: string}[]} packages
 * @param {Object<string, string>} [env] environment of the Python (e.g. PYTHONHASHSEED)
 */
export async function createPython(packages, log, env) {
  const pyodide = await loadPyodide({ indexURL: ROOT + "vendor/pyodide/", stdout: log, stderr: log,
    ...(env ? { env } : {}) });
  const [bridge, ...zips] = await Promise.all([
    fetch(ROOT + "py/biobridge.py").then((r) => r.text()),
    ...packages.map((p) => fetch(ROOT + p.url).then((r) => r.arrayBuffer())),
  ]);
  pyodide.FS.mkdirTree("/opt");
  pyodide.FS.writeFile("/opt/biobridge.py", bridge);
  packages.forEach((p, i) => pyodide.unpackArchive(zips[i], "zip", { extractDir: p.extractDir }));
  return pyodide;
}

/** Requests from a worker to the page, matched to replies by id. */
export class PageClient {
  constructor(FS, log) {
    this.FS = FS;
    this.log = log;
    this.sync = new FileSync();
    this.env = {};
    // Driver-specific tool options (see tools.run): roots synced to every tool
    // run, live stdout, page keeps outputs.
    this.syncRoots = [];
    this.toolOpts = {};
    this.nextId = 1;
    this.pending = new Map();
  }

  request(type, payload, transfer = []) {
    const id = this.nextId++;
    self.postMessage({ type, id, ...payload }, transfer);
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
  }

  /** Handle a reply message; returns true if it was one. */
  handleReply(m) {
    if (m.type !== "tool-result" && m.type !== "pmap-result") return false;
    const p = this.pending.get(m.id);
    this.pending.delete(m.id);
    if (p) m.error ? p.reject(new Error(m.error)) : p.resolve(m.result);
    return true;
  }

  /** Run a WebAssembly tool on the page as if it were a process. */
  async runTool(name, args, stdin, cwd) {
    const argv = Array.from(args, String);
    this.log("$ " + name + " " + argv.join(" "));
    const bundle = collectFiles(this.FS, argv, this.sync, this.syncRoots);
    const transfer = bundle.files.map(([, data]) => data.buffer);
    const input = stdin ? new Uint8Array(stdin) : null;
    if (input) transfer.push(input.buffer);
    const opts = { ...this.toolOpts, cwd: cwd || undefined };
    const res = await this.request("tool", { name, args: argv, stdin: input, bundle, env: this.env, opts }, transfer);
    applyChanges(this.FS, res.changed, this.sync);
    return { code: res.code, stdout: res.stdout, stderr: res.stderr, combined: res.combined };
  }

  /** Make sure the page holds the current version of these files. */
  share(paths) {
    const refs = [];
    for (const path of paths) {
      const st = fileStamp(this.FS, path);
      const ext = this.sync.external.get(path);
      if (ext && (ext.st === null || ext.st === st)) {
        refs.push([path, ext.key]);
        continue;
      }
      const held = this.sync.sent.get(path);
      if (!held || held.st !== st) {
        const data = this.FS.readFile(path);
        self.postMessage({ type: "share", path, stamp: st, data }, [data.buffer]);
        this.sync.sent.set(path, { st, key: st });
      }
      refs.push([path, this.sync.sent.get(path).key]);
    }
    return refs;
  }

  /**
   * Run a parallel stage: `njobs` jobs of `module.func` spread over helper
   * workers by the page. Returns one result (bytes) per job, in job order.
   */
  async parallelMap(module, func, ctx, njobs, sharedPaths, workers) {
    const externals = this.share(Array.from(sharedPaths, String));
    const payload = new Uint8Array(ctx); // copy out of the Python heap
    this.log(`Running ${njobs} parallel jobs on ${workers} Python workers`);
    return this.request("pmap", { module, func, ctx: payload, njobs, externals, workers, env: this.env },
      [payload.buffer]);
  }
}

// A note for the workers: a PyProxy made here (pyodide.toPy) is destroyed as soon as
// Python holds the value. Left to the garbage collector, Safari finalises it while
// Python is suspended in a tool call (JSPI), and Pyodide then throws "Attempted to use
// PyProxy when Python GIL not held" in the worker.
