// BAM alignments read from a local Blob by region, with a BAI index that is either
// given or built here by scanning the file once. No DOM, no dependencies; runs in
// the page, in a Web Worker and under Node. Only the BGZF blocks a query needs are
// read from the Blob (see bgzf.js), so the size of the BAM does not matter.
//
// All coordinates are 0-based, half-open [start, end).
//
//   const bam = await openBam(bamBlob, baiBlob?, opts?)
//     opts: { onProgress({ phase: "index", done, total, fraction }), signal,
//             cacheBytes (inflated-block cache, default 48 MB),
//             profile (default true: when the index is built here, the exact
//             per-base depth is collected in the same pass) }
//     Without baiBlob (or with an index that is not a BAI, e.g. .csi, which adds an
//     entry to bam.warnings) the BAM is scanned once to build the index; it must be
//     sorted by coordinate, and the error says so when it is not.
//
//   bam.refs          [{ name, length, mapped, unmapped }]  (mapped/unmapped: read
//                     counts from the index, null when the index has no such stats)
//   bam.headerText    the SAM header
//   bam.indexSource   "bai" | "built"
//   bam.unplaced      number of reads with no position (null if the index lacks it)
//   bam.warnings      [string]
//   bam.exportBai()   -> Uint8Array, a .bai for this BAM (to save next to it)
//
//   await bam.reads(refName, start, end, opts?) -> Array of records, in file order,
//     exactly the alignments `samtools view bam ref:start+1-end` prints.
//     opts: { maxReads, minMapq = 0, excludeFlags = 0, withSeq = true,
//             withQual = withSeq, withTags = false, signal }
//     The array also carries  .total (alignments that passed the filters) and
//     .downsampled (true when maxReads cut it down). Downsampling keeps the
//     maxReads alignments whose read-name hash is smallest: deterministic, spread
//     over the window in proportion to depth, mates and split reads stay together
//     (so the result can exceed maxReads by the few that tie), and mostly the same
//     reads survive when the window moves.
//     record: {
//       name, flag, start, end, mapq, strand ("+" | "-"),
//       cigar: Uint32Array, one element per operation, packed as in BAM:
//              length << 4 | op, op being the index in "MIDNSHP=X" (CIGAR_OPS).
//              cigarString(cigar) gives the text. Long CIGARs stored in the CG tag
//              (more than 65535 operations) are already restored here.
//       seq: string ("" when the BAM stores none), qual: Uint8Array of phred values
//              or null; both absent with withSeq / withQual false
//       mateRef (name or null), mateStart (-1 when none), tlen,
//       NM (number) and MD (string) when the read has those tags,
//       tags: { XX: value, ... } all tags, only with withTags
//     }
//     end is start + the reference length of the CIGAR; reads flagged unmapped but
//     placed (next to their mate) and reads without a CIGAR have end = start + 1.
//
//   await bam.pileup(refName, start, end, opts?) -> { start, end, A, C, G, T, N,
//       del, ins, depth }   Uint32Array(end - start) each. EXACT, from the reads.
//     A..N: reads showing that base at the position; del: reads with the position
//     deleted (CIGAR D); ins: reads with an insertion between this position and
//     the next; depth = A+C+G+T+N (what `samtools depth -a` prints; deletions and
//     N skips are not counted). Meant for windows up to about 20 kb (it reads
//     every alignment over the window; nothing stops a larger one).
//     opts: { minMapq = 0, minBaseQ = 0, excludeFlags = 0x704 (unmapped, secondary,
//             QC-fail, duplicate: the samtools defaults), signal }
//
//   await bam.coverage(refName, start, end, binCount, opts?) ->
//       { depth: Float32Array(binCount), exact, method, binSize }
//     Mean depth (as defined for pileup().depth, flags 0x704 excluded) in binCount
//     equal bins over [start, end).
//     opts: { mode: "auto" | "exact" | "estimate", signal, onProgress(fraction) }
//     method says how it was computed:
//       "profile"  EXACT. From the per-base depth of the whole reference, held in
//                  memory (4 bytes per base; for references over 64 Mb the depth is
//                  kept per 2^k bases and bins are exact only to that step). The
//                  profile exists after a JS index build, or after
//                  bam.buildProfile(refName?, { onProgress, signal }), which reads
//                  the whole reference's alignments once.
//       "reads"    EXACT. Computed from the alignments over the window.
//       "index"    ESTIMATED from the BAI alone plus about 2 MB of sampled
//                  alignments, without reading the window: the bytes each index bin
//                  holds are turned into bases and spread over the bin's span, and
//                  the total is set from the size of the reference's part of the
//                  file. The resolution is 16 kb at best (finer bins repeat the
//                  16 kb value). Measured against the exact depth on E. coli BAMs
//                  (bam.test.mjs prints it): the mean over a reference within 2%;
//                  short reads, per 16 kb bin: median error 2%, 90% of bins within
//                  5%; nanopore reads, where most alignments sit in the 128 kb and
//                  1 Mb index bins: per 16 kb bin median 10-13%, 90% within 30%,
//                  per 128 kb bin median 1-2%, 90% within 5%. So with long reads it
//                  is a smoothed curve: right level, local peaks and dips flattened.
//                  A dip to zero narrower than 16 kb never shows in an estimate.
//     "auto" (default): the profile when there is one; else exact from the reads
//     when the window's alignments are under about 6 MB of file; else the index
//     estimate. "exact" builds the profile for windows over 1 Mb.
//     bam.hasProfile(refName) tells whether coverage() is exact everywhere.
//
//   bam.close()       drops the caches
//
// CRAM is not supported: isCram(blob) detects it, and openBam / openCram reject
// with an Error whose code is "CRAM_UNSUPPORTED" and whose message is
// CRAM_UNSUPPORTED (a sentence for the user).

import { BgzfReader, voff, voffC, voffU } from "./bgzf.js";

export const CIGAR_OPS = "MIDNSHP=X";
export const CRAM_UNSUPPORTED = "CRAM files are not supported here: the reads are stored as differences from a reference and need a CRAM decoder. Convert it to BAM first (samtools view -b -T reference.fasta -o reads.bam reads.cram).";

