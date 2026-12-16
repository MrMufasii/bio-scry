// Whole-genome comparison of a few bacterial genomes (the "Compare genomes" tool).
// No DOM, so it runs on the page and under Node (test/wga.test.mjs).
//
// minimap2 aligns each pair of genomes (PAF). From its alignments ("hits") this
// works out:
//   blocks   collinear blocks: hits of one contig pair on one strand, in the same
//            order on both genomes, joined across gaps up to `maxGap`; blocks
//            shorter than `minLen` are left out (and so are their hits, everywhere)
//   layout   the contigs of each genome put in order and orientation along the
//            first genome, for drawing (a draft's contigs come in any order)
//   stats    per pair: share of each genome aligned, identity over aligned bases,
//            blocks, inversions and rearrangement breakpoints
//   unique   per genome: stretches no other genome aligns to
//
// Positions are 0-based, half-open, as in PAF. A genome: { name, contigs: [{ name, length }] }.
// A pair: { a, b, hits } where a and b index the genomes (a = minimap2's target,
// the first file; b = its query) and each hit is { ac, as, ae, bc, bs, be, strand,
// match, alen } (contig, start, end on a and on b; strand 1 or -1).

// --- PAF --------------------------------------------------------------------------------
/** One PAF line as a hit (target = a, query = b), or null (a secondary alignment, a bad line). */
export function parsePafLine(line) {
  if (!line || line.charCodeAt(0) === 35) return null; // (#)
  const c = line.replace(/\r$/, "").split("\t");
  if (c.length < 12) return null;
  for (let i = 12; i < c.length; i++) if (c[i] === "tp:A:S") return null;
  const n = (i) => Number(c[i]);
  const hit = { bc: c[0], bs: n(2), be: n(3), strand: c[4] === "-" ? -1 : 1, ac: c[5], as: n(7), ae: n(8),
    match: n(9), alen: n(10) };
  if (![hit.bs, hit.be, hit.as, hit.ae, hit.match, hit.alen].every(Number.isFinite) || hit.ae <= hit.as || hit.be <= hit.bs) return null;
  return hit;
}

/**
 * PAF read as it comes: push(bytes or text) any number of times, then end(). Each
 * complete line becomes a hit for onHit; only the unfinished last line is kept.
 */
export class PafReader {
  constructor(onHit) {
    this.onHit = onHit;
    this.rest = "";
    this.decoder = new TextDecoder();
    this.count = 0;
  }
  push(chunk) {
    const text = this.rest + (typeof chunk === "string" ? chunk : this.decoder.decode(chunk, { stream: true }));
    let start = 0;
    for (;;) {
      const nl = text.indexOf("\n", start);
      if (nl < 0) break;
      this.line(text.slice(start, nl));
      start = nl + 1;
    }
    this.rest = text.slice(start);
  }
  end() {
    const tail = this.rest + this.decoder.decode();
    this.rest = "";
    if (tail.trim()) this.line(tail);
  }
  line(l) {
    const hit = parsePafLine(l);
    if (hit) { this.count++; this.onHit(hit); }
  }
}

/** Every hit of a PAF text (or bytes), read in pieces of `chunk` bytes. */
export function parsePaf(data, chunk = 1 << 20) {
  const hits = [];
  const r = new PafReader((h) => hits.push(h));
  if (typeof data === "string") r.push(data);
  else for (let o = 0; o < data.length; o += chunk) r.push(data.subarray(o, o + chunk));
  r.end();
  return hits;
}

/** The hits of a PAF file (a Blob), read as a stream. */
export async function readPafBlob(blob) {
  const hits = [];
  const r = new PafReader((h) => hits.push(h));
  const reader = blob.stream().getReader();
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    r.push(value);
  }
  r.end();
  return hits;
}

// --- FASTA scan and distance sketch -------------------------------------------------------
// One pass over a FASTA file gives its sequences' names and lengths and a MinHash
// sketch (the 1,000 smallest hashes of its canonical 16-mers), from which the
// distance of two genomes is estimated as Mash does. That picks minimap2's preset.
export const K = 16;
const SKETCH = 1000;
const CODE = new Int8Array(256).fill(-1);
for (const [ch, v] of [["A", 0], ["C", 1], ["G", 2], ["T", 3], ["a", 0], ["c", 1], ["g", 2], ["t", 3]]) CODE[ch.charCodeAt(0)] = v;

