// BGZF (blocked gzip: BAM, bgzipped VCF/FASTA) read from a Blob by virtual offset,
// touching only the bytes asked for. No DOM, no dependencies: runs in the page, in
// a Web Worker and under Node (v18+).
//
// A virtual offset is  coffset * 65536 + uoffset : the file offset of a block and
// the offset inside its inflated data. They are kept as plain numbers, which is
// exact for files under 128 GB.
//
//   const bgzf = new BgzfReader(blob, { cacheBytes = 48 MB, inflate = "auto" });
//   await bgzf.isBgzf()                      first block has the BGZF header
//   await bgzf.readBlocks(coffset, lastCoffset, maxBytes, cache = true)
//        -> [{ coffset, csize, data: Uint8Array }]   consecutive blocks starting
//        at coffset, up to the block at lastCoffset or about maxBytes of file,
//        at least one block unless coffset is the end of the file. One Blob.slice
//        per call; inflated blocks are kept in an LRU cache (by bytes).
//   bgzf.sequential(voffset) -> { await read(n) -> Uint8Array (shorter at EOF),
//                                 voffset() }        for headers
//   await bgzf.readAll(onProgress) -> Uint8Array     the whole file inflated
//   bgzf.stats   { blobReads, bytesRead, blocksInflated, cacheHits }
//
//   inflateRaw(bytes, sizeHint) -> Uint8Array        raw DEFLATE, in JavaScript
//   await readWhole(blob) -> Uint8Array              a file's bytes, inflated if
//        it is gzip or BGZF (several members are fine)
//   await readText(blob) -> string                   the same, as UTF-8 text
//   voff(coffset, uoffset), voffC(v), voffU(v)
//
// Inflating: "auto" uses DecompressionStream("deflate-raw") when the platform
// has it and several blocks are wanted at once (they inflate in parallel, off
// the calling thread), and the JavaScript inflater for single blocks and where
// DecompressionStream is missing. "js" and "stream" force one or the other.

export const voff = (c, u) => c * 65536 + u;
export const voffC = (v) => Math.floor(v / 65536);
export const voffU = (v) => v % 65536;

// --- raw DEFLATE in JavaScript ---------------------------------------------------------

const LEN_EXTRA = new Uint8Array([0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0, 0, 0]);
const DIST_EXTRA = new Uint8Array([0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13, 0, 0]);
const LEN_BASE = new Uint16Array(31);
const DIST_BASE = new Uint16Array(32);
for (let i = 0, s = 3; i < 28; i++) { LEN_BASE[i] = s; s += 1 << LEN_EXTRA[i]; }
LEN_BASE[28] = 258;
for (let i = 0, s = 1; i < 30; i++) { DIST_BASE[i] = s; s += 1 << DIST_EXTRA[i]; }
const CL_ORDER = new Uint8Array([16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15]);

// A decoding table for canonical Huffman code lengths: indexed by the next
// `bits` bits of the stream (LSB first), each entry is symbol << 4 | length.
function huffTable(lengths, n) {
  const count = new Uint16Array(16);
  let bits = 0;
  for (let i = 0; i < n; i++) { const l = lengths[i]; if (l) { count[l]++; if (l > bits) bits = l; } }
  if (!bits) return { table: new Uint16Array(2), bits: 1 };
  const next = new Uint16Array(16);
  for (let l = 1, code = 0; l <= bits; l++) { code = (code + count[l - 1]) << 1; next[l] = code; }
  const size = 1 << bits;
  const table = new Uint16Array(size);
  for (let sym = 0; sym < n; sym++) {
    const l = lengths[sym];
    if (!l) continue;
    let code = next[l]++;
    let rev = 0;
    for (let k = 0; k < l; k++) { rev = (rev << 1) | (code & 1); code >>= 1; }
    const entry = (sym << 4) | l;
    for (let k = rev, step = 1 << l; k < size; k += step) table[k] = entry;
  }
  return { table, bits };
}

let FIXED = null;
function fixedTables() {
  if (FIXED) return FIXED;
  const ll = new Uint8Array(288);
  ll.fill(8, 0, 144); ll.fill(9, 144, 256); ll.fill(7, 256, 280); ll.fill(8, 280, 288);
  const dl = new Uint8Array(32).fill(5);
  FIXED = { lit: huffTable(ll, 288), dist: huffTable(dl, 32) };
  return FIXED;
}

/**
 * Raw DEFLATE data inflated. `sizeHint` is the inflated size when known (BGZF
 * and gzip store it), else a first guess. `ret.consumed` (on the returned
 * array) is the number of input bytes used.
 */
