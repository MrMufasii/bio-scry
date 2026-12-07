// Run command-line tools compiled to WebAssembly (Emscripten, MODULARIZE + ES6)
// as if they were processes.
//
// Split in two halves: the driver (e.g. Flye's Python in Pyodide) runs in a
// worker, and its tool runs are requests to the page, which hands them to the
// tool host worker (tool-host.js), where run() executes:
//
//   driver worker:  collectFiles(hostFS, args) -> request ->  page -> tool host: run()
//                   applyChanges(hostFS, changed) <- reply <-
//
// On the page this module's API forwards to the host (run, load, register, ...),
// so callers on the page use it as if the tools ran there.
//
// Every run gets a fresh module instance (Emscripten programs are not re-entrant
// after exit); compiled WebAssembly is cached, so instantiation is cheap.
// Input reads are read into memory once per run and shared by reference with
// every tool instance at /input (never copied per tool call).
//
// Runs with opts.parallel can go to further tool hosts (a warm pool, see
// pickHost), so independent tools run side by side. The page compiles each tool
// once and unpacks each package once (into shared memory) for all hosts. Programs
// started by a program (Perl's system()) share its files by reference; the stages
// of a pipeline they start run at the same time on hosts of their own, connected
// by blocking pipes in shared memory (runPipedChildren, pipe.js).

import { PipeReader, PipeWriter, createPipe, breakPipe } from "./pipe.js";

export const INPUT_ROOT = "/input";

// --- filesystem helpers (Emscripten FS API) ------------------------------------------
function exists(FS, path) {
  try { FS.stat(path); return true; } catch (_) { return false; }
}
function isDir(FS, path) {
  try { return FS.isDir(FS.stat(path).mode); } catch (_) { return false; }
}
export function mkdirTree(FS, path) {
  const parts = path.split("/").filter(Boolean);
  let cur = "";
  for (const p of parts) {
    cur += "/" + p;
    if (!exists(FS, cur)) FS.mkdir(cur);
  }
}
function dirname(path) {
  const i = path.lastIndexOf("/");
  return i <= 0 ? "/" : path.slice(0, i);
}
function walk(FS, dir, out, dirs) {
  for (const entry of FS.readdir(dir)) {
    if (entry === "." || entry === "..") continue;
    const p = (dir === "/" ? "" : dir) + "/" + entry;
    if (isDir(FS, p)) {
      dirs?.add(p);
      walk(FS, p, out, dirs);
    } else out.push(p);
  }
  return out;
}
function stamp(FS, path) {
  const st = FS.stat(path);
  return st.mtime.getTime() + ":" + st.size;
}
// Reference data (e.g. Bakta's database) lives on the page side, never copied
// from the driver: tool arguments under this root are resolved by the page.
export const DATA_ROOT = "/db";

function isSkippable(path) {
  return path === INPUT_ROOT || path.startsWith(INPUT_ROOT + "/") ||
    path === DATA_ROOT || path.startsWith(DATA_ROOT + "/") ||
    path.startsWith("/dev") || path.startsWith("/proc") || path.startsWith("/tmp");
}

// --- driver side -----------------------------------------------------------------------

/**
 * Remembers which file versions the page already holds, so each version of a
 * file crosses between driver and page once (a BAM is read by many samtools
 * calls; SPAdes' corrected reads by every assembly round).
 *
 * `sent`: path -> { st, key }: while the driver's copy still has stamp `st`, the
 *   page holds the same bytes under `key`.
 * `external`: path -> { st, key }: files that exist only on the page (large tool
 *   outputs, or a coordinator's BAM in helper workers). The driver has an empty
 *   placeholder (stamp `st`, or any stamp when `st` is null) and tool runs use
 *   the page's copy. If the driver rewrites the placeholder it becomes its own file.
 */
export class FileSync {
  constructor() {
    this.sent = new Map();
    this.external = new Map();
  }
}

/**
 * Gather the files a tool invocation needs from the driver's filesystem: every
 * absolute path in args that is a file (with the other files in its directory)
 * or a directory (recursively), plus the directories of output paths that do
 * not exist yet, plus everything under `roots` (for drivers such as SPAdes whose
 * tools find their files through config files). Files the page already holds
 * are sent as references.
 * @param {FileSync} [sync]
 * @param {string[]} [roots]
 * @returns {{files: [string, Uint8Array, string][], refs: [string, string][], dirs: string[]}}
 */
export function collectFiles(hostFS, args, sync, roots = []) {
  const paths = new Set();
  const dirs = new Set();
  for (const r of roots) {
    if (!isDir(hostFS, r)) continue;
    dirs.add(r);
    for (const f of walk(hostFS, r, [], dirs)) paths.add(f); // empty directories too
  }
  for (const a of args) {
    if (!a.startsWith("/") || isSkippable(a)) continue;
    if (isDir(hostFS, a)) {
      dirs.add(a);
      for (const f of walk(hostFS, a, [])) paths.add(f);
    } else if (exists(hostFS, a)) {
      // Include sibling files too: tools often read companions of a named file
      // (Flye's config includes asm_defaults.cfg; BAM index next to the BAM).
      const dir = dirname(a);
      dirs.add(dir);
      for (const entry of hostFS.readdir(dir)) {
        const p = (dir === "/" ? "" : dir) + "/" + entry;
        if (entry !== "." && entry !== ".." && !isDir(hostFS, p)) paths.add(p);
      }
    } else if (isDir(hostFS, dirname(a))) {
      dirs.add(dirname(a)); // output path or prefix
    }
  }
  const files = [];
  const refs = [];
  for (const p of paths) {
    const st = stamp(hostFS, p);
    const ext = sync?.external.get(p);
    if (ext) {
      if (ext.st === null || ext.st === st) {
        refs.push([p, ext.key]);
        continue;
      }
      sync.external.delete(p); // the driver replaced the placeholder
    }
    const held = sync?.sent.get(p);
    if (held && held.st === st) {
      refs.push([p, held.key]);
    } else {
      files.push([p, driverBytes(hostFS, p), st]);
      sync?.sent.set(p, { st, key: st });
    }
  }
  return { files, refs, dirs: [...dirs] };
}

// Driver files at least this large go to the page in shared memory: the driver
// and the page then hold one copy between them, not one each (Flye's BAMs and
// bubbles, 0.5 GB on a 480 Mb read set, were in both). Smaller ones are copied.
const SHARE_DRIVER_FILE = 1 << 20;

/**
 * A driver file's bytes to send to the page: a copy, or for a large file a view
 * of the shared memory its MEMFS node is moved to (once; see sharedView). The
 * driver's later writes either grow the file, which gives the node a new array
 * of its own, or replace it; either changes its stamp, so the page's copy is not
 * used again (see FileSync, forgetFiles). Not transferable: send it as it is.
 */
export function driverBytes(FS, path) {
  const size = FS.stat(path).size;
  return size >= SHARE_DRIVER_FILE ? sharedView(FS, path) : FS.readFile(path);
}

/**
 * Files the page holds for this driver that the driver has since removed or
 * changed: [path, key] to give to forgetFiles, and no longer recorded as held.
 * A deleted BAM otherwise stayed in the page's memory for the rest of the run.
 */
export function staleFiles(FS, sync) {
  const stale = [];
  for (const [path, held] of sync.sent) {
    let st = null;
    try { st = stamp(FS, path); } catch (_) { /* deleted */ }
    if (st === held.st) continue;
    sync.sent.delete(path);
    stale.push([path, held.key]);
  }
  return stale;
}

/** Drop the page's copies of driver files the driver no longer has ([path, key],
 * see staleFiles): each only if the copy held is that version. */
export function forgetFiles(stale) {
  if (!stale?.length) return;
  if (ON_PAGE) { toolHost().postMessage({ type: "forget", files: stale }); return; }
  for (const [path, key] of stale) {
    if (fileCache.get(path)?.stamp === key) fileCache.delete(path);
  }
}

/** Stamp ("mtime:size") of a file in an Emscripten FS, for FileSync. */
export function fileStamp(FS, path) {
  return stamp(FS, path);
}

/**
 * Write a tool's new or modified files back into the driver's filesystem.
 * Entries are [path, data, key?]: with a key the page keeps the bytes too (so
 * they need not be sent back); data null means the file stays on the page only
 * and the driver gets an empty placeholder.
 * @param {FileSync} [sync]
 */