function mix32(x) {
  x ^= x >>> 16; x = Math.imul(x, 0x85ebca6b);
  x ^= x >>> 13; x = Math.imul(x, 0xc2b2ae35);
  x ^= x >>> 16;
  return x >>> 0;
}

/** Feed FASTA bytes with push(); contigs and sketch() when done. Holds the sketch only, not the sequence. */
export class FastaScanner {
  constructor(size = SKETCH) {
    this.size = size;
    this.contigs = [];
    this.heap = []; // max-heap of the smallest hashes
    this.seen = new Set();
    this.atLineStart = true;
    this.inHeader = false;
    this.header = "";
    this.cur = null;
    this.fwd = 0; this.rev = 0; this.valid = 0;
  }
  push(bytes) {
    for (let i = 0; i < bytes.length; i++) {
      const c = bytes[i];
      if (this.inHeader) {
        if (c === 10) { this.inHeader = false; this.atLineStart = true; this.startRecord(); }
        else if (this.header.length < 1000) this.header += String.fromCharCode(c);
        continue;
      }
      if (c === 10 || c === 13) { this.atLineStart = true; continue; }
      if (this.atLineStart && c === 62) { this.inHeader = true; this.header = ""; continue; }
      this.atLineStart = false;
      if (!this.cur || c === 32 || c === 9) continue;
      this.cur.length++;
      const v = CODE[c];
      if (v < 0) { this.valid = 0; continue; }
      this.fwd = ((this.fwd << 2) | v) >>> 0;
      this.rev = ((this.rev >>> 2) | ((3 - v) << 30)) >>> 0;
      if (++this.valid >= K) this.add(mix32(this.fwd < this.rev ? this.fwd : this.rev));
    }
  }
  startRecord() {
    const name = this.header.trim().split(/\s+/)[0] || `seq${this.contigs.length + 1}`;
    this.cur = { name, length: 0 };
    this.contigs.push(this.cur);
    this.valid = 0;
  }
  add(h) {
    const heap = this.heap;
    if (heap.length >= this.size && h >= heap[0]) return;
    if (this.seen.has(h)) return;
    if (heap.length < this.size) {
      heap.push(h); this.seen.add(h);
      let i = heap.length - 1;
      while (i > 0) { const p = (i - 1) >> 1; if (heap[p] >= heap[i]) break; [heap[p], heap[i]] = [heap[i], heap[p]]; i = p; }
      return;
    }
    this.seen.delete(heap[0]);
    this.seen.add(h);
    heap[0] = h;
    let i = 0;
    for (;;) {
      const l = 2 * i + 1, r = l + 1;
      let m = i;
      if (l < heap.length && heap[l] > heap[m]) m = l;
      if (r < heap.length && heap[r] > heap[m]) m = r;
      if (m === i) break;
      [heap[m], heap[i]] = [heap[i], heap[m]];
      i = m;
    }
  }
  /** The sketch: its hashes in ascending order. */
  sketch() { return Uint32Array.from(this.heap).sort(); }
  end() { if (this.inHeader) this.startRecord(); this.inHeader = false; return this; }
}

/** Mash distance of two sketches (about 1 - identity; 1 when they share nothing). */
export function sketchDistance(x, y, k = K) {
  const s = Math.min(x.length, y.length);
  if (!s) return 1;
  let i = 0, j = 0, n = 0, shared = 0;
  while (n < s && i < x.length && j < y.length) {
    if (x[i] === y[j]) { shared++; i++; j++; } else if (x[i] < y[j]) i++; else j++;
    n++;
  }
  const J = shared / s;
  if (!J) return 1;
  return Math.max(0, -Math.log((2 * J) / (1 + J)) / k);
}

/** minimap2's preset for this distance: asm5 (under ~1%), asm10 (under ~4%), else asm20. */
export function choosePreset(distance) {
  return distance < 0.01 ? "asm5" : distance < 0.04 ? "asm10" : "asm20";
}

