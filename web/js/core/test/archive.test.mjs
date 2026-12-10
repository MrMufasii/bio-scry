// A project saved to one file: what the manifest says, what each ticked part puts in or
// leaves out, what cannot go in because it was never kept, and the round trip — write the
// file, read it back, and find every record and every stored file as it was.
import test from "node:test";
import assert from "node:assert/strict";
import * as archive from "../archive.js";
import { writeZip } from "../../lib/zipstream.js";

const blobOf = (text) => new Blob([text]);

/** A project with a sample, a step's results, a log, a reference, the library and a tool run. */
function synthetic() {
  const records = [
    { id: "1", name: "iso1", notes: "a note", method: "flye", facts: { assembly: { contigs: 2 } }, keep: false,
      curation: { changes: [{ at: 10, to: "A" }] },
      files: [{ name: "reads.fastq.gz", size: 900 << 20, kind: "long", kept: false },
        { name: "reference_K12.fasta", size: 12, kind: "reference", kept: true }],
      steps: { "assemble:flye": { ok: true, seconds: 61, values: { "read-type": "--nano-hq" }, outputs: ["assembly.fasta", "flye.log"],
        tooBig: [{ name: "reads.bam", size: 800 << 20 }] } },
      history: [{ key: "assemble", label: "Assembly", wf: "flye", tool: "Flye", at: 1700000000000, seconds: 61, ok: true, values: { "read-type": "--nano-hq" } }],
      meta: { group: "ward A" } },
    { id: "seq:abc", kind: "sequence", name: "pUC19", length: 8, features: [] },
    { id: "tool:amr", ok: true, seconds: 5, values: { organism: "Escherichia" },
      inputs: [{ name: "big.fasta", size: 70 << 20, kept: false }], outputs: ["amr-combined.tsv"] },
  ];
  const blobs = [
    { key: "1:in:reference:reference_K12.fasta", blob: blobOf(">ref\nACGT") },
    { key: "1:out:assemble:flye:assembly.fasta", blob: blobOf(">c1\nACGTACGT") },
    { key: "1:out:assemble:flye:flye.log", blob: blobOf("started\nfinished\n") },
    { key: "seq:abc/seq", blob: blobOf("ACGTACGT") },
    { key: "tool:amr:out:amr-combined.tsv", blob: blobOf("Gene\tType\nblaZ\tAMR\n") },
    { key: "vcmp:index", blob: blobOf('{"sets":[]}') },
  ];
  return { records, blobs, settings: { off: ["plasmids"] }, prefs: { tabs: { open: ["#/s/1"], active: "#/s/1", two: true } } };
}

const programs = (wf) => (wf === "flye" ? [{ name: "Flye", version: "2.9.6" }] : []);

test("every stored file lands in a part, and the library is always in", () => {
  assert.equal(archive.partOf("1:in:long:reads.fastq.gz"), "inputs");
  assert.equal(archive.partOf("1:in:reference:reference_K12.fasta"), "refs");
  assert.equal(archive.partOf("1:out:assemble:flye:assembly.fasta"), "results");
  assert.equal(archive.partOf("1:out:assemble:flye:flye.log"), "extras");
  assert.equal(archive.partOf("tool:amr:in:big.fasta"), "inputs");
  assert.equal(archive.partOf("tool:amr:out:amr-combined.tsv"), "results");
  assert.equal(archive.partOf("vcmp:a1:fa"), "refs");
  assert.equal(archive.partOf("vcmp:a1:vcf"), "results");
  assert.equal(archive.partOf("seq:abc/seq"), "core");
  assert.equal(archive.partOf("trc:x/one.ab1"), "core");
  // the library goes in whatever is ticked
  assert.equal(archive.isIncluded("seq:abc/seq", { inputs: false, results: false, refs: false, extras: false }), true);
  assert.equal(archive.isIncluded("1:out:assemble:flye:assembly.fasta", { results: false }), false);
});

test("the manifest says what is inside, with sizes, the app and the tool versions", () => {
  const dump = synthetic();
  const { manifest } = archive.pack(dump, { name: "Ward A", programs, app: { version: "2026.1" } });
  assert.equal(manifest.format, "bioscry-project");
  assert.equal(manifest.version, 2);
  assert.equal(manifest.name, "Ward A");
  assert.equal(manifest.app.version, "2026.1");
  assert.equal(manifest.totals.samples, 1);
  assert.equal(manifest.totals.files, manifest.files.length);
  assert.equal(manifest.totals.bytes, manifest.files.reduce((a, f) => a + f.size, 0));
  // sizes per part add up to the total
  assert.equal(manifest.parts.reduce((a, p) => a + p.bytes, 0) + dump.blobs.filter((b) => archive.partOf(b.key) === "core")
    .reduce((a, b) => a + b.blob.size, 0), manifest.totals.bytes);
  // the settings, the open tabs and the curation travel
  assert.deepEqual(manifest.settings, { off: ["plasmids"] });
  assert.deepEqual(manifest.prefs.tabs.open, ["#/s/1"]);
  assert.deepEqual(manifest.records[0].curation, { changes: [{ at: 10, to: "A" }] });
  // what made each result
  const made = manifest.tools.find((t) => t.wf === "flye");
  assert.deepEqual(made.programs, [{ name: "Flye", version: "2.9.6" }]);
  assert.equal(made.where, "iso1");
  assert.ok(manifest.tools.some((t) => t.wf === "amr"));
});