export function applyChanges(hostFS, changed, sync) {
  for (const [path, data, key] of changed) {
    mkdirTree(hostFS, dirname(path));
    // (the bytes came in a message: the driver's now, kept without a copy)
    if (data?.length) hostFS.writeFile(path, data, { canOwn: true });
    else hostFS.writeFile(path, new Uint8Array(0));
    if (!sync || !key) continue;
    const st = stamp(hostFS, path);
    if (data) {
      sync.sent.set(path, { st, key });
      sync.external.delete(path);
    } else {
      sync.external.set(path, { st, key });
      sync.sent.delete(path);
    }
  }
}

// --- page side: forward to the tool host worker ------------------------------------------

const ON_PAGE = typeof document !== "undefined";

// Safari: address space for the tools' memories. Every tool instance asks for a
// shared memory that may grow to 16 GB, and a browser sets that much address
// space aside when the memory is made. Safari allows about 60 GB of it per page
// (measured in WebKit 27.2: three memories of 16 GB, or fifteen of 4 GB), so the
// seven "bcftools mpileup | bcftools call" pairs of a Variants run could never
// all start, and waited for each other for good. In Safari a memory is therefore
// made with a lower ceiling, by what the program needs (ceilingsFor): 16 GB for
// the ones that need room (assemblers, read mappers, diamond, pplacer), 8 GB for
// those that hold their reads or alignments (a samtools sort, Filtlong,
// Porechop, Polypolish), 1 or 2 GB for the small ones (bcftools, the RNA and
// HMM searches, BLAST), 4 GB for the rest, and one step lower when that much
// is not free (then the run waits: finished tools' memory comes back, see below). The same 60 GB also hold the page's ordinary buffers, so the
// ceilings leave room: with all of it taken, reading a file fails. A program
// that outgrows its ceiling stops with its own "out of memory" error. Other
// browsers set nothing aside up front and keep 16 GB.
const SAFARI_HOST = !ON_PAGE && typeof navigator !== "undefined" &&
  !/\bChrom(e|ium)\//.test(navigator.userAgent) && !/\bFirefox\//.test(navigator.userAgent);
const ROOMY_TOOLS = /^(flye-modules|flye-minimap2|spades-core|spades-hammer|raven|minimap2|bwa|diamond|racon|pplacer)$/;
const SMALL_TOOLS = new RegExp("^(aragorn|pilercr|cmscan|cmsearch|hmmsearch|hmmfetch|hmmalign|prodigal|guppy|" +
  "covels-SE|coves-SE|eufindtRNA|trnascan-1\\.4|amr_report|amrfinder_index|fasta_check|fasta_extract|fasta2parts|gff_check|" +
  "dna_mutation|disruption2genesymbol|blastn|blastp|blastx|tblastn|makeblastdb|blastdbcmd|snp-dists|snp-sites|" +
  "primer3_core|readstats|fracgather|refasm-depth)$");
function ceilingsFor(name, args) {
  if (ROOMY_TOOLS.test(name)) return [16, 8]; // (not less: SPAdes stopped at 4; the run waits for room instead)
  if (/samtools$/.test(name)) return args[0] === "sort" ? [8, 4] : [2, 1]; // (a sort takes its -m memory at once)
  if (/^(filtlong|porechop|polypolish)$/.test(name)) return [8, 4];
  if (name === "bcftools") return [1]; // (a Variants run starts 14 at once)
  return SMALL_TOOLS.test(name) ? [2, 1] : [4, 2];
}
let ceilingsGb = [4, 2]; // for the memory made next (set per run in runHere)
if (SAFARI_HOST) {
  const NativeMemory = WebAssembly.Memory;
  const PAGES_PER_GB = 16384;
  const CeilingMemory = function (desc) {
    if (!desc?.shared || Number(desc.maximum) !== 16 * PAGES_PER_GB) return new NativeMemory(desc);
    let failure;
    for (const gb of ceilingsGb) {
      const pages = gb * PAGES_PER_GB;
      if (pages < Number(desc.initial)) continue;
      try {
        return new NativeMemory({ ...desc, maximum: typeof desc.maximum === "bigint" ? BigInt(pages) : pages });
      } catch (e) { failure = e; }
    }
    throw failure; // ("Out of memory": runHere waits for other tools to finish)
  };
  CeilingMemory.prototype = NativeMemory.prototype;
  WebAssembly.Memory = CeilingMemory;
}
// Safari gives a finished tool's address space back only when this worker's
// garbage is collected, and a worker with nothing to do collects nothing: the
// next tools then wait for memory that is free in all but name. A few short-lived
// buffers and objects make the collector run (measured: eight buffers of 8 MB
// are enough, or a few hundred thousand objects). This is done only when a tool
// waits for memory (the page then tells every host), and never in a worker with
// a tool running: collecting after every run, or while SPAdes started its
// threads, made SPAdes' pthread_create fail in 2 to 4 Unicycler runs of 10.
let live = 0; // tool runs in this worker (runHere), and how many of them still
let waiting = 0; // wait for their memory
function collectNow() {
  if (live > waiting) return; // (a tool runs here)
  // (objects as well: with the address space full there is no buffer to be had)
  let junk = [];
  for (let i = 0; i < 400000; i++) junk.push({ i });
  junk = null;
  try { for (let i = 0; i < 8; i++) new ArrayBuffer(8 << 20); } catch { /* full */ }
}
/** When a host waits for memory (the threads of a tool that just ended go a moment later, hence the repeats). */
export function collectSoon() {
  if (!SAFARI_HOST) return;
  for (const ms of [0, 100, 500, 2000]) setTimeout(collectNow, ms);
}
const hostCalls = new Map(); // id -> { resolve, reject, onLine, host }
let hostSeq = 0;
const inputIds = new Map(); // File -> id (each File crosses to each host once)
const inputFiles = new Map(); // id -> File (for runs a host asks for: pipeline stages)

// Tool hosts. Host 0 runs every tool by default (and holds the files drivers
// share, see FileSync). Runs with opts.parallel (self-contained: their files
// come in the bundle or as inputs) may go to further hosts, started on demand
// and kept warm, so independent tools run at the same time: Perl, which runs on
// its host's thread, and the file round trips of every tool's threads would
// otherwise queue behind each other on one host.
const hosts = []; // { worker, busy, inputs: Set<id>, pipe }
const setup = new Map(); // "tool:<name>" -> register message, replayed to new hosts
let dataMsg = null;
export const MAX_HOSTS = Math.max(2, Math.min(8, (globalThis.navigator?.hardwareConcurrency || 4) >> 1));

// Pipeline stages (`bwa mem | samclip | samtools sort ...`) run at the same time,
// each on a host of its own (a stage waiting for its pipe blocks its host's
// thread), connected by pipes in shared memory (pipe.js). Those hosts are a pool
// of their own, kept warm, at most PIPE_HOSTS: a pipeline that would need more
// runs its stages one after another, as before. ?pipes=0 turns streaming off.
export const PIPE_HOSTS = 4 * MAX_HOSTS;
let streamPipes = globalThis.crossOriginIsolated === true &&
  new URLSearchParams(globalThis.location?.search || "").get("pipes") !== "0";
/** Run pipeline stages at the same time, connected by pipes (default: on where possible). */
export function setStreamPipes(on) {
  streamPipes = !!on && globalThis.crossOriginIsolated === true;
}

// Compiled tools, shared by every host (compiled once per page, not per host).
const pageModules = new Map(); // wasm URL -> Promise<WebAssembly.Module>
function pageModule(url) {
  if (!pageModules.has(url)) {
    const p = WebAssembly.compileStreaming(fetch(url));
    p.catch(() => pageModules.delete(url));
    pageModules.set(url, p);
  }
  return pageModules.get(url);
}

/** A tool's thread for a host in Firefox or Safari (tool-host.js: "Threads outside Chromium"). */
function startPageWorker(h, m) {
  const w = new Worker(new URL("./page-worker.js", import.meta.url), { type: "module", name: m.name });
  h.threads.set(m.id, w);
  w.onerror = (e) => {
    e.preventDefault?.();
    h.worker.postMessage({ type: "worker-error", id: m.id, message: e.message, filename: e.filename, lineno: e.lineno });
  };
  w.postMessage({ url: m.url, port: m.port }, [m.port]);
}
function endHost(h) {
  h.worker.terminate();
  for (const w of h.threads.values()) w.terminate();
  h.threads.clear();
}

