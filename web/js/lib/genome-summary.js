// A sample's genome in brief, for its overview: the contigs of its assembly (lengths, which are
// circular, GC skew of the largest), its genes from the annotation (GFF3), where its resistance
// genes sit (amr-combined.tsv), and which contigs are plasmids (MOB-suite's contig_report.txt).
// Pure logic, no DOM: the files are read line by line and only the small summary is kept.
import { parseAssemblyInfo } from "./assembly.js";

export const SKEW_WINDOWS = 360;
const BIN = 500; // bases per counting bin while reading (the skew windows are made of these)
const HEAD = 40; // first bases of a sequence: with its length, how a renamed copy is recognised

// --- reading ----------------------------------------------------------------------------------------
/**
 * Call fn(line) for each line of a Blob (gzip is opened), reading it in pieces: the whole text is
 * never held. fn may return false to stop early.
 */
export async function eachLine(blob, fn) {
  const magic = new Uint8Array(await blob.slice(0, 2).arrayBuffer());
  let stream = blob.stream();
  if (magic[0] === 0x1f && magic[1] === 0x8b) stream = stream.pipeThrough(new DecompressionStream("gzip"));
  const reader = stream.getReader();
  const dec = new TextDecoder();
  let rest = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      const text = rest + (done ? dec.decode() : dec.decode(value, { stream: true }));
      const lines = text.split("\n");
      rest = done ? "" : lines.pop();
      for (const l of lines) {
        if (fn(l.endsWith("\r") ? l.slice(0, -1) : l) === false) { await reader.cancel(); return; }
      }
      if (done) return;
    }
  } finally { reader.releaseLock?.(); }
}

/** Circularity a FASTA header states: true (Unicycler circular=true, Raven XO:i:1), false, or null (not said). */
export function headerCircular(header) {
  const m = /\bcircular=(true|false|yes|no)\b/i.exec(header);
  if (m) return /true|yes/i.test(m[1]);
  const x = /\bXO:i:(\d)\b/.exec(header);
  if (x) return x[1] === "1";
  return null;
}

/**
 * Reads a FASTA one line at a time: each sequence's name, length, stated circularity and first
 * bases, and the G and C counts of the largest one (in bins of 500 bp), for its GC skew. Only
 * the largest sequence's bins are kept while reading, so memory stays small.
 */
export class FastaSummer {
  constructor({ bin = BIN } = {}) {
    this.bin = bin;
    this.contigs = [];
    this.cur = null;
    this.best = null; // { contig, g, c } of the largest so far
  }
  line(l) {
    if (l.startsWith(">")) { this.end(); return this.start(l.slice(1)); }
    const c = this.cur;
    if (!c) return;
    for (let i = 0; i < l.length; i++) {
      const ch = l.charCodeAt(i);
      if (ch <= 32) continue;
      if (c.len < HEAD) c.head += l[i].toUpperCase();
      const b = (c.len / this.bin) | 0;
      if (b >= c.g.length) { c.g.push(0); c.c.push(0); }
      if (ch === 71 || ch === 103) c.g[b]++;
      else if (ch === 67 || ch === 99) c.c[b]++;
      c.len++;
    }
  }
  start(header) {
    const name = header.trim().split(/\s+/)[0] || `seq${this.contigs.length + 1}`;
    this.cur = { name, header, len: 0, head: "", g: [], c: [] };
  }
  end() {
    const c = this.cur;
    if (!c) return;
    this.contigs.push({ name: c.name, length: c.len, circular: headerCircular(c.header), key: `${c.len}:${c.head}` });
    if (!this.best || c.len > this.best.len) this.best = c;
    this.cur = null;
  }
  /** { contigs: [{ name, length, circular, key }] longest first, skew: { contig, values[] } | null } */
  finish(windows = SKEW_WINDOWS) {
    this.end();
    const b = this.best;
    const contigs = this.contigs.sort((x, y) => y.length - x.length);
    this.contigs = [];
    this.best = null;
    return { contigs, skew: b && b.len ? { contig: b.name, values: skewWindows(b.g, b.c, windows) } : null };
  }
}

/** GC skew, (G - C) / (G + C), in `windows` windows made of the counting bins (fewer if there are fewer bins). */
export function skewWindows(g, c, windows = SKEW_WINDOWS) {
  const nb = g.length;
  const n = Math.min(windows, nb);
  const out = new Array(n);
  for (let i = 0; i < n; i++) {
    let G = 0, C = 0;
    for (let b = Math.floor((i * nb) / n); b < Math.floor(((i + 1) * nb) / n); b++) { G += g[b]; C += c[b]; }
    out[i] = G + C ? Math.round(((G - C) / (G + C)) * 1e4) / 1e4 : 0;
  }
  return out;
}

