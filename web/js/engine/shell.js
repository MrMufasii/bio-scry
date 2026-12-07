// A small POSIX-style shell for programs that run other programs (Perl's
// system(), backticks and pipe opens; see tools/perl/perl-emscripten.c).
//
// Supports what bioinformatics drivers use: quoting ('...', "...", \), $VAR and
// ${VAR}, globs (* ? [..] in a path's last part), pipelines (|), lists (; && ||),
// background jobs (& and wait, run concurrently),
// redirections (< > >> 2> 2>> 2>&1 >&2 &>), and VAR=value prefixes. Commands
// are built-ins (echo, cd, which, mkdir, rm, cp, mv, ln, cat, gzip/zcat, head,
// touch, date, hostname, true/false, ...) working on the caller's filesystem,
// or programs run through ctx.run (WebAssembly tools and scripts).
//
// ctx = { FS, cwd, env, has(name) -> bool, run(name, argv, stdinBytes, cwd) ->
//         Promise<{code, stdout, stderr}>,
//         runPipe?(stages) -> Promise<[{code, stdout, stderr}] | null> }
// With runPipe, a pipeline of programs runs its stages at the same time, connected
// by pipes, as a real shell does (see tools.js: runPipedChildren); otherwise, or
// when runPipe answers null, one after another, each given all of the output of
// the one before.
// Returns { code, stdout: Uint8Array, stderr: Uint8Array }.
import { blobOf } from "../lib/bytes.js";

const enc = new TextEncoder();
const dec = new TextDecoder();

// --- tokenizer ----------------------------------------------------------------------
const OPS = ["2>>", "2>&1", "1>&2", ">&2", "&>", "&&", "||", "2>", ">>", "|", ";", "&", ">", "<"];

function tokenize(line, env) {
  const toks = [];
  let i = 0;
  let word = null; // { text, glob }  glob: unquoted wildcard present
  const flush = () => { if (word) { toks.push({ type: "word", value: word.text, glob: word.glob }); word = null; } };
  const add = (s, glob = false) => { word ??= { text: "", glob: false }; word.text += s; word.glob ||= glob; };
  const varAt = (j) => { // returns [value, nextIndex] for $NAME / ${NAME} / $$ / $?
    if (line[j + 1] === "{") {
      const k = line.indexOf("}", j + 2);
      if (k > 0) return [env[line.slice(j + 2, k)] ?? "", k + 1];
    }
    if (line[j + 1] === "$") return ["4242", j + 2];
    const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(line.slice(j + 1));
    if (m) return [env[m[0]] ?? "", j + 1 + m[0].length];
    return ["$", j + 1];
  };
  while (i < line.length) {
    const c = line[i];
    if (c === " " || c === "\t" || c === "\n") { flush(); i++; continue; }
    if (c === "#" && !word) break; // comment
    if (c === "'") {
      const k = line.indexOf("'", i + 1);
      add(line.slice(i + 1, k < 0 ? line.length : k));
      i = k < 0 ? line.length : k + 1;
      continue;
    }
    if (c === '"') {
      i++;
      let s = "";
      while (i < line.length && line[i] !== '"') {
        if (line[i] === "\\" && '"\\$`\n'.includes(line[i + 1] ?? "")) { s += line[i + 1]; i += 2; continue; }
        if (line[i] === "$") { const [v, n] = varAt(i); s += v; i = n; continue; }
        s += line[i++];
      }
      add(s);
      i++;
      continue;
    }
    if (c === "\\") { add(line[i + 1] ?? ""); i += 2; continue; }
    if (c === "$") { const [v, n] = varAt(i); add(v); i = n; continue; }
    // operators: "2>" only as a word of its own (e.g. "2>/dev/null", not "x2>")
    const op = OPS.find((o) => line.startsWith(o, i) && (!o.startsWith("2") || !word));
    if (op && !(op === "&" && line[i + 1] === ">")) {
      flush();
      toks.push({ type: "op", value: op });
      i += op.length;
      continue;
    }
    add(c, c === "*" || c === "?" || c === "[");
    i++;
  }
  flush();
  return toks;
}