function newHost(pipe = false) {
  const i = hosts.length;
  const worker = new Worker(new URL("./tool-host.js", import.meta.url),
    { type: "module", name: pipe ? "tool-host-pipe-" + i : i ? "tool-host-" + i : "tool-host" });
  const h = { worker, busy: 0, inputs: new Set(), pipe, threads: new Map() };
  worker.onmessage = (e) => {
    const m = e.data;
    if (m.type === "timing") { reportTiming(m.text); return; }
    if (m.type === "low-memory") { for (const x of hosts) x.worker.postMessage({ type: "collect" }); return; }
    if (m.type === "worker") { startPageWorker(h, m); return; }
    if (m.type === "worker-end") { h.threads.get(m.id)?.terminate(); h.threads.delete(m.id); return; }
    if (m.type === "pipeline") { // a host's program runs a pipeline: its stages, at once
      runPipeline(m).then((results) => {
        const transfer = new Set();
        for (const r of results || []) {
          for (const b of [r.stdout, r.stderr, ...r.changed.map(([, d]) => d)]) {
            if (b?.buffer instanceof ArrayBuffer) transfer.add(b.buffer);
          }
        }
        worker.postMessage({ type: "pipeline", id: m.id, results }, [...transfer]);
      }, (err) => worker.postMessage({ type: "pipeline", id: m.id, error: String(err && err.stack ? (String(err.stack).includes(String(err.message)) ? err.stack : `${err}\n${err.stack}`) : err) }));
      return;
    }
    if (m.type === "package") { // a host asks for an unpacked package
      pagePackage(m.url).then((entries) => worker.postMessage({ type: "package", url: m.url, entries }),
        (err) => worker.postMessage({ type: "package", url: m.url, error: String(err) }));
      return;
    }
    if (m.type === "module") { // a host asks for a compiled tool
      pageModule(m.url).then((module) => worker.postMessage({ type: "module", url: m.url, module }),
        (err) => worker.postMessage({ type: "module", url: m.url, error: String(err) }));
      return;
    }
    const call = hostCalls.get(m.id);
    if (!call) return;
    if (m.type === "line") { call.onLine?.(m.text); return; }
    hostCalls.delete(m.id);
    call.host.busy--;
    if (m.error) call.reject(new Error(m.error));
    else call.resolve(m.result);
  };
  worker.onerror = (e) => {
    for (const [id, call] of hostCalls) {
      if (call.host !== h) continue;
      hostCalls.delete(id);
      h.busy--;
      call.reject(new Error("tool host failed: " + (e.message || e)));
    }
  };
  for (const m of setup.values()) worker.postMessage(m);
  if (dataMsg) worker.postMessage(dataMsg);
  hosts.push(h);
  return h;
}

/**
 * Stop everything that is running: every host is ended and its pending runs fail
 * with "Stopped". Hosts start again on demand (registered tools are replayed).
 */
export function stopAll() {
  for (const h of hosts) endHost(h);
  hosts.length = 0;
  for (const [id, call] of hostCalls) {
    hostCalls.delete(id);
    call.reject(new Error("Stopped"));
  }
}

function firstHost() {
  return hosts[0] || newHost();
}
function toolHost() {
  return firstHost().worker;
}
/** A message every host gets (and hosts started later, for `key`ed setup messages). */
function broadcast(msg, key = null) {
  if (key) setup.set(key, msg);
  if (!hosts.length) newHost(); // (replays setup)
  else for (const h of hosts) h.worker.postMessage(msg);
}

/** The host for a parallel run: an idle one, else a new one, else the least busy. */
function pickHost() {
  const pool = hosts.filter((h) => !h.pipe);
  const idle = pool.find((h) => h.busy === 0);
  if (idle) return idle;
  if (pool.length < MAX_HOSTS) return newHost();
  return pool.reduce((a, b) => (b.busy < a.busy ? b : a));
}

/**
 * Run the stages of a pipeline a host's program started (see runPipedChildren),
 * each on an idle pipe host, all at once. Resolves to their results in order,
 * or null when streaming is off or there are not enough hosts (the program then
 * runs the stages one after another).
 */
function runPipeline(m, lineSink = null) {
  if (!streamPipes) return Promise.resolve(null);
  const free = hosts.filter((h) => h.pipe && h.busy === 0);
  let pipeHosts = hosts.filter((h) => h.pipe).length;
  while (free.length < m.stages.length && pipeHosts < PIPE_HOSTS) { free.push(newHost(true)); pipeHosts++; }
  if (free.length < m.stages.length) return Promise.resolve(null);
  // (hosts are taken synchronously below: runOnHost marks them busy)
  const onLine = lineSink || hostCalls.get(m.parentId)?.onLine || null;
  const files = (m.inputs || []).map((id) => inputFiles.get(id)).filter(Boolean);
  const runs = m.stages.map((st, i) => runOnHost(st.name, st.args, st.stdin, st.bundle, files,
    onLine, st.env, st.opts, [], free[i]));
  // a stage that fails (its host broke) must not leave the others waiting on its pipes
  return Promise.all(runs.map((r) => r.catch((err) => {
    for (const st of m.stages) for (const sab of [st.opts.pipeIn, st.opts.pipeOut]) if (sab) breakPipe(sab);
    throw err;
  })));
}

/**
 * A driver's pipeline (`minimap2 ... | samtools view ...` from Flye's Python):
 * its stages at the same time, each on a pipe host, stdout to the next stage's
 * stdin through a pipe, so the stream between them never sits in memory whole
 * (for Flye: every read's alignment, several GB on a large read set). The stages'
 * files must all be in their bundles (no refs: pipe hosts hold no driver files).
 * Resolves to their results in order, or null when streaming is not available
 * (the driver then runs them one after another).
 */
async function runDriverPipeline(stages, inputs, onLine) {
  if (!streamPipes || stages.length < 2) return null;
  // files the first host holds (refs): handed over in shared memory, not copied
  for (const st of stages) {
    if (!st.bundle?.refs?.length) continue;
    const shared = await hostCall({ type: "export", refs: st.bundle.refs });
    st.bundle = { ...st.bundle, files: [...st.bundle.files, ...shared], refs: [] };
  }
  const ids = (inputs || []).map((file) => {
    if (!inputIds.has(file)) { inputIds.set(file, inputIds.size + 1); inputFiles.set(inputIds.size, file); }
    return inputIds.get(file);
  });
  const pipes = stages.slice(1).map(() => createPipe());
  return runPipeline({
    inputs: ids,
    parentId: null,
    stages: stages.map((st, i) => ({
      name: st.name, args: st.args, stdin: i === 0 ? st.stdin : null, bundle: st.bundle, env: st.env,
      opts: { ...st.opts, pipeIn: pipes[i - 1] || null, pipeOut: pipes[i] || null },
    })),
  }, onLine);
}

function hostCall(msg, transfer = [], onLine = null, h = firstHost()) {
  const id = ++hostSeq;
  return new Promise((resolve, reject) => {
    hostCalls.set(id, { resolve, reject, onLine, host: h });
    h.busy++;
    h.worker.postMessage({ ...msg, id }, transfer);
  });
}

/** Run on a host. transfer: buffers of stdin/bundle the caller gives up (no copy). */
function runOnHost(name, args, stdin, bundle, inputs, onStderrLine, env, opts, transfer = [], host = null) {
  const h = host || (opts?.parallel ? pickHost() : firstHost());
  const ids = [];
  for (const file of inputs || []) {
    if (!inputIds.has(file)) {
      inputIds.set(file, inputIds.size + 1);
      inputFiles.set(inputIds.size, file);
    }
    const id = inputIds.get(file);
    if (!h.inputs.has(id)) {
      h.inputs.add(id);
      h.worker.postMessage({ type: "input", id, file });
    }
    ids.push(id);
  }
  return hostCall({ type: "run", name, args: Array.from(args, String), stdin, bundle, inputs: ids,
    env, opts, live: !!onStderrLine }, transfer, onStderrLine, h);
}

