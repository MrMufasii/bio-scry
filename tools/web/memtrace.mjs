// Peak memory and wall time of a run, native or in the browser, measured the same
// way: the resident memory (RSS) of the whole process tree, sampled every 0.5 s.
// For the native-parity audit: a port should match its native program on both.
//
//   node tools/web/memtrace.mjs native <out-prefix> -- <command> [args...]
//   node tools/web/memtrace.mjs browser <out-prefix> <app query> [--profile DIR] [--timeout S]
//
// native: runs the command (through /bin/sh -c if it is one argument) and follows
//   every process it starts.
// browser: serves web/ (tools/web/serve.mjs, port 8090), starts Google Chrome
//   headless with its own profile (kept in --profile, so a database installed by
//   one run is there for the next) and opens /?<app query>, e.g.
//   "wf=annotate&autorun=/vendor/_t/MG1655.fasta&threads=7". The run is the app's
//   dev autorun (web/js/dev-autorun.js). No debugger is attached while it runs (one
//   slows WebAssembly ~4x): progress is read from the tab title, which carries the
//   run's clock until the run ends. Afterwards the timed log (runner.js bioLog) and
//   the autorun result are read over the DevTools protocol.
//
// Writes <out-prefix>.mem.tsv (seconds, GB), <out-prefix>.json (summary, log with
// times) and prints peak GB, wall seconds and the memory at each log line that
// starts a step.
import { spawn, execFileSync } from "node:child_process";
import { writeFileSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const HERE = dirname(fileURLToPath(import.meta.url));
const [mode, prefix, ...rest] = process.argv.slice(2);
if (!["native", "browser"].includes(mode) || !prefix) {
  console.error("usage: memtrace.mjs native <out> -- cmd... | browser <out> <query> [--profile DIR] [--timeout S]");
  process.exit(2);
}
mkdirSync(dirname(resolve(prefix)), { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const GB = 1024 * 1024; // ps reports KiB

let topSum = 0, topEach = [];
/** RSS (KiB) of a process and all its descendants. */
function treeRss(root) {
  let out;
  try { out = execFileSync("ps", ["-axo", "pid=,ppid=,rss="], { encoding: "utf8" }); } catch { return 0; }
  const kids = new Map(), rss = new Map();
  for (const line of out.split("\n")) {
    const [pid, ppid, r] = line.trim().split(/\s+/).map(Number);
    if (!pid) continue;
    rss.set(pid, r);
    if (!kids.has(ppid)) kids.set(ppid, []);
    kids.get(ppid).push(pid);
  }
  let sum = 0;
  const stack = [root];
  const each = [];
  while (stack.length) {
    const p = stack.pop();
    sum += rss.get(p) || 0;
    each.push([p, rss.get(p) || 0]);
    for (const k of kids.get(p) || []) stack.push(k);
  }
  if (sum > topSum) { topSum = sum; topEach = each; } // (the processes at the peak: see --procs)
  return sum;
}

/** Samples [seconds, physical footprint GB, resident GB] of root's process tree (footprint.py). */
function sampler(root, t0) {
  const samples = [];
  const py = spawn("python3", [resolve(HERE, "footprint.py"), String(root), mode === "browser" ? "0.2" : "0.25"],
    { stdio: ["ignore", "pipe", "ignore"] });
  let tail = "";
  py.stdout.on("data", (d) => {
    const lines = (tail + d).split("\n");
    tail = lines.pop();
    for (const l of lines) {
      const [at, fp, rss] = l.split(" ").map(Number);
      if (at) samples.push([at - t0 / 1000, fp / GB, rss / GB]);
    }
  });
  const procs = process.argv.includes("--procs") ? setInterval(() => treeRss(root), 1000) : null;
  return { samples, end: async () => { clearInterval(procs); py.kill(); await sleep(50); } };
}

/** Peak over [from, to] (seconds; the whole trace by default), and the memory just before `from`. */
function report(samples, wall, extra = {}, from = -Infinity, to = Infinity) {
  const inRun = samples.filter(([t]) => t >= from && t <= to + 1);
  const peak = inRun.reduce((m, [, g]) => Math.max(m, g), 0);
  const peakRss = inRun.reduce((m, [, , r]) => Math.max(m, r), 0);
  const before = samples.filter(([t]) => t < from && t >= from - 5).map(([, g]) => g);
  const base = before.length ? before.reduce((a, b) => a + b) / before.length : 0;
  writeFileSync(prefix + ".mem.tsv", samples.map(([t, g, r]) => `${t.toFixed(1)}\t${g.toFixed(3)}\t${r.toFixed(3)}`).join("\n") + "\n");
  writeFileSync(prefix + ".json", JSON.stringify({ mode, peakGB: +peak.toFixed(3), baseGB: +base.toFixed(3),
    peakResidentGB: +peakRss.toFixed(3), wallSeconds: +wall.toFixed(1), ...extra }, null, 1));
  console.log(`peak ${peak.toFixed(2)} GB footprint${base ? ` (${base.toFixed(2)} GB before the run: ${(peak - base).toFixed(2)} GB for the run)` : ""}, resident peak ${peakRss.toFixed(2)} GB, wall ${wall.toFixed(1)} s`);
  return peak;
}

/** Memory at time t (the highest sample within the next 10 s: a step's own peak). */
function memAround(samples, t) {
  let m = 0;
  for (const [s, g] of samples) if (s >= t && s < t + 10) m = Math.max(m, g);
  return m;
}

if (mode === "native") {
  const i = rest.indexOf("--");
  const cmd = rest.slice(i + 1);
  const t0 = Date.now();
  const child = cmd.length === 1 ? spawn("/bin/sh", ["-c", cmd[0]], { stdio: "inherit" })
    : spawn(cmd[0], cmd.slice(1), { stdio: "inherit" });
  const s = sampler(child.pid, t0);
  const code = await new Promise((r) => child.on("exit", (c) => r(c)));
  await s.end();
  report(s.samples, (Date.now() - t0) / 1000, { code, command: cmd.join(" ") });
  process.exit(code ?? 1);
}

// --- browser ---------------------------------------------------------------------------
const query = rest[0];
const opt = (name, def) => { const i = rest.indexOf(name); return i >= 0 ? rest[i + 1] : def; };
const profile = resolve(opt("--profile", prefix + ".profile"));
const timeout = Number(opt("--timeout", 7200));
const PORT = Number(process.env.MT_PORT) || 8090, DEBUG = Number(process.env.MT_DEBUG) || 9333;
const server = spawn(process.execPath, [resolve(HERE, "serve.mjs"), String(PORT)], { stdio: "ignore" });
await sleep(800);
const chrome = spawn("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", [
  "--headless=new", `--user-data-dir=${profile}`, `--remote-debugging-port=${DEBUG}`, "--no-first-run",
  "--no-default-browser-check", "--disable-background-timer-throttling", "--disable-renderer-backgrounding",
  "--window-size=1400,1000", `http://localhost:${PORT}/?${query}`,
], { stdio: "ignore" });
const t0 = Date.now();
const s = sampler(chrome.pid, t0);
// --vmmap [--vmmap-at S]: the memory map (macOS vmmap) of the process holding the
// most memory, after the run and S seconds after launch: what the memory is
function vmmap(tag) {
  let out;
  try { out = execFileSync("ps", ["-axo", "pid=,ppid=,rss="], { encoding: "utf8" }); } catch { return; }
  const rows = out.split("\n").map((l) => l.trim().split(/\s+/).map(Number)).filter((r) => r[0]);
  const tree = new Set([chrome.pid]);
  for (let grew = true; grew;) { grew = false; for (const [pid, ppid] of rows) if (tree.has(ppid) && !tree.has(pid)) { tree.add(pid); grew = true; } }
  const top = rows.filter((r) => tree.has(r[0])).sort((a, b) => b[2] - a[2])[0];
  if (!top) return;
  try { writeFileSync(`${prefix}.vmmap-${tag}.txt`, execFileSync("vmmap", [String(top[0])], { encoding: "utf8", maxBuffer: 1 << 28 })); } catch (e) { console.error("vmmap: " + e.message); }
}
if (rest.includes("--vmmap-at")) setTimeout(() => vmmap("mid"), Number(opt("--vmmap-at")) * 1000);
const tabs = async () => { try { return await (await fetch(`http://localhost:${DEBUG}/json`)).json(); } catch { return []; } };
const pageTab = async () => (await tabs()).find((t) => t.type === "page" && t.url.includes(`:${PORT}/`));
let started = false, startAt = null, endAt = null, lastTitle = "";
while ((Date.now() - t0) / 1000 < timeout) {
  await sleep(2000);
  const tab = await pageTab();
  if (!tab) continue;
  lastTitle = tab.title;
  const running = /\b\d+:\d\d(:\d\d)? ·/.test(tab.title);
  if (running && !started) { started = true; startAt = (Date.now() - t0) / 1000; }
  if (started && !running) { endAt = (Date.now() - t0) / 1000; break; }
}
await sleep(1500); // the result is stored right after the run ends
// --hold S: keep sampling S more seconds (is the run's memory given back?)
if (rest.includes("--hold")) await sleep(Number(opt("--hold")) * 1000);
if (rest.includes("--vmmap")) vmmap("end");
await s.end();

// read the timed log over the DevTools protocol (the run is over: attaching is harmless)
let result = null, log = [], origin = 0;
try {
  const tab = await pageTab();
  const ws = new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let id = 0;
  const call = (expression) => new Promise((r) => {
    const my = ++id;
    ws.addEventListener("message", function on(e) {
      const m = JSON.parse(e.data);
      if (m.id === my) { ws.removeEventListener("message", on); r(m.result?.result?.value); }
    });
    ws.send(JSON.stringify({ id: my, method: "Runtime.evaluate", params: { expression, returnByValue: true } }));
  });
  result = JSON.parse((await call(`localStorage.getItem("autorun-result")`)) || "null");
  log = (await call(`globalThis.bioLog || []`)) || [];
  origin = (await call(`performance.timeOrigin`)) || 0;
  ws.close();
} catch (e) { console.error("could not read the page: " + e.message); }
chrome.kill(); server.kill();

// log lines: "<performance.now() s> text" -> seconds since this script started
const timed = log.map((l) => {
  const m = /^(\d+) ([\s\S]*)$/.exec(l);
  return m ? [+((origin + Number(m[1]) * 1000 - t0) / 1000).toFixed(1), m[2]] : [null, l];
});
const wall = endAt && startAt ? endAt - startAt : (Date.now() - t0) / 1000;
report(s.samples, wall, { query, startAt, endAt, lastTitle, finished: !!endAt, result, log: timed },
  startAt ?? -Infinity, endAt ?? Infinity);
const STEP = /^(>>>|\$ |Parse|Start annotation|predict|detect|apply|select|improve|Export|=====|\[refasm\] ===|Running )/;
for (const [t, line] of timed) {
  if (t == null || !STEP.test(line)) continue;
  console.log(`${String(t).padStart(7)} s  ${memAround(s.samples, t).toFixed(2).padStart(6)} GB  ${line.slice(0, 110)}`);
}
// --procs: the processes at the peak (which one holds the memory)
if (rest.includes("--procs")) {
  for (const [pid, kb] of topEach.sort((a, b) => b[1] - a[1]).slice(0, 5)) {
    let what = "";
    try { what = execFileSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" }); } catch { /* gone */ }
    console.log(`  ${(kb / GB).toFixed(2)} GB  pid ${pid}  ${/--type=(\S+)/.exec(what)?.[1] || (what ? "browser" : "(ended)")} ${/--utility-sub-type=(\S+)/.exec(what)?.[1] || ""}`);
  }
}
// --tools: memory when each tool started, and the most while it ran
if (rest.includes("--tools")) {
  const at = (sec) => { let g = 0; for (const [sec2, m] of s.samples) { if (sec2 > sec) break; g = m; } return g; };
  for (const line of result?.tools || []) {
    const m = / at ([\d.]+)\.\.([\d.]+)$/.exec(line);
    if (!m) continue;
    const a = +m[1] - t0 / 1000, b = +m[2] - t0 / 1000;
    let peak = 0;
    for (const [sec, g] of s.samples) if (sec >= a - 0.2 && sec <= b + 0.2) peak = Math.max(peak, g);
    console.log(`${a.toFixed(1).padStart(7)} s ${(b - a).toFixed(1).padStart(6)} s  start ${at(a).toFixed(2)} GB  peak ${peak.toFixed(2)} GB  ${line.split(" | ")[0].slice(0, 70)} ${/mem \d+ MB/.exec(line)?.[0] || ""}`);
  }
}
if (!endAt) console.log(`did not finish within ${timeout} s (last title: ${lastTitle})`);
