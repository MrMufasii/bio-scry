// What a variant does to the genes of an annotated reference: the columns Snippy
// fills from snpEff (FTYPE, STRAND, NT_POS, AA_POS, EFFECT, LOCUS_TAG, GENE,
// PRODUCT), worked out here because snpEff (Java) does not run in the browser.
//
// The reference's genes come from a GenBank file (multi-record: Bakta's .gbff,
// NCBI RefSeq) or from GFF3 (Bakta's .gff3, which carries the sequence after
// ##FASTA, or NCBI's next to a FASTA file). No DOM here: this runs under Node too
// (web/js/lib/test/variant-effects.test.mjs).
//
// Effect names are snpEff's Sequence Ontology terms (EffectType.toSequenceOntology
// in snpEff's source) and the notation is HGVS as snpEff writes it (HgvsDna,
// HgvsProtein): three-letter amino acids, "*" for a new stop, c. for coding
// sequences and n. for everything else, insertions and deletions moved to their
// last possible position in the gene's direction, "dup" for a tandem copy.
//
//   SNP / MNP          missense_variant c.248C>T p.Ala83Val; synonymous_variant;
//                      stop_gained p.Gln50*; stop_lost p.Ter300Tyrext*?;
//                      stop_retained_variant; start_lost p.Met1?;
//                      initiator_codon_variant (one start codon to another);
//                      an MNP across two codons: c.4_6delGCTinsAAA p.AlaLeu2LysMet
//   insertion/deletion frameshift_variant c.10delA p.Lys4fs;
//                      conservative_inframe_deletion / _insertion (whole amino
//                      acids removed or added, the others unchanged) and
//                      disruptive_inframe_deletion / _insertion (an amino acid
//                      changes as well), with p.Ala34del, p.Ala34_Gly36del,
//                      p.Ala34_Gly35insVal, p.Ala34dup, p.Ala34_Gly35delinsVal
//   RNA genes, pseudogenes   non_coding_transcript_variant n.123A>G
//   between genes      intergenic_region n.<position in the sequence>A>G, with
//                      the nearest gene on each side and the distance to it
//   over a gene's edge start_lost / stop_lost (transcript_ablation when all of it
//                      is deleted), positions before the gene as c.-5, after it as c.*5;
//                      between the parts of a join(): intron_variant
//
// Where this differs from snpEff, knowingly: each variant is read on its own (two
// calls in one codon are not combined; snpEff does not combine them either), an
// in-frame change is "conservative" exactly when no other amino acid changes
// (snpEff decides from the position in the codon), upstream_gene_variant and
// downstream_gene_variant rows are not written (the nearest genes are named on the
// intergenic row instead), and a variant in two overlapping genes gives one row
// per gene.
import { parseGenbank, parseLocation, genbankToFastaGff } from "../browser/formats.js";
import { parseGff3, parseFasta, revcomp, codonToAa, startCodons } from "../browser/seqtools.js";

/** Feature types that are read as genes; the rest (repeats, signals, ...) is ignored. */
const RNA_TYPES = new Set(["tRNA", "rRNA", "ncRNA", "tmRNA", "misc_RNA", "antisense_RNA", "RNase_P_RNA", "SRP_RNA",
  "telomerase_RNA", "RNase_MRP_RNA", "snRNA", "snoRNA", "precursor_RNA", "mRNA", "transcript"]);
const GENE_TYPES = new Set(["gene", "pseudogene"]);
const isGeneLike = (type) => type === "CDS" || RNA_TYPES.has(type) || GENE_TYPES.has(type);

const AA3 = {
  A: "Ala", R: "Arg", N: "Asn", D: "Asp", C: "Cys", Q: "Gln", E: "Glu", G: "Gly", H: "His", I: "Ile",
  L: "Leu", K: "Lys", M: "Met", F: "Phe", P: "Pro", S: "Ser", T: "Thr", W: "Trp", Y: "Tyr", V: "Val",
  U: "Sec", O: "Pyl", X: "Xaa", "*": "Ter",
};
const AA1 = Object.fromEntries(Object.entries(AA3).map(([k, v]) => [v, k]));
AA1.TERM = "*";
/** Three-letter names; a stop is "Ter" as the amino acid that was there and "*" as a new one. */
const three = (aas, stop = "Ter") => [...aas].map((a) => (a === "*" ? stop : AA3[a] || "Xaa")).join("");
const MAX_HGVS_SEQ = 100; // longer inserted or deleted sequences are not spelled out

/** snpEff's impact classes. */
const IMPACT = {
  transcript_ablation: "HIGH", frameshift_variant: "HIGH", stop_gained: "HIGH", stop_lost: "HIGH", start_lost: "HIGH",
  missense_variant: "MODERATE", conservative_inframe_insertion: "MODERATE", conservative_inframe_deletion: "MODERATE",
  disruptive_inframe_insertion: "MODERATE", disruptive_inframe_deletion: "MODERATE",
  synonymous_variant: "LOW", stop_retained_variant: "LOW", initiator_codon_variant: "LOW",
  coding_sequence_variant: "MODIFIER", non_coding_transcript_variant: "MODIFIER", intron_variant: "MODIFIER",
  intergenic_region: "MODIFIER",
};
const RANK = { HIGH: 0, MODERATE: 1, LOW: 2, MODIFIER: 3 };
/** The order effects are listed and counted in (most severe first). */
export const EFFECT_ORDER = Object.keys(IMPACT);