function reportTiming(text) {
  if (!ON_PAGE) { self.postMessage({ type: "timing", text }); return; }
  console.debug("[timing] " + text);
  (globalThis.bioTimings ||= []).push(text);
}

// --- tool host side ---------------------------------------------------------------------

const defs = new Map(); // name -> { script, wasm, preload?, spawn? } | { runner, path }
const loaded = new Map(); // name -> Promise<{ factory, compiled }>

/**
 * Register a tool: base is the URL without extension (base.js + base.wasm).
 * opts.preload: [{ url, mount }] zip packages unpacked into its filesystem at
 *   mount (e.g. Perl's modules); opts.spawn: the program runs other programs
 *   (Perl's system(), see shell.js): give it a process host.
 */
export function register(name, base, opts = {}) {
  const href = new URL(base, globalThis.location.href).href;
  // absolute URLs: the host worker resolves them against its own location
  const preload = (opts.preload || []).map((p) => ({ ...p, url: new URL(p.url, globalThis.location.href).href }));
  defs.set(name, { script: href + ".js", wasm: href + ".wasm", preload, spawn: !!opts.spawn });
  if (ON_PAGE) broadcast({ type: "register", name, base: href, opts: { ...opts, preload } }, "tool:" + name);
}

/** Register a script command: `name args` runs `runner path args` (e.g. a Perl script). */
export function registerScript(name, runner, path) {
  defs.set(name, { runner, path });
  if (ON_PAGE) broadcast({ type: "script", name, runner, path }, "tool:" + name);
}

export function isRegistered(name) {
  return defs.has(name);
}

/** A zip package's entries, fetched and unpacked. */
async function unzipPackage(href) {
  const { unzip } = await import("../lib/unzip.js");
  return unzip(await fetch(href).then((r) => {
    if (!r.ok) throw new Error(`Package not available: ${href} (${r.status})`);
    return r.arrayBuffer();
  }));
}

// On the page: packages unpacked once for every host, into one SharedArrayBuffer
// that the hosts share (no copy per host, no unzip per host).
const pagePackages = new Map(); // url -> Promise<[{ path, data, mode, dir }]>
function pagePackage(href) {
  if (!pagePackages.has(href)) {
    const p = unzipPackage(href).then((entries) => {
      if (!globalThis.crossOriginIsolated) return entries;
      const shared = new SharedArrayBuffer(entries.reduce((n, e) => n + (e.data?.length || 0), 0));
      let o = 0;
      return entries.map((e) => {
        if (!e.data) return e;
        const data = new Uint8Array(shared, o, e.data.length);
        data.set(e.data);
        o += e.data.length;
        return { ...e, data };
      });
    });
    p.catch(() => pagePackages.delete(href));
    pagePackages.set(href, p);
  }
  return pagePackages.get(href);
}

// Where a host gets packages from (tool-host.js: the page); null: unzip here.
let packageSource = null;
export function setPackageSource(fn) {
  packageSource = fn;
}

const packages = new Map(); // url + mount -> Promise<{ files, dirs }>
function loadPackage({ url, mount }) {
  const href = new URL(url, globalThis.location.href).href;
  const key = href + " " + mount;
  if (!packages.has(key)) {
    packages.set(key, (async () => {
      const entries = await (packageSource ? packageSource(href) : unzipPackage(href));
      const root = mount.replace(/\/$/, "");
      const files = [];
      const dirs = new Set();
      for (const e of entries) {
        const path = root + "/" + e.path;
        if (e.dir) { dirs.add(path); continue; }
        files.push({ path, data: e.data, mode: e.mode });
        dirs.add(dirname(path));
      }
      // every directory with its parents, parents first: mounted with one mkdir each
      for (const d of [...dirs]) for (let p = dirname(d); p !== "/" && !dirs.has(p); p = dirname(p)) dirs.add(p);
      return { files, dirs: [...dirs].sort((a, b) => a.split("/").length - b.split("/").length) };
    })());
  }
  return packages.get(key);
}

/** Mount a package's files by reference (read-only, shared between instances):
 * one mkdir per directory and the file nodes created directly, rather than a
 * path lookup, open, write and chmod per file (Perl's library: ~2,000 files). */
function mountPackage(FS, pkg, fromPackages) {
  for (const d of pkg.dirs) {
    try { FS.mkdir(d); } catch (_) { /* exists */ }
  }
  for (const f of pkg.files) {
    let node;
    try {
      node = FS.mknod(f.path, (f.mode & 4095) | 32768, 0); // a regular file
    } catch (_) { // exists already (two packages at one mount): replace its contents
      node = FS.lookupPath(f.path, { follow: true }).node;
      FS.chmod(f.path, f.mode);
    }
    node.contents = f.data;
    node.usedBytes = f.data.length;
    fromPackages.add(f.path);
  }
}

/** A file's bytes without a copy: a view of the MEMFS node's contents. Whoever
 * receives it shares the bytes (as processes share a file on disk). */
function fileView(FS, path) {
  try {
    const node = FS.lookupPath(path, { follow: true }).node;
    if (node.contents instanceof Uint8Array) return node.contents.subarray(0, node.usedBytes);
    if (!node.contents && FS.isFile(node.mode)) return new Uint8Array(0);
  } catch (_) { /* fall back */ }
  return FS.readFile(path);
}

/** A file's bytes as an array of their own (to transfer): the MEMFS node's own
 * array when the file fills most of it, else a copy. Never an array the file
 * shares (copyOnWrite): that one belongs to the page's cache. */
function ownedBytes(FS, path) {
  try {
    const node = FS.lookupPath(path, { follow: true }).node;
    const c = node.contents;
    const n = node.usedBytes;
    if (c instanceof Uint8Array && !node.cowShared && c.buffer instanceof ArrayBuffer &&
        c.byteOffset === 0 && c.buffer.byteLength - n <= (n >> 3)) {
      node.contents = null; // (the instance is done with it)
      node.usedBytes = 0;
      return c.subarray(0, n);
    }
  } catch (_) { /* fall back */ }
  return FS.readFile(path);
}

/** A file's bytes in shared memory, so that tool instances on other hosts get
 * them without a copy: the file is moved there once (its MEMFS node then holds
 * the shared array; a later write that grows it gives it an ordinary one again). */
function sharedView(FS, path) {
  try {
    const node = FS.lookupPath(path, { follow: true }).node;
    if (FS.isFile(node.mode) && (!node.contents || node.contents instanceof Uint8Array)) {
      if (!node.usedBytes) return new Uint8Array(0);
      if (!(node.contents.buffer instanceof SharedArrayBuffer)) {
        const copy = new Uint8Array(new SharedArrayBuffer(node.usedBytes));
        copy.set(node.contents.subarray(0, node.usedBytes));
        node.contents = copy;
      }
      return node.contents.subarray(0, node.usedBytes);
    }
  } catch (_) { /* fall back */ }
  return FS.readFile(path);
}

// Where a host gets compiled tools from (tool-host.js: the page, which compiles
// each once for all hosts); null: compile here.
let moduleSource = null;
export function setModuleSource(fn) {
  moduleSource = fn;
}

export function load(name) {
  if (ON_PAGE) return hostCall({ type: "load", name });
  if (!loaded.has(name)) {
    const def = defs.get(name);
    if (!def) return Promise.reject(new Error("Unknown tool: " + name));
    if (def.runner) return load(def.runner);
    loaded.set(name, (async () => {
      const [mod, compiled] = await Promise.all([
        import(def.script),
        moduleSource ? moduleSource(def.wasm) : WebAssembly.compileStreaming(fetch(def.wasm)),
      ]);
      return { factory: mod.default, compiled };
    })());
  }
  return loaded.get(name);
}

// Driver files the page holds, by path: { stamp, data }. Filled from tool
// bundles (see FileSync / collectFiles) and by shareFile(); cleared per run.
const fileCache = new Map();
let outputSeq = 0;

// Tool outputs at least this large stay on the page when the driver asks to keep
// outputs (SPAdes' corrected reads: read by later tools, never by Python).
export const LARGE_OUTPUT = 32 << 20;

/** Make a file available to tool runs by reference (path + stamp). */
export function shareFile(path, stamp, data) {
  if (ON_PAGE) {
    toolHost().postMessage({ type: "share", path, stamp, data }, data.buffer instanceof ArrayBuffer ? [data.buffer] : []);
    return;
  }
  fileCache.set(path, { stamp, data });
}

