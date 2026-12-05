// node --test web/js/lib/test/abif.test.mjs
// With a real trace file: ABIF_TEST_FILE=/path/to/x.ab1 node --test ...
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { parseAbif, mottTrim, trimByCalls, trimTrace, meanQuality, callHeights, toFastq } from "../abif.js";
import { dna } from "./helpers.mjs";

// --- a trace file written here, to read back ------------------------------------------------
// (the same layout as an instrument writes: a header, a directory, and the data)
function writeAbif(entries) {
  const head = 128;
  let size = head;
  const blocks = [];
  for (const e of entries) {
    const bytes = e.data;
    if (bytes.length <= 4) blocks.push({ ...e, inline: true });
    else { blocks.push({ ...e, at: size }); size += bytes.length + (bytes.length % 2); }
  }
  const dirAt = size;
  size += entries.length * 28;
  const buf = new Uint8Array(size);
  const v = new DataView(buf.buffer);
  const put4 = (o, s) => { for (let i = 0; i < 4; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  put4(0, "ABIF");
  v.setUint16(4, 101);
  put4(6, "tdir");          // the root entry, as an instrument writes it: at offset 6
  v.setInt32(10, 1);
  v.setInt16(14, 1023);
  v.setInt16(16, 28);
  v.setInt32(18, entries.length);
  v.setInt32(22, entries.length * 28);
  v.setInt32(26, dirAt);
  blocks.forEach((e, i) => {
    const o = dirAt + i * 28;
    put4(o, e.tag);
    v.setInt32(o + 4, e.number);
    v.setInt16(o + 8, e.type);
    v.setInt16(o + 10, e.width);
    v.setInt32(o + 12, e.count);
    v.setInt32(o + 16, e.data.length);
    if (e.inline) buf.set(e.data, o + 20);
    else { v.setInt32(o + 20, e.at); buf.set(e.data, e.at); }
  });
  return buf;
}
const chars = (s) => ({ type: 2, width: 1, count: s.length, data: new Uint8Array([...s].map((c) => c.charCodeAt(0))) });
const pstring = (s) => ({ type: 18, width: 1, count: s.length + 1, data: new Uint8Array([s.length, ...[...s].map((c) => c.charCodeAt(0))]) });
const shorts = (list) => {
  const d = new Uint8Array(list.length * 2);
  const dv = new DataView(d.buffer);
  list.forEach((x, i) => dv.setInt16(i * 2, x));
  return { type: 4, width: 2, count: list.length, data: d };
};
const bytes = (list) => ({ type: 1, width: 1, count: list.length, data: new Uint8Array(list) });

function fakeTrace({ seq = dna(400, 3), order = "GATC", perBase = 12, quality = null } = {}) {
  // a peak of the right channel at every call, with a little in the others
  const n = seq.length * perBase;
  const traces = { G: new Array(n).fill(12), A: new Array(n).fill(10), T: new Array(n).fill(11), C: new Array(n).fill(9) };
  const peaks = [];
  for (let i = 0; i < seq.length; i++) {
    const at = Math.round((i + 0.5) * perBase);
    peaks.push(at);
    for (let d = -3; d <= 3; d++) {
      const height = Math.round(900 * Math.exp(-(d * d) / 3)) + 20;
      const one = traces[seq[i]];
      // a called base is one tall peak; an N is four middling ones, as it looks on a trace
      if (one) one[at + d] = height;
      else for (const ch of Object.values(traces)) ch[at + d] = Math.round(height / 3);
    }
  }
  const qual = quality || Array.from({ length: seq.length }, (_, i) => (i < 20 ? 8 : i > seq.length - 25 ? 6 : 52));
  const entries = [
    { tag: "DATA", number: 9, ...shorts(traces[order[0]]) },
    { tag: "DATA", number: 10, ...shorts(traces[order[1]]) },
    { tag: "DATA", number: 11, ...shorts(traces[order[2]]) },
    { tag: "DATA", number: 12, ...shorts(traces[order[3]]) },
    { tag: "FWO_", number: 1, ...chars(order) },
    { tag: "PBAS", number: 1, ...chars(seq) },
    { tag: "PLOC", number: 1, ...shorts(peaks) },
    { tag: "PCON", number: 1, ...bytes(qual) },
    { tag: "SMPL", number: 1, ...pstring("colony 7") },
    { tag: "MCHN", number: 1, ...pstring("3730xl") },
  ];
  return { file: writeAbif(entries), seq, peaks, qual };
}

test("a trace file is read back as it was written", () => {
  const { file, seq, peaks, qual } = fakeTrace();
  const t = parseAbif(file, "x.ab1");
  assert.equal(t.name, "colony 7");
  assert.equal(t.bases, seq);
  assert.equal(t.length, seq.length);
  assert.deepEqual([...t.peaks], peaks);
  assert.deepEqual([...t.quality], qual);
  assert.equal(t.order, "GATC");
  assert.deepEqual(Object.keys(t.channels).sort(), ["A", "C", "G", "T"]);
  assert.equal(t.run.MCHN, "3730xl");
  // the channel of each called base is the tallest at its peak
  for (const i of [30, 100, 250]) {
    const h = callHeights(t, i);
    assert.equal(h.top, seq[i], `call ${i}`);
    assert.equal(h.second, null, "a clean call has no second peak");
  }
});

test("the channel order is followed, not assumed", () => {
  const { file, seq } = fakeTrace({ order: "ACGT" });
  const t = parseAbif(file);
  assert.equal(t.order, "ACGT");
  for (const i of [5, 60, 300]) assert.equal(callHeights(t, i).top, seq[i]);
});

test("Mott trimming cuts the poor ends and keeps the middle", () => {
  const { file, seq } = fakeTrace();
  const t = parseAbif(file);
  const { start, end } = mottTrim(t.quality);
  assert.ok(start >= 15 && start <= 25, `start ${start}`);
  assert.ok(end >= seq.length - 30 && end <= seq.length - 20, `end ${end}`);
  assert.ok(meanQuality(t.quality, start, end) > 50);
  assert.ok(meanQuality(t.quality) < meanQuality(t.quality, start, end));
  // a trace that is poor throughout keeps nothing
  const bad = parseAbif(fakeTrace({ quality: new Array(400).fill(4) }).file);
  assert.deepEqual(mottTrim(bad.quality), { start: 0, end: 0 });
  // a file with no quality values at all: trimming falls back to the base calls
  const noQ = parseAbif(fakeTrace({ quality: new Array(400).fill(0) }).file);
  assert.equal(noQ.quality, null, "all-zero quality is reported as none");
  const seqNs = "N".repeat(30) + "ACGT".repeat(80) + "N".repeat(40);
  assert.deepEqual(trimByCalls(seqNs), { start: 36, end: 343 }); // the verdict is the window's centre, so it errs inward
  assert.deepEqual(trimTrace(parseAbif(fakeTrace({ seq: seqNs, quality: new Array(seqNs.length).fill(0) }).file)),
    { start: 36, end: 343 });
  // a good one keeps all of it
  const good = parseAbif(fakeTrace({ quality: new Array(400).fill(55) }).file);
  assert.deepEqual(mottTrim(good.quality), { start: 0, end: 400 });
  // FASTQ of the trimmed part
  const fq = toFastq(t, { start, end }).split("\n");
  assert.equal(fq[0], "@colony 7");
  assert.equal(fq[1].length, end - start);
  assert.equal(fq[3].length, end - start);
  assert.equal(fq[3][0], String.fromCharCode(33 + 52));
});

test("files that are not traces are refused clearly", () => {
  assert.throws(() => parseAbif(new Uint8Array(200)), /not a Sanger trace/);
  const { file } = fakeTrace();
  const noBases = file.slice();
  // blank the PBAS tag so the directory no longer offers base calls
  const i = noBases.indexOf(0x50); // "P"
  assert.throws(() => {
    const broken = file.slice();
    const dirAt = new DataView(broken.buffer).getInt32(26);
    for (let e = 0; e < 10; e++) {
      const o = dirAt + e * 28;
      const tag = String.fromCharCode(broken[o], broken[o + 1], broken[o + 2], broken[o + 3]);
      if (tag === "PBAS") broken.set([0x58, 0x58, 0x58, 0x58], o);
    }
    parseAbif(broken);
  }, /no base calls/);
  assert.ok(i > 0);
});

// A real instrument file, when one is to hand. The three in Biopython's test data
// (310.ab1, 3100.ab1, 3730.ab1) were used while writing this; 310.ab1 is one of the
// older files that carry no quality values.
const real = process.env.ABIF_TEST_FILE;
test("a real .ab1 file", { skip: real ? false : "set ABIF_TEST_FILE to a .ab1 file" }, () => {
  const t = parseAbif(fs.readFileSync(real), real.split("/").pop());
  assert.ok(t.length > 100, `${t.length} calls`);
  assert.match(t.bases, /^[ACGTURYSWKMBDHVN]+$/); // real base callers emit IUPAC codes too
  assert.equal(t.peaks.length, t.length);
  assert.ok(t.name.length > 0 && !t.name.includes("\u0000"), `sample name ${JSON.stringify(t.name)}`);
  assert.equal(Object.keys(t.channels).length, 4);
  for (let i = 1; i < t.peaks.length; i++) assert.ok(t.peaks[i] > t.peaks[i - 1], "peaks run along the trace");
  assert.ok(t.peaks[t.peaks.length - 1] <= t.traceLength, "and stay inside it");
  const { start, end } = trimTrace(t);
  assert.ok(end - start > 100, `${end - start} calls kept`);
  if (t.quality) {
    assert.equal(t.quality.length, t.length);
    assert.ok(Math.max(...t.quality) <= 62, "quality values are phred-like");
    assert.ok(meanQuality(t.quality, start, end) > meanQuality(t.quality), "trimming raises the mean quality");
  }
  // the called base is the tallest channel at its peak, through the good stretch
  let agree = 0;
  for (let i = start; i < end; i++) if (callHeights(t, i)?.top === t.bases[i]) agree++;
  assert.ok(agree / (end - start) > 0.9, `${Math.round((100 * agree) / (end - start))}% of calls match the tallest channel`);
});