// --- the annotation ------------------------------------------------------------------------

/**
 * @typedef {object} Feature
 * @property {string} chr
 * @property {string} type        CDS, tRNA, rRNA, ..., gene
 * @property {"+"|"-"} strand
 * @property {{start: number, end: number}[]} parts   0-based, end exclusive, in the order transcribed
 * @property {number} start       lowest position (0-based)
 * @property {number} end         highest position + 1
 * @property {boolean} wraps      crosses the origin of a circular sequence
 * @property {number} length      bases transcribed
 * @property {number} codonStart  1, 2 or 3: where the first whole codon starts
 * @property {number} table       translation table
 * @property {boolean} pseudo
 * @property {boolean} partial5   open at its 5' end (no start codon)
 * @property {boolean} partial3
 * @property {Map<number, string>} [except]  first base of a codon in the CDS -> amino acid (/transl_except)
 * @property {string} locusTag
 * @property {string} gene
 * @property {string} product
 */

function finishFeature(f) {
  f.start = Math.min(...f.parts.map((p) => p.start));
  f.end = Math.max(...f.parts.map((p) => p.end));
  f.length = f.parts.reduce((n, p) => n + p.end - p.start, 0);
  // in the order transcribed, positions rise on + and fall on -; otherwise the origin is crossed
  f.wraps = f.parts.some((p, i) => i > 0 && (f.strand === "+" ? p.start < f.parts[i - 1].start : p.start > f.parts[i - 1].start));
  return f;
}

/** Leaves out "gene" rows that another feature (CDS, RNA) stands for, and sorts by position. */
function keepGenes(features) {
  const key = (f) => `${f.chr}\t${f.start}\t${f.end}\t${f.strand}`;
  const tags = new Set();
  const places = new Set();
  for (const f of features) {
    if (GENE_TYPES.has(f.type)) continue;
    if (f.locusTag) tags.add(f.chr + "\t" + f.locusTag);
    places.add(key(f));
  }
  const out = features.filter((f) => !GENE_TYPES.has(f.type) || !((f.locusTag && tags.has(f.chr + "\t" + f.locusTag)) || places.has(key(f))));
  for (const f of out) if (GENE_TYPES.has(f.type)) f.pseudo = f.pseudo || f.type === "pseudogene";
  return out.sort((a, b) => (a.chr < b.chr ? -1 : a.chr > b.chr ? 1 : a.start - b.start || a.end - b.end));
}

/** /transl_except=(pos:complement(4298947..4298949),aa:Sec) ... -> Map(first base of the codon in the CDS -> "U"). */
function translExcept(text, feature) {
  const map = new Map();
  for (const m of text.matchAll(/pos:\s*([^,]*\)|[^,]+),\s*aa:\s*([A-Za-z]+)/g)) {
    const { parts } = parseLocation(m[1]);
    if (!parts.length) continue;
    const first = feature.strand === "-" ? Math.max(...parts.map((p) => p.end)) - 1 : Math.min(...parts.map((p) => p.start)) - 1;
    const at = toTx(feature, first);
    const aa = AA1[m[2]] || AA1[m[2].toUpperCase()] || (m[2].length === 1 ? m[2].toUpperCase() : "X");
    if (at >= 0) map.set(at, aa);
  }
  return map;
}

/**
 * The reference of a GenBank file: its sequences and its genes.
 * @returns {{ sequences: Map<string, string>, features: Feature[], fasta: string, gff: string, circular: Set<string> }}
 *   fasta and gff: the file as FASTA and GFF3 text (formats.js: genbankToFastaGff), with
 *   the same sequence names
 */
export function annotationFromGenbank(text) {
  const sequences = new Map();
  const circular = new Set();
  const features = [];
  for (const rec of parseGenbank(text)) {
    sequences.set(rec.name, rec.sequence.toUpperCase());
    if (rec.circular) circular.add(rec.name);
    for (const g of rec.features) {
      if (!isGeneLike(g.type)) continue;
      const loc = parseLocation(g.loc);
      if (!loc.parts.length) continue;
      const strand = loc.parts[0].strand;
      const f = finishFeature({
        chr: rec.name, type: g.type, strand,
        parts: loc.parts.map((p) => ({ start: p.start - 1, end: p.end })),
        codonStart: Math.min(3, Math.max(1, Number(g.q.codon_start) || 1)),
        table: Number(g.q.transl_table) || 11,
        pseudo: "pseudo" in g.q || "pseudogene" in g.q,
        partial5: loc.partial5, partial3: loc.partial3,
        locusTag: g.q.locus_tag || "", gene: g.q.gene || "", product: g.q.product || "",
      });
      if (g.q.transl_except) f.except = translExcept(g.q.transl_except, f);
      else if (g.type === "CDS") {
        // Bakta writes no /transl_except in GenBank, but this note
        const sec = /codon on position (\d+) is a selenocysteine codon/.exec(g.q.note || "");
        if (sec) f.except = new Map([[(f.codonStart - 1) + (Number(sec[1]) - 1) * 3, "U"]]);
      }
      features.push(f);
    }
  }
  const { fasta, gff } = genbankToFastaGff(text);
  return { sequences, features: keepGenes(features), fasta, gff, circular };
}

