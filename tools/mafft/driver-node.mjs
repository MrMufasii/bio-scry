// Node harness for web/js/lib/mafft.js (used by test-node.sh): runs the page's
// MAFFT driver with the Node builds of the programs in a real temporary directory.
//
//   node driver-node.mjs cli '<options json>' [add.fa]
//       prints the `mafft` options the driver reproduces for these options
//   node driver-node.mjs run <dist-node/mafft> '<options json>' <input.fa> [add.fa]
//       alignment on stdout, MAFFT's messages on stderr; with MAFFT_TRACE=<file>,
//       appends "<program> <arguments>" per program started
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const { runMafft, mafftCommandLine } = await import(path.join(here, "../../web/js/lib/mafft.js"));

const [mode, ...rest] = process.argv.slice(2);
if (mode === "cli") {
  const [json, addFile] = rest;
  const options = JSON.parse(json);
  if (addFile) options.add = { ...(options.add || {}), fasta: "" };
  console.log(mafftCommandLine(options).map((a) => (a === "<add>" ? addFile : a)).join("\n"));
  process.exit(0);
}
if (mode !== "run" || rest.length < 3) {
  console.error("usage: driver-node.mjs cli '<json>' [add.fa] | run <dist dir> '<json>' <input.fa> [add.fa]");
  process.exit(2);
}
const [dist, json, input, addFile] = rest;
const options = JSON.parse(json);
if (addFile) options.add = { ...(options.add || {}), fasta: fs.readFileSync(addFile, "utf8") };

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mafft-driver."));
const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), "mafft-driver-out."));
const dir = {
  read: (name) => new Uint8Array(fs.readFileSync(path.join(tmp, name))),
  write: (name, data) => fs.writeFileSync(path.join(tmp, name), data),
  exists: (name) => fs.existsSync(path.join(tmp, name)),
  rename: (from, to) => fs.renameSync(path.join(tmp, from), path.join(tmp, to)),
};
const exec = async (program, args, stdin) => {
  if (process.env.MAFFT_TRACE) fs.appendFileSync(process.env.MAFFT_TRACE, [program, ...args].join(" ") + "\n");
  // stdout to a file, as the script does (`> pre`): the Node builds write it with
  // synchronous writes, which a pipe cuts short at its capacity (64 kB)
  const outPath = path.join(tmpOut, "stdout");
  const outFd = fs.openSync(outPath, "w");
  let res;
  try {
    res = spawnSync(process.execPath, [path.join(dist, program + ".js"), ...args], {
      cwd: tmp, input: stdin ? Buffer.from(stdin) : Buffer.alloc(0), maxBuffer: 1 << 30, stdio: ["pipe", outFd, "pipe"],
    });
  } finally { fs.closeSync(outFd); }
  if (res.error) throw res.error;
  process.stderr.write(res.stderr);
  return { code: res.status ?? 134, stdout: new Uint8Array(fs.readFileSync(outPath)), stderr: res.stderr.toString() };
};
let code = 0;
try {
  const res = await runMafft(exec, dir, fs.readFileSync(input, "utf8"), options, (line) => process.stderr.write(line + "\n"));
  process.stdout.write(res.fasta);
  if (res.map && process.env.MAFFT_MAP) fs.writeFileSync(process.env.MAFFT_MAP, res.map);
} catch (e) {
  console.error(String(e.message || e));
  code = 1;
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.rmSync(tmpOut, { recursive: true, force: true });
}
process.exitCode = code; // (not process.exit(): a long alignment on a pipe would be cut short)
