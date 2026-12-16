// Shared setup for workers that run Python drivers (the coordinator and helpers):
// a Pyodide instance with biobridge and the driver's package, plus a client that
// sends tool runs (and parallel stages) to the page and waits for the replies.
import { FileSync, collectFiles, applyChanges, fileStamp, driverBytes, staleFiles } from "./tools.js";
import { PipeReader, createPipe } from "./pipe.js";
import { bytecodePacks, packFiles } from "./pyc-packs.js";
import { loadPyodide } from "../../vendor/pyodide/pyodide.mjs";

export const ROOT = new URL("../../", import.meta.url).href; // web/

/**
 * Start Pyodide with biobridge at /opt and each package zip extracted.
 * @param {{url: string, extractDir: string}[]} packages
 * @param {Object<string, string>} [env] environment of the Python (e.g. PYTHONHASHSEED)
 * @param {Promise<Blob[]>|Blob[]} [packs] the packages' bytecode packs, if the caller
 *   has them (pool.js: one copy for all helpers); else fetched here (bytecodePacks)
 */
export async function createPython(packages, log, env, packs) {
  packs = packs || bytecodePacks(packages);
  const pyodide = await loadPyodide({ indexURL: ROOT + "vendor/pyodide/", stdout: log, stderr: log,
    ...(env ? { env } : {}) });
  const [bridge, ...zips] = await Promise.all([
    fetch(ROOT + "py/biobridge.py").then((r) => r.text()),
    ...packages.map((p) => fetch(ROOT + p.url).then((r) => r.arrayBuffer())),
  ]);
  pyodide.FS.mkdirTree("/opt");
  pyodide.FS.writeFile("/opt/biobridge.py", bridge);
  packages.forEach((p, i) => pyodide.unpackArchive(zips[i], "zip", { extractDir: p.extractDir }));
  const blobs = await packFiles(await packs);
  if (blobs.length) {
    pyodide.FS.mkdirTree("/pyc");
    pyodide.FS.mount(pyodide.FS.filesystems.WORKERFS, { blobs }, "/pyc");
    pyodide.runPython("import sys; sys.pycache_prefix = '/pyc'");
  }
  return pyodide;
}