export function inflateRaw(src, sizeHint = 0, exact = false) {
  let out = new Uint8Array(sizeHint > 0 ? sizeHint : Math.max(1024, src.length * 4));
  let op = 0;
  let pos = 0; // in bits
  const n = src.length;
  const grow = (need) => {
    if (exact) throw new Error("corrupt deflate data (longer than its stated size)");
    const bigger = new Uint8Array(Math.max(out.length * 2, op + need));
    bigger.set(out.subarray(0, op));
    out = bigger;
  };
  let final = 0;
  do {
    let o = pos >> 3;
    if (o >= n) throw new Error("truncated deflate data");
    const hdr = ((src[o] | (src[o + 1] << 8)) >> (pos & 7)) & 7;
    pos += 3;
    final = hdr & 1;
    const type = hdr >> 1;
    if (type === 0) {
      o = (pos + 7) >> 3;
      const len = src[o] | (src[o + 1] << 8);
      o += 4;
      if (o + len > n) throw new Error("truncated deflate data");
      if (op + len > out.length) grow(len);
      out.set(src.subarray(o, o + len), op);
      op += len;
      pos = (o + len) << 3;
      continue;
    }
    if (type === 3) throw new Error("corrupt deflate data");
    let lit, dist;
    if (type === 1) ({ lit, dist } = fixedTables());
    else {
      o = pos >> 3;
      const h = ((src[o] | (src[o + 1] << 8) | (src[o + 2] << 16)) >> (pos & 7)) & 0x3fff;
      pos += 14;
      const hlit = (h & 31) + 257;
      const hdist = ((h >> 5) & 31) + 1;
      const hclen = (h >> 10) + 4;
      const cl = new Uint8Array(19);
      for (let i = 0; i < hclen; i++) {
        o = pos >> 3;
        cl[CL_ORDER[i]] = ((src[o] | (src[o + 1] << 8)) >> (pos & 7)) & 7;
        pos += 3;
      }
      const ct = huffTable(cl, 19);
      const cmask = (1 << ct.bits) - 1;
      const lens = new Uint8Array(hlit + hdist);
      for (let i = 0; i < hlit + hdist;) {
        o = pos >> 3;
        const w = (src[o] | (src[o + 1] << 8) | (src[o + 2] << 16)) >> (pos & 7);
        const e = ct.table[w & cmask];
        const l = e & 15;
        if (!l) throw new Error("corrupt deflate data");
        const sym = e >> 4;
        pos += l;
        const x = w >> l;
        if (sym < 16) lens[i++] = sym;
        else {
          let rep, val = 0;
          if (sym === 16) { if (!i) throw new Error("corrupt deflate data"); val = lens[i - 1]; rep = 3 + (x & 3); pos += 2; }
          else if (sym === 17) { rep = 3 + (x & 7); pos += 3; }
          else { rep = 11 + (x & 127); pos += 7; }
          if (i + rep > hlit + hdist) throw new Error("corrupt deflate data");
          while (rep--) lens[i++] = val;
        }
      }
      lit = huffTable(lens, hlit);
      dist = huffTable(lens.subarray(hlit), hdist);
    }
    const lt = lit.table, dt = dist.table;
    const lmask = (1 << lit.bits) - 1, dmask = (1 << dist.bits) - 1;
    const endBits = n * 8;
    for (;;) {
      if (pos > endBits) throw new Error("truncated deflate data");
      o = pos >> 3;
      let w = (src[o] | (src[o + 1] << 8) | (src[o + 2] << 16) | (src[o + 3] << 24)) >>> (pos & 7);
      const e = lt[w & lmask];
      const l = e & 15;
      if (!l) throw new Error("corrupt deflate data");
      pos += l;
      const sym = e >> 4;
      if (sym < 256) {
        if (op >= out.length) grow(1);
        out[op++] = sym;
        continue;
      }
      if (sym === 256) break;
      const li = sym - 257;
      if (li > 28) throw new Error("corrupt deflate data");
      w >>>= l;
      const eb = LEN_EXTRA[li];
      const len = LEN_BASE[li] + (w & ((1 << eb) - 1));
      pos += eb;
      o = pos >> 3;
      w = (src[o] | (src[o + 1] << 8) | (src[o + 2] << 16) | (src[o + 3] << 24)) >>> (pos & 7);
      const de = dt[w & dmask];
      const dl = de & 15;
      if (!dl) throw new Error("corrupt deflate data");
      const ds = de >> 4;
      if (ds > 29) throw new Error("corrupt deflate data");
      const db = DIST_EXTRA[ds];
      const d = DIST_BASE[ds] + ((w >>> dl) & ((1 << db) - 1));
      pos += dl + db;
      if (d > op) throw new Error("corrupt deflate data");
      if (op + len > out.length) grow(len);
      let from = op - d;
      const end = op + len;
      if (d >= len) { out.copyWithin(op, from, from + len); op = end; }
      else while (op < end) out[op++] = out[from++];
    }
  } while (!final);
  const ret = op === out.length ? out : out.subarray(0, op);
  ret.consumed = (pos + 7) >> 3;
  return ret;
}