export const FLAG = { PAIRED: 1, PROPER_PAIR: 2, UNMAPPED: 4, MATE_UNMAPPED: 8, REVERSE: 16, MATE_REVERSE: 32, READ1: 64, READ2: 128, SECONDARY: 256, QC_FAIL: 512, DUPLICATE: 1024, SUPPLEMENTARY: 2048 };
const DEPTH_EXCLUDE = 0x704;

/** The text of a packed CIGAR ("*" when empty). */
export function cigarString(cigar) {
  if (!cigar || !cigar.length) return "*";
  let s = "";
  for (let i = 0; i < cigar.length; i++) s += (cigar[i] >>> 4) + CIGAR_OPS[cigar[i] & 15];
  return s;
}

export async function isCram(blob) {
  const b = new Uint8Array(await blob.slice(0, 4).arrayBuffer());
  return b[0] === 67 && b[1] === 82 && b[2] === 65 && b[3] === 77;
}

function cramError() {
  const e = new Error(CRAM_UNSUPPORTED);
  e.code = "CRAM_UNSUPPORTED";
  return e;
}

export async function openCram() { throw cramError(); }

// --- small helpers ---------------------------------------------------------------------

const latin1 = new TextDecoder("latin1");
function ascii(b, from, to) {
  if (to - from > 512) return latin1.decode(b.subarray(from, to));
  let s = "";
  for (let i = from; i < to; i++) s += String.fromCharCode(b[i]);
  return s;
}

// 4-bit base codes "=ACMGRSVTWYHKDBN" as two ASCII characters per byte
const SEQ_CODES = "=ACMGRSVTWYHKDBN";
const SEQ_HI = new Uint8Array(256);
const SEQ_LO = new Uint8Array(256);
for (let i = 0; i < 256; i++) { SEQ_HI[i] = SEQ_CODES.charCodeAt(i >> 4); SEQ_LO[i] = SEQ_CODES.charCodeAt(i & 15); }
// 4-bit code -> pileup row (A 0, C 1, G 2, T 3, anything else 4)
const BASE_ROW = new Uint8Array(16).fill(4);
BASE_ROW[1] = 0; BASE_ROW[2] = 1; BASE_ROW[4] = 2; BASE_ROW[8] = 3;

let seqScratch = new Uint8Array(1024);
function decodeSeq(b, at, n) {
  if (!n) return "";
  if (seqScratch.length < n + 1) seqScratch = new Uint8Array(n * 2);
  const out = seqScratch;
  const bytes = (n + 1) >> 1;
  for (let i = 0, o = 0; i < bytes; i++) { const v = b[at + i]; out[o++] = SEQ_HI[v]; out[o++] = SEQ_LO[v]; }
  return latin1.decode(out.subarray(0, n));
}

const reg2bin = (beg, end) => {
  --end;
  if (beg >> 14 === end >> 14) return 4681 + (beg >> 14);
  if (beg >> 17 === end >> 17) return 585 + (beg >> 17);
  if (beg >> 20 === end >> 20) return 73 + (beg >> 20);
  if (beg >> 23 === end >> 23) return 9 + (beg >> 23);
  if (beg >> 26 === end >> 26) return 1 + (beg >> 26);
  return 0;
};

function reg2bins(beg, end) {
  const out = [0];
  --end;
  for (let k = 1 + (beg >> 26); k <= 1 + (end >> 26); k++) out.push(k);
  for (let k = 9 + (beg >> 23); k <= 9 + (end >> 23); k++) out.push(k);
  for (let k = 73 + (beg >> 20); k <= 73 + (end >> 20); k++) out.push(k);
  for (let k = 585 + (beg >> 17); k <= 585 + (end >> 17); k++) out.push(k);
  for (let k = 4681 + (beg >> 14); k <= 4681 + (end >> 14); k++) out.push(k);
  return out;
}

const BIN_LEVELS = [[4681, 14], [585, 17], [73, 20], [9, 23], [1, 26], [0, 29]];
const PSEUDO_BIN = 37450;
const MAX_POS = 2 ** 29;

// Reference length of the CIGAR at b[at] (n operations).
function cigarRefLen(dv, at, n) {
  let len = 0;
  for (let i = 0; i < n; i++) {
    const c = dv.getUint32(at + 4 * i, true);
    const op = c & 15;
    if (op === 0 || op === 2 || op === 3 || op === 7 || op === 8) len += c >>> 4;
  }
  return len;
}

// The offset of an aux tag's value (after the type byte) in b[from, to), or -1; also walks all tags.
function auxSkip(b, dv, p) {
  // p at the type byte; returns the offset after the value
  const t = b[p];
  switch (t) {
    case 65: case 99: case 67: return p + 2; // A c C
    case 115: case 83: return p + 3; // s S
    case 105: case 73: case 102: return p + 5; // i I f
    case 100: return p + 9; // d
    case 90: case 72: { let q = p + 1; while (b[q]) q++; return q + 1; } // Z H
    case 66: { // B
      const sub = b[p + 1];
      const n = dv.getUint32(p + 2, true);
      const w = sub === 99 || sub === 67 ? 1 : sub === 115 || sub === 83 ? 2 : 4;
      return p + 6 + n * w;
    }
    default: throw new Error(`unknown tag type '${String.fromCharCode(t)}' in a BAM record`);
  }
}