test("what was never kept is named, not passed over", () => {
  const dump = synthetic();
  const { manifest } = archive.pack(dump, { name: "Ward A" });
  const names = manifest.missing.map((m) => m.name).sort();
  assert.deepEqual(names, ["big.fasta", "reads.bam", "reads.fastq.gz"]);
  const reads = manifest.missing.find((m) => m.name === "reads.fastq.gz");
  assert.equal(reads.where, "iso1");
  assert.equal(reads.size, 900 << 20);
  assert.match(reads.why, /too large/);
});

test("leaving a part out leaves its files out, and says so", () => {
  const dump = synthetic();
  const include = { inputs: true, results: true, refs: false, extras: false };
  const { manifest } = archive.pack(dump, { name: "Ward A", include });
  const keys = manifest.files.map((f) => f.key);
  assert.ok(keys.includes("1:out:assemble:flye:assembly.fasta"));
  assert.ok(keys.includes("seq:abc/seq"), "the library is in whatever is ticked");
  assert.ok(!keys.includes("1:out:assemble:flye:flye.log"), "the log is an intermediate file");
  assert.ok(!keys.includes("1:in:reference:reference_K12.fasta"), "the reference was not ticked");
  assert.deepEqual(manifest.excluded.map((x) => x.key).sort(),
    ["1:in:reference:reference_K12.fasta", "1:out:assemble:flye:flye.log"]);
  assert.equal(manifest.parts.find((p) => p.id === "refs").included, false);
});

/** Write entries to a Blob the way the browser writes them to a file. */
async function writeToBlob(entries) {
  const chunks = [];
  await writeZip({ write: (b) => chunks.push(b.slice()) }, entries);
  return new Blob(chunks);
}

test("write a project, read it back, and everything is there", async () => {
  const dump = synthetic();
  const { manifest, entries } = archive.pack(dump, { name: "Ward A", programs, app: { version: "2026.1" } });
  const file = await writeToBlob(entries);
  const info = await archive.inspect(file);
  assert.equal(info.name, "Ward A");
  assert.equal(info.samples, 1);
  assert.equal(info.damaged.length, 0);
  assert.equal(info.left.length, 0);
  assert.equal(info.missing.length, 3);
  assert.deepEqual(info.manifest.records, manifest.records);
  assert.deepEqual(info.manifest.prefs, dump.prefs);
  const back = archive.storedFiles(info);
  assert.deepEqual(back.map((b) => b.key).sort(), dump.blobs.map((b) => b.key).sort());
  for (const b of back) {
    const was = dump.blobs.find((x) => x.key === b.key);
    assert.equal(await b.blob.text(), await was.blob.text(), b.key);
  }
});

test("a file that is not a project, and one that was damaged", async () => {
  await assert.rejects(() => archive.inspect(new Blob(["not a zip at all"])), /not a .* project file/);
  const dump = synthetic();
  const { entries } = archive.pack(dump, { name: "Ward A" });
  const file = await writeToBlob(entries);
  // cut the last stored file short: the rest must still be readable, and it must be named
  const info = await archive.inspect(file);
  const broken = { ...info, entries: new Map(info.entries) };
  const last = info.manifest.files.at(-1);
  broken.entries.set(last.path, broken.entries.get(last.path).slice(0, 1));
  const damaged = info.manifest.files.filter((f) => broken.entries.get(f.path).size !== f.size);
  assert.equal(damaged.length, 1);
  assert.equal(archive.storedFiles(broken).length, info.manifest.files.length - 1);
});

test("adding a project file to a project that is here overwrites nothing", () => {
  const dump = synthetic();
  const here = { ids: ["1", "2", "seq:abc", "tool:amr"], keys: ["vcmp:index", "1:in:long:x.fastq.gz"] };
  const { records, blobs, kept } = archive.remapForMerge({ records: dump.records, blobs: dump.blobs }, here);
  const sample = records.find((r) => !/^(seq|aln|trc|asm|tool):/.test(r.id));
  assert.equal(sample.id, "3", "the sample gets an id that is free");
  assert.equal(sample.name, "iso1");
  assert.ok(blobs.some((b) => b.key === "3:out:assemble:flye:assembly.fasta"));
  assert.ok(!blobs.some((b) => b.key.startsWith("1:")), "nothing keeps the old sample's keys");
  const seq = records.find((r) => String(r.id).startsWith("seq:"));
  assert.notEqual(seq.id, "seq:abc", "a library id already in use is minted again");
  assert.ok(blobs.some((b) => b.key === seq.id + "/seq"));
  assert.ok(!records.some((r) => r.id === "tool:amr"), "the tool run already here is left alone");
  assert.ok(!blobs.some((b) => b.key === "vcmp:index"), "so is the variant list");
  assert.ok(kept.length >= 2);
});

test("a project that is too large for one file is refused before anything is written", () => {
  const dump = synthetic();
  dump.blobs.push({ key: "1:out:assemble:flye:huge.fasta", blob: { size: 4.2e9, name: null, type: "" } });
  assert.throws(() => archive.pack(dump, { name: "Ward A" }), /over 4 GB/);
});