/** Buffers of bundle files to transfer: copies only (large files are shared, see driverBytes). */
function owned(files) {
  return files.map(([, data]) => data.buffer).filter((b) => b instanceof ArrayBuffer);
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
    this.forgetStale();
    const id = this.nextId++;
    self.postMessage({ type, id, ...payload }, transfer);
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
  }

  /** Tell the page to drop its copies of files this driver removed or changed (see staleFiles). */
  forgetStale() {
    const stale = staleFiles(this.FS, this.sync);
    if (stale.length) self.postMessage({ type: "forget", files: stale });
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
    const transfer = owned(bundle.files);
    const input = stdin ? new Uint8Array(stdin) : null;
    if (input) transfer.push(input.buffer);
    const opts = { ...this.toolOpts, cwd: cwd || undefined };
    const res = await this.request("tool", { name, args: argv, stdin: input, bundle, env: this.env, opts }, transfer);
    await applyChanges(this.FS, res.changed, this.sync); // (waits only for files on disk)
    return { code: res.code, stdout: res.stdout, stderr: res.stderr, order: res.order };
  }

  /**
   * Run a tool with its stdout coming through a pipe as it is written, for Python
   * that reads it line by line (biobridge: Flye reads each region's alignments
   * from `samtools view`). Python then holds what it keeps, as native Flye does,
   * not the whole output again as one buffer and as a bytes copy of it (on a
   * 480 Mb read set, seven parallel jobs held 3.5 GB that way). Returns at once:
   * { reader } (a PipeReader: read() blocks this worker until the tool writes;
   * 0 at the end) and { done }, the run's result once it has finished (stdout empty).
   */
  runStreamed(name, args, stdin, cwd) {
    const argv = Array.from(args, String);
    this.log("$ " + name + " " + argv.join(" "));
    const bundle = collectFiles(this.FS, argv, this.sync, this.syncRoots);
    const transfer = owned(bundle.files);
    const input = stdin ? new Uint8Array(stdin) : null;
    if (input) transfer.push(input.buffer);
    const pipe = createPipe();
    const opts = { ...this.toolOpts, cwd: cwd || undefined, pipeOut: pipe };
    const done = this.request("tool", { name, args: argv, stdin: input, bundle, env: this.env, opts }, transfer)
      .then(async (res) => {
        await applyChanges(this.FS, res.changed, this.sync);
        return { code: res.code, stdout: res.stdout, stderr: res.stderr, order: res.order };
      });
    done.catch(() => {}); // (biobridge waits on it after reading; not unhandled meanwhile)
    return { reader: new PipeReader(pipe), done };
  }

  /**
   * Run tools at the same time, each one's stdout into the next one's stdin
   * through a pipe (biobridge: `minimap2 ... | samtools view ...`). Resolves to
   * their results in order, or null when the page cannot stream (biobridge then
   * runs them one after another). Files the page holds go as references; new ones
   * are sent with the stages but not recorded as held (the stages run on other
   * tool hosts, not the one later runs find them on).
   * @param {{name: string, args: string[], stdin?: Uint8Array, cwd?: string}[]} stages
   */
  async runPipeline(stages) {
    // (outputs the page keeps stay on the host that made them: not for pipe hosts)
    if (this.toolOpts.keepOutputs) return null;
    const sync = this.sync;
    const lookOnly = {
      sent: { get: (p) => sync.sent.get(p), set() {} },
      external: { get: (p) => sync.external.get(p), delete() {} },
    };
    const transfer = [];
    const msgs = Array.from(stages, (st) => {
      const args = Array.from(st.args, String);
      this.log("$ " + st.name + " " + args.join(" ") + (st === stages[stages.length - 1] ? "" : " |"));
      const bundle = collectFiles(this.FS, args, lookOnly, this.syncRoots);
      transfer.push(...owned(bundle.files));
      const stdin = st.stdin ? new Uint8Array(st.stdin) : null;
      if (stdin) transfer.push(stdin.buffer);
      return { name: st.name, args, stdin, bundle, env: this.env, opts: { ...this.toolOpts, cwd: st.cwd || undefined } };
    });
    const results = await this.request("tool-pipe", { stages: msgs }, transfer);
    if (!results) return null;
    for (const res of results) await applyChanges(this.FS, res.changed, this.sync);
    return results.map((res) => ({ code: res.code, stdout: res.stdout, stderr: res.stderr, order: res.order }));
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
        const data = driverBytes(this.FS, path);
        self.postMessage({ type: "share", path, stamp: st, data }, data.buffer instanceof ArrayBuffer ? [data.buffer] : []);
        this.sync.sent.set(path, { st, key: st });
      }
      refs.push([path, this.sync.sent.get(path).key]);
    }
    return refs;
  }

  /**
   * Run a parallel stage: `njobs` jobs of `module.func` spread over helper
   * workers by the page. Returns one result (bytes) per job, in job order.
   * Helpers end as they finish, unless keep is true: then they are kept for
   * the next stage (pool.js).
   */
  async parallelMap(module, func, ctx, njobs, sharedPaths, workers, keep) {
    const externals = this.share(Array.from(sharedPaths, String));
    const payload = new Uint8Array(ctx); // copy out of the Python heap
    this.log(`Running ${njobs} parallel jobs on ${workers} Python workers`);
    return this.request("pmap", { module, func, ctx: payload, njobs, externals, workers, env: this.env,
      keep: keep === true }, [payload.buffer]);
  }
}

// A note for the workers: a PyProxy made here (pyodide.toPy) is destroyed as soon as
// Python holds the value. Left to the garbage collector, Safari finalises it while
// Python is suspended in a tool call (JSPI), and Pyodide then throws "Attempted to use
// PyProxy when Python GIL not held" in the worker.