/**
 * Files this host holds for a driver ([path, key] refs, see FileSync), as views
 * of shared memory, so that tool instances on other hosts can use them without a
 * copy. A file is moved to shared memory once (the cache then holds the shared
 * array). Entries: [path, data, key].
 */
export function exportShared(refs) {
  return refs.map(([path, key]) => {
    const cached = fileCache.get(path);
    if (!cached || cached.stamp !== key) throw new Error(`File not available on the page: ${path} (${key})`);
    if (!(cached.data.buffer instanceof SharedArrayBuffer)) {
      const shared = new Uint8Array(new SharedArrayBuffer(cached.data.length));
      shared.set(cached.data);
      cached.data = shared;
    }
    return [path, cached.data, key];
  });
}

export function clearFileCache() {
  if (ON_PAGE) {
    dataMsg = null;
    for (const h of hosts) h.inputs.clear(); // hosts drop their inputs too (see tool-host.js)
    broadcast({ type: "clear" });
    return;
  }
  fileCache.clear();
  dataFiles = new Map(); // lets the browser drop reference data read for this run
}

// Reference data files by path relative to DATA_ROOT (Files from the browser's
// storage: disk-backed until read). Set per run with setDataFiles().
let dataFiles = new Map();
export function setDataFiles(files) {
  if (ON_PAGE) {
    dataMsg = { type: "data", files: files || new Map() };
    broadcast(dataMsg);
    return;
  }
  dataFiles = files || new Map();
}

/**
 * Data files a tool invocation names: an argument under DATA_ROOT is a file
 * (diamond --db /db/pscc.dmnd) or a prefix of files (cmscan /db/rRNA ->
 * rRNA.i1m, rRNA.i1i, ...).
 */
function dataFilesFor(args) {
  const out = new Map();
  for (const a of args) {
    if (!a.startsWith(DATA_ROOT + "/")) continue;
    const rel = a.slice(DATA_ROOT.length + 1);
    if (dataFiles.has(rel)) out.set(rel, dataFiles.get(rel));
    // a prefix of files (/db/rRNA -> rRNA.i1m ...) or a directory (amrfinderplus-db/latest)
    else for (const [p, f] of dataFiles) if (p.startsWith(rel + ".") || p.startsWith(rel.replace(/\/$/, "") + "/")) out.set(p, f);
  }
  return out;
}

const inputCache = new WeakMap(); // File -> Promise<Uint8Array>
function inputBytes(file) {
  if (!inputCache.has(file)) inputCache.set(file, file.arrayBuffer().then((b) => new Uint8Array(b)));
  return inputCache.get(file);
}

// Inputs and reference data files at least this large are read from their File
// as the tool reads them, not copied into memory first: a 2 GB read set or a
// 1.5 GB database otherwise takes that much memory for the whole run, which on
// an ordinary 16 GB computer is the difference between running and swapping. A tool's file
// reads are made on its host's thread (a worker), where FileReaderSync reads a
// slice of a File (disk-backed: the user's file, or the browser's storage)
// synchronously. Reads go through a small cache of aligned blocks, so sequential
// reads cost one slice per block and scattered ones (an index, a database page)
// re-read nothing they just read.
export const LAZY_INPUT = 64 << 20;
const LAZY_BLOCK = 1 << 20;
const LAZY_BLOCKS = 16; // per file: 16 MB at most
const canReadLazily = typeof FileReaderSync === "function";

/** Place `file` at `path` as a read-only file whose bytes are read on demand. */
function lazyFile(FS, path, file) {
  const node = FS.mknod(path, 0o100444, 0); // a regular MEMFS file, read-only
  node.contents = null;
  node.usedBytes = file.size; // (MEMFS reports the size and seeks from this)
  const reader = new FileReaderSync();
  const slice = (start, end) => new Uint8Array(reader.readAsArrayBuffer(file.slice(start, end)));
  const blocks = new Map(); // block start -> bytes, least recently used first
  const block = (start) => {
    let data = blocks.get(start);
    if (data) blocks.delete(start);
    else {
      data = slice(start, Math.min(file.size, start + LAZY_BLOCK));
      if (blocks.size >= LAZY_BLOCKS) blocks.delete(blocks.keys().next().value);
    }
    blocks.set(start, data);
    return data;
  };
  const memfs = node.stream_ops;
  node.stream_ops = {
    ...memfs,
    read(_stream, buffer, offset, length, position) {
      position = Number(position);
      const end = Math.min(file.size, position + Number(length));
      if (end <= position) return 0;
      const dst = new Uint8Array(buffer.buffer, buffer.byteOffset + Number(offset), end - position);
      if (end - position >= 4 * LAZY_BLOCK) { dst.set(slice(position, end)); return end - position; }
      for (let pos = position; pos < end;) {
        const start = pos - (pos % LAZY_BLOCK);
        const data = block(start);
        const n = Math.min(end, start + data.length) - pos;
        dst.set(data.subarray(pos - start, pos - start + n), pos - position);
        pos += n;
      }
      return end - position;
    },
    write() { throw new FS.ErrnoError(2); }, // (read-only)
    mmap(stream, ...rest) { // rare: give the file its bytes, then map them as MEMFS does
      if (!node.contents) { node.contents = slice(0, file.size); blocks.clear(); }
      return memfs.mmap(stream, ...rest);
    },
  };
}

/** A MEMFS file whose bytes are shared (canOwn): its first write gives it a copy of its own. */
function copyOnWrite(FS, path) {
  const node = FS.lookupPath(path, { follow: true }).node;
  node.cowShared = true;
  const ops = node.stream_ops;
  node.stream_ops = {
    ...ops,
    write(stream, ...rest) {
      if (node.cowShared) {
        if (node.contents) node.contents = node.contents.slice(0, node.usedBytes);
        node.cowShared = false;
      }
      return ops.write(stream, ...rest);
    },
  };
}

/** Place an input or data file: on demand when large (lazyFile), else in memory, shared. */
async function placeFile(FS, path, file) {
  if (canReadLazily && file.size >= LAZY_INPUT && !inputCache.has(file)) lazyFile(FS, path, file);
  else FS.writeFile(path, await inputBytes(file), { canOwn: true });
}

/**
 * The order a tool wrote its stdout and stderr in, as runs [fd, bytes, fd, bytes,
 * ...]: enough to rebuild "2>&1" output from the two streams (biobridge does,
 * when a driver asks for it) without keeping a third copy of the output, which
 * for a tool printing hundreds of MB was hundreds of MB more.
 */
class WriteOrder {
  constructor() {
    this.runs = [];
  }
  add(fd, c) {
    if (c === null) return;
    this.addBytes(fd, 1);
  }
  addBytes(fd, n) {
    const r = this.runs;
    if (r.length && r[r.length - 2] === fd) r[r.length - 1] += n;
    else r.push(fd, n);
  }
  /** A sink for fastStdio. */
  sink(fd) {
    return { pushBytes: (chunk) => this.addBytes(fd, chunk.length) };
  }
}

// Growable byte buffer fed one byte at a time by Emscripten's stdout/stderr hooks.
class ByteSink {
  constructor(onLine) {
    this.buf = new Uint8Array(1 << 16);
    this.len = 0;
    this.onLine = onLine;
    this.lineStart = 0;
  }
  push(c) {
    if (c === null) return;
    if (c < 0) c += 256;
    if (this.len === this.buf.length) {
      const next = new Uint8Array(this.buf.length * 2);
      next.set(this.buf);
      this.buf = next;
    }
    this.buf[this.len++] = c;
    if (this.onLine && (c === 10 || c === 13)) {
      const line = new TextDecoder().decode(this.buf.subarray(this.lineStart, this.len - 1));
      this.lineStart = this.len;
      if (line) this.onLine(line);
    }
  }
  // A block at once (the fast path: see fastStdio).
  pushBytes(chunk) {
    const n = chunk.length;
    if (this.len + n > this.buf.length) {
      let size = this.buf.length * 2;
      while (size < this.len + n) size *= 2;
      const next = new Uint8Array(size);
      next.set(this.buf.subarray(0, this.len));
      this.buf = next;
    }
    this.buf.set(chunk, this.len);
    const start = this.len;
    this.len += n;
    if (!this.onLine) return;
    for (let i = start; i < this.len; i++) {
      const c = this.buf[i];
      if (c !== 10 && c !== 13) continue;
      const line = new TextDecoder().decode(this.buf.subarray(this.lineStart, i));
      this.lineStart = i + 1;
      if (line) this.onLine(line);
    }
  }
  bytes() {
    // (the buffer itself when the output fills most of it: a region's SAM text
    // for Flye can be hundreds of MB, and seven of them at once)
    if (this.len >= this.buf.length - (this.buf.length >> 2)) return this.buf.subarray(0, this.len);
    return this.buf.slice(0, this.len);
  }
}

