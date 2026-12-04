// Annotation features in one model, whatever the file: GFF3 (Bakta, NCBI RefSeq,
// Prokka...), BED (3 to 12 columns) and GenBank. With a region index per sequence
// and a search over names. No DOM, no dependencies beyond the browser's own
// seqtools.js / formats.js (whose GFF3 and GenBank readers are used, not copied).
//
//   const set = await openFeatures(blob, fileName?)     plain or gzipped; the kind
//                 comes from the name (formats.kindOf) or, failing that, the content
//   const set = parseFeatures(text, "gff3" | "bed" | "genbank")
//
//   set.format     "gff3" | "bed" | "genbank"
//   set.features   the top-level features, sorted by sequence (file order) and start
//   set.all        every feature, children included
//   set.contigs    [{ name, length }]   sequences named in the file; length from
//                  ##sequence-region / the GenBank sequence, else null
//   set.types      { CDS: 4315, tRNA: 88, ... }  counts over set.all
//   set.fasta      the sequences as FASTA text when the file carries them (a GFF3
//                  with ##FASTA, as Bakta and Prokka write; any GenBank), else null:
//                  pass it to reference.js to use the annotation file as reference
//   set.query(chr, start, end, { types }?)  top-level features overlapping
//                  [start, end) (0-based, half-open), sorted by start; `types`
//                  (array or Set) keeps only those types
//   set.next(chr, pos) / set.prev(chr, pos)  nearest top-level feature starting
//                  after / before pos, or null
//   set.get(id)    the feature with that ID, or null
//   set.search(text, max = 50) -> [{ feature, field, match, value }]
//                  over gene, name, locus tag, ID and product of the top-level
//                  features, case-insensitive. Ranked: the whole field equals the
//                  text ("exact"), then starts with it ("prefix"), then contains it
//                  ("substring": first where a word starts with it, then anywhere,
//                  then where all the words typed appear somewhere); within a rank
//                  gene before name before locus tag before ID before product, then
//                  shorter values, then genome order. `field` and `value` say what
//                  matched.
//
// feature: {
//   chr, start (0-based), end, strand ("+" | "-" | "."),
//   type        column 3 of GFF3 / the GenBank feature key / "feature" for BED
//   name        Name attribute (else gene, locus tag, ID); BED column 4
//   gene, locusTag, product      "" when absent. A child without gene/locus tag
//               takes its parent's; a parent without product takes its child's
//               (NCBI puts the product on the CDS under the gene)
//   label       what to print on the track: gene, else locus tag, else name
//   id, parent  (the parent's ID or ""), attributes (every attribute; for BED:
//               score, thickStart, thickEnd, itemRgb when present)
//   score (number or null), source, phase (CDS)
//   blocks      [{ start, end }] sorted, only when the feature has several parts: a
//               GFF3 feature written on several lines with one ID, a GenBank
//               join(), BED blocks. start/end span them all.
//   children    [feature] sorted by start ([] when none): the features whose Parent
//               is this one (gene -> CDS, CRISPR array -> repeats and spacers...)
// }
// Whole-sequence rows (region, source) are not features; they only give lengths.
// GTF is not read (GFF3 only): it is refused with a message.

import { parseGff3 } from "../seqtools.js";
import { kindOf, genbankToFastaGff } from "../formats.js";
import { readText } from "./bgzf.js";
import { buildIntervalIndex } from "./intervals.js";

/** BED lines as features (track, browser and comment lines skipped). */
export function parseBed(text) {
  const out = [];
  for (const raw of text.split("\n")) {
    const line = raw.charCodeAt(raw.length - 1) === 13 ? raw.slice(0, -1) : raw;
    if (!line || line[0] === "#" || line.startsWith("track") || line.startsWith("browser")) continue;
    const c = line.split(line.includes("\t") ? "\t" : /\s+/);
    if (c.length < 3) continue;
    const start = Number(c[1]);
    const end = Number(c[2]);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) continue;
    const name = c[3] && c[3] !== "." ? c[3] : "";
    const attributes = {};
    if (c[4] !== undefined && c[4] !== ".") attributes.score = c[4];
    if (c[6] !== undefined) attributes.thickStart = c[6];
    if (c[7] !== undefined) attributes.thickEnd = c[7];
    if (c[8] !== undefined && c[8] !== "." && c[8] !== "0") attributes.itemRgb = c[8];
    const f = {
      chr: c[0], start, end, strand: c[5] === "+" || c[5] === "-" ? c[5] : ".", type: "feature",
      id: "", name, gene: "", locusTag: "", product: "", parent: "", source: "bed",
      score: c[4] !== undefined && c[4] !== "." && Number.isFinite(Number(c[4])) ? Number(c[4]) : null, attributes,
    };
    const count = Number(c[9]);
    if (count > 1 && c[10] && c[11]) {
      const sizes = c[10].split(",").filter(Boolean).map(Number);
      const starts = c[11].split(",").filter(Boolean).map(Number);
      const blocks = [];
      for (let i = 0; i < count && i < sizes.length && i < starts.length; i++) blocks.push({ start: start + starts[i], end: start + starts[i] + sizes[i] });
      if (blocks.length > 1) f.blocks = blocks.sort((a, b) => a.start - b.start);
    }
    out.push(f);
  }
  return out;
}

