// bam.js against the native samtools, on real BAMs from the build cache:
//   node web/js/browser/data/test/bam.test.mjs
//
// For each BAM (Illumina paired-end and nanopore, one or several references), with
// the samtools .bai and with the index built in JavaScript:
//   reads()     the same records as `samtools view` for the region: name, flag,
//               position, MAPQ, CIGAR, mate, TLEN, sequence, qualities, NM/MD
//   pileup()    the per-base counts of `samtools mpileup` (A, C, G, T, N,
//               deletions, insertions) and the depth of `samtools depth -a`
//   coverage()  exact modes equal to binned `samtools depth -a`; the index
//               estimate within its documented tolerance (printed)
//   exportBai() an index samtools itself accepts and answers identically with
// and synthetic cases made with samtools: a read with more than 65535 CIGAR
// operations (CG tag), an unsorted BAM, reads without a position, a record larger
// than a BGZF block, CRAM.
import assert from "node:assert/strict";
import { writeFileSync, readFileSync, statSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { openBam, cigarString, isCram, openCram, CRAM_UNSUPPORTED } from "../bam.js";
import { test, summary, cached, first, blobOf, tmp, run, SAMTOOLS, MAIN } from "./common.mjs";

if (!SAMTOOLS) { console.log("bam.test: no native samtools in the build cache, nothing to compare with: skipped"); process.exit(0); }
const sam = (...args) => run(SAMTOOLS, args);
const dir = tmp();

// --- samtools' answers -----------------------------------------------------------------

function samRecords(text) {
  const out = [];
  for (const line of text.split("\n")) {
    if (!line) continue;
    const f = line.split("\t");
    const rec = { name: f[0], flag: +f[1], start: +f[3] - 1, mapq: +f[4], cigar: f[5], mateRef: f[6], mateStart: +f[7] - 1, tlen: +f[8], seq: f[9], qual: f[10] };
    for (let i = 11; i < f.length; i++) {
      if (f[i].startsWith("NM:i:")) rec.NM = +f[i].slice(5);
      else if (f[i].startsWith("MD:Z:")) rec.MD = f[i].slice(5);
    }
    out.push(rec);
  }
  return out;
}

const region = (chr, s, e) => `${chr}:${s + 1}-${e}`;

function sameRecords(mine, theirs, chr, label) {
  assert.equal(mine.length, theirs.length, `${label}: ${mine.length} records, samtools has ${theirs.length}`);
  for (let i = 0; i < mine.length; i++) {
    const a = mine[i], b = theirs[i];
    const where = `${label} record ${i} (${b.name})`;
    assert.equal(a.name, b.name, where);
    assert.equal(a.flag, b.flag, where);
    assert.equal(a.start, b.start, where);
    assert.equal(a.mapq, b.mapq, where);
    assert.equal(cigarString(a.cigar), b.cigar, where);
    assert.equal(a.mateRef === null ? "*" : a.mateRef === chr ? "=" : a.mateRef, b.mateRef, where);
    assert.equal(a.mateStart, b.mateStart, where);
    assert.equal(a.tlen, b.tlen, where);
    assert.equal(a.seq || "*", b.seq, where);
    const q = a.qual ? Buffer.from(a.qual.map((v) => v + 33)).toString("latin1") : "*";
    assert.equal(q, b.qual, where);
    assert.equal(a.NM, b.NM, where);
    assert.equal(a.MD, b.MD, where);
    assert.equal(a.strand, b.flag & 16 ? "-" : "+", where);
  }
}

// counts per position from `samtools mpileup` (all reads the pileup() defaults keep, no base-quality filter)
function mpileup(bam, chr, s, e, ff = "UNMAP,SECONDARY,QCFAIL,DUP") {
  const n = e - s;
  const c = { A: new Uint32Array(n), C: new Uint32Array(n), G: new Uint32Array(n), T: new Uint32Array(n), N: new Uint32Array(n), del: new Uint32Array(n), ins: new Uint32Array(n) };
  const text = sam("mpileup", "-a", "-A", "-x", "-B", "-Q", "0", "-q", "0", "-d", "0", "--ff", ff, "-r", region(chr, s, e), bam);
  for (const line of text.split("\n")) {
    if (!line) continue;
    const f = line.split("\t");
    const i = +f[1] - 1 - s;
    if (i < 0 || i >= n || f[3] === "0") continue; // (a position without reads has "*" for bases)
    const b = f[4];
    for (let k = 0; k < b.length; k++) {
      const ch = b[k];
      if (ch === "^") { k++; continue; }
      if (ch === "$") continue;
      if (ch === "+" || ch === "-") {
        let num = 0;
        while (b[k + 1] >= "0" && b[k + 1] <= "9") num = num * 10 + +b[++k];
        k += num;
        if (ch === "+") c.ins[i]++;
        continue;
      }
      if (ch === "*" || ch === "#") { c.del[i]++; continue; }
      if (ch === "<" || ch === ">") continue;
      const u = ch.toUpperCase();
      if (u === "A" || u === "C" || u === "G" || u === "T") c[u][i]++;
      else c.N[i]++;
    }
  }
  return c;
}

function samDepth(bam, chr, s, e) {
  const d = new Uint32Array(e - s);
  for (const line of sam("depth", "-a", "-r", region(chr, s, e), bam).split("\n")) {
    if (!line) continue;
    const f = line.split("\t");
    d[+f[1] - 1 - s] = +f[2];
  }
  return d;
}

function binned(d, binCount) {
  const out = new Float32Array(binCount);
  const w = d.length / binCount;
  for (let i = 0; i < binCount; i++) {
    const lo = Math.floor(i * w), hi = Math.max(lo + 1, Math.floor((i + 1) * w));
    let sum = 0;
    for (let k = lo; k < hi && k < d.length; k++) sum += d[k];
    out[i] = sum / (hi - lo);
  }
  return out;
}

const close = (a, b, tol, label) => {
  assert.equal(a.length, b.length, label);
  for (let i = 0; i < a.length; i++) assert.ok(Math.abs(a[i] - b[i]) <= tol * Math.max(1, Math.abs(b[i])), `${label}: bin ${i} is ${a[i]}, expected ${b[i]}`);
};

// --- the real BAMs ---------------------------------------------------------------------

const BAMS = [
  { label: "illumina (bwa mem, 1 reference)", path: cached("test-refasm-node/native/illumina/illumina.bam") },
  { label: "nanopore (minimap2, 1 reference)", path: cached("test-refasm-node/native/ont/ont.bam"), long: true },
  { label: "nanopore, 2 references", path: cached("test-refasm-node/native/options/options.bam"), long: true },
  { label: "snippy snps.bam", path: first(cached("snippy-native/snps.bam"), cached("test-snippy-node/native/sample/snps.bam")) },
  { label: "pol.bam, several contigs, no .bai", path: MAIN && first(join(MAIN, "web/vendor/test-data/pol.bam")), long: true },
];

for (const B of BAMS) {
  if (!B.path) { await test(B.label, () => "skip"); continue; }
  const blob = await blobOf(B.path);
  const baiPath = first(B.path + ".bai");
  // what samtools is given: the BAM itself, or a link to it next to a fresh samtools index
  let S = B.path;
  if (!baiPath) {
    S = join(dir, `noindex-${BAMS.indexOf(B)}.bam`);
    symlinkSync(B.path, S);
    run(SAMTOOLS, ["index", S]);
  }
  let bai = null;
  let built = null;
  let regions = [];

  await test(`${B.label}: open with the samtools .bai`, async () => {
    if (!baiPath) return "skip";
    bai = await openBam(blob, await blobOf(baiPath));
    assert.equal(bai.indexSource, "bai");
    assert.equal(bai.headerText.trim(), sam("view", "-H", "--no-PG", S).trim());
    const stats = sam("idxstats", S).trim().split("\n").map((l) => l.split("\t"));
    for (const [i, r] of bai.refs.entries()) {
      assert.deepEqual([r.name, r.length, r.mapped, r.unmapped], [stats[i][0], +stats[i][1], +stats[i][2], +stats[i][3]]);
    }
    assert.equal(bai.unplaced, +stats[stats.length - 1][3]);
    // only the header was read from the BAM
    assert.ok(bai.bgzf.stats.bytesRead < 1 << 20, `opening read ${bai.bgzf.stats.bytesRead} bytes`);
  });

  await test(`${B.label}: index built in JavaScript`, async () => {
    let calls = 0, last = 0;
    built = await openBam(blob, null, { onProgress: (p) => { calls++; assert.ok(p.fraction >= last); last = p.fraction; } });
    assert.equal(built.indexSource, "built");
    assert.ok(calls > 2 && last === 1, "progress reported");
    const stats = sam("idxstats", S).trim().split("\n").map((l) => l.split("\t"));
    for (const [i, r] of built.refs.entries()) {
      assert.deepEqual([r.name, r.length, r.mapped, r.unmapped], [stats[i][0], +stats[i][1], +stats[i][2], +stats[i][3]]);
    }
    assert.equal(built.unplaced, +stats[stats.length - 1][3]);
  });
  if (!built) continue;

  // regions: both ends of each reference (up to four), places chosen from the depth
  // profile (the deepest 16 kb, a shallow one), a 16 kb boundary, single bases
  const withReads = built.refs.filter((r) => r.mapped > 0);
  for (const r of withReads.slice(0, 4)) {
    const L = r.length;
    regions.push([r.name, 0, Math.min(L, 2000)], [r.name, Math.max(0, L - 2000), L], [r.name, 0, 1], [r.name, L - 1, L]);
    if (L > 40000) {
      const cov = (await built.coverage(r.name, 0, L, Math.ceil(L / 16384))).depth;
      let deep = 0, shallow = 0;
      for (let i = 0; i < cov.length - 1; i++) { if (cov[i] > cov[deep]) deep = i; if (cov[i] < cov[shallow]) shallow = i; }
      const mid = Math.floor(L / 2);
      regions.push([r.name, deep * 16384 + 3000, deep * 16384 + 13000], [r.name, shallow * 16384, shallow * 16384 + 5000],
        [r.name, 16384 - 150, 16384 + 150], [r.name, mid, mid + 10000], [r.name, mid + 131072 - 1, mid + 131072], [r.name, 1048576 - 500, Math.min(L, 1048576 + 500)]);
      if (L > 400000) regions.push([r.name, mid - 50000, mid + 50000]);
    } else regions.push([r.name, 0, L]);
  }
  regions = regions.map(([chr, s, e]) => [chr, Math.max(0, s), Math.min(e, built.refs.find((r) => r.name === chr).length)]).filter(([, s, e]) => e > s);

  for (const [kind, bam] of [["bai", bai], ["built index", built]]) {
    if (!bam) continue;
    await test(`${B.label}: reads() = samtools view, ${regions.length} regions, ${kind}`, async () => {
      let n = 0;
      for (const [chr, s, e] of regions) {
        const theirs = samRecords(sam("view", S, region(chr, s, e)));
        const mine = await bam.reads(chr, s, e, { withQual: true });
        sameRecords(mine, theirs, chr, `${region(chr, s, e)} [${kind}]`);
        assert.equal(mine.total, theirs.length);
        assert.equal(mine.downsampled, false);
        for (const r of mine) assert.ok(r.end > s && r.start < e && r.end > r.start);
        n += mine.length;
      }
      return `${n} records`;
    });
  }

  const bam = bai || built;
  const deepRegion = regions.find(([, s, e]) => e - s === 10000) || regions[0];

  await test(`${B.label}: a region query reads only that part of the file`, async () => {
    const fresh = await openBam(blob, baiPath ? await blobOf(baiPath) : new Blob([built.exportBai()]));
    const before = fresh.bgzf.stats.bytesRead;
    const [chr, s, e] = deepRegion;
    await fresh.reads(chr, s, e);
    const used = fresh.bgzf.stats.bytesRead - before;
    const size = statSync(B.path).size;
    assert.ok(used < size / 20, `${used} of ${size} bytes read for a 10 kb window`);
    return `${(used / 1024).toFixed(0)} KB of ${(size / 1048576).toFixed(0)} MB`;
  });

  await test(`${B.label}: minMapq, excludeFlags, withSeq:false`, async () => {
    const [chr, s, e] = deepRegion;
    const theirs = samRecords(sam("view", "-q", "30", "-F", "0x900", S, region(chr, s, e)));
    const mine = await bam.reads(chr, s, e, { minMapq: 30, excludeFlags: 0x900, withQual: true });
    sameRecords(mine, theirs, chr, "filtered");
    const bare = await bam.reads(chr, s, e, { withSeq: false });
    assert.ok(bare.length > 0 && bare.every((r) => r.seq === undefined && r.qual === undefined));
  });

  await test(`${B.label}: maxReads downsampling`, async () => {
    const [chr, s, e] = deepRegion;
    const all = await bam.reads(chr, s, e, { withSeq: false });
    const max = Math.max(5, Math.floor(all.length / 7));
    const some = await bam.reads(chr, s, e, { withSeq: false, maxReads: max });
    const again = await bam.reads(chr, s, e, { withSeq: false, maxReads: max });
    assert.equal(some.total, all.length);
    assert.equal(some.downsampled, true);
    assert.ok(some.length >= max && some.length <= max + 8, `${some.length} kept for maxReads ${max}`);
    assert.deepEqual(some.map((r) => r.name + r.flag), again.map((r) => r.name + r.flag));
    // a subset in file order, and all alignments of a kept read name are kept
    const kept = new Set(some.map((r) => r.name));
    assert.deepEqual(some.map((r) => r.name + "/" + r.flag + "/" + r.start), all.filter((r) => kept.has(r.name)).map((r) => r.name + "/" + r.flag + "/" + r.start));
    // spread over the window: each quarter keeps some
    const q = [0, 0, 0, 0];
    for (const r of some) q[Math.min(3, Math.max(0, Math.floor((Math.max(r.start, s) - s) / (e - s) * 4)))]++;
    if (all.length > 400) assert.ok(q.every((v) => v > 0), `quarters ${q}`);
    const enough = await bam.reads(chr, s, e, { withSeq: false, maxReads: all.length + 10 });
    assert.equal(enough.length, all.length);
    assert.equal(enough.downsampled, false);
    return `${all.length} -> ${some.length}`;
  });

  await test(`${B.label}: withTags`, async () => {
    const [chr, s, e] = deepRegion;
    const lines = sam("view", S, region(chr, s, e)).split("\n").filter(Boolean).slice(0, 300);
    const mine = await bam.reads(chr, s, e, { withTags: true, withSeq: false });
    for (const [i, line] of lines.entries()) {
      const tags = {};
      for (const t of line.split("\t").slice(11)) {
        const [, k, ty, v] = /^(..):(.):(.*)$/.exec(t);
        tags[k] = ty === "i" ? +v : ty === "f" ? Math.fround(+v) : ty === "B" ? v.split(",").slice(1).map(Number) : v;
      }
      const got = { ...mine[i].tags };
      for (const k of Object.keys(got)) if (typeof got[k] === "number" && !Number.isInteger(got[k])) { got[k] = +got[k].toPrecision(6); tags[k] = +tags[k].toPrecision(6); }
      assert.deepEqual(got, tags, `tags of ${mine[i].name}`);
    }
  });

  await test(`${B.label}: pileup() = samtools mpileup and depth -a`, async () => {
    let n = 0;
    for (const [chr, s, e] of regions.filter(([, s, e]) => e - s <= 20000)) {
      const mine = await bam.pileup(chr, s, e);
      const theirs = mpileup(S, chr, s, e);
      for (const k of ["A", "C", "G", "T", "N", "del", "ins"]) assert.deepEqual(mine[k], theirs[k], `${k} over ${region(chr, s, e)}`);
      assert.deepEqual(mine.depth, samDepth(S, chr, s, e), `depth over ${region(chr, s, e)}`);
      n += e - s;
    }
    return `${n} positions`;
  });

  await test(`${B.label}: coverage() exact modes = binned samtools depth -a`, async () => {
    for (const [chr, s, e] of regions.filter(([, s, e]) => e - s >= 2000)) {
      const want = samDepth(S, chr, s, e);
      for (const bins of [1, 7, 200, e - s]) {
        const fromProfile = await built.coverage(chr, s, e, bins);
        assert.equal(fromProfile.method, "profile");
        assert.equal(fromProfile.exact, true);
        close(fromProfile.depth, binned(want, bins), 1e-5, `profile ${region(chr, s, e)} / ${bins}`);
        if (bai) {
          const fromReads = await bai.coverage(chr, s, e, bins, { mode: "exact" });
          assert.equal(fromReads.method, "reads");
          close(fromReads.depth, binned(want, bins), 1e-5, `reads ${region(chr, s, e)} / ${bins}`);
        }
      }
    }
  });

  await test(`${B.label}: coverage() estimated from the index, against the exact profile`, async () => {
    if (!bai) return "skip";
    const out = [];
    for (const r of withReads.slice(0, 2)) {
      if (r.length < 500000) continue;
      const before = bai.bgzf.stats.bytesRead;
      for (const size of [16384, 131072]) {
        const bins = Math.floor(r.length / size);
        const span = bins * size;
        const est = await bai.coverage(r.name, 0, span, bins, { mode: "estimate" });
        assert.equal(est.exact, false);
        assert.equal(est.method, "index");
        const exact = (await built.coverage(r.name, 0, span, bins)).depth;
        const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
        const err = Array.from(est.depth, (v, i) => Math.abs(v - exact[i]) / Math.max(1, exact[i])).sort((a, b) => a - b);
        const level = mean(est.depth) / mean(exact);
        const med = err[err.length >> 1], p90 = err[Math.floor(err.length * 0.9)];
        out.push(`${size / 1024} kb bins: mean x${level.toFixed(3)}, median error ${(med * 100).toFixed(1)}%, 90th percentile ${(p90 * 100).toFixed(1)}%`);
        // the documented tolerance
        assert.ok(Math.abs(level - 1) < 0.05, `level x${level}`);
        if (!B.long) assert.ok(med < 0.05 && p90 < 0.1, `median error ${med}`);
        else assert.ok(size === 16384 ? med < 0.25 : med < 0.06, `median error ${med}`);
      }
      const auto = await bai.coverage(r.name, 0, r.length, 800);
      assert.equal(auto.method, "index");
      out.push(`${((bai.bgzf.stats.bytesRead - before) / 1024).toFixed(0)} KB read`);
    }
    return out.join("; ");
  });

  await test(`${B.label}: buildProfile() with a .bai gives the same depth as the index build`, async () => {
    if (!bai) return "skip";
    const fresh = await openBam(blob, await blobOf(baiPath));
    const r = withReads[withReads.length - 1];
    let last = 0;
    await fresh.buildProfile(r.name, { onProgress: (f) => { assert.ok(f >= last); last = f; } });
    assert.equal(fresh.hasProfile(r.name), true);
    assert.equal(last, 1);
    const a = await fresh.coverage(r.name, 0, r.length, 1000);
    const b = await built.coverage(r.name, 0, r.length, 1000);
    assert.equal(a.method, "profile");
    assert.deepEqual(a.depth, b.depth);
  });

  await test(`${B.label}: exportBai() is an index samtools accepts`, async () => {
    const out = join(dir, "exported.bai");
    writeFileSync(out, built.exportBai());
    for (const [chr, s, e] of regions.slice(0, 12)) {
      assert.equal(sam("view", "-X", S, out, region(chr, s, e)), sam("view", S, region(chr, s, e)), region(chr, s, e));
    }
    const again = await openBam(blob, new Blob([readFileSync(out)]));
    assert.deepEqual(again.refs, built.refs);
    assert.equal(again.unplaced, built.unplaced);
  });

  bai?.close();
  built.close();
}

// --- synthetic cases -------------------------------------------------------------------

const header = "@HD\tVN:1.6\tSO:coordinate\n@SQ\tSN:chrA\tLN:500000\n@SQ\tSN:chrB\tLN:3000\n@SQ\tSN:empty\tLN:1000\n";
const rnd = (() => { let s = 12345; return () => (s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff; })();
const randomSeq = (n) => { let s = ""; for (let i = 0; i < n; i++) s += "ACGT"[Math.floor(rnd() * 4)]; return s; };

await test("a read with more than 65535 CIGAR operations (CG tag), larger than a BGZF block", async () => {
  // 70,001 operations: 1M1I1M1D... over 140 kb of read
  const ops = [];
  let qlen = 0;
  for (let i = 0; i < 35000; i++) { ops.push("2M", i % 2 ? "1I" : "1D"); qlen += 2 + (i % 2 ? 1 : 0); }
  ops.push("5M"); qlen += 5;
  const lines = [
    `short1\t0\tchrA\t100\t60\t50M\t*\t0\t0\t${randomSeq(50)}\t${"I".repeat(50)}\tNM:i:0`,
    `long\t0\tchrA\t1000\t60\t${ops.join("")}\t*\t0\t0\t${randomSeq(qlen)}\t${"5".repeat(qlen)}\tNM:i:3\tXX:Z:hello`,
    `short2\t16\tchrA\t90000\t20\t10S40M\t*\t0\t0\t${randomSeq(50)}\t*`,
    `inB\t0\tchrB\t2990\t60\t11M\t*\t0\t0\t${randomSeq(11)}\t${"F".repeat(11)}`,
  ];
  const path = join(dir, "cg.bam");
  run(SAMTOOLS, ["view", "-b", "-o", path, "-"], { input: header + lines.join("\n") + "\n" });
  run(SAMTOOLS, ["index", path]);
  const blob = await blobOf(path);
  for (const idx of [await blobOf(path + ".bai"), null]) {
    const bam = await openBam(blob, idx);
    for (const [chr, s, e] of [["chrA", 0, 500000], ["chrA", 50000, 50010], ["chrA", 99, 100], ["chrB", 0, 3000], ["chrB", 2999, 3000], ["empty", 0, 1000]]) {
      const mine = await bam.reads(chr, s, e, { withQual: true, withTags: true });
      sameRecords(mine, samRecords(sam("view", path, region(chr, s, e))), chr, region(chr, s, e));
    }
    const long = (await bam.reads("chrA", 50000, 50010, { withTags: true }))[0];
    assert.equal(long.cigar.length, 70001);
    assert.deepEqual(long.tags, { NM: 3, XX: "hello" });
    assert.equal(long.end, 1000 - 1 + 35000 * 2 + 17500 + 5);
    const mine = await bam.pileup("chrA", 60000, 60400);
    const theirs = mpileup(path, "chrA", 60000, 60400);
    for (const k of ["A", "C", "G", "T", "N", "del", "ins"]) assert.deepEqual(mine[k], theirs[k], k);
    assert.deepEqual((await bam.coverage("chrA", 60000, 60400, 400, { mode: "exact" })).depth, Float32Array.from(samDepth(path, "chrA", 60000, 60400)));
    assert.deepEqual(bam.refs.map((r) => r.mapped), [3, 1, 0]);
  }
});

await test("reads without a position, placed unmapped mates, secondary and supplementary", async () => {
  const s50 = randomSeq(50);
  const lines = [
    `pair1\t73\tchrA\t500\t60\t50M\t=\t500\t0\t${s50}\t${"I".repeat(50)}`,
    `pair1\t133\tchrA\t500\t0\t*\t=\t500\t0\t${randomSeq(50)}\t${"#".repeat(50)}`,
    `split\t0\tchrA\t520\t60\t30M20S\t*\t0\t0\t${s50}\t${"I".repeat(50)}\tSA:Z:chrB,10,+,30S20M,60,0;`,
    `multi\t256\tchrA\t530\t0\t50M\t*\t0\t0\t*\t*`,
    `dup\t1024\tchrA\t540\t60\t50M\t*\t0\t0\t${s50}\t${"I".repeat(50)}`,
    `split\t2048\tchrB\t10\t60\t30H20M\t*\t0\t0\t${s50.slice(30)}\t${"I".repeat(20)}`,
    `nowhere1\t4\t*\t0\t0\t*\t*\t0\t0\t${s50}\t${"I".repeat(50)}`,
    `nowhere2\t4\t*\t0\t0\t*\t*\t0\t0\t${s50}\t${"I".repeat(50)}`,
  ];
  const path = join(dir, "flags.bam");
  run(SAMTOOLS, ["view", "-b", "-o", path, "-"], { input: header + lines.join("\n") + "\n" });
  run(SAMTOOLS, ["index", path]);
  const blob = await blobOf(path);
  for (const idx of [await blobOf(path + ".bai"), null]) {
    const bam = await openBam(blob, idx);
    assert.equal(bam.unplaced, 2);
    assert.deepEqual([bam.refs[0].mapped, bam.refs[0].unmapped], [4, 1]);
    for (const [chr, s, e] of [["chrA", 0, 1000], ["chrA", 499, 500], ["chrA", 500, 501], ["chrB", 0, 100]]) {
      sameRecords(await bam.reads(chr, s, e, { withQual: true }), samRecords(sam("view", path, region(chr, s, e))), chr, region(chr, s, e));
    }
    const unmappedMate = (await bam.reads("chrA", 499, 500)).find((r) => r.flag & 4);
    assert.deepEqual([unmappedMate.start, unmappedMate.end, unmappedMate.cigar.length], [499, 500, 0]);
    // depth leaves out the secondary and duplicate alignments, like samtools
    assert.deepEqual((await bam.pileup("chrA", 480, 620)).depth, samDepth(path, "chrA", 480, 620));
    assert.deepEqual((await bam.coverage("chrA", 480, 620, 140)).depth, Float32Array.from(samDepth(path, "chrA", 480, 620)));
    const everything = await bam.pileup("chrA", 480, 620, { excludeFlags: 4 });
    const all = mpileup(path, "chrA", 480, 620, "UNMAP");
    for (const k of ["A", "C", "G", "T", "N", "del", "ins"]) assert.deepEqual(everything[k], all[k], k);
    assert.equal(everything.depth[70], 2);
    assert.equal(everything.N[70], 1); // the secondary alignment stores no sequence
  }
});

await test("an unsorted BAM without an index is refused with a clear message", async () => {
  const lines = [
    `b\t0\tchrA\t9000\t60\t20M\t*\t0\t0\t${randomSeq(20)}\t*`,
    `a\t0\tchrA\t100\t60\t20M\t*\t0\t0\t${randomSeq(20)}\t*`,
  ];
  const path = join(dir, "unsorted.bam");
  run(SAMTOOLS, ["view", "-b", "-o", path, "-"], { input: header.replace("coordinate", "unsorted") + lines.join("\n") + "\n" });
  await assert.rejects(openBam(await blobOf(path)), /not sorted by coordinate.*samtools sort/);
});

await test("CRAM, SAM text, a foreign index, an unknown reference, abort", async () => {
  const cram = new Blob([Buffer.from("CRAM\x03\x00 and the rest")]);
  assert.equal(await isCram(cram), true);
  await assert.rejects(openBam(cram), (e) => e.code === "CRAM_UNSUPPORTED" && e.message === CRAM_UNSUPPORTED);
  await assert.rejects(openCram(cram), (e) => e.code === "CRAM_UNSUPPORTED");
  await assert.rejects(openBam(new Blob([header])), /SAM text file/);
  await assert.rejects(openBam(new Blob(["not a bam at all, just some text"])), /not a BAM/);
  const path = join(dir, "cg.bam");
  const bam = await openBam(await blobOf(path), await blobOf(path + ".bai"));
  await assert.rejects(bam.reads("nope", 0, 10), /no reference sequence named "nope"/);
  const foreign = new Blob([Buffer.from([66, 65, 73, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])]); // a BAI for one reference
  await assert.rejects(openBam(await blobOf(path), foreign), /belongs to another file/);
  const ctl = new AbortController();
  ctl.abort();
  await assert.rejects(bam.reads("chrA", 0, 500000, { signal: ctl.signal }), (e) => e.name === "AbortError");
  // an index that is not a BAI is not used, and says so
  const csi = join(dir, "cg.bam.csi");
  run(SAMTOOLS, ["index", "-c", "-o", csi, path]);
  const viaCsi = await openBam(await blobOf(path), await blobOf(csi));
  assert.equal(viaCsi.indexSource, "built");
  assert.equal(viaCsi.warnings.length, 1);
  assert.equal((await viaCsi.reads("chrA", 0, 500000)).length, 3);
});

summary("bam.test");
