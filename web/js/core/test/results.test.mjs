// Saved results: what a run is named, which samples it names, what of it is stored (and what
// is only a reference to a sample's file), how an older version's tool runs become results,
// which result reports use, and that results travel in a project file and back.
import test from "node:test";
import assert from "node:assert/strict";
import * as results from "../results.js";
import * as archive from "../archive.js";
import { writeZip } from "../../lib/zipstream.js";

const blobOf = (text) => new Blob([text]);
const fileOf = (text, name) => new File([text], name);
const names = { 1: "ecoli_500kb", 2: "draft", 3: "Sakai", 4: "K12", 5: "ST131" };
const sampleName = (id) => names[id] || null;

test("a result is named after its tool and what it was made from", () => {
  assert.equal(results.defaultName("Core-genome tree", [1, 2, 3, 4, 5].map((i) => ({ name: `s${i}.fasta`, sampleId: String(i) })), sampleName),
    "Core-genome tree · 5 samples");
  assert.equal(results.defaultName("Compare genomes", [{ name: "mg1655.gbff" }, { name: "draft.fasta" }, { name: "a.fna" }, { name: "b.fna" }]),
    "Compare genomes · mg1655, draft and 2 more");
  assert.equal(results.defaultName("Read QC", [{ name: "reads.fastq.gz" }]), "Read QC · reads.fastq.gz");
  assert.equal(results.defaultName("Read QC", [{ name: "r_1.fq.gz", sampleId: "1" }, { name: "r_2.fq.gz", sampleId: "1" }], sampleName),
    "Read QC · ecoli_500kb", "one sample is named once, however many of its files");
  assert.equal(results.defaultName("Variants vs reference", [{ name: "r.fq.gz", sampleId: "1" }, { name: "ref.gbff" }], sampleName),
    "Variants vs reference · ecoli_500kb and ref");
  assert.equal(results.defaultName("Annotation", []), "Annotation");
});