const SEARCH_FIELDS = ["gene", "name", "locusTag", "id", "product"];

function build(rows, format, contigLengths, fasta) {
  // 1. rows sharing an ID are the parts of one feature
  const all = [];
  const byId = new Map();
  for (const r of rows) {
    const known = r.id ? byId.get(r.id) : null;
    if (known && known.chr === r.chr && known.type === r.type) {
      if (!known.blocks) known.blocks = [{ start: known.start, end: known.end }];
      known.blocks.push({ start: r.start, end: r.end });
      if (r.start < known.start) known.start = r.start;
      if (r.end > known.end) known.end = r.end;
      continue;
    }
    const f = {
      chr: r.chr, start: r.start, end: r.end, strand: r.strand, type: r.type,
      name: r.name || "", gene: r.gene || "", locusTag: r.locusTag || "", product: r.product || "", label: "",
      id: r.id || "", parent: "", attributes: r.attributes || {}, score: r.score ?? null, source: r.source || "",
      children: [],
    };
    if (r.phase !== undefined) f.phase = r.phase;
    if (r.blocks) f.blocks = r.blocks;
    f._parents = r.parent || "";
    if (f.id && !known) byId.set(f.id, f);
    all.push(f);
  }
  // 2. children under their parents
  const top = [];
  for (const f of all) {
    if (f.blocks) f.blocks.sort((a, b) => a.start - b.start);
    let placed = false;
    if (f._parents) {
      for (const pid of f._parents.split(",")) {
        const p = byId.get(pid);
        if (p && p !== f) { p.children.push(f); if (!placed) f.parent = pid; placed = true; }
      }
    }
    delete f._parents;
    if (!placed) top.push(f);
  }
  // 3. names flow down, products flow up
  const firstProduct = (f) => {
    if (f.product) return f.product;
    for (const c of f.children) { const p = firstProduct(c); if (p) return p; }
    return "";
  };
  const settle = (f, parent) => {
    if (parent) {
      if (!f.gene) f.gene = parent.gene;
      if (!f.locusTag) f.locusTag = parent.locusTag;
    }
    f.children.sort((a, b) => a.start - b.start || a.end - b.end);
    for (const c of f.children) settle(c, f);
    if (!f.product && f.children.length) f.product = firstProduct(f);
    f.label = f.gene || f.locusTag || (f.name !== f.product ? f.name : "") || f.name || f.id || f.type;
  };
  for (const f of top) settle(f, null);

  // 4. per sequence: order, index
  const contigs = [];
  const seen = new Map();
  const addContig = (name, length = null) => {
    if (seen.has(name)) { if (length != null && seen.get(name).length == null) seen.get(name).length = length; return; }
    const c = { name, length };
    seen.set(name, c);
    contigs.push(c);
  };
  for (const [name, length] of contigLengths) addContig(name, length);
  const perChr = new Map();
  for (const f of top) {
    addContig(f.chr);
    let arr = perChr.get(f.chr);
    if (!arr) perChr.set(f.chr, arr = []);
    arr.push(f);
  }
  const indexes = new Map();
  const features = [];
  for (const c of contigs) {
    const arr = perChr.get(c.name);
    if (!arr) continue;
    const idx = buildIntervalIndex(arr);
    indexes.set(c.name, idx);
    for (const f of idx.items) features.push(f);
  }
  const types = {};
  for (const f of all) types[f.type] = (types[f.type] || 0) + 1;

  // 5. search index: the lower-cased fields of the top-level features
  const hay = features.map((f) => SEARCH_FIELDS.map((k) => f[k].toLowerCase()));

  return {
    format, features, all, contigs, types, fasta: fasta || null,
    query(chr, start, end, opts) {
      const idx = indexes.get(chr);
      if (!idx) return [];
      const hits = idx.query(start, end);
      if (!opts || !opts.types) return hits;
      const keep = opts.types instanceof Set ? opts.types : new Set(opts.types);
      return hits.filter((f) => keep.has(f.type));
    },
    next(chr, pos) { return indexes.get(chr)?.next(pos) ?? null; },
    prev(chr, pos) { return indexes.get(chr)?.prev(pos) ?? null; },
    get(id) { return byId.get(id) || null; },
    search(text, max = 50) {
      const q = String(text || "").trim().toLowerCase();
      if (!q) return [];
      const words = q.split(/\s+/);
      const hits = [];
      for (let i = 0; i < features.length; i++) {
        const h = hay[i];
        let rank = 9, field = -1;
        for (let k = 0; k < h.length && rank > 0; k++) {
          const v = h[k];
          if (!v) continue;
          let r = 9;
          if (v === q) r = 0;
          else if (v.startsWith(q)) r = 1;
          else {
            const at = v.indexOf(q);
            if (at > 0) r = /[a-z0-9]/.test(v[at - 1]) ? 3 : 2;
          }
          if (r < rank) { rank = r; field = k; }
        }
        if (rank === 9 && words.length > 1) {
          const joined = h.join("\n");
          if (words.every((w) => joined.includes(w))) { rank = 4; field = h.findIndex((v) => v.includes(words[0])); }
        }
        if (rank < 9) hits.push({ i, rank, field });
      }
      hits.sort((a, b) => a.rank - b.rank || a.field - b.field || hay[a.i][a.field].length - hay[b.i][b.field].length || a.i - b.i);
      return hits.slice(0, max).map(({ i, rank, field }) => ({
        feature: features[i], field: SEARCH_FIELDS[field], value: features[i][SEARCH_FIELDS[field]],
        match: rank === 0 ? "exact" : rank === 1 ? "prefix" : "substring",
      }));
    },
  };
}