const HAS_STREAM = typeof DecompressionStream === "function" && (() => {
  try { new DecompressionStream("deflate-raw"); return true; } catch { return false; }
})();

async function inflateStream(bytes) {
  const ds = new DecompressionStream("deflate-raw");
  const w = ds.writable.getWriter();
  w.write(bytes).catch(() => {});
  w.close().catch(() => {});
  return new Uint8Array(await new Response(ds.readable).arrayBuffer());
}

// --- BGZF ------------------------------------------------------------------------------

/** The size of the BGZF block whose header starts at b[p], or 0 if it is not one, -1 if b is too short to say. */
export function bgzfBlockSize(b, p = 0) {
  if (p + 18 > b.length) return -1;
  if (b[p] !== 0x1f || b[p + 1] !== 0x8b || b[p + 2] !== 8 || !(b[p + 3] & 4)) return 0;
  const xlen = b[p + 10] | (b[p + 11] << 8);
  if (p + 12 + xlen > b.length) return -1;
  for (let q = p + 12, e = p + 12 + xlen; q + 4 <= e;) {
    const slen = b[q + 2] | (b[q + 3] << 8);
    if (b[q] === 66 && b[q + 1] === 67 && slen === 2) return (b[q + 4] | (b[q + 5] << 8)) + 1;
    q += 4 + slen;
  }
  return 0;
}

export class BgzfReader {
  constructor(blob, opts = {}) {
    this.blob = blob;
    this.size = blob.size;
    this.cacheBytes = opts.cacheBytes ?? 48 * 1024 * 1024;
    this.mode = opts.inflate === "js" || !HAS_STREAM ? "js" : (opts.inflate === "stream" ? "stream" : "auto");
    this.cache = new Map(); // coffset -> { coffset, csize, data }
    this.cached = 0;
    this.stats = { blobReads: 0, bytesRead: 0, blocksInflated: 0, cacheHits: 0 };
  }

  async isBgzf() {
    const b = new Uint8Array(await this.blob.slice(0, 64).arrayBuffer());
    return bgzfBlockSize(b, 0) > 0;
  }

  _keep(block) {
    if (this.cacheBytes <= 0) return;
    this.cache.set(block.coffset, block);
    this.cached += block.data.length + 64;
    while (this.cached > this.cacheBytes && this.cache.size > 1) {
      const [k, v] = this.cache.entries().next().value;
      this.cache.delete(k);
      this.cached -= v.data.length + 64;
    }
  }

  clearCache() { this.cache.clear(); this.cached = 0; }

  /**
   * Consecutive blocks from `coffset`: up to the one starting at `last`, or about
   * `maxBytes` of compressed data, whichever comes first; at least one block.
   * An empty array means `coffset` is the end of the file.
   */
  async readBlocks(coffset, last = coffset, maxBytes = 65536, cache = true) {
    const out = [];
    let c = coffset;
    const stop = coffset + Math.max(maxBytes, 1);
    // blocks already inflated
    while (c <= last && c < stop) {
      const hit = this.cache.get(c);
      if (!hit) break;
      this.cache.delete(c); this.cache.set(c, hit); // most recently used
      this.stats.cacheHits++;
      out.push(hit);
      c += hit.csize;
    }
    if (c >= this.size || (out.length && (c > last || c >= stop))) return out;
    const sliceEnd = Math.min(this.size, Math.max(c + 65536, Math.min(last + 65536, stop)));
    const buf = new Uint8Array(await this.blob.slice(c, sliceEnd).arrayBuffer());
    this.stats.blobReads++;
    this.stats.bytesRead += buf.length;
    const jobs = [];
    let p = 0;
    while (p < buf.length) {
      const at = c + p;
      if (at > last && jobs.length + out.length) break;
      const hit = this.cache.get(at);
      const bs = bgzfBlockSize(buf, p);
      if (bs === 0) throw new Error(`not a BGZF block at file offset ${at} (the file is damaged, or not BGZF-compressed)`);
      if (bs < 0 || p + bs > buf.length) {
        if (sliceEnd >= this.size) throw new Error("the file ends in the middle of a BGZF block (truncated?)");
        break;
      }
      if (hit) { jobs.push(hit); p += bs; continue; }
      const xlen = buf[p + 10] | (buf[p + 11] << 8);
      const e = p + bs;
      const isize = (buf[e - 4] | (buf[e - 3] << 8) | (buf[e - 2] << 16) | (buf[e - 1] << 24)) >>> 0;
      jobs.push({ coffset: at, csize: bs, isize, raw: buf.subarray(p + 12 + xlen, e - 8) });
      p += bs;
    }
    const fresh = jobs.filter((j) => j.raw);
    const useStream = this.mode === "stream" || (this.mode === "auto" && fresh.length >= 4);
    const inflateOne = async (j) => {
      let data;
      if (!j.isize) data = new Uint8Array(0);
      else if (useStream) data = await inflateStream(j.raw);
      else data = inflateRaw(j.raw, j.isize, true);
      if (data.length !== j.isize) throw new Error(`BGZF block at ${j.coffset} inflated to ${data.length} bytes, not ${j.isize}`);
      return { coffset: j.coffset, csize: j.csize, data };
    };
    const done = useStream ? await Promise.all(jobs.map((j) => (j.raw ? inflateOne(j) : j))) : [];
    for (let i = 0; i < jobs.length; i++) {
      let b = jobs[i];
      if (b.raw) {
        b = useStream ? done[i] : await inflateOne(b);
        this.stats.blocksInflated++;
        if (cache) this._keep(b);
      }
      out.push(b);
    }
    return out;
  }