/** The same for stdin: whole blocks instead of one byte per call. */
function fastStdin(FS, state) {
  const stream = FS.getStream(0);
  if (!stream || !stream.stream_ops) return;
  stream.stream_ops = {
    ...stream.stream_ops,
    read(_stream, buffer, offset, length) {
      const { stdin, si, rest, advance } = state();
      const n = Math.min(length, rest);
      if (n <= 0) return 0;
      new Uint8Array(buffer.buffer, buffer.byteOffset + offset, n).set(stdin.subarray(si, si + n));
      advance(n);
      return n;
    },
  };
}

/**
 * Emscripten hands a tool's stdout and stderr to the page one byte per call (the
 * Module.stdout/stderr hooks). Tools that print millions of lines (samtools depth:
 * 100 MB) spent most of their time there. This replaces the write of fds 1 and 2
 * with one that takes the whole block written.
 */
function fastStdio(FS, fd, sinks) {
  const stream = FS.getStream(fd);
  if (!stream || !stream.stream_ops) return;
  stream.stream_ops = {
    ...stream.stream_ops,
    write(_stream, buffer, offset, length) {
      // buffer is a view of the tool's (shared) memory: copy the block out
      const chunk = new Uint8Array(buffer.buffer, buffer.byteOffset + offset, length).slice();
      for (const s of sinks) s.pushBytes(chunk);
      return length;
    },
  };
}

/** A pipeline stage's stdout: blocks go into the pipe (straight from the tool's memory). */
function pipeStdout(FS, writer) {
  const stream = FS.getStream(1);
  if (!stream || !stream.stream_ops) return;
  stream.stream_ops = {
    ...stream.stream_ops,
    write(_stream, buffer, offset, length) {
      writer.write(new Uint8Array(buffer.buffer, buffer.byteOffset + offset, length));
      return length; // (discarded once the reader has gone, see pipe.js)
    },
  };
}

/** A pipeline stage's stdin: reads wait for the stage before (0 at its end). */
function pipeStdin(FS, reader) {
  const stream = FS.getStream(0);
  if (!stream || !stream.stream_ops) return;
  stream.stream_ops = {
    ...stream.stream_ops,
    read(_stream, buffer, offset, length) {
      return reader.read(new Uint8Array(buffer.buffer, buffer.byteOffset + offset, length));
    },
  };
}

/**
 * Run a tool to completion.
 * @param {string} name registered tool
 * @param {string[]} args argv without the program name
 * @param {Uint8Array|null} stdin
 * @param {{files: [string, Uint8Array, string][], refs?: [string, string][], dirs: string[]}} bundle
 *   from collectFiles(); refs name files the page already holds
 * @param {File[]} inputs placed at /input/<name>
 * @param {(line: string) => void} [onStderrLine] live stderr (progress)
 * @param {Record<string, string>} [env] environment variables for the tool
 * @param {{cwd?: string, liveStdout?: boolean, keepOutputs?: boolean}} [opts]
 *   cwd: working directory; liveStdout: also pass stdout lines to onStderrLine
 *   (for tools that log to stdout); keepOutputs: the page keeps a copy of every
 *   output (see FileSync) and returns large ones by reference only; parallel:
 *   the run may go to another tool host, so that it runs at the same time as
 *   other runs (for self-contained runs only: files in the bundle or inputs, no
 *   refs; see pickHost); pipeIn/pipeOut: SharedArrayBuffer pipes (pipe.js) for
 *   stdin/stdout, for the stages of a pipeline (see runPipedChildren)
 * @returns {Promise<{code: number, stdout: Uint8Array, stderr: Uint8Array, changed: [string, Uint8Array|null, string?][]}>}
 */
export async function run(name, args, stdin, bundle, inputs, onStderrLine, env, opts = {}) {
  if (ON_PAGE) return runOnHost(name, args, stdin, bundle, inputs, onStderrLine, env, opts);
  if (!opts.pipeIn && !opts.pipeOut) return runHere(name, args, stdin, bundle, inputs, onStderrLine, env, opts);
  try {
    return await runHere(name, args, stdin, bundle, inputs, onStderrLine, env, opts);
  } finally { // (also when the tool could not start: the stages next to it must not wait)
    if (opts.pipeIn) new PipeReader(opts.pipeIn).close();
    if (opts.pipeOut) new PipeWriter(opts.pipeOut).close();
  }
}

async function runHere(name, args, stdin, bundle, inputs, onStderrLine, env, opts) {
  live++;
  try {
    return await runInstance(name, args, stdin, bundle, inputs, onStderrLine, env, opts);
  } finally {
    live--;
    // (after the result has gone; again as the tool's threads end, a moment later)
    if (!live) for (const ms of [0, 500, 2000, 5000]) setTimeout(release, ms);
  }
}

