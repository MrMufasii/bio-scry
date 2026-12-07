// Run the Long-read assembly (Flye) page in a real browser (headless system Chrome,
// driven with playwright-core) on a read file, and report the wall time, the time
// of each Flye stage, every WebAssembly tool run, and Chrome's peak memory (the sum
// over all its processes of their physical footprint, and of their resident size,
// sampled every second). For memory and speed work on large read sets: on an
// ordinary 16 GB computer the peak decides whether a run swaps.
//
// Needs: the site served (node tools/web/serve.mjs 8094 web) and playwright-core
// ($BUILD_ROOT/playwright/node_modules, or PLAYWRIGHT=<its folder>).
//
// Usage: node tools/flye/test-browser.mjs <reads.fastq.gz> [url] [threads]
//   READ_TYPE=--nano-hq (default)  GENOME_SIZE=5m  LOW_MEMORY=1  OUT=<folder for the outputs>
//   TIMELINE=1 (footprint every 5 s, by process type) or 2 (every second)
//   MEASURE=1 [MEASURE_MS] or MEASURE_ON=<regex of a tool line>: the browser's own
//     breakdown by worker (it answers only once the page is idle, so mostly for the end)
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";

const BUILD_ROOT = process.env.BUILD_ROOT || path.join(os.homedir(), ".cache/bioinfo-universal");
const require = createRequire(path.join(process.env.PLAYWRIGHT || path.join(BUILD_ROOT, "playwright"), "x.js"));
const { chromium } = require("playwright-core");
const READS = process.argv[2];
if (!READS) { console.error("usage: node tools/flye/test-browser.mjs <reads> [url] [threads]"); process.exit(2); }
const URL_ = process.argv[3] || "http://localhost:8094/";
const THREADS = process.argv[4] || "8";
const OUT = process.env.OUT || path.join(BUILD_ROOT, "test-flye-browser");
const CHROME = process.env.CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

// A normal Chrome user-agent: headless Chrome calls itself "HeadlessChrome", which
// the engine takes for Safari (tools.js: SAFARI_HOST), and would measure Safari's
// code paths (threads as page workers, memory ceilings) instead of Chrome's.
const chromeVersion = execFileSync(CHROME, ["--version"], { encoding: "utf8" }).match(/[\d.]+/)[0];
const UA = process.env.UA || "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
  `(KHTML, like Gecko) Chrome/${chromeVersion} Safari/537.36`;