// --- parser: list of { pipeline: [cmd], next: ";" | "&&" | "||" | "&" } -----------------------
function parse(toks) {
  const list = [];
  let pipeline = [];
  let cmd = { argv: [], redirs: [], assigns: {} };
  const endCmd = () => {
    if (cmd.argv.length || cmd.redirs.length || Object.keys(cmd.assigns).length) pipeline.push(cmd);
    cmd = { argv: [], redirs: [], assigns: {} };
  };
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (t.type === "word") {
      const m = !cmd.argv.length && /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s.exec(t.value);
      if (m && !t.glob) cmd.assigns[m[1]] = m[2];
      else cmd.argv.push(t);
      continue;
    }
    const v = t.value;
    if (["<", ">", ">>", "2>", "2>>", "&>"].includes(v)) {
      const target = toks[++i];
      if (!target || target.type !== "word") throw new Error(`syntax error near ${v}`);
      cmd.redirs.push({ op: v, target: target.value });
    } else if (v === "2>&1" || v === "1>&2" || v === ">&2") {
      cmd.redirs.push({ op: v });
    } else if (v === "|") {
      endCmd();
    } else { // ; && || &
      endCmd();
      if (pipeline.length) list.push({ pipeline, next: v });
      pipeline = [];
    }
  }
  endCmd();
  if (pipeline.length) list.push({ pipeline, next: ";" });
  return list;
}

