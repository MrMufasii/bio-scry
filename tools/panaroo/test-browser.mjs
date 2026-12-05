// Run the Pan-genome tool page in a real browser (headless system Chrome, driven
// with playwright-core) and compare what it produced with the Node/Pyodide run of
// tools/panaroo/test-node.sh on the same genomes (phylo7: ref_MG1655 + A..F).
//
// Needs: the site served (node tools/web/serve.mjs 8095 web), the GFF3 files and
// the Node results of tools/panaroo/test-node.sh, and playwright-core
// ($BUILD_ROOT/playwright/node_modules, or PLAYWRIGHT=<its folder>).
//
// Usage: node tools/panaroo/test-browser.mjs [url] [threads]
// Env:   GENOMES (comma-separated names in $BUILD_ROOT/test-panaroo/gff), MODE, IDENTITY
//        (the form's clean-up mode and identity threshold), REFERENCE (the Node result
//        folder to compare with), NAME (browser-<NAME> gets the downloads), TIMES=1
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const BUILD_ROOT = process.env.BUILD_ROOT || path.join(os.homedir(), ".cache/bioinfo-universal");
const require = createRequire(path.join(process.env.PLAYWRIGHT || path.join(BUILD_ROOT, "playwright"), "x.js"));
const { chromium } = require("playwright-core");
const URL_ = process.argv[2] || "http://localhost:8095/";
const THREADS = process.argv[3] || "4";
const WORK = path.join(BUILD_ROOT, "test-panaroo");
const GENOMES = (process.env.GENOMES || "ref_MG1655,A,B,C,D,E,F").split(",");
const REF = path.join(WORK, process.env.REFERENCE || "node-phylo7");
const OUT = path.join(WORK, "browser-" + (process.env.NAME || "phylo7"));
const CHROME = process.env.CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

const browser = await chromium.launch({ executablePath: CHROME, headless: true });
const page = await browser.newPage();
const errors = [];
page.on("pageerror", (e) => errors.push(String(e)));
page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
await page.goto(URL_ + "#/tool/pangenome");
const form = page.locator("#pangenome-form");
await form.waitFor();
const step = page.locator(".step", { has: form });
await form.locator("#reads").setInputFiles(GENOMES.map((g) => path.join(WORK, "gff", g + ".gff3")));
await form.locator("#threads").fill(THREADS);
if (process.env.MODE) await form.locator("#mode").selectOption(process.env.MODE);
if (process.env.IDENTITY) {
  await form.locator("details.advanced summary").click();
  await form.locator("#identity").fill(process.env.IDENTITY);
}
await page.evaluate(() => { globalThis.bioTimings = []; }); // runner.js: a timestamped copy of the log
const t0 = Date.now();
await form.locator("#run").click();
await page.waitForFunction((el) => ["done", "failed"].includes(el.dataset.state), await step.elementHandle(),
  { timeout: 30 * 60 * 1000, polling: 500 });
const seconds = (Date.now() - t0) / 1000;
const state = await step.getAttribute("data-state");
console.log(`[browser] ${GENOMES.length} genomes, ${THREADS} threads: ${state} in ${seconds.toFixed(1)} s ` +
  `(page: ${await step.locator("#progress h3").textContent()})`);
console.log("[browser] verdict: " + (await step.locator("#verdict").textContent()));
console.log("[browser] stages: " + (await step.locator("#gel li").evaluateAll((ls) => ls.map((l) => `${l.textContent.trim()}${l.classList.contains("done") ? " ✓" : ""}`).join(" | "))));
console.log("[browser] charts: " + (await step.locator(".result-chart h4").allTextContents()).join(" | "));
console.log("[browser] accessory table rows: " + (await step.locator("#gene-table tbody tr").count()));

// The downloads, as the page offers them
fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });
const anchors = step.locator("#downloads a");
const links = [];
for (let i = 0; i < await anchors.count(); i++) {
  // one file per call, as base64 (a large file as a JSON array of numbers ends the page)
  links.push(await anchors.nth(i).evaluate(async (a) => {
    const blob = await (await fetch(a.href)).blob();
    const url = await new Promise((resolve) => { const r = new FileReader(); r.onload = () => resolve(r.result); r.readAsDataURL(blob); });
    return [a.download, url.slice(url.indexOf(",") + 1)];
  }));
}
let fail = state !== "done";
for (const [name, b64] of links) {
  const data = Buffer.from(b64, "base64");
  fs.writeFileSync(path.join(OUT, name), data);
  const ref = path.join(REF, name);
  if (name === "panaroo.log") { console.log(`[browser] ${name}: ${data.length} bytes`); continue; }
  if (!fs.existsSync(ref)) { console.log(`[browser] ${name}: ${data.length} bytes (no Node result to compare)`); continue; }
  const same = data.equals(fs.readFileSync(ref));
  console.log(`[browser] ${name}: ${data.length} bytes, ${same ? "identical to" : "DIFFERENT from"} the Node run`);
  if (!same) fail = true;
}
if (process.env.TIMES) {
  const lines = await page.evaluate(() => globalThis.bioLog || []);
  console.log(lines.filter((l) => !/it\/s\]|nvalid gene|Length:/.test(l)).map((l) => "    " + l.slice(0, 150)).join("\n"));
}
if (state !== "done") console.log((await step.locator("#log").textContent()).split("\n").slice(-30).join("\n"));
if (errors.length) console.log("[browser] page errors:\n" + errors.slice(0, 10).join("\n"));
await page.screenshot({ path: path.join(OUT, "page.png"), fullPage: true });
await browser.close();
process.exit(fail ? 1 : 0);