// Chrome gives a finished tool's memory (its WebAssembly memory: GBs for
// minimap2 on a large read set) back to the system only at this worker's next
// full garbage collection, which an idle worker makes 15 to 30 s later, and
// ending the worker frees it no sooner (measured). Native tools give theirs back
// as they exit; here Flye's next stage started on top of the last one's memory
// (minimap2 and samtools sort, 3.6 GB, under the consensus jobs). A large
// ArrayBuffer makes V8 collect at once: its size counts against the limit on
// memory outside the JavaScript heap, though it is never touched and so takes no
// memory itself. Measured: 2.2 GB back within a second instead of 13 s. Only
// when no tool runs here (see collectNow); Safari has its own way (collectSoon).
// Repeated: memory the tool's threads still share is freed by a later one.
let ballast = null;
function release() {
  if (live || SAFARI_HOST) return;
  try { ballast = new ArrayBuffer(64 << 20); } catch { /* no address space: nothing to free then either */ }
  ballast = null;
}
async function runInstance(name, args, stdin, bundle, inputs, onStderrLine, env, opts) {
  const def = defs.get(name);
  if (def?.runner) { // a script: run its interpreter with the script path first
    return run(def.runner, [def.path, ...args], stdin, bundle, inputs, onStderrLine, env, opts);
  }
  const t0 = performance.now();
  const { factory, compiled } = await load(name);
  const tLoaded = performance.now();
  const preloaded = await Promise.all((def?.preload || []).map(loadPackage));
  const tPkg = performance.now();
  let out, err, order, resolveExit, exited;
  let si = 0;
  let toolMemory = null; // its WebAssembly memory (for the timing line)

  // Programs that start other programs (Perl): commands go to the shell, whose
  // programs run here as further tool instances sharing this one's files.
  const runtime = { inputs, onLine: onStderrLine, env: env || {}, callId: opts.callId, inputIds: opts.inputIds };
  // A pipeline stage (see runPipedChildren): stdin and/or stdout are pipes.
  const pipeIn = opts.pipeIn ? new PipeReader(opts.pipeIn) : null;
  const pipeOut = opts.pipeOut ? new PipeWriter(opts.pipeOut) : null;
  const spawnOpts = def?.spawn
    ? { bioSpawn: (cmd, inPath, outPath, cwd, FS) => spawnHost(cmd, inPath, outPath, cwd, FS, runtime) }
    : {};

  // Each instance reserves its memory's maximum (16 GB for Memory64 tools) of
  // address space. With many tools at once (several Snippy runs, each with 8
  // freebayes jobs) the browser can run out of it: wait for others to finish.
  let mod;
  for (let attempt = 0; ; attempt++) {
    out = new ByteSink(opts.liveStdout ? onStderrLine : null);
    err = new ByteSink(onStderrLine);
    order = new WriteOrder(); // which stream wrote how much, in order (for 2>&1)
    exited = new Promise((r) => { resolveExit = r; });
    try {
      mod = await instantiate();
      break;
    } catch (e) {
      // (a memory the module makes: "could not allocate memory"; one it exports,
      // made by WebAssembly.instantiate: "Cannot allocate Wasm memory for new instance")
      // (Safari: "RangeError: Out of memory"; Firefox: "out of memory" too)
      if (!/could not allocate memory|cannot allocate wasm memory|out of memory/i.test(String(e)) || attempt >= 1200) throw e;
      waiting++;
      try {
        if (SAFARI_HOST && attempt % 4 === 0) { collectNow(); self.postMessage({ type: "low-memory" }); } // (every host collects)
        await new Promise((r) => setTimeout(r, 100 + Math.random() * 200));
      } finally { waiting--; }
    }
  }
  function instantiate() {
    ceilingsGb = ceilingsFor(name, args); // (Safari; the memory is made inside factory())
    // Emscripten does not see a failure of instantiateWasm's promise: without
    // `failed` such a run would wait forever (seen with many Perl instances at once)
    let fail;
    const failed = new Promise((_, reject) => { fail = reject; });
    return Promise.race([failed, factory({
      ...spawnOpts,
      instantiateWasm(imports, done) {
        for (const ns of Object.values(imports)) for (const v of Object.values(ns || {})) if (v instanceof WebAssembly.Memory) toolMemory = v;
        WebAssembly.instantiate(compiled, imports).then((inst) => done(inst, compiled), fail);
        return {};
      },
      preRun: [(m) => { if (env) Object.assign(m.ENV, env); }],
      stdin: pipeIn
        ? () => { const b = new Uint8Array(1); return pipeIn.read(b) ? b[0] : null; }
        : () => (stdin && si < stdin.length ? stdin[si++] : null),
      stdout: pipeOut
        ? (c) => { if (c !== null) pipeOut.write(Uint8Array.of(c & 255)); }
        : (c) => { out.push(c); order.add(1, c); },
      stderr: (c) => { err.push(c); order.add(2, c); },
      onExit: (code) => resolveExit(code),
      // An uncaught exception in the tool's main thread (a pthread under
      // PROXY_TO_PTHREAD) is only reported here; without this the run would hang.
      printErr: (text) => {
        for (const ch of new TextEncoder().encode(text + "\n")) err.push(ch);
        if (/^(Pthread .*|worker) sent an error!/.test(text)) resolveExit(134);
      },
      onAbort: (what) => {
        for (const ch of new TextEncoder().encode("\naborted: " + what + "\n")) err.push(ch);
        resolveExit(134);
      },
    })]);
  }
  const tInst = performance.now();
  const FS = mod.FS;
  if (pipeOut) pipeStdout(FS, pipeOut);
  else fastStdio(FS, 1, [out, order.sink(1)]);
  fastStdio(FS, 2, [err, order.sink(2)]);
  if (pipeIn) pipeStdin(FS, pipeIn);
  else fastStdin(FS, () => {
    const rest = stdin ? stdin.length - si : 0;
    return { stdin, si, rest, advance: (n) => { si += n; } };
  });
  // Packages (read-only, shared by reference between instances).
  const fromPackages = new Set();
  for (const pkg of preloaded) mountPackage(FS, pkg, fromPackages);
  const tMounted = performance.now();

  if (inputs && inputs.length) {
    // Large inputs are read from the File as the tool reads them (lazyFile). Small
    // ones are read into memory once and handed to every tool instance by
    // reference (canOwn: MEMFS keeps the array, no copy).
    mkdirTree(FS, INPUT_ROOT);
    for (const file of inputs) {
      await placeFile(FS, INPUT_ROOT + "/" + file.name, file);
    }
  }
  // Reference data the arguments name, read once per page session and shared.
  for (const [rel, file] of dataFilesFor(args)) {
    const path = DATA_ROOT + "/" + rel;
    mkdirTree(FS, dirname(path));
    await placeFile(FS, path, file);
  }

  const tInputs = performance.now();
  let placedBytes = 0;
  const before = new Map();
  const place = (path, data) => {
    placedBytes += data.length;
    mkdirTree(FS, dirname(path));
    // A child program shares its caller's files (views from childBundle). Files
    // from the page or a driver are shared too, copy-on-write: the cached array
    // must stay unmodified, and most tools only read them (Flye's seven parallel
    // "samtools view" jobs each copied the whole BAM: 7 x 1.5 GB on a large set).
    if (data.length) {
      FS.writeFile(path, data, { canOwn: true });
      if (!opts.child) copyOnWrite(FS, path);
    } else FS.writeFile(path, data);
    before.set(path, stamp(FS, path));
  };
  for (const d of bundle?.dirs || []) mkdirTree(FS, d);
  for (const [path, data, st] of bundle?.files || []) {
    if (st) fileCache.set(path, { stamp: st, data });
    place(path, data);
  }
  for (const [path, st] of bundle?.refs || []) {
    const cached = fileCache.get(path);
    if (!cached || cached.stamp !== st) {
      throw new Error(`File not available on the page: ${path} (${st})`);
    }
    place(path, cached.data);
  }

  if (opts.cwd) {
    mkdirTree(FS, opts.cwd);
    FS.chdir(opts.cwd);
  }

  const tReady = performance.now();
  let code;
  try {
    // JSPI builds (Perl) return a promise from main; a rejection is an exit or a crash
    const ran = mod.callMain(args);
    if (ran && typeof ran.then === "function") {
      ran.catch((e) => {
        if (!(e && e.name === "ExitStatus")) {
          for (const ch of new TextEncoder().encode(`\naborted: ${e}\n`)) err.push(ch);
        }
        resolveExit(e && e.name === "ExitStatus" ? e.status : 134);
      });
    }
    code = await exited;
  } catch (e) {
    if (e && e.name === "ExitStatus") code = e.status;
    else throw e;
  }
  pipeOut?.close(); // end of file for the next stage, now rather than after the outputs
  pipeIn?.close();

  const tDone = performance.now();
  const changed = [];
  const seen = new Set(); // bundle dirs can nest
  for (const d of bundle?.dirs || []) {
    if (!isDir(FS, d)) continue;
    for (const f of walk(FS, d, [])) {
      // a driver's /tmp is its own; a child program shares its caller's (opts.child)
      const skipped = opts.child ? !f.startsWith("/tmp") && isSkippable(f) : isSkippable(f);
      if (skipped || seen.has(f) || fromPackages.has(f)) continue;
      seen.add(f);
      const was = before.get(f);
      if (was !== undefined && stamp(FS, f) === was) continue;
      // This instance is discarded: its files are handed on without a copy (a
      // child's to its caller's filesystem; others transferred to the driver),
      // unless the array is much larger than the file (MEMFS grows it ahead).
      const data = opts.child ? fileView(FS, f) : ownedBytes(FS, f);
      if (!opts.keepOutputs) {
        changed.push([f, data]);
        continue;
      }
      const key = "page:" + (++outputSeq);
      fileCache.set(f, { stamp: key, data });
      changed.push([f, data.length >= LARGE_OUTPUT ? null : data.slice(), key]);
    }
  }
  const t = (a, b) => ((b - a) / 1000).toFixed(2);
  // Per-tool timing for performance work: setup (instantiate + files in), run, files out.
  const timing = `${name} ${args.slice(0, 3).join(" ")} | setup ${t(t0, tReady)} s, ` +
    `run ${t(tReady, tDone)} s, outputs ${t(tDone, performance.now())} s` +
    ` [load ${t(t0, tLoaded)} pkg ${t(tLoaded, tPkg)} inst ${t(tPkg, tInst)} mount ${t(tInst, tMounted)}` +
    ` inputs ${t(tMounted, tInputs)} files ${t(tInputs, tReady)} (${(placedBytes / 1e6).toFixed(1)} MB)` +
    `${opts.bundleTime ? " bundle " + opts.bundleTime : ""}]` +
    ` mem ${((toolMemory?.buffer?.byteLength || 0) / 2 ** 20).toFixed(0)} MB`;
  reportTiming(timing);
  return { code, stdout: out.bytes(), stderr: err.bytes(), order: order.runs, changed,
    memBytes: toolMemory?.buffer?.byteLength || 0 };
}

// --- process host for programs that run other programs ---------------------------------