function gffContigs(text) {
  // ##sequence-region lines and whole-sequence rows give the lengths
  const out = [];
  const stop = text.indexOf("\n##FASTA");
  const re = /^##sequence-region[ \t]+(\S+)[ \t]+(\d+)[ \t]+(\d+)/gm;
  for (let m; (m = re.exec(text)) && (stop < 0 || m.index < stop);) out.push([m[1], Number(m[3])]);
  return out;
}

/** The features of a text in the given format (see the top of this file). */
export function parseFeatures(text, format) {
  if (format === "genbank") {
    const { fasta, gff } = genbankToFastaGff(text);
    const lengths = [];
    for (const m of fasta.matchAll(/^>(\S+)\n([^>]*)/gm)) lengths.push([m[1], m[2].replace(/\s+/g, "").length]);
    return build(parseGff3(gff), "genbank", lengths, fasta);
  }
  if (format === "bed") return build(parseBed(text), "bed", [], null);
  if (format !== "gff3" && format !== "gff") throw new Error(`unknown annotation format "${format}" (gff3, bed or genbank)`);
  const firstRow = /^[^#\n][^\n]*\t[^\n]*$/m.exec(text);
  if (firstRow) {
    const col9 = firstRow[0].split("\t")[8] || "";
    if (/^\s*\w+\s+"[^"]*"\s*;/.test(col9)) throw new Error("this looks like a GTF file, which is not read here (GFF3 only). Convert it to GFF3, for example with gffread or AGAT.");
  }
  const at = text.indexOf("\n##FASTA");
  let fasta = null;
  if (at >= 0) {
    const nl = text.indexOf("\n", at + 1);
    fasta = nl >= 0 ? text.slice(nl + 1) : "";
    if (!fasta.trim()) fasta = null;
  }
  return build(parseGff3(text), "gff3", gffContigs(text), fasta);
}

/** The format of an annotation file, from its name or else its first lines. */
export function featureFormat(name, head = "") {
  const kind = name ? kindOf(name) : null;
  if (kind === "gff") return "gff3";
  if (kind === "genbank" || kind === "bed") return kind;
  if (/^LOCUS\s/.test(head)) return "genbank";
  if (head.startsWith("##gff-version")) return "gff3";
  const row = head.split("\n").find((l) => l && l[0] !== "#" && !l.startsWith("track") && !l.startsWith("browser"));
  if (row) {
    const c = row.split("\t");
    if (c.length >= 9 && /^\d+$/.test(c[3]) && /^\d+$/.test(c[4])) return "gff3";
    if (row.split(/\s+/).length >= 3 && /^\d+$/.test(row.split(/\s+/)[1])) return "bed";
  }
  return null;
}

/** An annotation file (plain or gzipped Blob) as a feature set. */
export async function openFeatures(blob, name = blob.name) {
  const text = await readText(blob);
  const format = featureFormat(name, text.slice(0, 4096));
  if (!format) throw new Error("not an annotation file this browser reads (GFF3, BED or GenBank)");
  return parseFeatures(text, format);
}