// --- blocks ---------------------------------------------------------------------------------
/**
 * Collinear blocks of one pair's hits: [{ id, ac, as, ae, bc, bs, be, strand, match, alen,
 * len, identity, hits: [index into hits] }], longest first ids in order of a.
 */
export function chainBlocks(hits, { maxGap = 10000, minLen = 1000 } = {}) {
  const tol = Math.min(1000, maxGap);
  const groups = new Map();
  hits.forEach((h, i) => {
    const key = h.ac + "\t" + h.bc + "\t" + h.strand;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(i);
  });
  const blocks = [];
  for (const idx of groups.values()) {
    idx.sort((x, y) => hits[x].as - hits[y].as || hits[x].bs - hits[y].bs);
    const chains = []; // { last: hit, list: [] }
    for (const i of idx) {
      const h = hits[i];
      let best = null, bestCost = Infinity;
      for (const ch of chains) {
        const l = ch.last;
        const dA = h.as - l.ae;
        const dB = h.strand > 0 ? h.bs - l.be : l.bs - h.be;
        if (dA < -tol || dB < -tol || dA > maxGap || dB > maxGap) continue;
        const cost = Math.max(dA, 0) + Math.max(dB, 0) + Math.abs(dA - dB);
        if (cost < bestCost) { bestCost = cost; best = ch; }
      }
      if (best) { best.list.push(i); best.last = h; } else chains.push({ last: h, list: [i] });
    }
    for (const ch of chains) {
      const b = { ac: hits[ch.list[0]].ac, bc: hits[ch.list[0]].bc, strand: hits[ch.list[0]].strand,
        as: Infinity, ae: -Infinity, bs: Infinity, be: -Infinity, match: 0, alen: 0, hits: ch.list };
      for (const i of ch.list) {
        const h = hits[i];
        b.as = Math.min(b.as, h.as); b.ae = Math.max(b.ae, h.ae);
        b.bs = Math.min(b.bs, h.bs); b.be = Math.max(b.be, h.be);
        b.match += h.match; b.alen += h.alen;
      }
      b.len = Math.max(b.ae - b.as, b.be - b.bs);
      b.identity = b.alen ? b.match / b.alen : 0;
      if (b.len >= minLen) blocks.push(b);
    }
  }
  blocks.sort((x, y) => (x.ac < y.ac ? -1 : x.ac > y.ac ? 1 : x.as - y.as));
  blocks.forEach((b, i) => { b.id = i; });
  return blocks;
}

