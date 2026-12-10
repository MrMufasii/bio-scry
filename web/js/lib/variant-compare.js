// Variants of several samples against one reference, side by side: read VCF files line
// by line (only what the comparison needs is kept), line the calls up in one table of
// variant by sample, filter it, and count: per sample, per gene, SNP distances on the
// core sites, and a SNP alignment of those sites. No DOM here, so Node tests run it.
//
// A cell of the table is one of:
//   a call   { gt, dp, af, q }  the sample has this variant (dp: depth, af: allele fraction 0-1, q: QUAL)
//   0        called as the reference here (or no call, and nothing says the place was not covered)
//   null     no call: the place was not covered (a "." genotype, or "-"/"N" in Snippy's aligned FASTA)
// A call below the quality, depth or fraction thresholds counts as no call.

// --- effect classes -----------------------------------------------------------------------------
/** The classes the effect filter offers, most severe first: [id, label]. */
export const EFFECT_CLASSES = [
  ["nonsense", "Nonsense (new stop)"],
  ["frameshift", "Frameshift"],
  ["startstop", "Start or stop lost"],
  ["missense", "Missense"],
  ["inframe", "In-frame insertion or deletion"],
  ["synonymous", "Synonymous"],
  ["noncoding", "In an RNA gene or other feature"],
  ["intergenic", "Between genes"],
  ["other", "Other"],
  ["none", "No gene effects"],
];
const CLASS_RANK = new Map(EFFECT_CLASSES.map(([id], i) => [id, i]));
/** The class of one Sequence Ontology term (snpEff's names). */
function termClass(t) {
  if (t === "stop_gained") return "nonsense";
  if (t === "frameshift_variant") return "frameshift";
  if (t === "start_lost" || t === "stop_lost") return "startstop";
  if (t === "missense_variant") return "missense";
  if (/inframe_(insertion|deletion)$/.test(t)) return "inframe";
  if (t === "synonymous_variant" || t === "stop_retained_variant" || t === "initiator_codon_variant" || t === "start_retained_variant") return "synonymous";
  if (t === "intergenic_region" || t === "upstream_gene_variant" || t === "downstream_gene_variant" || t === "intergenic_variant") return "intergenic";
  if (/non_coding|transcript|intron|exon|rRNA|tRNA|RNA/.test(t)) return "noncoding";
  return "other";
}
/** The most severe class of a variant's effect terms ("none" without any). */
export function effectClass(terms) {
  if (!terms || !terms.length) return "none";
  let best = "other";
  for (const t of terms) {
    const c = termClass(t);
    if (CLASS_RANK.get(c) < CLASS_RANK.get(best)) best = c;
  }
  return best;
}
export const classLabel = (id) => EFFECT_CLASSES.find((c) => c[0] === id)?.[1] || id;
/** Whether the class changes a protein (for the accent in the density plot). */
export const changesProtein = (cls) => ["nonsense", "frameshift", "startstop", "missense", "inframe"].includes(cls);

/** snp, mnp, ins, del or complex, from the alleles. */
export function variantKind(ref, alt) {
  if (ref.length === alt.length) return ref.length === 1 ? "snp" : "mnp";
  if (ref.length === 1 && alt.startsWith(ref)) return "ins";
  if (alt.length === 1 && ref.startsWith(alt)) return "del";
  return "complex";
}

// --- reading a VCF ------------------------------------------------------------------------------
const num = (v) => (v == null || v === "" || v === "." ? null : Number(v));
function infoMap(text) {
  const m = new Map();
  if (!text || text === ".") return m;
  for (const part of text.split(";")) {
    const i = part.indexOf("=");
    if (i < 0) m.set(part, true);
    else m.set(part.slice(0, i), part.slice(i + 1));
  }
  return m;
}

/**
 * A VCF reader fed one line at a time (so a file is never held whole).
 * result(): { contigs: [{ name, length }], reference, samples: [name], sets: [set] }, one set
 * per sample column (one for a VCF without genotypes). A set: { name, column, contigs,
 * reference, sites: Map(key -> site), calls: Map(key -> cell), miss: Set("chrom\tpos") };
 * sites are shared by the sets of one file. key: "chrom\tpos\tref\talt".
 */
