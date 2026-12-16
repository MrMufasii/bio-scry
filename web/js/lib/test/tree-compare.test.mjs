// A core-genome tree next to its samples: tip names, which sample a tip is, SNP distances
// (snp-dists' matrix, or counted from the core alignment) and the closest group.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  tipNameOf, matchTips, parseDistances, alignmentDistances, readFasta, firstLength, closeGroup, shortLabels, REFERENCE_TIP,
} from "../tree-compare.js";

test("tips are named as the tree workflow names its samples", () => {
  assert.equal(tipNameOf("KP-0412.fasta"), "KP-0412");
  assert.equal(tipNameOf("KP 0412 contigs.fna.gz"), "KP_0412_contigs");
  assert.equal(tipNameOf("iso7_R1_001.fastq.gz"), "iso7");
  assert.equal(tipNameOf("iso7_2.fq"), "iso7");
  assert.equal(tipNameOf("asm.gbk"), "asm");
  assert.equal(tipNameOf("notes.txt"), null);
  // (the same rules as workflows/phylo.js, which cannot be loaded in Node)
  const src = readFileSync(new URL("../../workflows/phylo.js", import.meta.url), "utf8");
  for (const lit of ["/\\.(fasta|fna|fa|fas|fsa|ffn|gbk|gb|gbff)(\\.gz)?$/i", "/\\.(fastq|fq)(\\.gz)?$/i", "/([._-](R?[12]))(_001)?$/i", "/[^A-Za-z0-9_.-]+/g"]) {
    assert.ok(src.includes(lit), `phylo.js still uses ${lit}`);
  }
});

test("tips map to the samples their files came from", () => {
  const samples = [{ id: "a", name: "KP-0412" }, { id: "b", name: "Second" }, { id: "c", name: "loose" }, { id: "r", name: "Ref sample" }];
  const rec = {
    values: { "ref-pick": "ref.fasta" },
    inputs: [
      { name: "KP-0412.fasta", sampleId: "a" },
      { name: "b_R1.fastq.gz", sampleId: "b" }, { name: "b_R2.fastq.gz", sampleId: "b" },
      { name: "loose.fasta" },
      { name: "other.fasta" },
      { name: "ref.fasta", sampleId: "r" },
      { name: "gone.fasta", sampleId: "zz" },
    ],
  };
  const m = matchTips(["KP-0412", "b", "loose", "other", REFERENCE_TIP, "gone"], rec, samples);
  assert.deepEqual(m.get("KP-0412"), { sampleId: "a", how: "input" });
  assert.deepEqual(m.get("b"), { sampleId: "b", how: "input" });
  assert.deepEqual(m.get("loose"), { sampleId: "c", how: "name" });
  assert.deepEqual(m.get("other"), { sampleId: null, how: "none" });
  assert.deepEqual(m.get(REFERENCE_TIP), { sampleId: "r", how: "input" });
  assert.deepEqual(m.get("gone"), { sampleId: null, how: "none" }); // (a sample removed since)
  // a reference file given loose: not a sample
  const m2 = matchTips([REFERENCE_TIP], { values: { "ref-pick": "ref.fasta" }, inputs: [{ name: "ref.fasta" }] }, samples);
  assert.deepEqual(m2.get(REFERENCE_TIP), { sampleId: null, how: "none" });
});

test("two samples whose files give the same tip name are not guessed", () => {
  const samples = [{ id: "a", name: "A" }, { id: "b", name: "B" }];
  const rec = { values: {}, inputs: [{ name: "contigs.fasta", sampleId: "a" }, { name: "contigs.fasta", sampleId: "b" }] };
  assert.deepEqual(matchTips(["contigs"], rec, samples).get("contigs"), { sampleId: null, how: "ambiguous" });
  const twins = [{ id: "a", name: "same" }, { id: "b", name: "same" }];
  assert.deepEqual(matchTips(["same"], { inputs: [{ name: "same.fasta" }] }, twins).get("same"), { sampleId: null, how: "none" });
});

const DISTS = "snp-dists 0.8.2\tReference\tA\tB\tC\nReference\t0\t9\t10\t40\nA\t9\t0\t1\t35\nB\t10\t1\t0\t36\nC\t40\t35\t36\t0\n";