/** Sorted, merged intervals ([[s, e]]) of a list of them. */
export function mergeIntervals(list) {
  const s = list.filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
  const out = [];
  for (const [a, b] of s) {
    const last = out[out.length - 1];
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}
const covered = (merged) => merged.reduce((n, [a, b]) => n + b - a, 0);

// --- layout ----------------------------------------------------------------------------------
/**
 * Contigs of every genome in order and orientation along the first genome of `order`.
 * Returns per genome index: { contigs: [{ name, length, offset, flip }], byName: Map, length }.
 * The first genome keeps its file order; another genome's contigs go where most of their
 * aligned bases fall on the first, turned round when most align on the other strand;
 * contigs with no block follow, longest first.
 */
export function layoutGenomes(genomes, pairs, order) {
  const ref = order[0];
  const out = new Array(genomes.length);
  const place = (g, list) => {
    let offset = 0;
    const contigs = list.map((c) => { const x = { name: c.name, length: c.length, offset, flip: !!c.flip }; offset += c.length; return x; });
    out[g] = { contigs, byName: new Map(contigs.map((c) => [c.name, c])), length: offset };
  };
  place(ref, genomes[ref].contigs);
  const refAt = out[ref];
  for (let g = 0; g < genomes.length; g++) {
    if (g === ref) continue;
    const p = pairs.find((x) => (x.a === ref && x.b === g) || (x.a === g && x.b === ref));
    const votes = new Map(); // contig -> [{ at, w }], plus, minus
    for (const b of p?.blocks || []) {
      const [mine, other] = p.a === ref ? [side(b, "b"), side(b, "a")] : [side(b, "a"), side(b, "b")];
      const rc = refAt.byName.get(other.c);
      if (!rc) continue;
      if (!votes.has(mine.c)) votes.set(mine.c, { at: [], plus: 0, minus: 0 });
      const v = votes.get(mine.c);
      const w = mine.e - mine.s;
      v.at.push({ at: rc.offset + (other.s + other.e) / 2, w });
      if (b.strand > 0) v.plus += w; else v.minus += w;
    }
    const anchored = [], rest = [];
    for (const c of genomes[g].contigs) {
      const v = votes.get(c.name);
      if (!v) { rest.push({ ...c, flip: false }); continue; }
      anchored.push({ ...c, flip: v.minus > v.plus, anchor: weightedMedian(v.at) });
    }
    anchored.sort((x, y) => x.anchor - y.anchor);
    rest.sort((x, y) => y.length - x.length);
    place(g, [...anchored, ...rest]);
  }
  return out;
}
function weightedMedian(list) {
  const s = list.slice().sort((x, y) => x.at - y.at);
  const total = s.reduce((n, x) => n + x.w, 0);
  let acc = 0;
  for (const x of s) { acc += x.w; if (acc >= total / 2) return x.at; }
  return s.length ? s[s.length - 1].at : 0;
}

/** One side of a block or hit: { c, s, e }. */
export function side(x, which) {
  return which === "a" ? { c: x.ac, s: x.as, e: x.ae } : { c: x.bc, s: x.bs, e: x.be };
}

/** An interval of a contig in the drawing's coordinates ([s, e] along the laid-out genome), or null. */
export function toDisplay(lay, contig, s, e) {
  const c = lay.byName.get(contig);
  if (!c) return null;
  return c.flip ? [c.offset + c.length - e, c.offset + c.length - s] : [c.offset + s, c.offset + e];
}

/** The contig and position at a point of the drawing: { contig, pos } (pos 0-based on the contig as given). */
export function fromDisplay(lay, x) {
  const list = lay.contigs;
  let lo = 0, hi = list.length - 1;
  while (lo < hi) { const m = (lo + hi + 1) >> 1; if (list[m].offset <= x) lo = m; else hi = m - 1; }
  const c = list[lo];
  if (!c) return null;
  const into = Math.max(0, Math.min(c.length, x - c.offset));
  return { contig: c.name, pos: Math.round(c.flip ? c.length - into : into) };
}

// --- statistics -----------------------------------------------------------------------------
/** The kept hits of a pair (those in blocks). */
export function keptHits(pair) {
  const out = [];
  for (const b of pair.blocks) for (const i of b.hits) out.push(pair.hits[i]);
  return out;
}

/**
 * Numbers for one pair (blocks already made): { alignedA, alignedB (bp), fracA, fracB, identity,
 * blocks, inversions, breakpoints }.
 */
export function pairStats(pair, genomes) {
  const kept = keptHits(pair);
  const per = (which) => {
    const by = new Map();
    for (const h of kept) {
      const sd = side(h, which);
      if (!by.has(sd.c)) by.set(sd.c, []);
      by.get(sd.c).push([sd.s, sd.e]);
    }
    let n = 0;
    for (const list of by.values()) n += covered(mergeIntervals(list));
    return n;
  };
  const lenOf = (g) => genomes[g].contigs.reduce((n, c) => n + c.length, 0);
  const alignedA = per("a"), alignedB = per("b");
  let match = 0, alen = 0;
  for (const h of kept) { match += h.match; alen += h.alen; }

  // inversions: blocks on the other strand from most of their contig pair's aligned bases
  const major = new Map();
  for (const b of pair.blocks) {
    const k = b.ac + "\t" + b.bc;
    major.set(k, (major.get(k) || 0) + b.strand * b.len);
  }
  const inverted = (b) => b.strand !== ((major.get(b.ac + "\t" + b.bc) || 1) >= 0 ? 1 : -1);
  const inversions = pair.blocks.filter(inverted).length;

  // breakpoints: along each contig of b, neighbouring blocks that are not neighbours on a
  // in the same order and orientation (a change of contig on a is not counted: a draft's ends)
  const aOrder = new Map(genomes[pair.a].contigs.map((c, i) => [c.name, i]));
  const bOrder = new Map(genomes[pair.b].contigs.map((c, i) => [c.name, i]));
  const byA = pair.blocks.slice().sort((x, y) => (aOrder.get(x.ac) - aOrder.get(y.ac)) || x.as - y.as);
  const rank = new Map(byA.map((b, i) => [b, i]));
  const byB = pair.blocks.slice().sort((x, y) => (bOrder.get(x.bc) - bOrder.get(y.bc)) || x.bs - y.bs);
  let breakpoints = 0;
  for (let i = 1; i < byB.length; i++) {
    const p = byB[i - 1], q = byB[i];
    if (p.bc !== q.bc || p.ac !== q.ac) continue;
    const d = rank.get(q) - rank.get(p);
    const together = p.strand === q.strand && ((p.strand > 0 && d === 1) || (p.strand < 0 && d === -1));
    if (!together) breakpoints++;
  }
  const la = lenOf(pair.a), lb = lenOf(pair.b);
  return { alignedA, alignedB, fracA: la ? alignedA / la : 0, fracB: lb ? alignedB / lb : 0,
    identity: alen ? match / alen : 0, match, alen, blocks: pair.blocks.length, inversions, breakpoints, inverted };
}

/** Stretches of each genome no other genome aligns to (kept hits only), `minLen` or longer: [{ g, contig, start, end }]. */
export function uniqueRegions(genomes, pairs, minLen = 1000) {
  const cover = genomes.map(() => new Map());
  const add = (g, c, s, e) => {
    const m = cover[g];
    if (!m.has(c)) m.set(c, []);
    m.get(c).push([s, e]);
  };
  for (const p of pairs) {
    for (const h of keptHits(p)) { add(p.a, h.ac, h.as, h.ae); add(p.b, h.bc, h.bs, h.be); }
  }
  const out = [];
  genomes.forEach((gen, g) => {
    for (const c of gen.contigs) {
      const merged = mergeIntervals(cover[g].get(c.name) || []);
      let at = 0;
      for (const [s, e] of [...merged, [c.length, c.length]]) {
        if (s - at >= minLen) out.push({ g, contig: c.name, start: at, end: s });
        at = Math.max(at, e);
      }
    }
  });
  return out;
}

/**
 * Where a stretch of genome g lies in the others, through the kept hits:
 * Map(genome -> [{ c, s, e }]) (merged per contig).
 */
export function project(pairs, g, contig, s, e) {
  const out = new Map();
  for (const p of pairs) {
    if (p.a !== g && p.b !== g) continue;
    const fromA = p.a === g;
    const other = fromA ? p.b : p.a;
    const got = [];
    for (const h of keptHits(p)) {
      const me = side(h, fromA ? "a" : "b"), them = side(h, fromA ? "b" : "a");
      if (me.c !== contig || me.e <= s || me.s >= e) continue;
      const x0 = Math.max(s, me.s), x1 = Math.min(e, me.e);
      const f = (x) => (x - me.s) / Math.max(1, me.e - me.s);
      let y0, y1;
      if (h.strand > 0) { y0 = them.s + f(x0) * (them.e - them.s); y1 = them.s + f(x1) * (them.e - them.s); }
      else { y0 = them.e - f(x1) * (them.e - them.s); y1 = them.e - f(x0) * (them.e - them.s); }
      got.push({ c: them.c, s: Math.round(y0), e: Math.round(y1) });
    }
    const byC = new Map();
    for (const x of got) { if (!byC.has(x.c)) byC.set(x.c, []); byC.get(x.c).push([x.s, x.e]); }
    const list = [];
    for (const [c, iv] of byC) for (const [a, b] of mergeIntervals(iv)) list.push({ c, s: a, e: b });
    if (list.length) out.set(other, list);
  }
  return out;
}

/**
 * Everything the results need from the genomes and the pairs' hits:
 * { pairs (with blocks and stats), unique, totals }. Settings: minLen, maxGap, minUnique.
 */
export function compare(genomes, rawPairs, { minLen = 1000, maxGap = 10000, minUnique = 1000 } = {}) {
  const pairs = rawPairs.map((p) => {
    const q = { ...p, blocks: chainBlocks(p.hits, { minLen, maxGap }) };
    q.stats = pairStats(q, genomes);
    return q;
  });
  const unique = uniqueRegions(genomes, pairs, minUnique);
  let match = 0, alen = 0, blocks = 0, inversions = 0, breakpoints = 0;
  for (const p of pairs) {
    match += p.stats.match; alen += p.stats.alen; blocks += p.stats.blocks;
    inversions += p.stats.inversions; breakpoints += p.stats.breakpoints;
  }
  const uniqueBp = genomes.map((_, g) => unique.filter((u) => u.g === g).reduce((n, u) => n + u.end - u.start, 0));
  return { pairs, unique, totals: { identity: alen ? match / alen : 0, blocks, inversions, breakpoints, uniqueBp } };
}

// --- tables ------------------------------------------------------------------------------------
const pct = (x) => (100 * x).toFixed(2);
/** Collinear blocks as TSV (1-based, inclusive). */
export function blocksTsv(genomes, pairs) {
  const rows = [["genome_a", "contig_a", "start_a", "end_a", "genome_b", "contig_b", "start_b", "end_b", "strand", "length", "identity_pct", "inverted"]];
  for (const p of pairs) {
    for (const b of p.blocks) {
      rows.push([genomes[p.a].name, b.ac, b.as + 1, b.ae, genomes[p.b].name, b.bc, b.bs + 1, b.be, b.strand > 0 ? "+" : "-",
        b.len, pct(b.identity), p.stats?.inverted(b) ? "yes" : "no"]);
    }
  }
  return rows.map((r) => r.join("\t")).join("\n") + "\n";
}
/** Unique regions as TSV (1-based, inclusive). */
export function uniqueTsv(genomes, unique) {
  const rows = [["genome", "contig", "start", "end", "length"]];
  for (const u of unique) rows.push([genomes[u.g].name, u.contig, u.start + 1, u.end, u.end - u.start]);
  return rows.map((r) => r.join("\t")).join("\n") + "\n";
}
/** Pair summary as TSV. */
export function pairsTsv(genomes, pairs) {
  const rows = [["genome_a", "genome_b", "preset", "distance", "aligned_a_pct", "aligned_b_pct", "identity_pct", "blocks", "inversions", "breakpoints"]];
  for (const p of pairs) {
    const s = p.stats;
    rows.push([genomes[p.a].name, genomes[p.b].name, p.preset || "", p.distance == null ? "" : p.distance.toFixed(4),
      pct(s.fracA), pct(s.fracB), pct(s.identity), s.blocks, s.inversions, s.breakpoints]);
  }
  return rows.map((r) => r.join("\t")).join("\n") + "\n";
}

/**
 * Pieces of FASTA records, read as text comes: push(text) then end() gives
 * [{ contig, start, end, seq }] for the wanted [{ contig, start, end }] (0-based, half-open).
 */
export class FastaSlicer {
  constructor(wanted) {
    this.by = new Map();
    for (const w of wanted) {
      if (!this.by.has(w.contig)) this.by.set(w.contig, []);
      this.by.get(w.contig).push({ ...w, parts: [] });
    }
    for (const list of this.by.values()) list.sort((x, y) => x.start - y.start);
    this.rest = "";
    this.cur = null;
    this.pos = 0;
  }
  push(text) {
    const t = this.rest + text;
    let start = 0;
    for (;;) {
      const nl = t.indexOf("\n", start);
      if (nl < 0) break;
      this.line(t.slice(start, nl));
      start = nl + 1;
    }
    this.rest = t.slice(start);
  }
  line(l) {
    l = l.replace(/\r$/, "");
    if (l.startsWith(">")) { this.cur = this.by.get(l.slice(1).trim().split(/\s+/)[0]) || null; this.pos = 0; return; }
    const seq = l.replace(/\s+/g, "");
    if (!seq) return;
    const s = this.pos, e = s + seq.length;
    if (this.cur) for (const w of this.cur) if (w.start < e && w.end > s) w.parts.push(seq.slice(Math.max(0, w.start - s), Math.min(seq.length, w.end - s)));
    this.pos = e;
  }
  end() {
    if (this.rest) this.line(this.rest);
    this.rest = "";
    const out = [];
    for (const list of this.by.values()) for (const w of list) out.push({ contig: w.contig, start: w.start, end: w.end, seq: w.parts.join("") });
    return out;
  }
}