/**
 * The reference of a GFF3 file and its sequences.
 * @param {string} gffText  GFF3; the sequences may follow ##FASTA (Bakta, Prokka)
 * @param {string} [fastaText]  the sequences, when the GFF3 has none
 * @returns {{ sequences: Map<string, string>, features: Feature[], circular: Set<string> }}
 */
export function annotationFromGff(gffText, fastaText = "") {
  const sequences = new Map();
  const at = gffText.search(/^##FASTA/m);
  const embedded = at >= 0 ? gffText.slice(gffText.indexOf("\n", at) + 1) : "";
  for (const r of parseFasta(fastaText || embedded)) sequences.set(r.name, r.seq);
  const circular = new Set();
  for (const m of gffText.slice(0, at >= 0 ? at : undefined).matchAll(/^(\S+)\t[^\t]*\t(?:region|source|chromosome)\t[^\n]*Is_circular=true/gim)) circular.add(m[1]);

  const rows = parseGff3(gffText);
  const byId = new Map();
  for (const r of rows) if (r.id && !byId.has(r.id)) byId.set(r.id, r);
  // NCBI's GFF3 names the locus tag and the gene on the gene row only: look upwards
  const inherit = (r, field) => {
    for (let p = r, n = 0; p && n < 4; p = byId.get(p.parent), n++) if (p[field]) return p[field];
    return "";
  };
  const groups = new Map(); // rows of one feature (a CDS in several pieces has one ID)
  let auto = 0;
  for (const r of rows) {
    if (!isGeneLike(r.type) || (r.strand !== "+" && r.strand !== "-")) continue;
    const k = r.id && r.type === "CDS" ? `${r.chr}\t${r.type}\t${r.id}` : `#${auto++}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(r);
  }
  const features = [];
  for (const group of groups.values()) {
    const r0 = group[0];
    const len = sequences.get(r0.chr)?.length || 0;
    const sorted = [...group].sort((a, b) => (r0.strand === "+" ? a.start - b.start : b.start - a.start));
    const parts = [];
    for (const r of sorted) {
      // a feature over the origin of a circular sequence ends beyond the sequence's length
      if (len && r.end > len && r.start < len) {
        const pieces = [{ start: r.start, end: len }, { start: 0, end: r.end - len }];
        parts.push(...(r0.strand === "+" ? pieces : pieces.reverse()));
      } else parts.push({ start: r.start, end: r.end });
    }
    const parent = byId.get(r0.parent);
    const f = finishFeature({
      row: r0, chr: r0.chr, type: r0.type, strand: r0.strand, parts,
      codonStart: r0.type === "CDS" ? sorted[0].phase + 1 : 1,
      table: group.find((r) => r.translTable)?.translTable || 11,
      pseudo: group.some((r) => r.pseudo) || !!(parent && (parent.pseudo || parent.type === "pseudogene")),
      partial5: false, partial3: false, gffPartial: group.some((r) => r.partial),
      locusTag: inherit(r0, "locusTag"), gene: inherit(r0, "gene"), product: r0.product || "",
    });
    const except = group.find((r) => r.translExcept)?.translExcept;
    if (except) f.except = translExcept(except, f);
    features.push(f);
  }
  // GFF3 does not say which end of a partial CDS is open: it is the end without a start or stop codon
  for (const f of features) {
    if (f.type !== "CDS") continue;
    const seq = sequences.get(f.chr);
    if (!seq) continue;
    const cds = transcript(f, seq);
    const usable = cds.length - (f.codonStart - 1);
    if (f.codonStart > 1 || (f.gffPartial && !startCodons(f.table).includes(cds.slice(0, 3)))) f.partial5 = true;
    if (usable % 3 !== 0 || codonToAa(cds.slice(cds.length - 3), f.table) !== "*") f.partial3 = true;
  }
  // rows with a child of their own kind are containers (NCBI: gene > CDS; mRNA > CDS)
  const parents = new Set(rows.filter((r) => r.parent && isGeneLike(r.type)).map((r) => r.parent));
  const kept = features.filter((f) => !(f.row.id && parents.has(f.row.id) && f.type !== "CDS"));
  return { sequences, features: keepGenes(kept), circular };
}

/** An annotation ready for annotate(): the features of each sequence, by position. */
export function indexAnnotation(annotation) {
  if (annotation.byChr) return annotation;
  const byChr = new Map();
  for (const f of annotation.features) {
    if (!byChr.has(f.chr)) byChr.set(f.chr, []);
    byChr.get(f.chr).push(f);
  }
  annotation.byChr = byChr;
  return annotation;
}

// --- sequences of a feature -----------------------------------------------------------------

const txCache = new WeakMap();
/** The bases of a feature in the order transcribed (reverse-complemented on the minus strand). */
export function transcript(f, seq) {
  let t = txCache.get(f);
  if (t == null) {
    t = f.parts.map((p) => (f.strand === "-" ? revcomp(seq.slice(p.start, p.end)) : seq.slice(p.start, p.end))).join("");
    txCache.set(f, t);
  }
  return t;
}

/** Position in the transcript (0-based) of a position in the sequence (0-based); -1 outside its parts. */
export function toTx(f, g) {
  let off = 0;
  for (const p of f.parts) {
    if (g >= p.start && g < p.end) return off + (f.strand === "-" ? p.end - 1 - g : g - p.start);
    off += p.end - p.start;
  }
  return -1;
}

/** Amino acids of a coding sequence from `from` on, one letter each, stops as "*" (all codons). */
function translateFrom(cds, from, f, except, startIsM) {
  let out = "";
  for (let i = from; i + 3 <= cds.length; i += 3) {
    const codon = cds.slice(i, i + 3);
    let aa = except?.get(i) || codonToAa(codon, f.table);
    if (i === 0 && startIsM && startCodons(f.table).includes(codon)) aa = "M";
    out += aa;
  }
  return out;
}

/** The protein of a CDS feature as annotated (with its stop as "*" when it has one). */
export function proteinOf(f, seq) {
  return translateFrom(transcript(f, seq), f.codonStart - 1, f, f.except, !f.partial5 && f.codonStart === 1);
}

// --- one variant ----------------------------------------------------------------------------

/**
 * A variant without the bases its two alleles share: { start (0-based), ref, alt, kind }.
 * VCF writes an insertion or deletion with the base before it ("A" -> "ACG"); here
 * that is ref "" and alt "CG" one position on. kind: snp, mnp, ins, del or complex.
 */
export function trimVariant(pos, ref, alt) {
  let r = ref.toUpperCase();
  let a = alt.toUpperCase();
  let start = pos - 1;
  while (r.length && a.length && r.length + a.length > 2 && r[r.length - 1] === a[a.length - 1]) {
    r = r.slice(0, -1); a = a.slice(0, -1);
  }
  while (r.length && a.length && r[0] === a[0]) { r = r.slice(1); a = a.slice(1); start++; }
  const kind = !r.length ? "ins" : !a.length ? "del" : r.length === 1 && a.length === 1 ? "snp" : r.length === a.length ? "mnp" : "complex";
  return { start, ref: r, alt: a, kind };
}

const spell = (s) => (s.length > MAX_HGVS_SEQ ? "" : s);

/**
 * HGVS for a change at transcript position i (0-based; for an insertion: before base i).
 * num(j) writes transcript position j (0-based) as its number.
 */
function hgvsChange(kind, i, ref, alt, num, dup) {
  if (kind === "snp") return `${num(i)}${ref}>${alt}`;
  if (kind === "del") return ref.length === 1 ? `${num(i)}del${ref}` : `${num(i)}_${num(i + ref.length - 1)}del${spell(ref)}`;
  if (kind === "ins") {
    if (dup) return alt.length === 1 ? `${num(i - 1)}dup${alt}` : `${num(i - alt.length)}_${num(i - 1)}dup${spell(alt)}`;
    return `${num(i - 1)}_${num(i)}ins${spell(alt)}`;
  }
  const span = ref.length === 1 ? num(i) : `${num(i)}_${num(i + ref.length - 1)}`;
  return `${span}del${spell(ref)}ins${spell(alt)}`;
}

/** Moves an insertion or deletion in `seq` as far towards its end as it goes (HGVS's 3' rule). */
function shift3(seq, kind, i, ref, alt) {
  if (kind === "del") {
    const n = ref.length;
    while (i + n < seq.length && seq[i] === seq[i + n]) i++;
    return { i, ref: seq.slice(i, i + n), alt };
  }
  if (kind === "ins") {
    let s = alt;
    while (i < seq.length && seq[i] === s[0]) { s = s.slice(1) + seq[i]; i++; }
    return { i, ref, alt: s };
  }
  return { i, ref, alt };
}

function row(f, effects, hgvsC, hgvsP, ntPos, aaPos) {
  const impact = effects.map((e) => IMPACT[e] || "MODIFIER").sort((a, b) => RANK[a] - RANK[b])[0];
  return {
    ftype: f ? f.type : "", strand: f ? f.strand : "", ntPos, aaPos,
    effects, effect: [effects.join("&"), hgvsC, hgvsP].filter(Boolean).join(" "), hgvsC, hgvsP, impact,
    locusTag: f ? f.locusTag : "", gene: f ? f.gene : "", product: f ? f.product : "", nearby: "", feature: f || null,
  };
}

/** Where a variant lies in a feature's transcript, or how it runs over its edges. */
function place(f, v) {
  if (v.kind === "ins") {
    const a = toTx(f, v.start - 1);
    const b = toTx(f, v.start);
    if (a < 0 || b < 0 || Math.abs(a - b) !== 1) return null; // at the edge or outside: not in the feature
    return { inside: true, i: Math.max(a, b) };
  }
  const idx = [];
  for (let g = v.start; g < v.start + v.ref.length; g++) idx.push(toTx(f, g));
  const hit = idx.filter((x) => x >= 0);
  if (!hit.length) return f.wraps || v.start >= f.end || v.start + v.ref.length <= f.start ? null : { inside: false, lo: -1, hi: -1, before: false, after: false, gap: true };
  const lo = Math.min(...hit);
  const hi = Math.max(...hit);
  if (hit.length === idx.length && hi - lo + 1 === idx.length) return { inside: true, i: lo };
  // partly outside: beyond the 5' end, beyond the 3' end, or in a gap between parts
  const first = f.strand === "-" ? idx[idx.length - 1] : idx[0];
  const last = f.strand === "-" ? idx[0] : idx[idx.length - 1];
  return { inside: false, lo, hi, before: first < 0 && lo === 0, after: last < 0 && hi === f.length - 1, gap: false };
}

/** A variant in a CDS that is read as a protein. */
function codingEffect(f, seq, v, at) {
  const cds = transcript(f, seq);
  const o = f.codonStart - 1;
  const minus = f.strand === "-";
  const sh = shift3(cds, v.kind, at.i, minus ? revcomp(v.ref) : v.ref, minus ? revcomp(v.alt) : v.alt);
  const { i, ref, alt } = sh;
  const dup = v.kind === "ins" && i >= alt.length && cds.slice(i - alt.length, i) === alt;
  const hgvsC = "c." + hgvsChange(v.kind, i, ref, alt, (j) => String(j + 1), dup);
  const ntPos = `${Math.min(i + 1, cds.length)}/${cds.length}`;

  const startIsM = !f.partial5 && f.codonStart === 1;
  const refFull = translateFrom(cds, o, f, f.except, startIsM);
  const hasStop = !f.partial3 && refFull.endsWith("*");
  const aaLen = refFull.length - (hasStop ? 1 : 0);
  const mut = cds.slice(0, i) + alt + cds.slice(i + ref.length);
  const net = alt.length - ref.length;
  // /transl_except codons keep their amino acid where the reading frame is kept
  let except = f.except;
  if (except && except.size) {
    except = new Map();
    for (const [p, aa] of f.except) {
      if (p + 3 <= i) except.set(p, aa);
      else if (p >= i + ref.length && net % 3 === 0) except.set(p + net, aa);
    }
  }
  const mutFull = translateFrom(mut, o, f, except, startIsM);
  const cut = (p) => (p.includes("*") ? p.slice(0, p.indexOf("*") + 1) : p);
  const refP = cut(refFull);
  const mutP = cut(mutFull);
  const aaOf = (k) => `${Math.min(Math.max(k, 0), Math.max(aaLen - 1, 0)) + 1}/${aaLen}`;
  if (i < o) return row(f, ["coding_sequence_variant"], hgvsC, "", ntPos, ""); // before the first whole codon

  const effects = [];
  let hgvsP = "";
  let aaAt = Math.max(0, Math.floor((i - o) / 3));
  const startHit = startIsM && i < 3;
  const startLost = startHit && !startCodons(f.table).includes(mut.slice(0, 3));
  const stopAt = cds.length - 3; // first base of the stop codon, when there is one
  const stopHit = hasStop && (v.kind === "ins" ? i > stopAt : i + ref.length > stopAt);
  const stopLost = stopHit && !mutP.includes("*");

  if (net !== 0 && mutP === refP) {
    // an insertion or deletion in or at the stop codon that leaves a stop there: the protein is the same
    effects.push("stop_retained_variant");
    aaAt = aaLen;
  } else if (net % 3 !== 0) {
    effects.push("frameshift_variant");
    let k = 0;
    while (k < refP.length && k < mutP.length && refP[k] === mutP[k]) k++;
    if (k >= refP.length) k = refP.length - 1;
    if (startLost) effects.push("start_lost");
    else if (stopLost) effects.push("stop_lost");
    else if (mutP[k] === "*" && refP[k] !== "*") effects.push("stop_gained");
    aaAt = k;
    hgvsP = startLost ? "p.Met1?" : `p.${three(refP[k] || "X")}${k + 1}fs`;
  } else if (startLost) {
    effects.push("start_lost");
    if (net) effects.push(net > 0 ? "disruptive_inframe_insertion" : "disruptive_inframe_deletion");
    aaAt = 0;
    hgvsP = "p.Met1?";
  } else if (net === 0) {
    const c0 = Math.floor((i - o) / 3);
    const c1 = Math.floor((i + ref.length - 1 - o) / 3);
    let old = refFull.slice(c0, c1 + 1);
    let now = mutFull.slice(c0, c1 + 1);
    let from = c0;
    if (old === now && !(startHit && c0 === 0)) {
      effects.push(hasStop && c1 === aaLen ? "stop_retained_variant" : "synonymous_variant");
    } else {
      while (old.length > 1 && now.length > 1 && old[0] === now[0]) { old = old.slice(1); now = now.slice(1); from++; }
      while (old.length > 1 && now.length > 1 && old[old.length - 1] === now[now.length - 1]) { old = old.slice(0, -1); now = now.slice(0, -1); }
      if (startHit && c0 === 0 && from === 0) effects.push("initiator_codon_variant");
      else if (hasStop && old.includes("*") && !now.includes("*")) effects.push("stop_lost");
      else if (now.includes("*") && !old.includes("*")) { effects.push("stop_gained"); now = now.slice(0, now.indexOf("*") + 1); }
      else effects.push("missense_variant");
    }
    aaAt = from;
    if (effects[0] === "initiator_codon_variant") hgvsP = "p.Met1?";
    else if (effects[0] === "stop_lost") hgvsP = `p.${three(old)}${from + 1}${three(now)}ext*?`;
    else hgvsP = `p.${three(old)}${from + 1}${three(now, effects[0] === "stop_gained" ? "*" : "Ter")}`;
  } else {
    // in frame: what changed in the protein, without the amino acids both keep
    let pre = 0;
    while (pre < refP.length && pre < mutP.length && refP[pre] === mutP[pre]) pre++;
    let suf = 0;
    while (suf < refP.length - pre && suf < mutP.length - pre && refP[refP.length - 1 - suf] === mutP[mutP.length - 1 - suf]) suf++;
    // a new stop before the end: the protein ends there, whatever follows
    const gained = !stopLost && mutP.endsWith("*") && mutP.length < refP.length + net / 3;
    if (gained) suf = 0;
    const old = refP.slice(pre, refP.length - suf);
    const now = mutP.slice(pre, mutP.length - suf);
    const kind = net > 0 ? "insertion" : "deletion";
    if (stopLost) effects.push("stop_lost");
    if (gained) effects.push("stop_gained");
    const clean = !gained && (net > 0 ? old.length === 0 : now.length === 0);
    effects.push(`${clean ? "conservative" : "disruptive"}_inframe_${kind}`);
    aaAt = pre;
    const pos = (k) => `${three(refP[k] || "X")}${k + 1}`;
    if (stopLost) hgvsP = `p.Ter${aaLen + 1}?`;
    else if (gained) hgvsP = now === "*" ? `p.${pos(pre)}*` : `p.${pos(pre)}delins${three(now, "*")}`;
    else if (!old.length && now.length) {
      const n = now.length;
      if (pre >= n && refP.slice(pre - n, pre) === now) hgvsP = n === 1 ? `p.${pos(pre - 1)}dup` : `p.${pos(pre - n)}_${pos(pre - 1)}dup`;
      else hgvsP = `p.${pos(pre - 1)}_${pos(pre)}ins${three(now, "*")}`;
      aaAt = Math.max(0, pre - 1);
    } else if (old.length && !now.length) {
      hgvsP = old.length === 1 ? `p.${pos(pre)}del` : `p.${pos(pre)}_${pos(pre + old.length - 1)}del`;
    } else if (old.length) {
      hgvsP = `p.${old.length === 1 ? pos(pre) : `${pos(pre)}_${pos(pre + old.length - 1)}`}delins${three(now, "*")}`;
    }
  }
  return row(f, effects, hgvsC, hgvsP, ntPos, aaOf(aaAt));
}

/** A variant in a feature that is not read as a protein here (RNA genes, pseudogenes). */
function nonCodingEffect(f, seq, v, at) {
  const tx = transcript(f, seq);
  const minus = f.strand === "-";
  const sh = shift3(tx, v.kind, at.i, minus ? revcomp(v.ref) : v.ref, minus ? revcomp(v.alt) : v.alt);
  const dup = v.kind === "ins" && sh.i >= sh.alt.length && tx.slice(sh.i - sh.alt.length, sh.i) === sh.alt;
  const hgvs = "n." + hgvsChange(v.kind, sh.i, sh.ref, sh.alt, (j) => String(j + 1), dup);
  return row(f, ["non_coding_transcript_variant"], hgvs, "", `${Math.min(sh.i + 1, tx.length)}/${tx.length}`, "");
}

/** A variant that runs over an edge of a feature (or lies between its parts). */
function edgeEffect(f, v, at) {
  const coding = f.type === "CDS" && !f.pseudo;
  const minus = f.strand === "-";
  // between two parts of a join (a ribosomal frameshift site, an intron): no position in the transcript
  if (at.gap) return row(f, [coding ? "intron_variant" : "non_coding_transcript_variant"], "", "", "", "");
  // transcript numbers of the variant's two ends: before the feature -N, after it *N
  const gFirst = minus ? v.start + v.ref.length - 1 : v.start;
  const gLast = minus ? v.start : v.start + v.ref.length - 1;
  const num = (g) => {
    const t = toTx(f, g);
    if (t >= 0) return String(t + 1);
    if (f.wraps) return "?";
    const before = minus ? g >= f.end : g < f.start;
    const after = minus ? g < f.start : g >= f.end;
    if (before) return "-" + (minus ? g - f.end + 1 : f.start - g);
    if (after) return "*" + (minus ? f.start - g : g - f.end + 1);
    return "?"; // between two parts
  };
  const ref = minus ? revcomp(v.ref) : v.ref;
  const alt = minus ? revcomp(v.alt) : v.alt;
  const span = v.ref.length === 1 ? num(gFirst) : `${num(gFirst)}_${num(gLast)}`;
  const hgvs = (coding ? "c." : "n.") + span + "del" + spell(ref) + (alt ? "ins" + spell(alt) : "");
  if (!coding) return row(f, ["non_coding_transcript_variant"], hgvs, "", "", "");
  const effects = [];
  if (at.before && at.after && !alt) effects.push("transcript_ablation");
  else {
    if (at.before && !f.partial5) effects.push("start_lost");
    if (at.after && !f.partial3) effects.push("stop_lost");
  }
  if (!effects.length) effects.push("coding_sequence_variant");
  const aaLen = Math.floor((f.length - (f.codonStart - 1)) / 3) - (f.partial3 ? 0 : 1);
  return row(f, effects, hgvs, effects.includes("start_lost") ? "p.Met1?" : "",
    at.lo >= 0 ? `${at.lo + 1}/${f.length}` : "", at.lo >= 0 && aaLen > 0 ? `${Math.min(aaLen, Math.floor(Math.max(0, at.lo - (f.codonStart - 1)) / 3) + 1)}/${aaLen}` : "");
}

/** Where a row's most severe effect stands in EFFECT_ORDER. */
const severity = (r) => Math.min(...r.effects.map((e) => (EFFECT_ORDER.indexOf(e) + 1 || EFFECT_ORDER.length + 1)));

const featureName = (f) => f.gene || f.locusTag || f.product || f.type;

/** A variant between genes: the nearest gene on each side. */
function intergenic(annotation, chr, v) {
  const feats = annotation.byChr.get(chr) || [];
  const from = v.start;
  const to = v.start + Math.max(v.ref.length, v.kind === "ins" ? 0 : 1); // exclusive
  // the stretches genes cover (a gene over the origin of a circular sequence covers two)
  const segs = [];
  for (const f of feats) {
    if (f.wraps) for (const p of f.parts) segs.push({ f, start: p.start, end: p.end });
    else segs.push({ f, start: f.start, end: f.end });
  }
  let l = null;
  let r0 = null;
  for (const g of segs) {
    if (g.end <= from && (!l || g.end > l.end)) l = g;
    if (g.start >= to && (!r0 || g.start < r0.start)) r0 = g;
  }
  let leftGap = l ? from - l.end : -1;
  let rightGap = r0 ? r0.start - to : -1;
  // on a circular sequence the neighbour may be across the origin
  const len = annotation.sequences.get(chr)?.length || 0;
  if (annotation.circular?.has(chr) && len && segs.length) {
    if (!l) { l = segs.reduce((a, b) => (b.end > a.end ? b : a)); leftGap = from + len - l.end; }
    if (!r0) { r0 = segs.reduce((a, b) => (b.start < a.start ? b : a)); rightGap = r0.start + len - to; }
  }
  const left = l ? l.f : null;
  const right = r0 ? r0.f : null;
  const num = (g) => String(g + 1);
  const dupSeq = annotation.sequences.get(chr) || "";
  const dup = v.kind === "ins" && v.start >= v.alt.length && dupSeq.slice(v.start - v.alt.length, v.start) === v.alt;
  const r = row(null, ["intergenic_region"], "n." + hgvsChange(v.kind, v.start, v.ref, v.alt, num, dup), "", "", "");
  r.ftype = "intergenic";
  const side = (f, gap, isLeft) => {
    // a gene to the left read rightwards ends here (the variant is downstream of it), and so on
    const where = (f.strand === "+") === isLeft ? "downstream" : "upstream";
    return `${gap} bp ${where} of ${featureName(f)}${f.locusTag && f.gene ? ` (${f.locusTag})` : ""}`;
  };
  const notes = [];
  if (left) notes.push(side(left, leftGap + 1, true));
  if (right) notes.push(side(right, rightGap + 1, false));
  r.nearby = notes.join("; ");
  const both = [left, right].filter((f, k, a) => f && a.indexOf(f) === k);
  r.gene = both.map((f) => f.gene || f.locusTag).filter(Boolean).join("-");
  r.locusTag = both.map((f) => f.locusTag).filter(Boolean).join("-");
  r.neighbours = { left: left ? { feature: left, distance: leftGap + 1 } : null, right: right ? { feature: right, distance: rightGap + 1 } : null };
  return r;
}

/**
 * The effect(s) of one variant: one row per gene it touches, or one intergenic row.
 * @param {object} annotation  from annotationFromGenbank / annotationFromGff
 * @param {{ chrom: string, pos: number, ref: string, alt: string }} variant  as in a VCF line (pos 1-based)
 * @returns {{ ftype, strand, ntPos, aaPos, effect, effects: string[], hgvsC, hgvsP, impact,
 *   locusTag, gene, product, nearby }[]} most severe first
 */
export function annotate(annotation, variant) {
  indexAnnotation(annotation);
  const seq = annotation.sequences.get(variant.chrom);
  const v = trimVariant(variant.pos, variant.ref, variant.alt);
  const out = [];
  if (seq) {
    for (const f of annotation.byChr.get(variant.chrom) || []) {
      if (!f.wraps && (f.start > v.start + v.ref.length || f.end < v.start)) continue;
      const at = place(f, v);
      if (!at) continue;
      if (!at.inside) out.push(edgeEffect(f, v, at));
      else if (f.type === "CDS" && !f.pseudo) out.push(codingEffect(f, seq, v, at));
      else out.push(nonCodingEffect(f, seq, v, at));
    }
  }
  if (!out.length) out.push(intergenic(annotation, variant.chrom, v));
  return out.sort((a, b) => severity(a) - severity(b));
}

// --- Snippy's files --------------------------------------------------------------------------

export const TAB_COLUMNS = ["CHROM", "POS", "TYPE", "REF", "ALT", "EVIDENCE", "FTYPE", "STRAND", "NT_POS", "AA_POS",
  "EFFECT", "LOCUS_TAG", "GENE", "PRODUCT"];

/**
 * Snippy's snps.tab with the annotation columns filled, and a last column NEARBY
 * (for a variant between genes: the nearest gene on each side). A variant in two
 * genes has a row for each.
 * @returns {{ text: string, rows: object[] }} rows: { chrom, pos, type, ref, alt, evidence, ...annotate()'s fields, variant: index }
 */
export function annotateTab(tabText, annotation) {
  const lines = tabText.split("\n").filter(Boolean);
  const head = (lines.shift() || "").split("\t");
  const col = (n) => head.indexOf(n);
  const out = [[...TAB_COLUMNS, "NEARBY"].join("\t")];
  const rows = [];
  lines.forEach((line, variant) => {
    const c = line.split("\t");
    const base = { chrom: c[col("CHROM")], pos: Number(c[col("POS")]), type: c[col("TYPE")], ref: c[col("REF")], alt: c[col("ALT")], evidence: c[col("EVIDENCE")] || "" };
    for (const e of annotate(annotation, base)) {
      rows.push({ ...base, ...e, variant });
      out.push([base.chrom, base.pos, base.type, base.ref, base.alt, base.evidence, e.ftype, e.strand, e.ntPos, e.aaPos,
        e.effect, e.locusTag, e.gene, e.product, e.nearby].join("\t"));
    }
  });
  return { text: out.join("\n") + "\n", rows };
}

const annValue = (s) => String(s ?? "").replace(/[|;,=\s]+/g, "_");

/**
 * A VCF with snpEff's ANN field added to INFO (one entry per gene the variant
 * touches; the same 16 sub-fields, so tools that read snpEff's output read this):
 * Allele | Annotation | Impact | Gene_Name | Gene_ID | Feature_Type | Feature_ID |
 * Transcript_BioType | Rank | HGVS.c | HGVS.p | cDNA.pos/length | CDS.pos/length |
 * AA.pos/length | Distance | Messages. Feature_ID is the locus tag; cDNA and CDS
 * positions are the same (no introns); Distance is filled for intergenic variants
 * (to the nearest gene).
 */
export function annotateVcf(vcfText, annotation) {
  const out = [];
  for (const line of vcfText.split("\n")) {
    if (line.startsWith("#CHROM")) {
      out.push('##INFO=<ID=ANN,Number=.,Type=String,Description="Functional annotations: \'Allele | Annotation | Annotation_Impact | ' +
        "Gene_Name | Gene_ID | Feature_Type | Feature_ID | Transcript_BioType | Rank | HGVS.c | HGVS.p | cDNA.pos / cDNA.length | " +
        "CDS.pos / CDS.length | AA.pos / AA.length | Distance | ERRORS / WARNINGS / INFO' (written by this app in snpEff's format, not by snpEff)\">");
    }
    if (!line || line.startsWith("#")) { out.push(line); continue; }
    const c = line.split("\t");
    const anns = [];
    for (const alt of c[4].split(",")) {
      if (alt === "." || alt === "*" || alt.startsWith("<")) continue;
      for (const e of annotate(annotation, { chrom: c[0], pos: Number(c[1]), ref: c[3], alt })) {
        const coding = e.ftype === "CDS" && e.hgvsC.startsWith("c.");
        const near = e.neighbours ? [e.neighbours.left, e.neighbours.right].filter(Boolean).sort((a, b) => a.distance - b.distance)[0] : null;
        anns.push([alt, e.effects.join("&"), e.impact, e.gene || e.locusTag, e.locusTag || e.gene,
          e.ftype === "intergenic" ? "intergenic_region" : "transcript", e.ftype === "intergenic" ? (e.locusTag || e.gene) : e.locusTag,
          e.ftype === "intergenic" ? "" : coding ? "protein_coding" : e.feature?.pseudo ? "pseudogene" : e.ftype, e.ftype === "intergenic" ? "" : "1/1",
          e.hgvsC, e.hgvsP, coding ? e.ntPos : "", coding ? e.ntPos : "", e.aaPos, near ? near.distance : "", ""].map(annValue).join("|"));
      }
    }
    if (anns.length) c[7] = (c[7] && c[7] !== "." ? c[7] + ";" : "") + "ANN=" + anns.join(",");
    out.push(c.join("\t"));
  }
  return out.join("\n");
}

/** Variants per effect: each variant counted once, under its most severe effect. [[effect, count], ...] */
export function effectCounts(rows) {
  const worst = new Map(); // variant -> its most severe effect over all its rows
  const rank = (e) => EFFECT_ORDER.indexOf(e) + 1 || EFFECT_ORDER.length + 1;
  for (const r of rows) {
    for (const e of r.effects) if (!worst.has(r.variant) || rank(e) < rank(worst.get(r.variant))) worst.set(r.variant, e);
  }
  const counts = new Map();
  for (const e of worst.values()) counts.set(e, (counts.get(e) || 0) + 1);
  return [...counts].sort((a, b) => rank(a[0]) - rank(b[0]));
}