function auxValue(b, dv, p) {
  const t = b[p];
  switch (t) {
    case 65: return String.fromCharCode(b[p + 1]);
    case 99: return dv.getInt8(p + 1);
    case 67: return b[p + 1];
    case 115: return dv.getInt16(p + 1, true);
    case 83: return dv.getUint16(p + 1, true);
    case 105: return dv.getInt32(p + 1, true);
    case 73: return dv.getUint32(p + 1, true);
    case 102: return dv.getFloat32(p + 1, true);
    case 100: return dv.getFloat64(p + 1, true);
    case 90: case 72: { let q = p + 1; while (b[q]) q++; return ascii(b, p + 1, q); }
    case 66: {
      const sub = b[p + 1];
      const n = dv.getUint32(p + 2, true);
      const out = new Array(n);
      for (let i = 0, q = p + 6; i < n; i++) {
        switch (sub) {
          case 99: out[i] = dv.getInt8(q); q += 1; break;
          case 67: out[i] = b[q]; q += 1; break;
          case 115: out[i] = dv.getInt16(q, true); q += 2; break;
          case 83: out[i] = dv.getUint16(q, true); q += 2; break;
          case 105: out[i] = dv.getInt32(q, true); q += 4; break;
          case 73: out[i] = dv.getUint32(q, true); q += 4; break;
          default: out[i] = dv.getFloat32(q, true); q += 4;
        }
      }
      return out;
    }
    default: return null;
  }
}

// Where a record's CIGAR really is: normally after the read name, but for a read
// with more than 65535 operations it is the CG:B:I tag, behind a placeholder
// <read length>S<reference length>N. Sets CIG_AT / CIG_N.
let CIG_AT = 0;
let CIG_N = 0;
function locateCigar(b, dv, at, len) {
  let n = dv.getUint16(at + 12, true);
  let cigarAt = at + 32 + b[at + 8];
  if (n === 2) {
    const lSeq = dv.getInt32(at + 16, true);
    const c0 = dv.getUint32(cigarAt, true);
    if ((c0 & 15) === 4 && (c0 >>> 4) === lSeq && (dv.getUint32(cigarAt + 4, true) & 15) === 3) {
      for (let p = cigarAt + 8 + ((lSeq + 1) >> 1) + lSeq, e = at + len; p + 3 <= e;) {
        if (b[p] === 67 && b[p + 1] === 71 && b[p + 2] === 66 && b[p + 3] === 73) { n = dv.getUint32(p + 4, true); cigarAt = p + 8; break; }
        p = auxSkip(b, dv, p + 2);
      }
    }
  }
  CIG_AT = cigarAt;
  CIG_N = n;
}

const u64 = (dv, p) => dv.getUint32(p, true) + dv.getUint32(p + 4, true) * 4294967296;

// --- the BAI ---------------------------------------------------------------------------

function parseBai(buf, nRef) {
  const b = new Uint8Array(buf);
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  if (!(b[0] === 66 && b[1] === 65 && b[2] === 73 && b[3] === 1)) return null;
  const n = dv.getInt32(4, true);
  if (n !== nRef) throw new Error(`the index is for a BAM with ${n} reference sequences, this one has ${nRef}: it belongs to another file`);
  let p = 8;
  const refs = [];
  for (let r = 0; r < n; r++) {
    const nBin = dv.getInt32(p, true); p += 4;
    const bins = new Map();
    let mapped = null, unmapped = null;
    for (let i = 0; i < nBin; i++) {
      const bin = dv.getUint32(p, true);
      const nChunk = dv.getInt32(p + 4, true);
      p += 8;
      if (bin === PSEUDO_BIN) {
        if (nChunk >= 2) { mapped = u64(dv, p + 16); unmapped = u64(dv, p + 24); }
        p += 16 * nChunk;
        continue;
      }
      const chunks = new Float64Array(nChunk * 2);
      for (let k = 0; k < nChunk * 2; k++, p += 8) {
        // a virtual offset: 48 bits of file offset, 16 of offset in the block
        chunks[k] = dv.getUint32(p, true) + dv.getUint32(p + 4, true) * 4294967296;
      }
      bins.set(bin, chunks);
    }
    const nIntv = dv.getInt32(p, true); p += 4;
    const linear = new Float64Array(nIntv);
    for (let i = 0; i < nIntv; i++, p += 8) linear[i] = u64(dv, p);
    refs.push(nBin || nIntv ? finishRef({ bins, linear, mapped, unmapped }) : null);
  }
  const unplaced = p + 8 <= b.length ? u64(dv, p) : null;
  return { refs, unplaced };
}

function finishRef(r) {
  let beg = Infinity, end = 0;
  for (const chunks of r.bins.values()) {
    for (let i = 0; i < chunks.length; i += 2) { if (chunks[i] < beg) beg = chunks[i]; if (chunks[i + 1] > end) end = chunks[i + 1]; }
  }
  r.beg = beg; r.end = end;
  return r;
}

function writeBai(index) {
  let size = 8 + 8;
  for (const r of index.refs) {
    size += 8;
    if (!r) continue;
    for (const c of r.bins.values()) size += 8 + c.length * 8;
    size += 8 + 32 + r.linear.length * 8;
  }
  const out = new Uint8Array(size);
  const dv = new DataView(out.buffer);
  let p = 0;
  const w64 = (v) => { dv.setUint32(p, v % 4294967296, true); dv.setUint32(p + 4, Math.floor(v / 4294967296), true); p += 8; };
  out.set([66, 65, 73, 1]); p = 4;
  dv.setInt32(p, index.refs.length, true); p += 4;
  for (const r of index.refs) {
    if (!r) { p += 8; continue; }
    dv.setInt32(p, r.bins.size + 1, true); p += 4;
    for (const [bin, c] of [...r.bins].sort((a, b) => a[0] - b[0])) {
      dv.setUint32(p, bin, true); dv.setInt32(p + 4, c.length / 2, true); p += 8;
      for (let i = 0; i < c.length; i++) w64(c[i]);
    }
    dv.setUint32(p, PSEUDO_BIN, true); dv.setInt32(p + 4, 2, true); p += 8;
    w64(r.beg); w64(r.end); w64(r.mapped || 0); w64(r.unmapped || 0);
    dv.setInt32(p, r.linear.length, true); p += 4;
    for (let i = 0; i < r.linear.length; i++) w64(r.linear[i]);
  }
  w64(index.unplaced || 0);
  return out.subarray(0, p);
}

// --- per-base depth of a reference -----------------------------------------------------