/** Files a child command needs from its parent's filesystem: everything under the
 * working directory, and each absolute path argument (with its directory's other
 * files) - except shared inputs/data, which every instance gets anyway. */
function childBundle(FS, argv, cwd, shared = false) {
  const skip = (p) => p === INPUT_ROOT || p.startsWith(INPUT_ROOT + "/") || p === DATA_ROOT ||
    p.startsWith(DATA_ROOT + "/") || p.startsWith("/dev") || p.startsWith("/proc");
  const paths = new Set();
  const dirs = new Set();
  if (cwd && cwd !== "/" && isDir(FS, cwd)) {
    dirs.add(cwd);
    for (const f of walk(FS, cwd, [], dirs)) paths.add(f);
  }
  for (const raw of argv) {
    // option=value forms (--db=/x) as well as plain paths
    const a = raw.includes("=") && raw.startsWith("-") ? raw.slice(raw.indexOf("=") + 1) : raw;
    if (!a.startsWith("/") || skip(a)) continue;
    if (isDir(FS, a)) {
      dirs.add(a);
      for (const f of walk(FS, a, [], dirs)) paths.add(f);
    } else if (exists(FS, a)) {
      const d = dirname(a);
      dirs.add(d);
      for (const e of FS.readdir(d)) {
        const p = (d === "/" ? "" : d) + "/" + e;
        if (e !== "." && e !== ".." && !isDir(FS, p)) paths.add(p);
      }
    } else if (isDir(FS, dirname(a))) {
      // a name that is only a prefix (a BLAST database "db" is db.nin, db.nsq, ...;
      // an index "ref" is ref.bwt, ...): its files go along
      const d = dirname(a);
      dirs.add(d);
      const stem = a.slice(d === "/" ? 1 : d.length + 1) + ".";
      for (const e of FS.readdir(d)) {
        const p = (d === "/" ? "" : d) + "/" + e;
        if (e.startsWith(stem) && !isDir(FS, p)) paths.add(p);
      }
    }
  }
  const files = [];
  // shared, not copied: a snippy run's folder holds ~250 MB (its reads, the BAM,
  // the BWA index) and each of its ~45 programs gets all of it
  // (for a stage on another host, in shared memory: see sharedView)
  for (const p of paths) if (!skip(p)) files.push([p, shared ? sharedView(FS, p) : fileView(FS, p)]);
  return { files, dirs: [...dirs].filter((d) => !skip(d)) };
}

function applyChild(parentFS, changed) {
  for (const [p, d] of changed) {
    mkdirTree(parentFS, dirname(p));
    if (d.length) parentFS.writeFile(p, d, { canOwn: true }); // the child's copy is discarded
    else parentFS.writeFile(p, d);
  }
}

async function runChild(parentFS, name, argv, stdin, cwd, runtime, env) {
  const tb = performance.now();
  const bundle = childBundle(parentFS, argv, cwd);
  const bundleTime = ((performance.now() - tb) / 1000).toFixed(2);
  const res = await run(name, argv, stdin, bundle, runtime.inputs, runtime.onLine,
    { ...runtime.env, ...env }, { cwd, child: true, bundleTime, callId: runtime.callId, inputIds: runtime.inputIds });
  applyChild(parentFS, res.changed);
  // stderr was shown live already; the shell only needs it for redirections
  return { code: res.code, stdout: res.stdout, stderr: res.stderr, streamed: true };
}

// Set by tool-host.js: runs a pipeline's stages on further hosts (via the page),
// resolving to their results, or null (then they run one after another here).
let pipelineRunner = null;
export function setPipelineRunner(fn) {
  pipelineRunner = fn;
}

/**
 * The stages of a pipeline (shell.js) at the same time, as a shell runs them:
 * each on a tool host of its own, stdout to the next one's stdin through a pipe
 * (pipe.js), so that `bwa mem | samclip | samtools sort | ...` streams instead of
 * each stage waiting for all of the one before. Their files come from this
 * program's filesystem in shared memory (no copy per stage). Results in stage
 * order; null when streaming is not available.
 * @param {{name: string, argv: string[], stdin: Uint8Array|null, cwd: string, env: object}[]} stages
 */
async function runPipedChildren(parentFS, stages, runtime) {
  if (!pipelineRunner || !globalThis.crossOriginIsolated || stages.length < 2) return null;
  const pipes = stages.slice(1).map(() => createPipe());
  const tb = performance.now();
  const msgs = stages.map((st, i) => ({
    name: st.name, args: st.argv, stdin: i === 0 ? st.stdin : null,
    bundle: childBundle(parentFS, st.argv, st.cwd, true),
    env: { ...runtime.env, ...st.env },
    opts: { cwd: st.cwd, child: true, pipeIn: pipes[i - 1] || null, pipeOut: pipes[i] || null },
  }));
  const bundleTime = ((performance.now() - tb) / 1000).toFixed(2);
  for (const m of msgs) m.opts.bundleTime = bundleTime;
  const results = await pipelineRunner(msgs, runtime);
  if (!results) return null;
  for (const res of results) applyChild(parentFS, res.changed);
  return results.map((res) => ({ code: res.code, stdout: res.stdout, stderr: res.stderr, streamed: true }));
}

async function spawnHost(cmd, inPath, outPath, cwd, FS, runtime) {
  const { runShell } = await import("./shell.js");
  const stdin = inPath ? FS.readFile(inPath) : null;
  const r = await runShell(cmd, {
    FS, cwd, env: runtime.env, stdin,
    has: (n) => defs.has(n),
    run: (n, argv, input, wd, env) => runChild(FS, n, argv, input, wd, runtime, env),
    runPipe: (stages) => runPipedChildren(FS, stages, runtime),
  });
  if (outPath) FS.writeFile(outPath, r.stdout);
  else if (r.stdout.length) FS.write(FS.getStream(1), r.stdout, 0, r.stdout.length);
  if (r.stderr.length) FS.write(FS.getStream(2), r.stderr, 0, r.stderr.length);
  return (r.code & 0xff) << 8;
}

/**
 * Serve tool requests from a driver worker. The worker posts
 * { type: "tool", id, name, args, stdin, bundle, env } and receives
 * { type: "tool-result", id, result } (or { ..., error }).
 */
export function serveTools(worker, { inputs, onLine }) {
  worker.addEventListener("message", async (e) => {
    const m = e.data;
    if (m?.type === "forget") { forgetFiles(m.files); return; } // (see staleFiles)
    if (m?.type === "tool-pipe") { // a pipeline (runDriverPipeline); result null: not streamed
      try {
        const results = ON_PAGE ? await runDriverPipeline(m.stages, inputs, onLine) : null;
        const transfer = (results || []).flatMap((r) => [r.stdout.buffer, r.stderr.buffer,
          ...r.changed.filter(([, d]) => d && d.buffer instanceof ArrayBuffer).map(([, d]) => d.buffer)]);
        worker.postMessage({ type: "tool-result", id: m.id, result: results }, transfer);
      } catch (err) {
        worker.postMessage({ type: "tool-result", id: m.id, error: String(err && err.stack || err) });
      }
      return;
    }
    if (!m || m.type !== "tool") return;
    try {
      // the request's buffers are the page's now: hand them on without a copy
      const owned = new Set([...(m.bundle?.files || []).map(([, d]) => d?.buffer), m.stdin?.buffer]
        .filter((b) => b instanceof ArrayBuffer)); // (shared memory cannot be transferred)
      const result = ON_PAGE
        ? await runOnHost(m.name, m.args, m.stdin, m.bundle, inputs, onLine, m.env, m.opts, [...owned])
        : await run(m.name, m.args, m.stdin, m.bundle, inputs, onLine, m.env, m.opts);
      const transfer = [result.stdout.buffer, result.stderr.buffer,
        ...result.changed.filter(([, d]) => d).map(([, d]) => d.buffer)];
      worker.postMessage({ type: "tool-result", id: m.id, result }, transfer);
    } catch (err) {
      // a streamed run (PageClient.runStreamed): its reader waits on the pipe, blocked
      if (m.opts?.pipeOut) breakPipe(m.opts.pipeOut);
      worker.postMessage({ type: "tool-result", id: m.id, error: String(err && err.stack ? (String(err.stack).includes(String(err.message)) ? err.stack : `${err}\n${err.stack}`) : err) });
    }
  });
}