const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ["--user-agent=" + UA, ...(process.env.CHROME_ARGS ? process.env.CHROME_ARGS.split(" ") : [])] });
// Chrome's memory: resident size of every process of the Chrome that playwright
// started (they all carry its temporary profile folder on their command line).
const procType = new Map(); // pid -> "browser" | "renderer" | "gpu-process" | ... (--type=)
function chromeRows() {
  return execFileSync("ps", ["-A", "-ww", "-o", "pid=,rss=,command="], { encoding: "utf8", maxBuffer: 64 << 20 })
    .split("\n").filter((l) => l.includes("playwright_chromiumdev_profile"))
    .map((l) => {
      const row = l.trim().split(/\s+/).slice(0, 2).map(Number);
      procType.set(row[0], (/--type=(\S+)/.exec(l) || [, "browser"])[1]);
      return row;
    });
}
function chromeRssMb() {
  return chromeRows().reduce((sum, [, rss]) => sum + (rss || 0), 0) / 1024;
}
// Physical footprint (macOS; what Activity Monitor shows as Memory): resident
// memory minus pages freed back to the system (MADV_FREE), which RSS still counts
// until something else needs them. Closest to what the computer feels.
const byType = new Map(); // process type -> footprint (MB), from the last sample
function chromeFootprintMb() {
  if (process.platform !== "darwin") return 0;
  const pids = new Set(chromeRows().map(([pid]) => pid));
  const unit = { K: 1 / 1024, M: 1, G: 1024, B: 1 / 2 ** 20 };
  let total = 0;
  byType.clear();
  for (const line of execFileSync("top", ["-l", "1", "-s", "0", "-stats", "pid,mem"], { encoding: "utf8", maxBuffer: 64 << 20 }).split("\n")) {
    const m = /^\s*(\d+)\s+([\d.]+)([KMGB])/.exec(line);
    if (!m || !pids.has(Number(m[1]))) continue;
    const mb = Number(m[2]) * unit[m[3]];
    total += mb;
    const type = procType.get(Number(m[1])) || "?";
    byType.set(type, (byType.get(type) || 0) + mb);
  }
  return total;
}
let t0 = Date.now(); // (reset when the run starts)
let peak = 0;
let peakAt = "";
let peakFp = 0;
let peakFpAt = "";
let stageNow = "start";
const stagePeaks = new Map(); // stage -> peak footprint (MB)
let ticks = 0;
const sampler = setInterval(() => {
  try {
    const mb = chromeRssMb();
    if (mb > peak) { peak = mb; peakAt = stageNow; }
    const fp = chromeFootprintMb();
    if (fp > peakFp) { peakFp = fp; peakFpAt = stageNow; }
    stagePeaks.set(stageNow, Math.max(stagePeaks.get(stageNow) || 0, fp));
    if (process.env.TIMELINE && ++ticks % (Number(process.env.TIMELINE) === 1 ? 5 : 1) === 0) {
      console.log(`[mem] ${((Date.now() - t0) / 1000).toFixed(0)} s ${stageNow}: footprint ${(fp / 1024).toFixed(2)} GB, resident ${(mb / 1024).toFixed(2)} GB` +
        ` (${[...byType].filter(([, v]) => v >= 100).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${(v / 1024).toFixed(2)}`).join(", ")})`);
    }
  } catch { /* ps raced a process exit */ }
}, 1000);

const page = await browser.newPage();
const errors = [];
page.on("pageerror", (e) => errors.push(String(e)));
page.on("console", (m) => {
  if (m.type() === "error") errors.push(m.text());
  const t = m.text();
  // MEASURE_ON=<regex>: one breakdown (see measure) when a tool line matches
  if (process.env.MEASURE_ON && t.startsWith("[timing] ") && new RegExp(process.env.MEASURE_ON).test(t)) measure();
  if (t.startsWith("[timing] ")) console.log(`[tool] ${((Date.now() - t0) / 1000).toFixed(0)} s ` + t.slice(9));
});
await page.goto(URL_ + "#/tool/flye");
const form = page.locator("#flye-form");
await form.waitFor();
const step = page.locator(".step", { has: form });
await form.locator("#reads").setInputFiles([READS]);
await form.locator("#read-type").selectOption(process.env.READ_TYPE || "--nano-hq");
if (process.env.GENOME_SIZE) await form.locator("#genome-size").fill(process.env.GENOME_SIZE);
await form.locator("#threads").fill(THREADS);
if (process.env.LOW_MEMORY === "1") {
  await form.locator("details.advanced summary").click();
  await form.locator("#low-memory").check();
}
t0 = Date.now();
const stamps = [];
await form.locator("#run").click();
const el = await step.elementHandle();
// MEASURE=1: every 20 s (MEASURE_MS), the page's live memory (after a garbage collection) by
// context, next to Chrome's resident memory: the difference is memory that
// finished tools left for a collection that has not come.
let lastMeasure = Date.now();
async function measure() {
  const rss = chromeRssMb();
  const m = await page.evaluate(() => performance.measureUserAgentSpecificMemory()).catch((e) => ({ error: String(e) }));
  if (m.error) { console.log("[measure] " + m.error); return; }
  const by = new Map();
  for (const b of m.breakdown) {
    const url = b.attribution?.[0]?.url || "(page)";
    const key = url.replace(/^.*\//, "") + (b.attribution?.[0]?.scope ? " " + b.attribution[0].scope : "");
    const [bytes, n] = by.get(key) || [0, 0];
    by.set(key, [bytes + b.bytes, n + 1]);
  }
  const top = [...by].sort((a, b) => b[1][0] - a[1][0]).slice(0, 12)
    .map(([k, [v, n]]) => `${k}${n > 1 ? " x" + n : ""} ${(v / 2 ** 30).toFixed(2)}`).join(", ");
  console.log(`[measure] ${((Date.now() - t0) / 1000).toFixed(0)} s ${stageNow}: rss ${(rss / 1024).toFixed(2)} GB, live ${(m.bytes / 2 ** 30).toFixed(2)} GB (${top})`);
}
for (;;) {
  if (process.env.MEASURE === "1" && Date.now() - lastMeasure > Number(process.env.MEASURE_MS || 20000)) { lastMeasure = Date.now(); await measure(); }
  const state = await el.getAttribute("data-state");
  if (state === "done" || state === "failed") break;
  const cur = await step.locator(".gel li.active .lane-name").first().textContent({ timeout: 100 }).catch(() => null);
  if (cur && cur.trim() !== stageNow) {
    stageNow = cur.trim();
    stamps.push([stageNow, (Date.now() - t0) / 1000]);
  }
  await new Promise((r) => setTimeout(r, 500));
  if (Date.now() - t0 > 3 * 3600e3) break;
}
const seconds = (Date.now() - t0) / 1000;
clearInterval(sampler);
const state = await step.getAttribute("data-state");
console.log(`[browser] ${path.basename(READS)}, ${THREADS} threads: ${state} in ${seconds.toFixed(1)} s`);
console.log(`[browser] Chrome peak memory: footprint ${(peakFp / 1024).toFixed(2)} GB (during ${peakFpAt}), ` +
  `resident ${(peak / 1024).toFixed(2)} GB (during ${peakAt})`);
console.log("[browser] peak footprint by stage: " +
  [...stagePeaks].map(([st, mb]) => `${st} ${(mb / 1024).toFixed(2)}`).join(", ") + " GB");
for (let i = 0; i < stamps.length; i++) {
  const end = i + 1 < stamps.length ? stamps[i + 1][1] : seconds;
  console.log(`[browser] stage ${stamps[i][0]}: ${(end - stamps[i][1]).toFixed(1)} s`);
}

fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });
const links = await step.locator("#downloads a").evaluateAll((as) => Promise.all(as.map(async (a) => {
  const blob = await (await fetch(a.href)).blob();
  return [a.download, Array.from(new Uint8Array(await blob.arrayBuffer()))];
})));
for (const [name, bytes] of links) fs.writeFileSync(path.join(OUT, name), Buffer.from(bytes));
console.log("[browser] outputs: " + links.map(([n, b]) => `${n} (${b.length})`).join(", ") + " -> " + OUT);
console.log("[browser] verdict: " + (await step.locator("#verdict").textContent().catch(() => "")));
if (errors.length) console.log("[browser] page errors:\n  " + errors.slice(0, 10).join("\n  "));
await browser.close();
process.exit(state === "done" ? 0 : 1);