export function vcfReader() {
  const contigs = [];
  let reference = "";
  let samples = null;
  const sites = new Map();
  let sets = null;
  let records = 0;
  function header(line) {
    const c = /^##contig=<ID=([^,>]+)(?:.*?length=(\d+))?/.exec(line);
    if (c) contigs.push({ name: c[1], length: c[2] ? Number(c[2]) : 0 });
    const r = /^##reference=(.*)$/.exec(line);
    if (r) reference = r[1].trim().replace(/^file:\/\//, "");
  }
  function start(line) {
    const cols = line.split("\t");
    samples = cols.length > 9 ? cols.slice(9) : [];
    const n = Math.max(1, samples.length);
    sets = Array.from({ length: n }, (_, i) => ({ name: samples[i] || "", column: i, sites, calls: new Map(), miss: new Set() }));
  }
  function record(line) {
    if (!sets) start("#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO");
    const c = line.split("\t");
    if (c.length < 5) return;
    const chrom = c[0], pos = Number(c[1]), ref = c[3].toUpperCase();
    if (!(pos > 0)) return;
    records++;
    const alts = c[4].split(",").map((a) => a.toUpperCase());
    const q = num(c[5]);
    const info = infoMap(c[7]);
    // the gene effects of each allele (snpEff's ANN, or the app's own in the same form)
    const ann = new Map(); // alt -> { terms, gene, change }
    if (typeof info.get("ANN") === "string") {
      for (const e of info.get("ANN").split(",")) {
        const f = e.split("|");
        const a = (f[0] || "").toUpperCase();
        let x = ann.get(a);
        if (!x) ann.set(a, (x = { terms: [], gene: "", change: "" }));
        for (const t of (f[1] || "").split("&")) if (t && !x.terms.includes(t)) x.terms.push(t);
        const isGene = !/intergenic|upstream|downstream/.test(f[1] || "");
        if (f[3] && (!x.gene || (isGene && x.intergenic))) { x.gene = f[3]; x.intergenic = !isGene; }
        if (!x.change && (f[10] || f[9])) x.change = f[10] || f[9];
      }
    }
    const keys = alts.map((alt) => {
      if (alt === "*" || alt === "." || alt.startsWith("<")) return null;
      const key = `${chrom}\t${pos}\t${ref}\t${alt}`;
      if (!sites.has(key)) {
        const a = ann.get(alt) || { terms: [], gene: "", change: "" };
        sites.set(key, { key, chrom, pos, ref, alt, kind: variantKind(ref, alt), terms: a.terms, cls: effectClass(a.terms), gene: a.gene, change: a.change });
      }
      return key;
    });
    const list = (v) => (v == null || v === true ? [] : String(v).split(",").map(num));
    const fmt = c[8] ? c[8].split(":") : [];
    for (const set of sets) {
      let gt = null, f = null;
      if (samples.length) {
        const v = (c[9 + set.column] || ".").split(":");
        f = new Map(fmt.map((k, i) => [k, v[i]]));
        gt = f.get("GT") ?? null;
      }
      // the allele called: the first non-reference one in the genotype
      let idx = 1, het = false;
      if (gt != null) {
        const parts = gt.split(/[/|]/);
        if (parts.every((p) => p === "." || p === "")) { set.miss.add(`${chrom}\t${pos}`); continue; }
        const nz = parts.filter((p) => p !== "0" && p !== ".").map(Number);
        if (!nz.length) continue; // reference
        idx = nz[0];
        het = parts.some((p) => p === "0") || new Set(nz).size > 1;
      }
      const key = keys[idx - 1];
      if (!key) continue;
      const dp = num(f?.get("DP")) ?? (sets.length === 1 ? num(info.get("DP")) : null);
      let af = null;
      const ad = list(f?.get("AD"));
      if (ad.length > idx && ad.every((x) => x != null)) { const s = ad.reduce((a, b) => a + b, 0); if (s > 0) af = ad[idx] / s; }
      if (af == null) {
        const ao = list(f?.get("AO") ?? (sets.length === 1 ? info.get("AO") : null));
        const ro = num(f?.get("RO") ?? (sets.length === 1 ? info.get("RO") : null));
        if (ao.length >= idx && ao[idx - 1] != null && ro != null && ao[idx - 1] + ro > 0) af = ao[idx - 1] / (ao[idx - 1] + ro);
      }
      if (af == null && sets.length === 1 && typeof info.get("DP4") === "string") {
        const d4 = list(info.get("DP4"));
        const s = d4.reduce((a, b) => a + (b || 0), 0);
        if (d4.length === 4 && s > 0) af = (d4[2] + d4[3]) / s;
      }
      if (af == null) { const x = num(f?.get("AF")); if (x != null && !Number.isNaN(x)) af = x; }
      set.calls.set(key, { gt: gt ?? "1", dp, af, q, het });
    }
  }
  return {
    line(l) {
      if (!l) return;
      if (l.charCodeAt(l.length - 1) === 13) l = l.slice(0, -1);
      if (l.startsWith("##")) header(l);
      else if (l.startsWith("#CHROM")) start(l);
      else if (!l.startsWith("#")) record(l);
    },
    result() {
      if (!sets) start("#CHROM");
      // without ##contig lines: the sequences the records name (no lengths)
      const ctg = contigs.length ? contigs : [...new Set([...sites.values()].map((s) => s.chrom))].map((name) => ({ name, length: 0 }));
      for (const s of sets) { s.contigs = ctg; s.reference = reference; }
      return { contigs: ctg, reference, samples: samples || [], sets, records };
    },
  };
}
/** A whole VCF text through the reader (tests, small files). */
export function parseVcf(text) {
  const r = vcfReader();
  for (const l of text.split("\n")) r.line(l);
  return r.result();
}

// --- which reference ----------------------------------------------------------------------------
/** A key for the reference: its sequences with their lengths ("name:length|..."), names only when lengths are unknown. */
export function referenceKey(contigs) {
  const named = [...contigs].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return named.map((c) => (c.length ? `${c.name}:${c.length}` : c.name)).join("|");
}
/**
 * Whether two call sets are against the same reference: the same sequences with the same
 * lengths; when one side does not give lengths, its sequence names must all be in the other.
 */
export function sameReference(a, b) {
  const la = a.every((c) => c.length), lb = b.every((c) => c.length);
  if (la && lb) return referenceKey(a) === referenceKey(b);
  const [small, big] = la ? [b, a] : [a, b];
  const names = new Set(big.map((c) => c.name));
  return small.length > 0 && small.every((c) => names.has(c.name));
}
/** A short description of a reference: "NC_000913.3, 4,641,655 bp" or "3 sequences, 5,120,331 bp". */
export function describeReference(contigs, name = "") {
  const total = contigs.reduce((s, c) => s + (c.length || 0), 0);
  const what = contigs.length === 1 ? contigs[0].name : `${contigs.length} sequences`;
  return (name ? `${name}: ` : "") + what + (total ? `, ${total.toLocaleString("en-US")} bp` : "");
}

// --- the table ----------------------------------------------------------------------------------
/**
 * One row per variant seen in any of the sets (all against one reference), in the order of
 * the reference's sequences, then by position. row: { key, chrom, pos, ref, alt, kind, terms,
 * cls, gene, change, cells: [cell, ...] } (one cell per set, as described at the top).
 * A set may carry noCover: Set("chrom\tpos") of places its aligned FASTA shows as not covered.
 */
export function buildMatrix(sets) {
  const sites = new Map();
  for (const s of sets) for (const k of s.calls.keys()) if (!sites.has(k)) sites.set(k, s.sites.get(k));
  const order = new Map();
  for (const s of sets) for (const c of s.contigs || []) if (!order.has(c.name)) order.set(c.name, order.size);
  const list = [...sites.values()].sort((a, b) => (order.get(a.chrom) ?? 1e9) - (order.get(b.chrom) ?? 1e9) || (a.chrom < b.chrom ? -1 : a.chrom > b.chrom ? 1 : 0)
    || a.pos - b.pos || (a.alt < b.alt ? -1 : a.alt > b.alt ? 1 : 0));
  const rows = list.map((site) => {
    const p = `${site.chrom}\t${site.pos}`;
    const cells = sets.map((s) => {
      const call = s.calls.get(site.key);
      if (call) return call;
      if (s.miss.has(p) || s.noCover?.has(p)) return null;
      return 0;
    });
    return { ...site, cells };
  });
  return { names: sets.map((s) => s.name), contigs: sets[0]?.contigs || [], rows };
}

/** Where to look: "chr:1,000-2,000", "1000-2000" (any sequence) or "chr" (all of it); null when empty or unreadable. */
export function parseRegion(text) {
  const t = String(text || "").trim().replace(/,/g, "");
  if (!t) return null;
  let m = /^(\d+)\s*[-.]+\s*(\d+)$/.exec(t);
  if (m) return { chr: null, start: Math.min(+m[1], +m[2]), end: Math.max(+m[1], +m[2]) };
  m = /^(.+?):(\d+)\s*[-.]+\s*(\d+)$/.exec(t);
  if (m) return { chr: m[1], start: Math.min(+m[2], +m[3]), end: Math.max(+m[2], +m[3]) };
  m = /^(.+?):(\d+)$/.exec(t);
  if (m) return { chr: m[1], start: +m[2], end: +m[2] };
  return { chr: t, start: 1, end: Infinity };
}

/**
 * The state of each sample for a row under the thresholds: 1 has the variant, 0 called as
 * the reference, -1 no call (not covered, or a call below the thresholds).
 */
export function rowStates(row, f = {}) {
  return row.cells.map((c) => {
    if (c === 0) return 0;
    if (c == null) return -1;
    if (f.minQual != null && c.q != null && c.q < f.minQual) return -1;
    if (f.minDepth != null && c.dp != null && c.dp < f.minDepth) return -1;
    if (f.minAF != null && c.af != null && c.af < f.minAF) return -1;
    return 1;
  });
}

/**
 * A row filter. f: { classes: [id] (null: all), minQual, minDepth, minAF, text (gene, locus
 * tag, change), region (parseRegion), mode, A: [sample index], B: [sample index] }.
 * mode: "any" (at least one sample has it), "all" (every sample has it), "ab" (every sample
 * of A has it and every sample of B is called as the reference), "unique" (exactly one sample
 * has it), "differs" (some have it, some are called as the reference).
 */
export function rowFilter(f = {}) {
  const classes = f.classes ? new Set(f.classes) : null;
  const text = String(f.text || "").trim().toLowerCase();
  const reg = f.region || null;
  const A = f.A || [], B = f.B || [];
  return (row) => {
    if (classes && !classes.has(row.cls)) return false;
    if (reg && ((reg.chr && reg.chr !== row.chrom) || row.pos + Math.max(1, row.ref.length) - 1 < reg.start || row.pos > reg.end)) return false;
    if (text && !(row.gene.toLowerCase().includes(text) || row.change.toLowerCase().includes(text))) return false;
    const st = rowStates(row, f);
    let yes = 0, ref = 0;
    for (const x of st) { if (x === 1) yes++; else if (x === 0) ref++; }
    if (!yes) return false;
    switch (f.mode || "any") {
      case "all": return yes === st.length;
      case "ab": return A.length > 0 && A.every((i) => st[i] === 1) && B.every((i) => st[i] === 0);
      case "unique": return yes === 1;
      case "differs": return ref > 0;
      default: return true;
    }
  };
}

// --- counts -------------------------------------------------------------------------------------
/** Per sample, how many of the rows it has, by effect class: [{ name, total, by: { cls: n } }]. */
export function countsBySample(m, rows, f = {}) {
  const out = m.names.map((name) => ({ name, total: 0, by: {} }));
  for (const r of rows) {
    rowStates(r, f).forEach((x, i) => {
      if (x !== 1) return;
      out[i].total++;
      out[i].by[r.cls] = (out[i].by[r.cls] || 0) + 1;
    });
  }
  return out;
}
/** Genes by the number of rows in them, most first: [{ gene, n, samples }] (samples: how many samples have one). */
export function countsByGene(rows, f = {}) {
  const g = new Map();
  for (const r of rows) {
    if (!r.gene || r.cls === "intergenic" || r.cls === "none") continue;
    let x = g.get(r.gene);
    if (!x) g.set(r.gene, (x = { gene: r.gene, n: 0, has: new Set() }));
    x.n++;
    rowStates(r, f).forEach((s, i) => { if (s === 1) x.has.add(i); });
  }
  return [...g.values()].map((x) => ({ gene: x.gene, n: x.n, samples: x.has.size }))
    .sort((a, b) => b.n - a.n || b.samples - a.samples || (a.gene < b.gene ? -1 : 1));
}

// --- core SNP sites -----------------------------------------------------------------------------
/**
 * The core SNP sites of the rows: single-base substitutions, by place, where every sample
 * has a call (the variant or the reference). A place where any sample has no call is left
 * out (counted in `dropped`), so distances and the alignment use the same sites for all.
 * Returns { sites: [{ chrom, pos, ref, bases: [base per sample] }], dropped }.
 */
export function coreSites(m, rows, f = {}) {
  const at = new Map(); // "chrom\tpos" -> { chrom, pos, ref, bases, gap }
  for (const r of rows) {
    if (r.kind !== "snp") continue;
    const p = `${r.chrom}\t${r.pos}`;
    let s = at.get(p);
    if (!s) at.set(p, (s = { chrom: r.chrom, pos: r.pos, ref: r.ref, bases: m.names.map(() => r.ref), gap: false }));
    rowStates(r, f).forEach((x, i) => {
      if (x === 1) s.bases[i] = r.alt;
      else if (x === -1) s.gap = true;
    });
  }
  const sites = [];
  let dropped = 0;
  for (const s of at.values()) {
    if (s.gap) { dropped++; continue; }
    sites.push({ chrom: s.chrom, pos: s.pos, ref: s.ref, bases: s.bases });
  }
  return { sites, dropped };
}
/** Pairwise SNP distances over the core sites: an n by n array of counts. */
export function snpDistances(core, n) {
  const d = Array.from({ length: n }, () => new Array(n).fill(0));
  for (const s of core.sites) {
    for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) if (s.bases[i] !== s.bases[j]) { d[i][j]++; d[j][i]++; }
  }
  return d;
}
const tsvCell = (v) => String(v ?? "").replace(/[\t\r\n]+/g, " ");
/** The distances as TSV, with the sample names along both edges. */
export function distancesTsv(names, d) {
  return [["", ...names].map(tsvCell).join("\t"), ...names.map((n, i) => [n, ...d[i]].map(tsvCell).join("\t"))].join("\n") + "\n";
}
/** FASTA of the core sites, one sequence per sample (the reference first, if asked). */
export function coreFasta(names, core, { withReference = false, width = 60 } = {}) {
  const wrap = (s) => (s.match(new RegExp(`.{1,${width}}`, "g")) || [""]).join("\n");
  const safe = (n) => String(n).replace(/\s+/g, "_");
  let out = "";
  if (withReference) out += `>Reference\n${wrap(core.sites.map((s) => s.ref).join(""))}\n`;
  names.forEach((n, i) => { out += `>${safe(n)}\n${wrap(core.sites.map((s) => s.bases[i]).join(""))}\n`; });
  return out;
}