class DepthBuilder {
  constructor(length) {
    this.length = length;
    let res = 1;
    while (length / res > 67108864) res *= 2;
    this.res = res;
    this.acc = res === 1 ? new Int32Array(length + 1) : new Float64Array(Math.ceil(length / res) + 1);
  }
  add(a, b) { // an aligned block [a, b)
    if (a < 0) a = 0;
    if (b > this.length) b = this.length;
    if (b <= a) return;
    if (this.res === 1) { this.acc[a]++; this.acc[b]--; return; }
    const res = this.res;
    for (let k = Math.floor(a / res), e = Math.floor((b - 1) / res); k <= e; k++) {
      this.acc[k] += Math.min(b, (k + 1) * res) - Math.max(a, k * res);
    }
  }
  finish() {
    const acc = this.acc;
    if (this.res === 1) {
      for (let i = 0, d = 0; i < this.length; i++) { d += acc[i]; acc[i] = d; }
      return { res: 1, length: this.length, depth: acc.subarray(0, this.length) };
    }
    const n = Math.ceil(this.length / this.res);
    const depth = new Float32Array(n);
    for (let i = 0; i < n; i++) depth[i] = acc[i] / Math.min(this.res, this.length - i * this.res);
    return { res: this.res, length: this.length, depth };
  }
}

// Mean of a per-position array over binCount equal bins of [start, end); `values[i]`
// is the value of the `res` positions from origin + i * res.
function binMeans(values, origin, res, start, end, binCount) {
  const out = new Float32Array(binCount);
  const w = (end - start) / binCount;
  for (let i = 0; i < binCount; i++) {
    const lo = Math.floor(start + i * w);
    const hi = Math.max(lo + 1, Math.floor(start + (i + 1) * w));
    if (res === 1) {
      let s = 0;
      const a = lo - origin, b = Math.min(hi - origin, values.length);
      for (let k = a; k < b; k++) s += values[k];
      out[i] = s / (hi - lo);
    } else {
      let s = 0;
      for (let k = Math.floor((lo - origin) / res), e = Math.floor((hi - 1 - origin) / res); k <= e && k < values.length; k++) {
        const ov = Math.min(hi, origin + (k + 1) * res) - Math.max(lo, origin + k * res);
        s += values[k] * ov;
      }
      out[i] = s / (hi - lo);
    }
  }
  return out;
}

// --- the reader ------------------------------------------------------------------------

class Bam {
  constructor(blob, opts) {
    this.bgzf = new BgzfReader(blob, { cacheBytes: opts.cacheBytes, inflate: opts.inflate });
    this.refs = [];
    this.headerText = "";
    this.warnings = [];
    this.indexSource = null;
    this.unplaced = null;
    this._tid = new Map();
    this._profiles = new Map(); // tid -> { res, length, depth }
    this._estimates = new Map(); // tid -> Float32Array per 16 kb
    this._firstRecord = 0;
  }

  async _readHeader() {
    const s = this.bgzf.sequential(0);
    const head = await s.read(8);
    if (head.length < 8 || !(head[0] === 66 && head[1] === 65 && head[2] === 77 && head[3] === 1)) throw new Error("not a BAM file (the BAM signature is missing)");
    const i32 = (b, p = 0) => (b[p] | (b[p + 1] << 8) | (b[p + 2] << 16) | (b[p + 3] << 24));
    const lText = i32(head, 4);
    this.headerText = new TextDecoder().decode(await s.read(lText)).replace(/\0+$/, "");
    const nRef = i32(await s.read(4));
    for (let i = 0; i < nRef; i++) {
      const lName = i32(await s.read(4));
      const raw = await s.read(lName + 4);
      if (raw.length < lName + 4) throw new Error("the BAM header is truncated");
      const name = ascii(raw, 0, lName - 1);
      this.refs.push({ name, length: i32(raw, lName), mapped: null, unmapped: null });
      this._tid.set(name, i);
    }
    this._firstRecord = s.voffset();
  }