test("two results with one name are told apart by their date", () => {
  const a = { id: "res:a", name: "Read QC · x", when: Date.UTC(2026, 11, 4, 10, 0) };
  const b = { id: "res:b", name: "Read QC · x", when: Date.UTC(2026, 11, 5, 10, 0) };
  const c = { id: "res:c", name: "Other", when: Date.UTC(2026, 11, 5, 10, 0) };
  const now = Date.UTC(2026, 11, 10);
  assert.equal(results.displayName(c, [a, b, c], now), "Other");
  assert.notEqual(results.displayName(a, [a, b, c], now), results.displayName(b, [a, b, c], now));
  assert.match(results.displayName(a, [a, b, c], now), /^Read QC · x \(4 Dec/);
  // the same minute: to the second
  const d = { ...b, id: "res:d", when: b.when + 20000 };
  assert.notEqual(results.displayName(b, [b, d], now), results.displayName(d, [b, d], now));
  assert.equal(results.shortDate(null), "earlier");
});

test("a run's record names its samples and keeps no copy of their files", () => {
  const reads = fileOf("@r\nACGT\n+\nIIII\n", "ecoli_1.fq.gz");
  const ref = fileOf(">ref\nACGT\n", "ref.fasta");
  const huge = { name: "huge.fastq.gz", size: 900 << 20 };
  const { rec, blobs } = results.makeRecord({ uid: "u1", tool: "variants", toolName: "Variants vs reference", when: 1000,
    inputs: [reads, ref, huge], origins: [{ sampleId: "1", stepKey: null, kind: "short" }, null, null],
    outputs: { "snps.vcf": blobOf("##vcf\n"), "snps.bam": { size: 700 << 20 } }, keepMax: 512 << 20, seconds: 12,
    values: { mincov: "5" }, sampleName });
  assert.equal(rec.id, "res:u1");
  assert.equal(rec.name, "Variants vs reference · ecoli_500kb, ref and huge");
  assert.deepEqual(rec.sampleIds, ["1"]);
  assert.deepEqual(rec.inputs[0], { name: "ecoli_1.fq.gz", size: reads.size, kept: false, sampleId: "1", stepKey: null, kind: "short" });
  assert.equal(rec.inputs[1].kept, true);
  assert.equal(rec.inputs[2].kept, false, "a loose file over the limit is named, not kept");
  const keys = blobs.map((b) => b.key).sort();
  assert.deepEqual(keys, ["res:u1:in:ref.fasta", "res:u1:out:snps.vcf"], "the sample's reads are not stored again");
  assert.deepEqual(rec.outputs, ["snps.vcf"]);
  assert.deepEqual(rec.tooBig, [{ name: "snps.bam", size: 700 << 20 }]);
  assert.equal(rec.bytes, ref.size + 6);
  assert.equal(results.outKey(rec, "snps.vcf"), "res:u1:out:snps.vcf");
});

test("a file handed over from a sample says where it came from", () => {
  const f = fileOf("x", "a.fasta");
  assert.equal(results.originOf(f), null);
  results.tagOrigin([f], { sampleId: "2", stepKey: "assemble", kind: "assembly" });
  assert.deepEqual(results.originOf(f), { sampleId: "2", stepKey: "assemble", kind: "assembly" });
  assert.equal(results.originOf("not a file"), null);
});

test("a sample's results, and what each was made from when a sample is gone", () => {
  const list = [
    { id: "res:a", tool: "phylo", sampleIds: ["1", "2"], when: 3, outputs: ["core.nwk"], inputs: [{ name: "s1.fasta", sampleId: "1" }, { name: "s2.fasta", sampleId: "2" }, { name: "ref.fa" }] },
    { id: "res:b", tool: "qc", sampleIds: ["1"], when: 5, outputs: ["x"], inputs: [] },
    { id: "res:c", tool: "wga", sampleIds: [], when: 4, outputs: ["y"], inputs: [{ name: "g.fasta" }] },
  ];
  assert.deepEqual(results.usedIn(list, "1").map((r) => r.id), ["res:b", "res:a"]);
  assert.deepEqual(results.usedIn(list, 2).map((r) => r.id), ["res:a"]);
  const from = results.madeFrom(list[0], (id) => (id === "1" ? "iso1" : null));
  assert.deepEqual(from, [{ sampleId: "1", name: "iso1", removed: false }, { sampleId: "2", name: "(removed sample)", removed: true }, { file: "ref.fa" }]);
});

test("reports use the most recent result of a tool that finished well", () => {
  const list = [
    { id: "res:old", tool: "variants", when: 1, ok: true, outputs: ["snps.tab"] },
    { id: "res:new", tool: "variants", when: 9, ok: true, outputs: ["snps.tab"] },
    { id: "res:bad", tool: "variants", when: 12, ok: false, outputs: ["snps.tab"] },
    { id: "res:empty", tool: "variants", when: 11, ok: true, outputs: [] },
    { id: "res:tree", tool: "compare", when: 3, ok: true, outputs: ["core.nwk"] },
    { id: "res:tree2", tool: "phylo", when: 7, ok: true, outputs: ["core.nwk"] },
    { id: "res:undated", tool: "phylo", when: null, ok: true, outputs: ["core.nwk"] },
  ];
  assert.equal(results.latest(list, "variants").id, "res:new");
  assert.equal(results.latest(list, ["compare", "phylo"]).id, "res:tree2");
  assert.equal(results.latest(list, "amr"), null);
  assert.deepEqual(results.newestFirst(list).at(-1).id, "res:undated");
});

test("an older version's tool run becomes a result, its files left where they are", () => {
  const old = { id: "tool:compare", ok: true, seconds: 24, snap: null, values: { "ref-pick": "ref.fasta" },
    inputs: [{ name: "ref.fasta", size: 10, kept: true }, { name: "draft.fasta", size: 20, kept: true }, { name: "K12.fasta", size: 30, kept: true }],
    outputs: ["core.nwk"], tooBig: [{ name: "core.full.aln", size: 900 << 20 }] };
  const match = (i) => (i.name === "draft.fasta" ? { sampleId: "2", stepKey: "assemble", kind: "assembly" } : i.name === "K12.fasta" ? { sampleId: "4", stepKey: null, kind: "added" } : null);
  const rec = results.migrate(old, { uid: "m1", toolName: "Core-genome tree", match, sampleName, bytes: 123 });
  assert.equal(rec.id, "res:m1");
  assert.equal(rec.base, "tool:compare", "its files stay under the old id: nothing is copied");
  assert.equal(rec.tool, "compare");
  assert.equal(rec.when, null, "the date was never kept: not made up");
  assert.deepEqual(rec.sampleIds, ["2", "4"]);
  assert.equal(rec.name, "Core-genome tree · draft, K12 and ref");
  assert.equal(rec.inputs[0].kept, true);
  assert.equal(rec.inputs[1].sampleId, "2");
  assert.equal(results.outKey(rec, "core.nwk"), "tool:compare:out:core.nwk");
  assert.equal(results.inKey(rec, "ref.fasta"), "tool:compare:in:ref.fasta");
  assert.deepEqual(rec.tooBig, old.tooBig);
  assert.equal(rec.bytes, 123);
});

test("results go in the project file's parts, and what they could not keep is named", () => {
  assert.equal(archive.partOf("res:u1:in:ref.fasta"), "inputs");
  assert.equal(archive.partOf("res:u1:out:snps.vcf"), "results");
  assert.equal(archive.partOf("res:u1:out:snps.log"), "extras");
  const { rec } = results.makeRecord({ uid: "u2", tool: "variants", toolName: "Variants vs reference", inputs: [fileOf("x", "r.fq"), { name: "big.fq", size: 99 }],
    origins: [{ sampleId: "1" }, null], outputs: { "snps.bam": { size: 50 } }, keepMax: 10, sampleName });
  const missing = archive.missingOf([rec]);
  assert.deepEqual(missing.map((m) => m.name).sort(), ["big.fq", "snps.bam"], "the sample's reads are in the sample, not missing");
  assert.ok(missing.every((m) => m.where === rec.name));
  assert.ok(archive.toolsOf([rec]).some((t) => t.wf === "variants" && t.where === rec.name && t.step === "result"));
});

/** Write entries to a Blob the way the browser writes them to a file. */
async function writeToBlob(entries) {
  const chunks = [];
  await writeZip({ write: (b) => chunks.push(b.slice()) }, entries);
  return new Blob(chunks);
}

test("a project with results is saved to a file and read back whole", async () => {
  const { rec, blobs } = results.makeRecord({ uid: "rt1", tool: "phylo", toolName: "Core-genome tree", when: 5,
    inputs: [fileOf(">a\nACGT\n", "iso1.fasta"), fileOf(">r\nACGT\n", "ref.fasta")], origins: [{ sampleId: "1", kind: "assembly" }, null],
    outputs: { "core.nwk": blobOf("(a,b);") }, sampleName });
  const moved = results.migrate({ id: "tool:wga", ok: true, inputs: [], outputs: ["pairs.tsv"] }, { uid: "rt2", toolName: "Compare genomes" });
  const dump = {
    records: [{ id: "1", name: "iso1", files: [], steps: {} }, rec, moved],
    blobs: [...blobs, { key: "tool:wga:out:pairs.tsv", blob: blobOf("a\tb\n") }],
    settings: {}, prefs: { tabs: { open: ["#/result/rt1"], active: "#/result/rt1" } },
  };
  const { manifest, entries } = archive.pack(dump, { name: "With results" });
  const info = await archive.inspect(await writeToBlob(entries));
  assert.deepEqual(info.manifest.records, manifest.records);
  assert.deepEqual(info.manifest.records.find((r) => r.id === "res:rt1"), rec);
  assert.equal(info.damaged.length, 0);
  const back = archive.storedFiles(info);
  assert.deepEqual(back.map((b) => b.key).sort(), dump.blobs.map((b) => b.key).sort());
  assert.equal(await back.find((b) => b.key === "res:rt1:out:core.nwk").blob.text(), "(a,b);");
  assert.deepEqual(info.manifest.prefs.tabs.open, ["#/result/rt1"], "an open result tab travels too");
  assert.equal(info.missing.length, 0);
});

test("adding a project file with results: new sample ids, files under the result's own id", () => {
  const { rec, blobs } = results.makeRecord({ uid: "same", tool: "qc", toolName: "Read QC", inputs: [fileOf("x", "r.fq")],
    origins: [{ sampleId: "1", kind: "short" }], outputs: { "qc.json": blobOf("{}") }, sampleName });
  const moved = results.migrate({ id: "tool:wga", ok: true, inputs: [], outputs: ["pairs.tsv"] }, { uid: "mv", toolName: "Compare genomes" });
  const incoming = { records: [rec, { id: "1", name: "iso1", files: [], steps: {} }, moved],
    blobs: [...blobs, { key: "tool:wga:out:pairs.tsv", blob: blobOf("x") }] };
  const here = { ids: ["1", "res:same"], keys: ["tool:wga:out:pairs.tsv"] };
  const { records, blobs: out } = archive.remapForMerge(incoming, here);
  const sample = records.find((r) => r.name === "iso1");
  assert.equal(sample.id, "2");
  const r1 = records.find((r) => r.tool === "qc");
  assert.notEqual(r1.id, "res:same", "a result id already here is minted again");
  assert.deepEqual(r1.sampleIds, ["2"], "it points at its sample's new id");
  assert.equal(r1.inputs[0].sampleId, "2");
  assert.ok(out.some((b) => b.key === `${r1.id}:out:qc.json`));
  const r2 = records.find((r) => r.tool === "wga");
  assert.equal(r2.base, undefined, "an older run's files move under the result's own id");
  assert.ok(out.some((b) => b.key === `${r2.id}:out:pairs.tsv`));
  assert.ok(!out.some((b) => b.key === "tool:wga:out:pairs.tsv"), "nothing of the project here is overwritten");
});
