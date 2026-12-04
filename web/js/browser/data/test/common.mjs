// Shared by the data-layer tests: where the real test files and the native tools are.
//
// The files come from earlier runs of the project's own tests and live in the
// build cache ($BUILD_ROOT, default ~/.cache/bioinfo-universal); a test whose file
// is not there is skipped and says so.
import { existsSync, mkdtempSync, openAsBlob } from "node:fs";
import { execFileSync } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

export const here = dirname(fileURLToPath(import.meta.url));
export const CACHE = process.env.BUILD_ROOT || join(homedir(), ".cache/bioinfo-universal");
const tool = (name) => [join(CACHE, "native/snippy-tools", name), join(CACHE, "test-snippy-node/bin", name)].find(existsSync) || null;
export const SAMTOOLS = process.env.SAMTOOLS || tool("samtools");
export const BCFTOOLS = process.env.BCFTOOLS || tool("bcftools");
export const BGZIP = process.env.BGZIP || tool("bgzip");

// the main checkout (web/vendor is not in a git worktree)
let main = null;
try {
  main = dirname(execFileSync("git", ["-C", here, "rev-parse", "--path-format=absolute", "--git-common-dir"], { encoding: "utf8" }).trim());
} catch { /* not a git checkout */ }
export const MAIN = main;

export const cached = (...p) => { const f = join(CACHE, ...p); return existsSync(f) ? f : null; };
export const first = (...files) => files.find((f) => f && existsSync(f)) || null;
export const blobOf = (path) => openAsBlob(path);
export const tmp = () => mkdtempSync(join(tmpdir(), "bioscry-data-"));
export const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { encoding: "latin1", maxBuffer: 4 * 1024 ** 3, stdio: ["pipe", "pipe", "ignore"], ...opts });

let passed = 0, skipped = 0, failed = 0;
export async function test(name, fn) {
  const t = performance.now();
  try {
    const r = await fn();
    if (r === "skip") { skipped++; console.log(`skip  ${name}`); return; }
    passed++;
    console.log(`ok    ${name}  (${(performance.now() - t).toFixed(0)} ms)${typeof r === "string" ? "  " + r : ""}`);
  } catch (e) {
    failed++;
    process.exitCode = 1;
    console.error(`FAIL  ${name}\n`, e);
  }
}
export const summary = (what) => console.log(`${what}: ${passed} passed, ${failed} failed, ${skipped} skipped`);