// --- filesystem helpers -----------------------------------------------------------------
function resolve(cwd, p) {
  const parts = (p.startsWith("/") ? p : cwd.replace(/\/$/, "") + "/" + p).split("/");
  const out = [];
  for (const s of parts) {
    if (!s || s === ".") continue;
    if (s === "..") out.pop(); else out.push(s);
  }
  return "/" + out.join("/");
}
const stat = (FS, p) => { try { return FS.stat(p); } catch { return null; } };
const isDir = (FS, p) => { const s = stat(FS, p); return !!s && FS.isDir(s.mode); };
function mkdirp(FS, p) {
  let cur = "";
  for (const s of p.split("/").filter(Boolean)) {
    cur += "/" + s;
    if (!stat(FS, cur)) FS.mkdir(cur);
  }
}
function rmrf(FS, p) {
  const s = stat(FS, p);
  if (!s) return;
  if (FS.isDir(s.mode)) {
    for (const e of FS.readdir(p)) if (e !== "." && e !== "..") rmrf(FS, p + "/" + e);
    FS.rmdir(p);
  } else FS.unlink(p);
}
function globToRe(g) {
  return new RegExp("^" + g.replace(/[.+^${}()|\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".") + "$");
}
function expandGlob(FS, cwd, word) {
  const abs = resolve(cwd, word);
  const dir = abs.slice(0, abs.lastIndexOf("/")) || "/";
  const base = word.slice(word.lastIndexOf("/") + 1);
  if (!isDir(FS, dir)) return [word];
  const re = globToRe(base);
  const prefix = word.includes("/") ? word.slice(0, word.lastIndexOf("/") + 1) : "";
  const hits = FS.readdir(dir).filter((e) => e !== "." && e !== ".." && re.test(e)).sort();
  return hits.length ? hits.map((h) => prefix + h) : [word];
}

async function gzipBytes(data, mode) {
  const s = blobOf(data).stream().pipeThrough(mode === "d" ? new DecompressionStream("gzip") : new CompressionStream("gzip"));
  return new Uint8Array(await new Response(s).arrayBuffer());
}

function concat(chunks) {
  const n = chunks.reduce((s, c) => s + c.length, 0);
  const out = new Uint8Array(n);
  let o = 0;
  for (const c of chunks) { out.set(c, o); o += c.length; }
  return out;
}

// --- built-ins --------------------------------------------------------------------------
// Each returns { code, stdout?, stderr? }; io = { FS, cwd, stdin, env, ctx, setCwd }.
const BUILTINS = {
  true: async () => ({ code: 0 }),
  false: async () => ({ code: 1 }),
  ":": async () => ({ code: 0 }),
  cd: async (args, io) => {
    const d = resolve(io.cwd, args[0] || io.env.HOME || "/");
    if (!isDir(io.FS, d)) return { code: 1, stderr: `cd: ${args[0]}: No such directory\n` };
    io.setCwd(d);
    return { code: 0 };
  },
  echo: async (args) => {
    let nl = true;
    if (args[0] === "-n") { nl = false; args = args.slice(1); }
    if (args[0] === "-e") args = args.slice(1);
    return { code: 0, stdout: args.join(" ") + (nl ? "\n" : "") };
  },
  which: async (args, io) => {
    let out = "";
    let code = 0;
    for (const a of args.filter((x) => !x.startsWith("-"))) {
      const base = a.slice(a.lastIndexOf("/") + 1);
      if (io.ctx.has(base) || BUILTINS[base]) out += "/usr/local/bin/" + base + "\n";
      else code = 1;
    }
    return { code, stdout: out };
  },
  hostname: async () => ({ code: 0, stdout: "browser\n" }),
  date: async () => ({ code: 0, stdout: new Date().toString() + "\n" }),
  ps: async () => ({ code: 0, stdout: "" }),
  sleep: async () => ({ code: 0 }),
  mkdir: async (args, io) => {
    for (const a of args.filter((x) => !x.startsWith("-"))) mkdirp(io.FS, resolve(io.cwd, a));
    return { code: 0 };
  },
  touch: async (args, io) => {
    for (const a of args.filter((x) => !x.startsWith("-"))) {
      const p = resolve(io.cwd, a);
      if (!stat(io.FS, p)) io.FS.writeFile(p, new Uint8Array(0));
      else io.FS.utime(p, Date.now(), Date.now());
    }
    return { code: 0 };
  },
  rm: async (args, io) => {
    const force = args.some((a) => /^-[a-z]*f/.test(a));
    let code = 0;
    for (const a of args.filter((x) => !x.startsWith("-"))) {
      const p = resolve(io.cwd, a);
      if (!stat(io.FS, p)) { if (!force) code = 1; continue; }
      rmrf(io.FS, p);
    }
    return { code };
  },
  cp: async (args, io) => {
    const files = args.filter((x) => !x.startsWith("-"));
    const dest = resolve(io.cwd, files.pop());
    for (const f of files) {
      const src = resolve(io.cwd, f);
      const to = isDir(io.FS, dest) ? dest + "/" + src.slice(src.lastIndexOf("/") + 1) : dest;
      io.FS.writeFile(to, io.FS.readFile(src));
    }
    return { code: 0 };
  },
  mv: async (args, io) => {
    const files = args.filter((x) => !x.startsWith("-"));
    const dest = resolve(io.cwd, files.pop());
    for (const f of files) {
      const src = resolve(io.cwd, f);
      const to = isDir(io.FS, dest) ? dest + "/" + src.slice(src.lastIndexOf("/") + 1) : dest;
      if (stat(io.FS, to)) rmrf(io.FS, to);
      io.FS.rename(src, to);
    }
    return { code: 0 };
  },
  ln: async (args, io) => { // as a copy: the tools read through it, never write
    const files = args.filter((x) => !x.startsWith("-"));
    const dest = resolve(io.cwd, files.pop());
    for (const f of files) {
      const src = resolve(io.cwd, f);
      const to = isDir(io.FS, dest) ? dest + "/" + src.slice(src.lastIndexOf("/") + 1) : dest;
      if (stat(io.FS, to)) io.FS.unlink(to);
      io.FS.writeFile(to, io.FS.readFile(src));
    }
    return { code: 0 };
  },
  cat: async (args, io) => {
    const files = args.filter((x) => x === "-" || !x.startsWith("-"));
    if (!files.length) return { code: 0, stdout: io.stdin || new Uint8Array(0) };
    const parts = [];
    for (const f of files) {
      if (f === "-") { parts.push(io.stdin || new Uint8Array(0)); continue; }
      const p = resolve(io.cwd, f);
      if (!stat(io.FS, p)) return { code: 1, stderr: `cat: ${f}: No such file or directory\n` };
      parts.push(io.FS.readFile(p));
    }
    return { code: 0, stdout: concat(parts) };
  },
  head: async (args, io) => {
    let n = 10;
    const files = [];
    for (let i = 0; i < args.length; i++) {
      if (args[i] === "-n") n = Number(args[++i]);
      else if (/^-\d+$/.test(args[i])) n = Number(args[i].slice(1));
      else files.push(args[i]);
    }
    const data = files.length ? io.FS.readFile(resolve(io.cwd, files[0])) : (io.stdin || new Uint8Array(0));
    const lines = dec.decode(data).split("\n");
    return { code: 0, stdout: lines.slice(0, n).join("\n") + (lines.length > n ? "\n" : "") };
  },
  gzip: async (args, io) => {
    const toStdout = args.some((a) => /^-[a-z0-9]*c/.test(a));
    const decompress = args.some((a) => /^-[a-z0-9]*d/.test(a));
    const files = args.filter((x) => !x.startsWith("-"));
    if (!files.length) return { code: 0, stdout: await gzipBytes(io.stdin || new Uint8Array(0), decompress ? "d" : "c") };
    const outs = [];
    for (const f of files) {
      const p = resolve(io.cwd, f);
      const data = await gzipBytes(io.FS.readFile(p), decompress ? "d" : "c");
      if (toStdout) { outs.push(data); continue; }
      io.FS.writeFile(decompress ? p.replace(/\.gz$/, "") : p + ".gz", data);
      io.FS.unlink(p);
    }
    return { code: 0, stdout: toStdout ? concat(outs) : undefined };
  },
};
// Text filters drivers pipe through (grep INFERNAL, wc -l, sort -u, ...).
function inputText(args, io, files) {
  if (!files.length) return dec.decode(io.stdin || new Uint8Array(0));
  return files.map((f) => dec.decode(io.FS.readFile(resolve(io.cwd, f)))).join("");
}
const splitLines = (t) => { const l = t.split("\n"); if (l.at(-1) === "") l.pop(); return l; };
const joinLines = (l) => (l.length ? l.join("\n") + "\n" : "");
BUILTINS.grep = async (args, io) => {
  const flags = new Set(); let pattern = null; const files = [];
  for (const a of args) {
    if (pattern === null && /^-[A-Za-z]+$/.test(a)) for (const c of a.slice(1)) flags.add(c);
    else if (pattern === null) pattern = a;
    else files.push(a);
  }
  if (pattern === null) return { code: 2, stderr: "grep: no pattern\n" };
  const src = flags.has("F") ? pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    : flags.has("E") ? pattern : pattern.replace(/\\([(){}|+?])/g, "$1"); // BRE groups -> JS
  const re = new RegExp(flags.has("x") ? `^(?:${src})$` : src, flags.has("i") ? "i" : "");
  const hits = splitLines(inputText(args, io, files)).filter((l) => re.test(l) !== flags.has("v"));
  if (flags.has("c")) return { code: hits.length ? 0 : 1, stdout: hits.length + "\n" };
  if (flags.has("q")) return { code: hits.length ? 0 : 1 };
  return { code: hits.length ? 0 : 1, stdout: joinLines(hits) };
};
BUILTINS.wc = async (args, io) => {
  const files = args.filter((a) => !a.startsWith("-"));
  const t = inputText(args, io, files);
  const n = { l: (t.match(/\n/g) || []).length, w: (t.match(/\S+/g) || []).length, c: enc.encode(t).length };
  const want = args.filter((a) => a.startsWith("-")).join("").replace(/-/g, "") || "lwc";
  return { code: 0, stdout: [...want].map((k) => n[k]).join(" ") + "\n" };
};
BUILTINS.tail = async (args, io) => {
  let n = 10; const files = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "-n") n = args[++i]; else if (/^-\d+$/.test(args[i])) n = args[i].slice(1); else files.push(args[i]);
  }
  const lines = splitLines(inputText(args, io, files));
  const out = String(n).startsWith("+") ? lines.slice(Number(n) - 1) : lines.slice(-Number(n));
  return { code: 0, stdout: joinLines(out) };
};
BUILTINS.sort = async (args, io) => {
  const flags = args.filter((a) => /^-[a-z]+$/.test(a)).join("");
  let lines = splitLines(inputText(args, io, args.filter((a) => !a.startsWith("-"))));
  lines.sort(flags.includes("n") ? (a, b) => parseFloat(a) - parseFloat(b) : (a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (flags.includes("r")) lines.reverse();
  if (flags.includes("u")) lines = lines.filter((l, i) => i === 0 || l !== lines[i - 1]);
  return { code: 0, stdout: joinLines(lines) };
};
BUILTINS.uniq = async (args, io) => {
  const lines = splitLines(inputText(args, io, args.filter((a) => !a.startsWith("-"))));
  return { code: 0, stdout: joinLines(lines.filter((l, i) => i === 0 || l !== lines[i - 1])) };
};
BUILTINS.gunzip = (args, io) => BUILTINS.gzip(["-d", ...args], io);
BUILTINS.zcat = (args, io) => BUILTINS.gzip(["-dc", ...args], io);
BUILTINS["["] = BUILTINS.test = async (args, io) => { // the common file tests only
  const a = args.filter((x) => x !== "]");
  if (a.length === 2 && /^-[efdsx]$/.test(a[0])) {
    const s = stat(io.FS, resolve(io.cwd, a[1]));
    const ok = a[0] === "-d" ? !!s && io.FS.isDir(s.mode) : a[0] === "-s" ? !!s && s.size > 0 : !!s;
    return { code: ok ? 0 : 1 };
  }
  return { code: 1 };
};

// sh -c / bash -c '...' (abricate: bash -c 'set -euo pipefail; any2fasta ... | blastn ...'),
// run by this shell in the same filesystem; set (options) is accepted and ignored.
BUILTINS.sh = BUILTINS.bash = async (args, io) => {
  const i = args.indexOf("-c");
  if (i < 0 || i + 1 >= args.length) return { code: 2, stderr: "sh: only 'sh -c <command>' is supported\n" };
  return runShell(args[i + 1], { ...io.ctx, FS: io.FS, cwd: io.cwd, env: io.env, stdin: io.stdin });
};
BUILTINS.set = async () => ({ code: 0 });

export function isBuiltin(name) {
  return Object.prototype.hasOwnProperty.call(BUILTINS, name);
}

const toBytes = (x) => (x == null ? new Uint8Array(0) : typeof x === "string" ? enc.encode(x) : x);

// --- execution -------------------------------------------------------------------------------
async function runCommand(cmd, stdin, state, ctx) {
  const spec = prepareCommand(cmd, stdin, state, ctx);
  if (!spec) { Object.assign(state.env, cmd.assigns); return { code: 0, stdout: new Uint8Array(0), stderr: new Uint8Array(0) }; }
  const FS = ctx.FS;
  const { argv, env, input, name, base } = spec;
  let res;
  if (isBuiltin(base)) {
    res = await BUILTINS[base](argv.slice(1), {
      FS, cwd: state.cwd, stdin: input, env, ctx, setCwd: (d) => { state.cwd = d; },
    });
  } else if (ctx.has(base)) {
    res = await ctx.run(base, argv.slice(1), input, state.cwd, env);
  } else {
    res = { code: 127, stderr: `sh: ${name}: command not found\n` };
  }
  return finishCommand(spec, res, ctx);
}

/** A command's words and redirections resolved (null: only VAR=value). */
function prepareCommand(cmd, stdin, state, ctx) {
  const FS = ctx.FS;
  const env = { ...state.env, ...cmd.assigns };
  if (!cmd.argv.length) return null;
  const argv = [];
  for (const w of cmd.argv) argv.push(...(w.glob ? expandGlob(FS, state.cwd, w.value) : [w.value]));
  // redirections
  let input = stdin;
  let outTarget = null; let outAppend = false;
  let errTarget = null; let errAppend = false;
  let errToOut = false; let outToErr = false;
  for (const r of cmd.redirs) {
    const p = r.target && (r.target === "/dev/null" ? null : resolve(state.cwd, r.target));
    if (r.op === "<") input = p && stat(FS, p) ? FS.readFile(p) : new Uint8Array(0);
    else if (r.op === ">" || r.op === ">>") { outTarget = r.target === "/dev/null" ? "null" : p; outAppend = r.op === ">>"; }
    else if (r.op === "2>" || r.op === "2>>") { errTarget = r.target === "/dev/null" ? "null" : p; errAppend = r.op === "2>>"; }
    else if (r.op === "&>") { outTarget = errTarget = r.target === "/dev/null" ? "null" : p; }
    else if (r.op === "2>&1") errToOut = true;
    else if (r.op === "1>&2" || r.op === ">&2") outToErr = true;
  }
  const name = argv[0];
  const base = name.slice(name.lastIndexOf("/") + 1);
  return { argv, env, input, name, base, outTarget, outAppend, errTarget, errAppend, errToOut, outToErr,
    readsFile: cmd.redirs.some((r) => r.op === "<") };
}

/** Apply a command's output redirections to its result. */
function finishCommand(spec, res, ctx) {
  const FS = ctx.FS;
  const { outTarget, outAppend, errTarget, errAppend, errToOut, outToErr } = spec;
  let out = toBytes(res.stdout);
  let err = toBytes(res.stderr);
  // a program's stderr was already shown live; keep it only where it is redirected
  if (res.streamed && !errTarget && !errToOut) err = new Uint8Array(0);
  if (errToOut) { out = concat([out, err]); err = new Uint8Array(0); }
  if (outToErr) { err = concat([err, out]); out = new Uint8Array(0); }
  const write = (target, data, append) => {
    if (target === "null") return;
    if (append && stat(FS, target)) data = concat([FS.readFile(target), data]);
    mkdirp(FS, target.slice(0, target.lastIndexOf("/")) || "/");
    FS.writeFile(target, data);
  };
  if (outTarget) { write(outTarget, out, outAppend); out = new Uint8Array(0); }
  if (errTarget && errTarget === outTarget && !errAppend) { write(errTarget, err, true); err = new Uint8Array(0); }
  else if (errTarget) { write(errTarget, err, errAppend); err = new Uint8Array(0); }
  return { code: res.code ?? 0, stdout: out, stderr: err };
}

export async function runShell(cmdline, ctx) {
  const state = { cwd: ctx.cwd || "/", env: { ...(ctx.env || {}) } };
  let list;
  try {
    list = parse(tokenize(cmdline, state.env));
  } catch (e) {
    return { code: 2, stdout: new Uint8Array(0), stderr: enc.encode(`sh: ${e.message}\n`) };
  }
  const stdout = [];
  const stderr = [];
  let code = 0;
  let skip = false;
  // Background jobs (cmd &): run concurrently, each a separate tool instance, as
  // the processes of a real shell are; "wait" (and the end of the line) awaits them.
  const jobs = [];
  // A pipeline of programs whose middle stages read and write only the pipe
  // (no builtins, no "<" after the first, no ">" or 2>&1 before the last).
  const streamable = (pipeline) => {
    if (!ctx.runPipe || pipeline.length < 2) return null;
    const specs = [];
    for (let i = 0; i < pipeline.length; i++) {
      const spec = prepareCommand(pipeline[i], i ? null : ctx.stdin || null, state, ctx);
      if (!spec || isBuiltin(spec.base) || !ctx.has(spec.base)) return null;
      if (i > 0 && spec.readsFile) return null;
      if (i < pipeline.length - 1 && (spec.outTarget || spec.errToOut || spec.outToErr)) return null;
      specs.push(spec);
    }
    return specs;
  };
  const runPipeline = async (pipeline) => {
    const specs = streamable(pipeline);
    const piped = specs && await ctx.runPipe(specs.map((sp) => ({
      name: sp.base, argv: sp.argv.slice(1), stdin: sp.input, cwd: state.cwd, env: sp.env })));
    if (piped) {
      const err = [];
      let last = null;
      for (let i = 0; i < specs.length; i++) { // redirections in stage order, as before
        last = finishCommand(specs[i], piped[i], ctx);
        if (last.stderr.length) err.push(last.stderr);
      }
      return { code: last.code, stdout: last.stdout, stderr: err };
    }
    let data = ctx.stdin || null;
    let rc = 0;
    const err = [];
    for (let i = 0; i < pipeline.length; i++) {
      const r = await runCommand(pipeline[i], data, state, ctx);
      if (r.stderr.length) err.push(r.stderr);
      data = r.stdout;
      rc = r.code;
    }
    return { code: rc, stdout: data, stderr: err };
  };
  const collect = (r) => {
    stderr.push(...r.stderr);
    if (r.stdout && r.stdout.length) stdout.push(r.stdout);
  };
  const waitAll = async () => {
    for (const r of await Promise.all(jobs.splice(0))) collect(r);
  };
  for (const { pipeline, next } of list) {
    const isWait = pipeline.length === 1 && pipeline[0].argv.length === 1 &&
      pipeline[0].argv[0].value === "wait";
    if (!skip) {
      if (isWait) {
        await waitAll();
        code = 0;
      } else if (next === "&") {
        jobs.push(runPipeline(pipeline));
        code = 0;
      } else {
        const r = await runPipeline(pipeline);
        collect(r);
        code = r.code;
      }
    }
    // && runs the next only on success, || only on failure
    skip = (next === "&&" && code !== 0) || (next === "||" && code === 0);
  }
  await waitAll();
  return { code, stdout: concat(stdout), stderr: concat(stderr) };
}