/** The summary of an assembly Blob (FASTA, maybe gzipped), read in pieces. */
export async function summarizeAssembly(blob, windows = SKEW_WINDOWS) {
  const f = new FastaSummer();
  await eachLine(blob, (l) => { f.line(l); });
  return f.finish(windows);
}

// --- annotation ---------------------------------------------------------------------------------------
const GENE_TYPES = new Set(["CDS", "tRNA", "rRNA", "tmRNA", "ncRNA"]);
const dec = (v) => { try { return decodeURIComponent(v); } catch { return v; } };
function attrs(col) {
  const out = {};
  for (const part of (col || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = dec(part.slice(i + 1).trim());
  }
  return out;
}
/** A short name for a feature: its gene symbol, or a Name that looks like one, else "". */
function shortName(a) {
  if (a.gene) return a.gene;
  if (a.Name && a.Name.length <= 14 && !/\s/.test(a.Name)) return a.Name;
  return "";
}

/**
 * Reads a GFF3 one line at a time: its genes (CDS and RNA genes; "gene" lines only when there is
 * nothing else) as { chr, start, end, strand, name, tag } (0-based, half-open), and the sequences of
 * a ##FASTA section as { name, length, key }, to match renamed contigs to the assembly's.
 */
export class GffReader {
  constructor() { this.genes = []; this.plain = []; this.seqs = []; this.fasta = false; this.cur = null; }
  line(l) {
    if (this.fasta) {
      if (l.startsWith(">")) {
        this.endSeq();
        this.cur = { name: l.slice(1).trim().split(/\s+/)[0], length: 0, head: "" };
      } else if (this.cur) {
        const t = l.trim();
        if (this.cur.length < HEAD) this.cur.head += t.slice(0, HEAD - this.cur.length).toUpperCase();
        this.cur.length += t.length;
      }
      return;
    }
    if (!l || l[0] === "#") { if (l.startsWith("##FASTA")) this.fasta = true; return; }
    const c = l.split("\t");
    if (c.length < 9) return;
    const type = c[2];
    if (!GENE_TYPES.has(type) && type !== "gene") return;
    const a = attrs(c[8]);
    const g = { chr: c[0], start: Number(c[3]) - 1, end: Number(c[4]), strand: c[6] === "-" ? -1 : c[6] === "+" ? 1 : 0,
      name: shortName(a), tag: a.locus_tag || a.ID || "" };
    if (!(g.end > g.start)) return;
    (type === "gene" ? this.plain : this.genes).push(g);
  }
  endSeq() { if (this.cur) this.seqs.push({ name: this.cur.name, length: this.cur.length, key: `${this.cur.length}:${this.cur.head}` }); this.cur = null; }
  finish() {
    this.endSeq();
    const genes = (this.genes.length ? this.genes : this.plain).sort((a, b) => (a.chr < b.chr ? -1 : a.chr > b.chr ? 1 : a.start - b.start));
    const out = { genes, seqs: this.seqs };
    this.genes = this.plain = this.seqs = [];
    return out;
  }
}

/** The genes of a GFF3 Blob, read in pieces. */
export async function readGff(blob) {
  const r = new GffReader();
  await eachLine(blob, (l) => { r.line(l); });
  return r.finish();
}

/**
 * Names the annotation gave sequences -> the assembly's names, where they differ (Bakta renames
 * contigs unless asked not to). Matched by length and first bases.
 */
export function contigAliases(asmContigs, annSeqs) {
  const map = new Map();
  const names = new Set(asmContigs.map((c) => c.name));
  const byKey = new Map();
  for (const c of asmContigs) if (!byKey.has(c.key)) byKey.set(c.key, c.name);
  for (const s of annSeqs) {
    if (names.has(s.name)) continue;
    const to = byKey.get(s.key);
    if (to) map.set(s.name, to);
  }
  return map;
}

/** Genes by contig (the assembly's names), each list by start. */
export function genesByContig(genes, alias = new Map()) {
  const by = new Map();
  for (const g of genes) {
    const chr = alias.get(g.chr) || g.chr;
    let list = by.get(chr);
    if (!list) by.set(chr, (list = []));
    list.push(chr === g.chr ? g : { ...g, chr });
  }
  for (const list of by.values()) list.sort((a, b) => a.start - b.start);
  return by;
}

/**
 * How much of each of `bins` equal stretches of a contig is covered by genes, per strand:
 * { plus: Float32Array, minus: Float32Array } (0 to 1).
 */
export function geneDensity(genes, length, bins = 720) {
  const plus = new Float32Array(bins), minus = new Float32Array(bins);
  if (!length) return { plus, minus };
  const w = length / bins;
  for (const g of genes) {
    const arr = g.strand < 0 ? minus : plus;
    const a = Math.max(0, g.start), b = Math.min(length, g.end);
    for (let i = Math.floor(a / w); i < bins && i * w < b; i++) {
      const lo = Math.max(a, i * w), hi = Math.min(b, (i + 1) * w);
      if (hi > lo) arr[i] = Math.min(1, arr[i] + (hi - lo) / w);
    }
  }
  return { plus, minus };
}

// --- resistance ---------------------------------------------------------------------------------------
/** "contig_2:1201-2100 +" -> { chr, start, end, strand } (0-based, half-open), or null (a protein-only hit). */
export function parseLocation(loc) {
  const m = /^(.+):(\d+)-(\d+)(?: ([+-]))?$/.exec(String(loc || "").trim());
  if (!m) return null;
  const a = Number(m[2]), b = Number(m[3]);
  return { chr: m[1], start: Math.min(a, b) - 1, end: Math.max(a, b), strand: m[4] === "-" ? -1 : m[4] === "+" ? 1 : 0 };
}

/** The one drug class a hit is filed under: carbapenem when the subclass says so, else the first class named. */
export function primaryClass(cls, subclass = "") {
  if (/carbapenem/i.test(subclass) || /carbapenem/i.test(cls)) return "carbapenem";
  const first = String(cls || "").split(/[/;,]/).map((x) => x.trim()).find(Boolean);
  return first ? first.toLowerCase() : "other";
}

/** Rows of a TSV with a header line, as objects keyed by column name. */
export function parseTsvRows(text) {
  const lines = String(text).split("\n").filter((l) => l.trim());
  if (!lines.length) return [];
  const head = lines[0].replace(/^#/, "").replace(/\r$/, "").split("\t");
  return lines.slice(1).map((l) => {
    const c = l.replace(/\r$/, "").split("\t");
    return Object.fromEntries(head.map((k, i) => [k, c[i] ?? ""]));
  });
}

const overlaps = (a, b) => a.chr === b.chr && Math.min(a.end, b.end) - Math.max(a.start, b.start) > 0.5 * Math.min(a.end - a.start, b.end - b.start);

/**
 * The resistance genes and point mutations of amr-combined.tsv (columns Gene, Type, Class, Subclass,
 * % Identity, Location, Database, Product), one per place: an abricate hit where AMRFinderPlus
 * already found one is left out. Each: { gene, kind: "gene" | "mutation", cls, classText, product,
 * identity, db, chr, start, end, strand } (chr null when the table gives no place).
 */
export function resistanceHits(text) {
  const out = [];
  for (const r of parseTsvRows(text)) {
    const type = r.Type || "";
    const kind = /point mutation/i.test(type) ? "mutation" : /resistance|^AMR$/i.test(type) ? "gene" : null;
    if (!kind || !r.Gene) continue;
    const at = parseLocation(r.Location);
    out.push({ gene: r.Gene, kind, cls: primaryClass(r.Class, r.Subclass), classText: r.Subclass && r.Subclass !== r.Class ? `${r.Class} / ${r.Subclass}` : r.Class || "",
      product: r.Product || "", identity: r["% Identity"] || "", db: r.Database || "",
      chr: at ? at.chr : null, start: at ? at.start : 0, end: at ? at.end : 0, strand: at ? at.strand : 0 });
  }
  const amrf = out.filter((x) => !/^abricate/i.test(x.db));
  const kept = [];
  for (const x of out) {
    if (/^abricate/i.test(x.db) && x.chr && amrf.some((y) => y.chr && overlaps(x, y))) continue;
    if (kept.some((y) => y.gene === x.gene && y.chr === x.chr && y.start === x.start && y.end === x.end)) continue;
    kept.push(x);
  }
  return kept;
}

/**
 * The hits by drug class: [{ cls, hits, contigs }] (contigs: the names they sit on, in order of
 * first appearance). order(a, b) sorts the class names (default: alphabetical).
 */
export function groupByClass(hits, order = (a, b) => a.localeCompare(b)) {
  const by = new Map();
  for (const x of hits) {
    let g = by.get(x.cls);
    if (!g) by.set(x.cls, (g = { cls: x.cls, hits: [], contigs: [] }));
    g.hits.push(x);
    if (x.chr && !g.contigs.includes(x.chr)) g.contigs.push(x.chr);
  }
  const list = [...by.values()].sort((a, b) => order(a.cls, b.cls));
  for (const g of list) g.hits.sort((a, b) => (a.kind === b.kind ? a.gene.localeCompare(b.gene) : a.kind === "gene" ? -1 : 1));
  return list;
}

// --- plasmids ----------------------------------------------------------------------------------------
/**
 * MOB-suite's contig_report.txt (columns molecule_type, primary_cluster_id, contig_id, size,
 * circularity_status) as contig name -> { plasmid, cluster, circular (true or null), size }.
 */
export function contigRoles(text) {
  const map = new Map();
  for (const r of parseTsvRows(text)) {
    const name = String(r.contig_id || "").trim().split(/\s+/)[0];
    if (!name) continue;
    const plasmid = r.molecule_type === "plasmid";
    map.set(name, { plasmid, chromosome: r.molecule_type === "chromosome", cluster: plasmid ? r.primary_cluster_id || "" : "",
      circular: /^circular$/i.test(r.circularity_status || "") ? true : null, size: Number(r.size) || 0 });
  }
  return map;
}

/** Contig name -> true for the circular contigs of Flye's assembly_info.txt. */
export function flyeCircular(text) {
  const map = new Map();
  for (const r of parseAssemblyInfo(text)) if (r.name && r.circular) map.set(r.name, true);
  return map;
}

// --- putting it together ------------------------------------------------------------------------------
/** "NODE_12_length_5321_cov_20.1" -> "NODE_12"; other names as they are. */
export const shortContig = (name) => (/^(NODE_\d+)_length_/.exec(name || "") || [])[1] || name || "";

/** Where the contigs sit on one ring of the whole assembly: name -> offset, longest first. */
export function ringOffsets(contigs) {
  const off = new Map();
  let at = 0;
  for (const c of contigs) { off.set(c.name, at); at += c.length; }
  return { offsets: off, total: at };
}

/**
 * The window of `span` bases around a hit on its contig (clamped to the contig), and the genes in
 * it: { chr, start, end, genes }. genes: that contig's genes by start (may be empty).
 */
export function geneWindow(hit, contigLength, genes = [], span = 12000) {
  const len = contigLength || hit.end;
  const mid = (hit.start + hit.end) / 2;
  let start = Math.round(mid - span / 2), end = start + span;
  if (start < 0) { end -= start; start = 0; }
  if (end > len) { start = Math.max(0, start - (end - len)); end = len; }
  return { chr: hit.chr, start, end, genes: genes.filter((g) => g.end > start && g.start < end) };
}

/**
 * Spreads label angles (radians, clockwise from the top) so neighbours are at least `gap` apart,
 * keeping each as near its own angle as it can. Returns the new angles in the input's order.
 */
export function spreadAngles(angles, gap) {
  const n = angles.length;
  if (n < 2) return angles.slice();
  const TAU = 2 * Math.PI;
  if (n * gap >= TAU) gap = TAU / n;
  const idx = angles.map((a, i) => i).sort((i, j) => angles[i] - angles[j]);
  const a = idx.map((i) => angles[i]);
  for (let pass = 0; pass < 40; pass++) {
    let moved = false;
    for (let k = 0; k < n; k++) {
      const next = k + 1 < n ? a[k + 1] : a[0] + TAU;
      const d = next - a[k];
      if (d < gap - 1e-9) {
        const push = (gap - d) / 2;
        a[k] -= push;
        if (k + 1 < n) a[k + 1] += push; else a[0] += push;
        moved = true;
      }
    }
    if (!moved) break;
  }
  const out = new Array(n);
  idx.forEach((i, k) => { out[i] = a[k]; });
  return out;
}

/**
 * One plain sentence (or two) about the resistance: which classes, and where most of it sits.
 * place(chr) -> { label, plasmid } names a contig.
 */
export function resistanceSentence(groups, place = (chr) => ({ label: chr, plasmid: false })) {
  const hits = groups.flatMap((g) => g.hits);
  if (!hits.length) return "";
  const names = groups.map((g) => g.cls);
  const and = (l) => (l.length === 1 ? l[0] : `${l.slice(0, -1).join(", ")} and ${l[l.length - 1]}`);
  const genes = hits.filter((x) => x.kind === "gene").length, muts = hits.length - genes;
  const what = [genes ? `${genes} gene${genes === 1 ? "" : "s"}` : "", muts ? `${muts} point mutation${muts === 1 ? "" : "s"}` : ""].filter(Boolean).join(" and ");
  const What = what[0].toUpperCase() + what.slice(1);
  let text = names.length <= 3 ? `${What} linked to ${and(names)} resistance.`
    : `${What} linked to resistance in ${names.length} drug classes, among them ${and(names.slice(0, 3))}.`;
  const placed = hits.filter((x) => x.chr);
  if (!placed.length) return text;
  const count = new Map();
  for (const x of placed) count.set(x.chr, (count.get(x.chr) || 0) + 1);
  const [top, n] = [...count].sort((a, b) => b[1] - a[1])[0];
  const p = place(top);
  const where = `${p.label}${p.plasmid ? ", a plasmid" : ""}`;
  if (placed.length === 1) text += ` It sits on ${where}.`;
  else if (count.size === 1) text += ` All of ${placed.length === hits.length ? "them" : "those with a position"} sit on ${where}.`;
  else if (n > placed.length / 2) text += ` Most (${n} of ${placed.length}) sit on ${where}.`;
  else text += ` They are spread over ${count.size} contigs.`;
  return text;
}