test("snp-dists' matrix is read, and anything else is not", () => {
  const m = parseDistances(DISTS);
  assert.deepEqual(m.names, ["Reference", "A", "B", "C"]);
  assert.equal(m.d[1][2], 1);
  assert.equal(m.d[3][0], 40);
  assert.equal(parseDistances(DISTS.replace("\t36\t0", "\tx\t0")), null);
  assert.equal(parseDistances("snp-dists\tA\tB\nA\t0\t1\n"), null);
  assert.equal(parseDistances(""), null);
  assert.ok(parseDistances(DISTS.replaceAll("\n", "\r\n")));
});

test("distances counted from an alignment leave out gaps and N, as snp-dists does", () => {
  const aln = ">Reference\nACGTACGTAC\n>A snippy\nACGTACGTAA\n>B\nACGT-CNTAA\n>C\nTCGTACGTAG\n";
  const r = alignmentDistances(aln);
  assert.deepEqual(r.names, ["Reference", "A", "B", "C"]);
  assert.equal(r.d[0][1], 1);
  assert.equal(r.d[1][2], 0);  // (differences only at the gap and the N)
  assert.equal(r.d[0][3], 2);
  assert.equal(r.d[3][0], 2);
  assert.equal(r.d[2][3], 2);
  assert.equal(alignmentDistances(">a\nAC\n>b\nACG\n"), null);
  assert.equal(alignmentDistances(aln, 59), null); // (6 pairs of 10 columns)
  assert.ok(alignmentDistances(aln, 60));
  assert.equal(firstLength(aln), 10);
  assert.equal(firstLength(">x\nAC\nGT\n>y\nAAAA\n"), 4);
  assert.deepEqual(readFasta(">x desc\nac\ngt\n").map((s) => s.seq), ["acgt"]);
});

test("the largest group all within the threshold of each other", () => {
  // A, B, C close to each other; D close to A only; E far from all
  const names = ["A", "B", "C", "D", "E"];
  const d = [
    [0, 2, 3, 4, 90],
    [2, 0, 5, 9, 90],
    [3, 5, 0, 8, 90],
    [4, 9, 8, 0, 90],
    [90, 90, 90, 90, 0],
  ];
  const r = closeGroup({ names, d }, 5);
  assert.deepEqual(r.group.sort(), ["A", "B", "C"]);
  assert.equal(r.widest, 5);
  assert.deepEqual(r.closest, { a: "A", b: "B", d: 2 });
  assert.equal(r.exact, true);
  // a tighter threshold: the closest pair alone (of the pairs within 3, A-B is the tighter)
  assert.deepEqual(closeGroup({ names, d }, 3).group.sort(), ["A", "B"]);
  // none that close
  const none = closeGroup({ names, d }, 1);
  assert.equal(none.group, null);
  assert.deepEqual(none.closest, { a: "A", b: "B", d: 2 });
  // only among the isolates asked for
  assert.deepEqual(closeGroup({ names, d }, 5, ["A", "D", "E"]).group.sort(), ["A", "D"]);
  // a pair is not a group with the third that is close to one of them only
  assert.equal(closeGroup({ names: ["x", "y", "z"], d: [[0, 1, 9], [1, 0, 1], [9, 1, 0]] }, 1).group.length, 2);
});

test("a large close group is found, and a search cut short says so", () => {
  const n = 40;
  const names = Array.from({ length: n }, (_, i) => "s" + i);
  const d = names.map((_, i) => names.map((__, j) => (i === j ? 0 : i < 30 && j < 30 ? 1 : 50)));
  const r = closeGroup({ names, d }, 5);
  assert.equal(r.group.length, 30);
  assert.equal(r.exact, true);
  const cut = closeGroup({ names, d }, 5, null, 3);
  assert.equal(cut.exact, false);
});

test("short labels drop a shared prefix up to a separator", () => {
  assert.deepEqual(shortLabels(["KP-0412", "KP-0415", "KP-0423"]), ["0412", "0415", "0423"]);
  assert.deepEqual(shortLabels(["iso_1", "iso_12"]), ["1", "12"]);
  assert.deepEqual(shortLabels(["alpha", "beta"]), ["alpha", "beta"]);
  assert.deepEqual(shortLabels(["KP-", "KP-1"]), ["KP-", "KP-1"]);
  assert.deepEqual(shortLabels(["one"]), ["one"]);
});