  /** A forward reader from a virtual offset, for headers: read(n) and voffset(). */
  sequential(voffset = 0) {
    const self = this;
    let c = voffC(voffset);
    let u = voffU(voffset);
    let cur = null; // the block at c
    let step = 65536;
    let queue = [];
    const nextBlock = async () => {
      if (!queue.length) {
        queue = await self.readBlocks(c, self.size, step);
        step = Math.min(step * 4, 1 << 22);
      }
      return queue.shift() || null;
    };
    return {
      voffset: () => voff(c, u),
      async read(n) {
        const out = new Uint8Array(n);
        let got = 0;
        while (got < n) {
          if (!cur) { cur = await nextBlock(); if (!cur) break; }
          const take = Math.min(n - got, cur.data.length - u);
          out.set(cur.data.subarray(u, u + take), got);
          got += take; u += take;
          if (u >= cur.data.length) { c += cur.csize; u = 0; cur = null; }
        }
        return got === n ? out : out.subarray(0, got);
      },
    };
  }

  /** The whole file inflated (for small files: a bgzipped VCF, an index). */
  async readAll(onProgress) {
    const parts = [];
    let total = 0;
    for (let c = 0; c < this.size;) {
      const blocks = await this.readBlocks(c, this.size, 1 << 22, false);
      if (!blocks.length) break;
      for (const b of blocks) { parts.push(b.data); total += b.data.length; c += b.csize; }
      onProgress?.(c / this.size);
    }
    const out = new Uint8Array(total);
    let o = 0;
    for (const p of parts) { out.set(p, o); o += p.length; }
    return out;
  }
}

/** gzip data (one or more members) inflated in JavaScript. */
export function gunzipBytes(b) {
  const parts = [];
  let total = 0;
  let p = 0;
  while (p + 18 <= b.length && b[p] === 0x1f && b[p + 1] === 0x8b) {
    const flg = b[p + 3];
    let q = p + 10;
    if (flg & 4) q += 2 + (b[q] | (b[q + 1] << 8));
    if (flg & 8) { while (q < b.length && b[q]) q++; q++; }
    if (flg & 16) { while (q < b.length && b[q]) q++; q++; }
    if (flg & 2) q += 2;
    const data = inflateRaw(b.subarray(q));
    parts.push(data);
    total += data.length;
    p = q + data.consumed + 8;
  }
  if (!parts.length) throw new Error("not gzip data");
  if (parts.length === 1) return parts[0];
  const out = new Uint8Array(total);
  let o = 0;
  for (const part of parts) { out.set(part, o); o += part.length; }
  return out;
}

/** The bytes of a file, inflated when it is gzip or BGZF. */
export async function readWhole(blob) {
  const head = new Uint8Array(await blob.slice(0, 64).arrayBuffer());
  if (head[0] !== 0x1f || head[1] !== 0x8b) return new Uint8Array(await blob.arrayBuffer());
  if (bgzfBlockSize(head, 0) > 0) return new BgzfReader(blob, { cacheBytes: 0 }).readAll();
  return gunzipBytes(new Uint8Array(await blob.arrayBuffer()));
}

/** The text of a file (plain, gzip or BGZF). */
export async function readText(blob) {
  return new TextDecoder().decode(await readWhole(blob));
}
