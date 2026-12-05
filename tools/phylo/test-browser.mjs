// Run the Core-genome tree tool page in a real browser (headless system Chrome,
// driven with playwright-core) on the repo's test genomes (web/vendor/test-data/phylo:
// ref_MG1655 and A..F) with IQ-TREE 2 as the tree method, and print the time, the
// tree and what the page shows. With the results of tools/phylo/test-node.sh in the
// build cache, the tree is compared with the Node WebAssembly and native ones.
//
// Needs: the site served (node tools/web/serve.mjs 8094 web) and playwright-core
// ($BUILD_ROOT/playwright/node_modules, or PLAYWRIGHT=<its folder>).
//
// Usage: node tools/phylo/test-browser.mjs [url] [threads]
//   METHOD=fasttree|iqtree (default iqtree)   MODEL=GTR+G|MFP   ASC=fconst|asc|none
//   BOOT=1 (ultrafast bootstrap)              OUT=<folder for the downloads>
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const BUILD_ROOT = process.env.BUILD_ROOT || path.join(os.homedir(), ".cache/bioinfo-universal");
const require = createRequire(path.join(process.env.PLAYWRIGHT || path.join(BUILD_ROOT, "playwright"), "x.js"));
const { chromium } = require("playwright-core");
const REPO = fileURLToPath(new URL("../..", import.meta.url));
const URL_ = process.argv[2] || "http://localhost:8094/";
const THREADS = process.argv[3] || "8";
const METHOD = process.env.METHOD || "iqtree";
const DATA = path.join(REPO, "web/vendor/test-data/phylo");
const OUT = process.env.OUT || path.join(BUILD_ROOT, "test-phylo-browser");
const CHROME = process.env.CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

const browser = await chromium.launch({ executablePath: CHROME, headless: true });
const page = await browser.newPage();
const errors = [];
page.on("pageerror", (e) => errors.push(String(e)));
page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
await page.goto(URL_ + "#/tool/phylo");
const form = page.locator("#phylo-form");
await form.waitFor();
const step = page.locator(".step", { has: form });
await form.locator("#reads").setInputFiles(["ref_MG1655", "A", "B", "C", "D", "E", "F"].map((g) => path.join(DATA, g + ".fasta")));
await form.locator("#ref-pick").selectOption("ref_MG1655.fasta");
await form.locator("#threads").fill(THREADS);
await form.locator("#tree-method").selectOption(METHOD);
if (METHOD === "iqtree") {
  if (!(await form.locator("#iq-options").isVisible())) { console.log("[browser] IQ-TREE options NOT shown"); process.exitCode = 1; }
  if (process.env.MODEL) await form.locator("#iq-model").selectOption(process.env.MODEL);
  if (process.env.ASC) await form.locator("#iq-asc").selectOption(process.env.ASC);
  if (process.env.BOOT === "1") await form.locator("#iq-boot").check();
}
const t0 = Date.now();
await form.locator("#run").click();
await page.waitForFunction((el) => ["done", "failed"].includes(el.dataset.state), await step.elementHandle(),
  { timeout: 30 * 60 * 1000, polling: 250 });
const seconds = (Date.now() - t0) / 1000;
const state = await step.getAttribute("data-state");
console.log(`[browser] 6 genomes vs ref_MG1655, ${METHOD}, ${THREADS} threads: ${state} in ${seconds.toFixed(1)} s`);
console.log("[browser] verdict: " + (await step.locator("#verdict").textContent()));
console.log("[browser] caption: " + (await step.locator("#tree-caption").textContent()));
console.log("[browser] tree drawing: " + (await step.locator("#tree text").count()) + " labels; support labels: " +
  ((await step.locator("#tree text.support").allTextContents()).join(" ") || "none"));

fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });
// the downloads, as the page offers them (the whole-genome alignment by its size only)
const links = await step.locator("#downloads a").evaluateAll((as) => Promise.all(as.map(async (a) => {
  const blob = await (await fetch(a.href)).blob();
  return [a.download, blob.size, blob.size < 4e6 ? await blob.text() : null];
})));
for (const [name, , text] of links) if (text != null) fs.writeFileSync(path.join(OUT, name), text);
console.log("[browser] downloads: " + links.map(([n, size]) => `${n} (${size})`).join(", "));
const read = (f) => (fs.existsSync(f) ? fs.readFileSync(f, "utf8") : null);
const nwk = read(path.join(OUT, "core.nwk"));
console.log("[browser] core.nwk: " + (nwk || "MISSING").trim());
let fail = state !== "done" || !nwk;
const log = read(path.join(OUT, "phylo.log")) || "";
const stage = (name) => log.indexOf(">>> stage " + name);
for (const l of log.split("\n").filter((l) => /^\$ (iqtree2|FastTree|snp-sites)|^Constant sites|BEST SCORE FOUND|Best-fit model|^Total wall-clock time used/.test(l))) console.log("[browser] log: " + l);
if (stage("tree") < 0) fail = true;
if (METHOD === "iqtree") {
  for (const f of ["core.iqtree", "core.iqtree.log"]) if (!read(path.join(OUT, f))) { console.log(`[browser] ${f} MISSING`); fail = true; }
  // the same run in Node (tools/phylo/test-node.sh): -fconst, GTR+G, one thread; or MFP with bootstrap
  const key = process.env.MODEL === "MFP" && process.env.BOOT === "1" ? "mfp"
    : !process.env.MODEL && !process.env.BOOT && (process.env.ASC || "fconst") === "fconst" ? "fconst"
    : process.env.ASC === "asc" && !process.env.MODEL && !process.env.BOOT ? "asc" : null;
  for (const side of key ? ["wasm", "native"] : []) {
    const ref = read(path.join(BUILD_ROOT, "test-phylo-node", side, `iq.${key}.treefile`));
    if (ref == null) { console.log(`[browser] no ${side} tree to compare with (run tools/phylo/test-node.sh)`); continue; }
    console.log(`[browser] tree vs ${side === "wasm" ? "Node WebAssembly" : "native"} (iq.${key}.treefile): ${ref === nwk ? "identical" : "DIFFERS"}`);
    if (ref !== nwk) fail = true;
  }
}
if (errors.length) { console.log("[browser] page errors:\n  " + errors.slice(0, 10).join("\n  ")); }
await browser.close();
console.log(fail ? "[browser] FAILED" : "[browser] ok");
process.exit(fail ? 1 : 0);
