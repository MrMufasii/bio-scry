// Shared setup for workers that run Python drivers (the coordinator and helpers):
// a Pyodide instance with biobridge and the driver's package, plus a client that
// sends tool runs (and parallel stages) to the page and waits for the replies.
import { FileSync, collectFiles, applyChanges, fileStamp } from "./tools.js";
import { loadPyodide } from "../../vendor/pyodide/pyodide.mjs";

export const ROOT = new URL("../../", import.meta.url).href; // web/

/**
 * Start Pyodide with biobridge at /opt and each package zip extracted.
 * @param {{url: string, extractDir: string}[]} packages
 */
export async function createPython(packages, log) {
  const pyodide = await loadPyodide({ indexURL: ROOT + "vendor/pyodide/", stdout: log, stderr: log });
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
  async runTool(name, args, stdin) {
    const argv = Array.from(args, String);
    this.log("$ " + name + " " + argv.join(" "));
    const bundle = collectFiles(this.FS, argv, this.sync);
    const transfer = bundle.files.map(([, data]) => data.buffer);
    const input = stdin ? new Uint8Array(stdin) : null;
    if (input) transfer.push(input.buffer);
    const res = await this.request("tool", { name, args: argv, stdin: input, bundle, env: this.env }, transfer);
    applyChanges(this.FS, res.changed);
    return { code: res.code, stdout: res.stdout, stderr: res.stderr };
  }

  /** Make sure the page holds the current version of these files. */
  share(paths) {
    const refs = [];
    for (const path of paths) {
      const st = fileStamp(this.FS, path);
      if (this.sync.sent.get(path) !== st) {
        const data = this.FS.readFile(path);
        self.postMessage({ type: "share", path, stamp: st, data }, [data.buffer]);
        this.sync.sent.set(path, st);
      }
      refs.push([path, st]);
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