// --- the table as text --------------------------------------------------------------------------
/** What a cell says: "T 58x 100%", "ref" or "no call". */
export function cellText(c, alt = "") {
  if (c === 0) return "ref";
  if (c == null) return "no call";
  const parts = [alt.length > 12 ? `${alt.length} bp` : alt];
  if (c.het) parts.push("mixed");
  if (c.dp != null) parts.push(`${c.dp}x`);
  if (c.af != null) parts.push(`${Math.round(c.af * 100)}%`);
  return parts.join(" ");
}
/** The rows as TSV: one line per variant, and per sample its call, depth and allele fraction. */
export function matrixTsv(m, rows, f = {}) {
  const head = ["Sequence", "Position", "Ref", "Alt", "Type", "Gene", "Effect class", "Effects", "Change", "Samples with it"];
  for (const n of m.names) head.push(`${n}`, `${n} depth`, `${n} allele fraction`);
  const lines = [head.map(tsvCell).join("\t")];
  for (const r of rows) {
    const st = rowStates(r, f);
    const line = [r.chrom, r.pos, r.ref, r.alt, r.kind, r.gene, classLabel(r.cls), r.terms.join("&"), r.change, st.filter((x) => x === 1).length];
    r.cells.forEach((c, i) => {
      const call = st[i] === 1 ? "variant" : st[i] === 0 ? "ref" : c && typeof c === "object" ? "below thresholds" : "no call";
      line.push(call, c && typeof c === "object" && c.dp != null ? c.dp : "", c && typeof c === "object" && c.af != null ? c.af.toFixed(3) : "");
    });
    lines.push(line.map(tsvCell).join("\t"));
  }
  return lines.join("\n") + "\n";
}

// --- Snippy's aligned FASTA: which places were covered ------------------------------------------
/**
 * A reader for Snippy's snps.aligned.fa (the reference with "-" where no read covers it and
 * "N" where too few do), fed one line at a time. want: Map(chrom -> sorted positions,
 * 1-based). result(): Set("chrom\tpos") of the wanted places that are not covered.
 */
export function coverReader(want) {
  const out = new Set();
  let list = null, at = 0, k = 0, chrom = "";
  return {
    line(l) {
      if (!l) return;
      if (l.charCodeAt(l.length - 1) === 13) l = l.slice(0, -1);
      if (l[0] === ">") {
        chrom = l.slice(1).trim().split(/\s/)[0];
        list = want.get(chrom) || null;
        at = 0; k = 0;
        return;
      }
      if (list) {
        while (k < list.length && list[k] <= at + l.length) {
          const ch = l.charCodeAt(list[k] - at - 1) | 32; // lower case
          if (ch !== 97 && ch !== 99 && ch !== 103 && ch !== 116) out.add(`${chrom}\t${list[k]}`);
          k++;
        }
      }
      at += l.length;
    },
    result() { return out; },
  };
}