  /**
   * Alignment records from virtual offset vbeg up to (not including) vend, in file
   * order: fn(b, dv, at, len, v, vNext) with the record's bytes at b[at, at+len)
   * (after its length field), its virtual offset and that of the next record.
   * fn returns false to stop.
   */
  async _scan(vbeg, vend, fn, opts = {}) {
    const bgzf = this.bgzf;
    const signal = opts.signal;
    let c = voffC(vbeg);
    let u = voffU(vbeg);
    const cend = vend === Infinity ? bgzf.size : voffC(vend) - (voffU(vend) === 0 ? 1 : 0);
    let carry = null;
    let carryV = 0;
    let step = opts.step || 131072;
    const maxStep = opts.maxStep || 1 << 22;
    const segPos = [];
    const segV = [];
    for (;;) {
      if (signal?.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
      if (c > cend && !carry) return;
      const blocks = await bgzf.readBlocks(c, Math.max(cend, c), step, opts.cache !== false);
      if (!blocks.length) {
        if (carry) throw new Error("the BAM file ends in the middle of a record (truncated?)");
        return;
      }
      if (step < maxStep) step *= 2;
      let b;
      segPos.length = 0; segV.length = 0;
      if (!carry && blocks.length === 1) {
        b = u ? blocks[0].data.subarray(u) : blocks[0].data;
        segPos.push(0); segV.push(voff(blocks[0].coffset, u));
      } else {
        let total = carry ? carry.length : 0;
        for (let i = 0; i < blocks.length; i++) total += blocks[i].data.length - (i === 0 ? u : 0);
        b = new Uint8Array(total);
        let o = 0;
        if (carry) { b.set(carry, 0); segPos.push(0); segV.push(carryV); o = carry.length; }
        for (let i = 0; i < blocks.length; i++) {
          const d = i === 0 && u ? blocks[i].data.subarray(u) : blocks[i].data;
          segPos.push(o); segV.push(voff(blocks[i].coffset, i === 0 ? u : 0));
          b.set(d, o);
          o += d.length;
        }
      }
      const lastBlock = blocks[blocks.length - 1];
      c = lastBlock.coffset + lastBlock.csize;
      u = 0;
      const vAfter = voff(c, 0);
      const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
      const total = b.length;
      const nSeg = segPos.length;
      let seg = 0;
      let p = 0;
      while (seg + 1 < nSeg && segPos[seg + 1] <= p) seg++;
      let v = total ? segV[seg] + (p - segPos[seg]) : vAfter;
      while (p + 4 <= total) {
        const len = dv.getInt32(p, true);
        if (len < 32) throw new Error("damaged BAM record (bad length)");
        const next = p + 4 + len;
        if (next > total) break;
        if (v >= vend) return;
        let vNext;
        if (next >= total) vNext = vAfter;
        else {
          while (seg + 1 < nSeg && segPos[seg + 1] <= next) seg++;
          vNext = segV[seg] + (next - segPos[seg]);
        }
        if (fn(b, dv, p + 4, len, v, vNext) === false) return;
        p = next;
        v = vNext;
      }
      if (p < total) {
        if (v >= vend) return;
        carry = b.subarray(p);
        carryV = v;
      } else carry = null;
    }
  }

  // --- index ---------------------------------------------------------------------------

  async _buildIndex(opts) {
    const nRef = this.refs.length;
    const refs = new Array(nRef).fill(null);
    const wantProfile = opts.profile !== false;
    let tid = -1;
    let cur = null; // { bins: Map<bin, number[]>, linear: number[], mapped, unmapped }
    let depth = null;
    let lastPos = -1;
    let lastBin = -1;
    let lastChunk = null;
    let unplaced = 0;
    let count = 0;
    let lastReport = 0;
    const size = this.bgzf.size;
    const finishCur = () => {
      if (!cur) return;
      const bins = new Map();
      for (const [bin, list] of cur.bins) bins.set(bin, Float64Array.from(list));
      const lin = cur.linear;
      const linear = new Float64Array(lin.length);
      for (let i = lin.length - 1, nextV = 0; i >= 0; i--) { // empty windows point at the next one, as htslib writes them
        if (lin[i] !== undefined) nextV = lin[i];
        linear[i] = nextV;
      }
      refs[tid] = finishRef({ bins, linear, mapped: cur.mapped, unmapped: cur.unmapped });
      if (depth) this._profiles.set(tid, depth.finish());
      cur = null; depth = null;
    };
    const unsorted = (b, at, lName) => new Error(`this BAM is not sorted by coordinate (read ${ascii(b, at + 32, at + 32 + lName - 1)} is out of order), so it cannot be indexed. Sort it first (samtools sort), then open it again.`);
    await this._scan(this._firstRecord, Infinity, (b, dv, at, len, v, vNext) => {
      const rid = dv.getInt32(at, true);
      const pos = dv.getInt32(at + 4, true);
      const flag = dv.getUint16(at + 14, true);
      count++;
      if ((count & 4095) === 0 && opts.onProgress) {
        const done = voffC(v);
        if (done - lastReport > size / 200) { lastReport = done; opts.onProgress({ phase: "index", done, total: size, fraction: done / size }); }
      }
      if (rid < 0 || pos < 0) {
        if (rid >= 0) throw unsorted(b, at, b[at + 8]);
        if (tid !== nRef) { finishCur(); tid = nRef; }
        unplaced++;
        return;
      }
      if (rid !== tid) {
        if (rid < tid || rid >= nRef) throw unsorted(b, at, b[at + 8]);
        finishCur();
        tid = rid;
        cur = { bins: new Map(), linear: [], mapped: 0, unmapped: 0 };
        depth = wantProfile ? new DepthBuilder(this.refs[tid].length) : null;
        lastPos = -1; lastBin = -1; lastChunk = null;
      }
      if (pos < lastPos) throw unsorted(b, at, b[at + 8]);
      lastPos = pos;
      const lName = b[at + 8];
      const nCigar = dv.getUint16(at + 12, true);
      const cigarAt = at + 32 + lName;
      let rlen = 0;
      if (!(flag & 4) && nCigar) rlen = cigarRefLen(dv, cigarAt, nCigar);
      const end = pos + (rlen || 1);
      if (flag & 4) cur.unmapped++; else cur.mapped++;
      const bin = reg2bin(pos, Math.min(end, MAX_POS));
      if (bin === lastBin) lastChunk[lastChunk.length - 1] = vNext;
      else {
        lastChunk = cur.bins.get(bin);
        if (!lastChunk) cur.bins.set(bin, lastChunk = []);
        lastChunk.push(v, vNext);
        lastBin = bin;
      }
      const lin = cur.linear;
      for (let w = pos >> 14, e = (end - 1) >> 14; w <= e; w++) if (lin[w] === undefined) lin[w] = v;
      if (depth && !(flag & DEPTH_EXCLUDE) && rlen) {
        let r = pos;
        locateCigar(b, dv, at, len);
        for (let i = 0; i < CIG_N; i++) {
          const cg = dv.getUint32(CIG_AT + 4 * i, true);
          const op = cg & 15;
          const l = cg >>> 4;
          if (op === 0 || op === 7 || op === 8) { depth.add(r, r + l); r += l; }
          else if (op === 2 || op === 3) r += l;
        }
      }
    }, { signal: opts.signal, cache: false, step: 1 << 22 });
    finishCur();
    opts.onProgress?.({ phase: "index", done: size, total: size, fraction: 1 });
    return { refs, unplaced };
  }

  _chunks(tid, beg, end) {
    const r = this.index.refs[tid];
    if (!r) return [];
    beg = Math.max(0, beg);
    end = Math.min(end, MAX_POS);
    if (end <= beg) return [];
    const lin = r.linear;
    const minOff = lin.length ? lin[Math.min(beg >> 14, lin.length - 1)] : 0;
    const list = [];
    for (const bin of reg2bins(beg, end)) {
      const c = r.bins.get(bin);
      if (!c) continue;
      for (let i = 0; i < c.length; i += 2) if (c[i + 1] > minOff) list.push([Math.max(c[i], minOff), c[i + 1]]);
    }
    list.sort((a, b) => a[0] - b[0]);
    const out = [];
    for (const c of list) {
      const last = out[out.length - 1];
      // chunks that touch, or whose gap lies inside one BGZF block, are read as one
      if (last && voffC(c[0]) <= voffC(last[1])) { if (c[1] > last[1]) last[1] = c[1]; }
      else out.push(c);
    }
    return out;
  }

  _ref(refName) {
    const tid = this._tid.get(refName);
    if (tid === undefined) throw new Error(`no reference sequence named "${refName}" in this BAM`);
    return tid;
  }

  // Runs fn on every record overlapping [start, end) of tid, in file order.
  async _overlapping(tid, start, end, fn, opts = {}) {
    const chunks = this._chunks(tid, start, end);
    let done = false;
    for (const [vb, ve] of chunks) {
      await this._scan(vb, ve, (b, dv, at, len) => {
        if (dv.getInt32(at, true) !== tid) { done = true; return false; }
        const pos = dv.getInt32(at + 4, true);
        if (pos >= end) { done = true; return false; }
        const flag = dv.getUint16(at + 14, true);
        const nCigar = dv.getUint16(at + 12, true);
        let rlen = 0;
        if (!(flag & 4) && nCigar) rlen = cigarRefLen(dv, at + 32 + b[at + 8], nCigar);
        const rend = pos + (rlen || 1);
        if (rend <= start) return undefined;
        return fn(b, dv, at, len, pos, rend, flag);
      }, opts);
      if (done) break;
    }
  }

  async reads(refName, start, end, opts = {}) {
    const tid = this._ref(refName);
    const withSeq = opts.withSeq !== false;
    const withQual = opts.withQual ?? withSeq;
    const withTags = !!opts.withTags;
    const minMapq = opts.minMapq || 0;
    const exclude = opts.excludeFlags || 0;
    const maxReads = opts.maxReads > 0 ? opts.maxReads : Infinity;
    const refs = this.refs;
    let out = [];
    let hashes = maxReads < Infinity ? [] : null;
    let threshold = 4294967295;
    let total = 0;
    const trim = () => {
      const sorted = Uint32Array.from(hashes).sort();
      threshold = sorted[maxReads - 1];
      const keptR = [], keptH = [];
      for (let i = 0; i < out.length; i++) if (hashes[i] <= threshold) { keptR.push(out[i]); keptH.push(hashes[i]); }
      out = keptR; hashes = keptH;
    };
    await this._overlapping(tid, start, end, (b, dv, at, len, pos, rend, flag) => {
      const mapq = b[at + 9];
      if (mapq < minMapq || (flag & exclude)) return;
      total++;
      const lName = b[at + 8];
      const nameAt = at + 32;
      if (hashes) {
        let h = 2166136261; // FNV-1a of the read name
        for (let i = nameAt, e = nameAt + lName - 1; i < e; i++) h = Math.imul(h ^ b[i], 16777619);
        h >>>= 0;
        if (h > threshold) return;
        hashes.push(h);
      }
      let nCigar = dv.getUint16(at + 12, true);
      const lSeq = dv.getInt32(at + 16, true);
      const cigarAt = nameAt + lName;
      const seqAt = cigarAt + 4 * nCigar;
      const qualAt = seqAt + ((lSeq + 1) >> 1);
      const auxAt = qualAt + lSeq;
      const recEnd = at + len;
      let cigar = null;
      let NM, MD, tags;
      if (withTags) tags = {};
      // the real CIGAR of a read with more than 65535 operations is in the CG tag,
      // behind a placeholder <read length>S<reference length>N
      const placeholder = nCigar === 2 && (dv.getUint32(cigarAt, true) & 15) === 4 && (dv.getUint32(cigarAt, true) >>> 4) === lSeq && (dv.getUint32(cigarAt + 4, true) & 15) === 3;
      for (let p = auxAt; p + 3 <= recEnd;) {
        const t0 = b[p], t1 = b[p + 1];
        const tp = p + 2;
        if (t0 === 78 && t1 === 77) NM = auxValue(b, dv, tp);
        else if (t0 === 77 && t1 === 68 && b[tp] === 90) MD = auxValue(b, dv, tp);
        else if (placeholder && t0 === 67 && t1 === 71 && b[tp] === 66 && b[tp + 1] === 73) {
          const n = dv.getUint32(tp + 2, true);
          cigar = new Uint32Array(n);
          for (let i = 0; i < n; i++) cigar[i] = dv.getUint32(tp + 6 + 4 * i, true);
          p = auxSkip(b, dv, tp);
          continue; // not a tag of the read: it is its CIGAR
        }
        if (withTags) tags[String.fromCharCode(t0, t1)] = auxValue(b, dv, tp);
        p = auxSkip(b, dv, tp);
      }
      if (!cigar) {
        cigar = new Uint32Array(nCigar);
        for (let i = 0; i < nCigar; i++) cigar[i] = dv.getUint32(cigarAt + 4 * i, true);
      }
      const mate = dv.getInt32(at + 20, true);
      const rec = {
        name: ascii(b, nameAt, nameAt + lName - 1),
        flag, start: pos, end: rend, mapq, strand: flag & 16 ? "-" : "+", cigar,
        mateRef: mate >= 0 && mate < refs.length ? refs[mate].name : null,
        mateStart: dv.getInt32(at + 24, true),
        tlen: dv.getInt32(at + 28, true),
      };
      if (withSeq) rec.seq = decodeSeq(b, seqAt, lSeq);
      if (withQual) rec.qual = lSeq && b[qualAt] !== 255 ? b.slice(qualAt, qualAt + lSeq) : null;
      if (NM !== undefined) rec.NM = NM;
      if (MD !== undefined) rec.MD = MD;
      if (withTags) rec.tags = tags;
      out.push(rec);
      if (hashes && out.length >= 2 * maxReads) trim();
    }, { signal: opts.signal });
    if (hashes && out.length > maxReads) trim();
    out.total = total;
    out.downsampled = out.length < total;
    return out;
  }

  async pileup(refName, start, end, opts = {}) {
    const tid = this._ref(refName);
    start = Math.max(0, start);
    end = Math.min(end, this.refs[tid].length);
    const n = Math.max(0, end - start);
    const rows = [new Uint32Array(n), new Uint32Array(n), new Uint32Array(n), new Uint32Array(n), new Uint32Array(n)];
    const del = new Uint32Array(n);
    const ins = new Uint32Array(n);
    const depth = new Uint32Array(n);
    const minMapq = opts.minMapq || 0;
    const minBaseQ = opts.minBaseQ || 0;
    const exclude = opts.excludeFlags ?? DEPTH_EXCLUDE;
    if (n) await this._overlapping(tid, start, end, (b, dv, at, len, pos, rend, flag) => {
      if ((flag & exclude) || b[at + 9] < minMapq) return;
      const lSeq = dv.getInt32(at + 16, true);
      const seqAt = at + 32 + b[at + 8] + 4 * dv.getUint16(at + 12, true);
      const qualAt = seqAt + ((lSeq + 1) >> 1);
      locateCigar(b, dv, at, len);
      const nCigar = CIG_N, cigarAt = CIG_AT;
      let r = pos;
      let q = 0;
      let seen = false; // a reference base of this read precedes
      for (let i = 0; i < nCigar; i++) {
        const cg = dv.getUint32(cigarAt + 4 * i, true);
        const op = cg & 15;
        const l = cg >>> 4;
        if (op === 0 || op === 7 || op === 8) {
          const a = Math.max(r, start), e = Math.min(r + l, end);
          for (let x = a; x < e; x++) {
            const qi = q + (x - r);
            if (minBaseQ && b[qualAt + qi] < minBaseQ) continue;
            const code = qi < lSeq ? (b[seqAt + (qi >> 1)] >> ((~qi & 1) << 2)) & 15 : 15; // N when the record stores no sequence
            rows[BASE_ROW[code]][x - start]++;
            depth[x - start]++;
          }
          r += l; q += l; seen = true;
        } else if (op === 1) {
          if (seen && r - 1 >= start && r - 1 < end) ins[r - 1 - start]++;
          q += l;
        } else if (op === 2) {
          const a = Math.max(r, start), e = Math.min(r + l, end);
          for (let x = a; x < e; x++) del[x - start]++;
          r += l; seen = true;
        } else if (op === 3) { r += l; seen = true; }
        else if (op === 4) q += l;
        if (r > end) break;
      }
    }, { signal: opts.signal });
    return { start, end, A: rows[0], C: rows[1], G: rows[2], T: rows[3], N: rows[4], del, ins, depth };
  }

  // --- coverage ------------------------------------------------------------------------

  hasProfile(refName) { return this._profiles.has(this._ref(refName)); }

  /** Reads all alignments of one reference (or of all) once, for exact coverage() anywhere. */
  async buildProfile(refName, opts = {}) {
    const tids = refName == null ? this.refs.map((_, i) => i) : [this._ref(refName)];
    const todo = tids.filter((t) => !this._profiles.has(t));
    const spans = todo.map((t) => { const r = this.index.refs[t]; return r && r.end > r.beg ? voffC(r.end) - voffC(r.beg) + 1 : 0; });
    const all = spans.reduce((a, b) => a + b, 0) || 1;
    let before = 0;
    for (let k = 0; k < todo.length; k++) {
      const tid = todo[k];
      const r = this.index.refs[tid];
      const depth = new DepthBuilder(this.refs[tid].length);
      if (r && r.end > r.beg) {
        let n = 0;
        await this._scan(r.beg, r.end, (b, dv, at, len, v) => {
          if (dv.getInt32(at, true) !== tid) return undefined;
          if ((++n & 8191) === 0 && opts.onProgress) opts.onProgress((before + voffC(v) - voffC(r.beg)) / all);
          const flag = dv.getUint16(at + 14, true);
          if (flag & DEPTH_EXCLUDE) return undefined;
          locateCigar(b, dv, at, len);
          const nCigar = CIG_N, cigarAt = CIG_AT;
          let p = dv.getInt32(at + 4, true);
          for (let i = 0; i < nCigar; i++) {
            const cg = dv.getUint32(cigarAt + 4 * i, true);
            const op = cg & 15;
            const l = cg >>> 4;
            if (op === 0 || op === 7 || op === 8) { depth.add(p, p + l); p += l; }
            else if (op === 2 || op === 3) p += l;
          }
          return undefined;
        }, { signal: opts.signal, cache: false, step: 1 << 22 });
      }
      this._profiles.set(tid, depth.finish());
      before += spans[k];
      opts.onProgress?.(before / all);
    }
  }

  // Depth per 16 kb window estimated from the index: see the header comment.
  async _estimate(tid, signal) {
    if (this._estimates.has(tid)) return this._estimates.get(tid);
    const r = this.index.refs[tid];
    const length = this.refs[tid].length;
    const nWin = Math.max(1, Math.ceil(length / 16384));
    const est = new Float32Array(nWin);
    this._estimates.set(tid, est);
    if (!r || !r.bins.size) return est;
    // sample alignments at a few places: aligned bases per byte of record, and the compression ratio
    const starts = [];
    for (const c of r.bins.values()) for (let i = 0; i < c.length; i += 2) starts.push(c[i]);
    starts.sort((a, b) => a - b);
    const picks = new Set();
    for (let i = 0; i < 8; i++) picks.add(starts[Math.floor((i + 0.5) * starts.length / 8)]);
    let bases = 0, bytes = 0, csum = 0, usum = 0;
    for (const v of picks) {
      let got = 0;
      await this._scan(v, r.end, (b, dv, at, len) => {
        if (dv.getInt32(at, true) !== tid) return false;
        const flag = dv.getUint16(at + 14, true);
        got += len + 4;
        if (!(flag & DEPTH_EXCLUDE)) {
          locateCigar(b, dv, at, len);
          const nCigar = CIG_N, cigarAt = CIG_AT;
          for (let i = 0; i < nCigar; i++) {
            const cg = dv.getUint32(cigarAt + 4 * i, true);
            const op = cg & 15;
            if (op === 0 || op === 7 || op === 8) bases += cg >>> 4;
          }
        }
        return got < 262144;
      }, { signal, step: 65536, maxStep: 65536 });
      bytes += got;
      const [blk] = await this.bgzf.readBlocks(voffC(v), voffC(v), 1);
      if (blk && blk.data.length) { csum += blk.csize; usum += blk.data.length; }
    }
    if (!bytes || !usum) return est;
    const perByte = bases / bytes;
    const ratio = csum / usum;
    // Bytes of alignments per bin. htslib merges neighbouring chunks of a bin, so a
    // chunk can enclose chunks of other bins: what a chunk shares with a later one
    // is taken off it.
    const dist = (a, b) => (voffC(b) - voffC(a)) / ratio + (voffU(b) - voffU(a));
    const all = [];
    for (const [bin, c] of r.bins) for (let i = 0; i < c.length; i += 2) all.push({ bin, beg: c[i], end: c[i + 1], size: dist(c[i], c[i + 1]) });
    all.sort((a, b) => a.beg - b.beg || b.end - a.end);
    const open = [];
    const sizes = new Map();
    for (const c of all) {
      while (open.length && open[open.length - 1].end <= c.beg) open.pop();
      const top = open[open.length - 1];
      if (top) top.size -= dist(c.beg, Math.min(c.end, top.end));
      open.push(c);
    }
    for (const c of all) if (c.size > 0) sizes.set(c.bin, (sizes.get(c.bin) || 0) + c.size);
    for (const [bin, size] of sizes) {
      let lo = 0, hi = length;
      for (const [first, shift] of BIN_LEVELS) {
        if (bin >= first) { lo = (bin - first) * 2 ** shift; hi = Math.min(length, lo + 2 ** shift); break; }
      }
      if (hi <= lo) continue;
      const perBase = size * perByte / (hi - lo);
      for (let w = lo >> 14, e = (hi - 1) >> 14; w <= e && w < nWin; w++) {
        est[w] += perBase * (Math.min(hi, (w + 1) * 16384) - Math.max(lo, w * 16384));
      }
    }
    // the level is set by what is known for sure: the size of the reference's part of the file
    let sum = 0;
    for (let w = 0; w < nWin; w++) sum += est[w];
    const scale = sum > 0 ? dist(r.beg, r.end) * perByte / sum : 0;
    for (let w = 0; w < nWin; w++) est[w] = est[w] * scale / Math.min(16384, length - w * 16384);
    return est;
  }

  async coverage(refName, start, end, binCount, opts = {}) {
    const tid = this._ref(refName);
    const length = this.refs[tid].length;
    start = Math.max(0, Math.floor(start));
    end = Math.min(length, Math.ceil(end));
    binCount = Math.max(1, binCount | 0);
    const binSize = (end - start) / binCount;
    if (end <= start) return { depth: new Float32Array(binCount), exact: true, method: "reads", binSize: 0 };
    const mode = opts.mode || "auto";
    const fromProfile = () => {
      const p = this._profiles.get(tid);
      return { depth: binMeans(p.depth, 0, p.res, start, end, binCount), exact: true, method: "profile", binSize };
    };
    if (this._profiles.has(tid) && mode !== "estimate") return fromProfile();
    let how = mode;
    if (mode === "auto") {
      let size = 0;
      for (const [a, b] of this._chunks(tid, start, end)) size += voffC(b) - voffC(a) + 20000;
      how = size <= 6 * 1024 * 1024 ? "exact" : "estimate";
    }
    if (how === "exact") {
      if (end - start > 1048576) {
        await this.buildProfile(refName, { signal: opts.signal, onProgress: opts.onProgress });
        return fromProfile();
      }
      const diff = new Int32Array(end - start + 1);
      await this._overlapping(tid, start, end, (b, dv, at, len, pos, rend, flag) => {
        if (flag & DEPTH_EXCLUDE) return;
        locateCigar(b, dv, at, len);
        const nCigar = CIG_N, cigarAt = CIG_AT;
        let p = pos;
        for (let i = 0; i < nCigar && p < end; i++) {
          const cg = dv.getUint32(cigarAt + 4 * i, true);
          const op = cg & 15;
          const l = cg >>> 4;
          if (op === 0 || op === 7 || op === 8) {
            const a = Math.max(p, start), e = Math.min(p + l, end);
            if (e > a) { diff[a - start]++; diff[e - start]--; }
            p += l;
          } else if (op === 2 || op === 3) p += l;
        }
      }, { signal: opts.signal });
      for (let i = 0, d = 0; i < diff.length; i++) { d += diff[i]; diff[i] = d; }
      return { depth: binMeans(diff, start, 1, start, end, binCount), exact: true, method: "reads", binSize };
    }
    const est = await this._estimate(tid, opts.signal);
    return { depth: binMeans(est, 0, 16384, start, end, binCount), exact: false, method: "index", binSize };
  }

  exportBai() { return writeBai(this.index); }

  close() {
    this.bgzf.clearCache();
    this._profiles.clear();
    this._estimates.clear();
  }
}

/** Opens a BAM (see the top of this file). */
export async function openBam(bamBlob, baiBlob, opts = {}) {
  if (await isCram(bamBlob)) throw cramError();
  const bam = new Bam(bamBlob, opts);
  if (!(await bam.bgzf.isBgzf())) {
    const head = new Uint8Array(await bamBlob.slice(0, 4).arrayBuffer());
    if (head[0] === 64) throw new Error("this is a SAM text file, not a BAM: convert it with samtools view -b (or samtools sort) first");
    throw new Error("not a BAM file (it is not BGZF-compressed)");
  }
  await bam._readHeader();
  let index = null;
  if (baiBlob) {
    index = parseBai(await baiBlob.arrayBuffer(), bam.refs.length);
    if (!index) bam.warnings.push("The index file is not a BAI (a .csi?), so it was not used: the BAM was indexed here instead.");
  }
  if (index) bam.indexSource = "bai";
  else { index = await bam._buildIndex(opts); bam.indexSource = "built"; }
  bam.index = index;
  bam.unplaced = index.unplaced;
  index.refs.forEach((r, i) => { bam.refs[i].mapped = r ? r.mapped : 0; bam.refs[i].unmapped = r ? r.unmapped : 0; });
  return bam;
}
