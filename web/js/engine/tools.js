// Run command-line tools compiled to WebAssembly (Emscripten, MODULARIZE + ES6)
// as if they were processes.
//
// Split in two halves so that tools run on the page's main thread (where
// Emscripten can start its pthread Web Workers in every browser) while the
// driver (e.g. Flye's Python in Pyodide) runs in a worker:
//
//   driver worker:  collectFiles(hostFS, args) -> request ->  main thread: run()
//                   applyChanges(hostFS, changed) <- reply <-
//
// Every run gets a fresh module instance (Emscripten programs are not re-entrant
// after exit); compiled WebAssembly is cached, so instantiation is cheap.
// Input reads are read into memory once per run and shared by reference with
// every tool instance at /input (never copied per tool call).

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
function walk(FS, dir, out) {
  for (const entry of FS.readdir(dir)) {
    if (entry === "." || entry === "..") continue;
    const p = (dir === "/" ? "" : dir) + "/" + entry;
    if (isDir(FS, p)) walk(FS, p, out);
    else out.push(p);
  }
  return out;
}
function stamp(FS, path) {
  const st = FS.stat(path);
  return st.mtime.getTime() + ":" + st.size;
}
function isSkippable(path) {
  return path === INPUT_ROOT || path.startsWith(INPUT_ROOT + "/") ||
    path.startsWith("/dev") || path.startsWith("/proc") || path.startsWith("/tmp");
}

// --- driver side -----------------------------------------------------------------------

/**
 * Gather the files a tool invocation needs from the driver's filesystem: every
 * absolute path in args that is a file (with the other files in its directory)
 * or a directory (recursively), plus the directories of output paths that do
 * not exist yet.
 * @returns {{files: [string, Uint8Array][], dirs: string[]}}
 */
export function collectFiles(hostFS, args) {
  const files = new Map();
  const dirs = new Set();
  for (const a of args) {
    if (!a.startsWith("/") || isSkippable(a)) continue;
    if (isDir(hostFS, a)) {
      dirs.add(a);
      for (const f of walk(hostFS, a, [])) files.set(f, hostFS.readFile(f));
    } else if (exists(hostFS, a)) {
      // Include sibling files too: tools often read companions of a named file
      // (Flye's config includes asm_defaults.cfg; BAM index next to the BAM).
      const dir = dirname(a);
      dirs.add(dir);
      for (const entry of hostFS.readdir(dir)) {
        const p = (dir === "/" ? "" : dir) + "/" + entry;
        if (entry !== "." && entry !== ".." && !isDir(hostFS, p) && !files.has(p)) {
          files.set(p, hostFS.readFile(p));
        }
      }
    } else if (isDir(hostFS, dirname(a))) {
      dirs.add(dirname(a)); // output path or prefix
    }
  }
  return { files: [...files], dirs: [...dirs] };
}

/** Write a tool's new or modified files back into the driver's filesystem. */
export function applyChanges(hostFS, changed) {
  for (const [path, data] of changed) {
    mkdirTree(hostFS, dirname(path));
    hostFS.writeFile(path, data);
  }
}

// --- main-thread side ---------------------------------------------------------------------

const defs = new Map(); // name -> { script, wasm }
const loaded = new Map(); // name -> Promise<{ factory, compiled }>

/** Register a tool: base is the URL without extension (base.js + base.wasm). */
export function register(name, base) {
  const href = new URL(base, globalThis.location.href).href;
  defs.set(name, { script: href + ".js", wasm: href + ".wasm" });
}

export function load(name) {
  if (!loaded.has(name)) {
    const def = defs.get(name);
    if (!def) return Promise.reject(new Error("Unknown tool: " + name));
    loaded.set(name, (async () => {
      const [mod, compiled] = await Promise.all([
        import(def.script),
        WebAssembly.compileStreaming(fetch(def.wasm)),
      ]);
      return { factory: mod.default, compiled };
    })());
  }
  return loaded.get(name);
}

const inputCache = new WeakMap(); // File -> Promise<Uint8Array>
function inputBytes(file) {
  if (!inputCache.has(file)) inputCache.set(file, file.arrayBuffer().then((b) => new Uint8Array(b)));
  return inputCache.get(file);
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
  bytes() {
    return this.buf.slice(0, this.len);
  }
}

