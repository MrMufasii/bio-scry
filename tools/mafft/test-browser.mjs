// MAFFT in a real browser page: web/js/lib/mafft.js on the page served by
// tools/web/serve.mjs, in headless Chrome, against the native `mafft` with the same
// options. Run tools/mafft/test-node.sh first (it makes the test data), and stage
// (web/vendor/mafft).
//
// Usage: node tools/mafft/test-browser.mjs [port]     (default 8093)
// Needs playwright-core (looked for in the repo's node_modules, then in
// $BUILD_ROOT/playwright/node_modules) and Google Chrome.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "../..");
const buildRoot = process.env.BUILD_ROOT || path.join(os.homedir(), ".cache/bioinfo-universal");
const port = Number(process.argv[2] || 8093);
const chrome = process.env.CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const data = path.join(buildRoot, "test-mafft-node/data");
const native = path.join(buildRoot, "native/mafft/mafft");
const { mafftCommandLine } = await import(path.join(repo, "web/js/lib/mafft.js"));

let chromium;
for (const base of [repo, path.join(buildRoot, "playwright")]) {
  try { ({ chromium } = createRequire(path.join(base, "package.json"))("playwright-core")); break; } catch { /* next */ }
}
if (!chromium) { console.error("playwright-core not found"); process.exit(2); }
if (!fs.existsSync(path.join(data, "dna.fa"))) { console.error("run tools/mafft/test-node.sh first"); process.exit(2); }

const read = (f) => fs.readFileSync(path.join(data, f), "utf8");
const T = 2;
const cases = [
  ["dna auto", "dna.fa", { strategy: "auto" }],
  ["dna FFT-NS-2", "dna.fa", { strategy: "fftns2" }],
  ["dna L-INS-i", "dna.fa", { strategy: "L-INS-i" }],
  ["dna G-INS-i", "dna.fa", { strategy: "G-INS-i" }],
  ["protein auto", "prot.fa", { strategy: "auto" }],
  ["protein FFT-NS-2", "prot.fa", { strategy: "fftns2", threads: 4 }],
  ["protein L-INS-i", "prot.fa", { strategy: "linsi", threads: 4 }],
  ["protein G-INS-i, op 3 ep 0.5", "prot.fa", { strategy: "ginsi", op: 3, ep: 0.5 }],
  ["dna, 120 sequences: auto", "dna120.fa", { strategy: "auto", threads: 4 }],
  ["dna, 120 sequences: L-INS-i", "dna120.fa", { strategy: "linsi", threads: 4 }],
  ["dna, some reversed: auto + adjustDirection", "dna-rc.fa", { strategy: "auto", adjustDirection: true }],
  ["protein --add to an alignment", "prot-first.aln", { strategy: "auto" }, "prot-rest.fa", "add"],
  ["dna --add --keeplength", "dna-first.aln", { strategy: "fftns2", keepLength: true }, "dna-rest.fa", "add"],
  ["Sanger reads to a reference: fragments + adjustDirection + keepLength", "ref.fa",
    { strategy: "auto", adjustDirection: true, keepLength: true }, "reads.fa", "fragments"],
  ["reads to an alignment: fragments, L-INS-i", "dna.aln", { strategy: "linsi" }, "reads-fwd.fa", "fragments"],
];

const server = spawn(process.execPath, [path.join(repo, "tools/web/serve.mjs"), String(port), path.join(repo, "web")], { stdio: "ignore" });
let browser, failed = 0;
try {
  await new Promise((r) => setTimeout(r, 800));
  browser = await chromium.launch({ executablePath: chrome, headless: true });
  const page = await browser.newPage();
  page.on("pageerror", (e) => console.log("[page error]", e.message));
  await page.goto(`http://localhost:${port}/`);
  const isolated = await page.evaluate(() => globalThis.crossOriginIsolated);
  console.log(`[browser] ${await browser.version()}, crossOriginIsolated=${isolated}`);

  for (const [label, input, opts, addFile, mode] of cases) {
    const options = { threads: T, ...opts };
    const cliOptions = { ...options, ...(addFile ? { add: { fasta: "", mode } } : {}) };
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mafft-browser."));
    const cli = mafftCommandLine(cliOptions).map((a) => (a === "<add>" ? path.join(data, addFile) : a));
    const ref = spawnSync(native, [...cli, path.join(data, input)], { cwd: tmp, maxBuffer: 1 << 28 });
    fs.rmSync(tmp, { recursive: true, force: true });
    const t0 = Date.now();
    const res = await page.evaluate(async ({ text, options, add, mode }) => {
      const { mafft } = await import("/js/lib/mafft.js");
      let lines = 0;
      const r = await mafft(text, { ...options, ...(add != null ? { add: { fasta: add, mode } } : {}), onLine: () => { lines++; } });
      return { ...r, lines };
    }, { text: read(input), options, add: addFile ? read(addFile) : null, mode });
    const same = res.fasta === ref.stdout.toString();
    if (!same) failed++;
    console.log(`[browser] ${label}: ${same ? "identical to native" : "DIFFERS from native"} ` +
      `(${res.strategy}, ${(res.fasta.match(/^>/gm) || []).length} sequences, ${((Date.now() - t0) / 1000).toFixed(1)} s, ` +
      `${res.lines} log lines; mafft ${mafftCommandLine(cliOptions).join(" ")})`);
  }

  // failures come back as Errors with MAFFT's message
  for (const [label, text, options] of [
    ["keepLength without add", read("dna.fa"), { keepLength: true }],
    ["not FASTA", "hello\n", {}],
    ["unknown strategy", read("dna.fa"), { strategy: "clustal" }],
    ["a program fails (protein letters with seqType dna)", read("prot.fa"), { strategy: "fftns2", seqType: "dna" }],
    ["op is not a number", read("dna.fa"), { op: "x" }],
  ]) {
    const message = await page.evaluate(async ({ text, options }) => {
      const { mafft } = await import("/js/lib/mafft.js");
      try { await mafft(text, options); return null; } catch (e) { return e instanceof Error ? e.message : "not an Error: " + e; }
    }, { text, options });
    if (message == null) failed++;
    console.log(`[browser] error, ${label}: ${message == null ? "NO ERROR (wrong)" : JSON.stringify(message.split("\n")[0])}`);
  }
} finally {
  if (browser) await browser.close();
  server.kill();
}
console.log(failed ? `[browser] ${failed} FAILED` : "[browser] all identical to native");
process.exit(failed ? 1 : 0);