/**
 * Run a tool to completion.
 * @param {string} name registered tool
 * @param {string[]} args argv without the program name
 * @param {Uint8Array|null} stdin
 * @param {{files: [string, Uint8Array][], dirs: string[]}} bundle from collectFiles()
 * @param {File[]} inputs placed at /input/<name>
 * @param {(line: string) => void} [onStderrLine] live stderr (progress)
 * @param {Record<string, string>} [env] environment variables for the tool
 * @returns {Promise<{code: number, stdout: Uint8Array, stderr: Uint8Array, changed: [string, Uint8Array][]}>}
 */
export async function run(name, args, stdin, bundle, inputs, onStderrLine, env) {
  const { factory, compiled } = await load(name);
  const out = new ByteSink(null);
  const err = new ByteSink(onStderrLine);
  let si = 0;
  let resolveExit;
  const exited = new Promise((r) => { resolveExit = r; });

  const mod = await factory({
    instantiateWasm(imports, done) {
      WebAssembly.instantiate(compiled, imports).then((inst) => done(inst, compiled));
      return {};
    },
    preRun: [(m) => { if (env) Object.assign(m.ENV, env); }],
    stdin: () => (stdin && si < stdin.length ? stdin[si++] : null),
    stdout: (c) => out.push(c),
    stderr: (c) => err.push(c),
    onExit: (code) => resolveExit(code),
    // An uncaught exception in the tool's main thread (a pthread under
    // PROXY_TO_PTHREAD) is only reported here; without this the run would hang.
    printErr: (text) => {
      for (const ch of new TextEncoder().encode(text + "\n")) err.push(ch);
      if (/^Pthread .* sent an error!/.test(text)) resolveExit(134);
    },
    onAbort: (what) => {
      for (const ch of new TextEncoder().encode("\naborted: " + what + "\n")) err.push(ch);
      resolveExit(134);
    },
  });
  const FS = mod.FS;

  if (inputs && inputs.length) {
    // WORKERFS only works inside workers (it reads synchronously), and tools run
    // on the main thread. So each input is read into memory once and handed to
    // every tool instance by reference (canOwn: MEMFS keeps the array, no copy).
    mkdirTree(FS, INPUT_ROOT);
    for (const file of inputs) {
      FS.writeFile(INPUT_ROOT + "/" + file.name, await inputBytes(file), { canOwn: true });
    }
  }

  const before = new Map();
  for (const d of bundle?.dirs || []) mkdirTree(FS, d);
  for (const [path, data] of bundle?.files || []) {
    mkdirTree(FS, dirname(path));
    FS.writeFile(path, data);
    before.set(path, stamp(FS, path));
  }

  let code;
  try {
    mod.callMain(args);
    code = await exited;
  } catch (e) {
    if (e && e.name === "ExitStatus") code = e.status;
    else throw e;
  }

  const changed = [];
  for (const d of bundle?.dirs || []) {
    if (!isDir(FS, d)) continue;
    for (const f of walk(FS, d, [])) {
      if (isSkippable(f)) continue;
      const was = before.get(f);
      if (was === undefined || stamp(FS, f) !== was) changed.push([f, FS.readFile(f)]);
    }
  }
  return { code, stdout: out.bytes(), stderr: err.bytes(), changed };
}

/**
 * Serve tool requests from a driver worker. The worker posts
 * { type: "tool", id, name, args, stdin, bundle, env } and receives
 * { type: "tool-result", id, result } (or { ..., error }).
 */
export function serveTools(worker, { inputs, onLine }) {
  worker.addEventListener("message", async (e) => {
    const m = e.data;
    if (!m || m.type !== "tool") return;
    try {
      const result = await run(m.name, m.args, m.stdin, m.bundle, inputs, onLine, m.env);
      const transfer = [result.stdout.buffer, result.stderr.buffer, ...result.changed.map(([, d]) => d.buffer)];
      worker.postMessage({ type: "tool-result", id: m.id, result }, transfer);
    } catch (err) {
      worker.postMessage({ type: "tool-result", id: m.id, error: String((err && err.stack) || err) });
    }
  });
}
