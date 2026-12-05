// Primer tools for the genome browser: the input Primer3 reads (Boulder-IO), its
// output as primer pairs in genome coordinates, and in-silico PCR (where two
// primers bind on the loaded sequences and what they would amplify).
// Plain functions, no DOM (page, scan worker and Node).
//
// Primer3 itself (primer3_core 2.6.1, tools/primer3) does all the primer
// chemistry: melting temperatures, hairpins, dimers and the choice of pairs.
import { revcomp, encode, findMotif, checkDnaPattern, composition, toTsv, toBed } from "./seqtools.js";

/** What the design form starts with (Primer3's own defaults where it has them). */
export const DESIGN_DEFAULTS = {
  productMin: 100, productMax: 1000,
  sizeMin: 18, sizeOpt: 20, sizeMax: 25,
  tmMin: 57, tmOpt: 60, tmMax: 63, tmMaxDiff: 3,
  gcMin: 30, gcMax: 70,
  numReturn: 5,
  gcClamp: 0, maxPolyX: 4,
  probe: false,
  // reaction conditions (mM, mM, mM, nM), as on the Primer3 web site
  saltMono: 50, saltDiv: 1.5, dntp: 0.6, dnaConc: 50,
};

/** Longest template handed to Primer3 (it looks at every candidate primer in it). */
export const MAX_TEMPLATE = 30000;

/**
 * Which piece of the contig Primer3 gets for a design.
 * mode "flank": the primers must lie either side of [start, end) so that the
 * product contains all of it; the template is the region plus room for primers.
 * mode "inside": the primers are picked anywhere inside the region.
 * @returns {{ tplStart: number, tplEnd: number, target: [number, number]|null }}
 *   target: [start, length] within the template
 */
export function designWindow(region, contigLength, opts) {
  const o = { ...DESIGN_DEFAULTS, ...opts };
  const len = region.end - region.start;
  if (o.mode === "inside") {
    if (len < o.productMin) throw new Error(`The region is ${len} bp, shorter than the smallest product asked for (${o.productMin} bp). Widen the region, or let the primers sit either side of it.`);
    if (len > MAX_TEMPLATE) throw new Error(`The region is ${len.toLocaleString("en")} bp. Primers can be picked inside a region of up to ${MAX_TEMPLATE.toLocaleString("en")} bp: zoom in or type a smaller region.`);
    return { tplStart: region.start, tplEnd: region.end, target: null };
  }
  const room = o.productMax - len;
  if (room < 2 * o.sizeMin) throw new Error(`The region is ${len.toLocaleString("en")} bp, too long to fit in a product of at most ${o.productMax} bp. Raise the largest product size to at least ${len + 2 * o.sizeMax + 20}, or pick primers inside the region.`);
  const tplStart = Math.max(0, region.start - room);
  const tplEnd = Math.min(contigLength, region.end + room);
  return { tplStart, tplEnd, target: [region.start - tplStart, len] };
}

/**
 * Boulder-IO input for a primer design.
 * @param {string} template the sequence primers are picked in
 * @param {object} opts see DESIGN_DEFAULTS; id; target [start, length] in the template
 */
export function designInput(template, opts = {}) {
  const o = { ...DESIGN_DEFAULTS, ...opts };
  const lines = [
    `SEQUENCE_ID=${String(o.id || "region").replace(/[\n=]/g, "_")}`,
    `SEQUENCE_TEMPLATE=${template}`,
  ];
  if (o.target) lines.push(`SEQUENCE_TARGET=${o.target[0]},${o.target[1]}`);
  lines.push(
    "PRIMER_TASK=generic",
    "PRIMER_PICK_LEFT_PRIMER=1",
    `PRIMER_PICK_INTERNAL_OLIGO=${o.probe ? 1 : 0}`,
    "PRIMER_PICK_RIGHT_PRIMER=1",
    `PRIMER_NUM_RETURN=${o.numReturn}`,
    `PRIMER_PRODUCT_SIZE_RANGE=${o.productMin}-${o.productMax}`,
    `PRIMER_MIN_SIZE=${o.sizeMin}`,
    `PRIMER_OPT_SIZE=${o.sizeOpt}`,
    `PRIMER_MAX_SIZE=${o.sizeMax}`,
    `PRIMER_MIN_TM=${o.tmMin}`,
    `PRIMER_OPT_TM=${o.tmOpt}`,
    `PRIMER_MAX_TM=${o.tmMax}`,
    `PRIMER_PAIR_MAX_DIFF_TM=${o.tmMaxDiff}`,
    `PRIMER_MIN_GC=${o.gcMin}`,
    `PRIMER_MAX_GC=${o.gcMax}`,
    `PRIMER_GC_CLAMP=${o.gcClamp}`,
    `PRIMER_MAX_POLY_X=${o.maxPolyX}`,
    ...conditions(o),
    "PRIMER_EXPLAIN_FLAG=1",
    "=",
  );
  return lines.join("\n") + "\n";
}

// SantaLucia (1998) nearest-neighbour parameters and salt correction, with
// thermodynamic alignments for hairpins and dimers.
const conditions = (o) => [
  "PRIMER_TM_FORMULA=1",
  "PRIMER_SALT_CORRECTIONS=1",
  `PRIMER_SALT_MONOVALENT=${o.saltMono}`,
  `PRIMER_SALT_DIVALENT=${o.saltDiv}`,
  `PRIMER_DNTP_CONC=${o.dntp}`,
  `PRIMER_DNA_CONC=${o.dnaConc}`,
  "PRIMER_THERMODYNAMIC_OLIGO_ALIGNMENT=1",
];

/** A primer as typed: letters only, upper case; throws with a plain message if it is not DNA. */
export function cleanPrimer(text, label = "primer") {
  const s = String(text || "").replace(/^\s*5'?\s*-?/i, "").replace(/-?\s*3'?\s*$/i, "").replace(/[\s\d-]+/g, "").toUpperCase().replace(/U/g, "T");
  if (!s) throw new Error(`Type the ${label} (5' to 3').`);
  checkDnaPattern(s);
  if (s.length < 10) throw new Error(`The ${label} is ${s.length} bases; a primer needs at least 10.`);
  if (s.length > 60) throw new Error(`The ${label} is ${s.length} bases; at most 60 can be checked.`);
  return s;
}

/**
 * Boulder-IO input that has Primer3 report on primers the user already has
 * (melting temperature, GC, hairpin, self- and pair-complementarity).
 * Primers with ambiguity codes cannot be scored by Primer3.
 */
export function checkInput(left, right, opts = {}) {
  const o = { ...DESIGN_DEFAULTS, ...opts };
  const lines = ["SEQUENCE_ID=check", "PRIMER_TASK=check_primers"];
  if (left) lines.push(`SEQUENCE_PRIMER=${left}`);
  if (right) lines.push(`SEQUENCE_PRIMER_REVCOMP=${right}`);
  lines.push(
    `PRIMER_PICK_LEFT_PRIMER=${left ? 1 : 0}`,
    "PRIMER_PICK_INTERNAL_OLIGO=0",
    `PRIMER_PICK_RIGHT_PRIMER=${right ? 1 : 0}`,
    "PRIMER_PICK_ANYWAY=1",
    "PRIMER_MIN_SIZE=10", "PRIMER_MAX_SIZE=36",
    ...conditions(o),
    "PRIMER_EXPLAIN_FLAG=1",
    "=",
  );
  return lines.join("\n") + "\n";
}

/** The longest oligo Primer3 will score (its own PRIMER_MAX_SIZE limit). */
export const MAX_CHECKED = 36;

/**
 * Boulder-IO input that has Primer3 report on a whole list of primers at once: one record
 * per oligo, so a book of fifty is filled in by one run rather than fifty.
 * Oligos longer than MAX_CHECKED are not included; Primer3 will not score them.
 *
 * The length, temperature and GC limits are opened right up on purpose. This is a
 * catalogue of primers that already exist, not a design run: judging an oligo already in
 * the freezer against the optimum for a new one would have Primer3 report "temperature too
 * low" for a perfectly ordinary M13 primer. What is left in PROBLEMS is the chemistry that
 * is wrong whatever the primer was made for — hairpins and self-dimers.
 */
export function checkManyInput(primers, opts = {}) {
  const o = { ...DESIGN_DEFAULTS, ...opts };
  const head = [...conditions(o), "PRIMER_EXPLAIN_FLAG=1", "PRIMER_PICK_ANYWAY=1",
    "PRIMER_PICK_LEFT_PRIMER=1", "PRIMER_PICK_INTERNAL_OLIGO=0", "PRIMER_PICK_RIGHT_PRIMER=0",
    "PRIMER_MIN_SIZE=10", `PRIMER_MAX_SIZE=${MAX_CHECKED}`,
    "PRIMER_MIN_TM=20", "PRIMER_MAX_TM=95", "PRIMER_MIN_GC=0", "PRIMER_MAX_GC=100",
    `PRIMER_MAX_POLY_X=${MAX_CHECKED}`, "PRIMER_MAX_NS_ACCEPTED=0"];
  return primers.map((p, i) => ["SEQUENCE_ID=" + (p.id || `oligo_${i}`), "PRIMER_TASK=check_primers",
    `SEQUENCE_PRIMER=${p.seq || p}`, ...head, "="].join("\n")).join("\n") + "\n";
}

/** Records of a Boulder-IO text: one object of TAG -> value per record. */
export function parseBoulder(text) {
  const out = [];
  let cur = {};
  let any = false;
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\r$/, "");
    if (line === "=") { out.push(cur); cur = {}; any = false; continue; }
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    cur[line.slice(0, eq)] = line.slice(eq + 1);
    any = true;
  }
  if (any) out.push(cur);
  return out;
}

const num = (v) => (v === undefined || v === "" ? null : Number(v));

function oligo(rec, side, i) {
  const p = `PRIMER_${side}_${i}`;
  if (rec[p + "_SEQUENCE"] === undefined) return null;
  const [pos, len] = (rec[p] || "0,0").split(",").map(Number);
  return {
    seq: rec[p + "_SEQUENCE"], pos, len,
    tm: num(rec[p + "_TM"]), gc: num(rec[p + "_GC_PERCENT"]),
    selfAny: num(rec[p + "_SELF_ANY_TH"] ?? rec[p + "_SELF_ANY"]),
    selfEnd: num(rec[p + "_SELF_END_TH"] ?? rec[p + "_SELF_END"]),
    hairpin: num(rec[p + "_HAIRPIN_TH"]),
    endStability: num(rec[p + "_END_STABILITY"]),
    penalty: num(rec[p + "_PENALTY"]),
    problems: rec[p + "_PROBLEMS"] || "",
  };
}

/**
 * The primer pairs of one Primer3 output record, placed on the genome.
 * @param {object} rec from parseBoulder()
 * @param {{ chr: string, tplStart: number }} where the template came from
 * @returns {{ rank, chr, start, end, productSize, productTm, penalty, complAny, complEnd,
 *   left, right, internal }[]} left/right/internal: { seq, start, end, strand, tm, gc,
 *   selfAny, selfEnd, hairpin, penalty } (start/end on the contig, 0-based half-open)
 */
export function primerPairs(rec, where) {
  const n = Number(rec.PRIMER_PAIR_NUM_RETURNED || 0);
  const out = [];
  for (let i = 0; i < n; i++) {
    const left = oligo(rec, "LEFT", i);
    const right = oligo(rec, "RIGHT", i);
    if (!left || !right) continue;
    left.start = where.tplStart + left.pos;
    left.end = left.start + left.len;
    left.strand = "+";
    // Primer3 gives a right primer by its 5' end, the rightmost base
    right.end = where.tplStart + right.pos + 1;
    right.start = right.end - right.len;
    right.strand = "-";
    const internal = oligo(rec, "INTERNAL", i);
    if (internal) {
      internal.start = where.tplStart + internal.pos;
      internal.end = internal.start + internal.len;
      internal.strand = "+";
    }
    const p = `PRIMER_PAIR_${i}`;
    out.push({
      rank: i + 1, chr: where.chr, start: left.start, end: right.end,
      productSize: num(rec[p + "_PRODUCT_SIZE"]), productTm: num(rec[p + "_PRODUCT_TM"]),
      penalty: num(rec[p + "_PENALTY"]),
      complAny: num(rec[p + "_COMPL_ANY_TH"] ?? rec[p + "_COMPL_ANY"]),
      complEnd: num(rec[p + "_COMPL_END_TH"] ?? rec[p + "_COMPL_END"]),
      left, right, internal,
    });
  }
  return out;
}

/** Primer3's own account of why candidates were rejected, as short lines. */
export function explain(rec) {
  const out = [];
  if (rec.PRIMER_ERROR) out.push("Primer3: " + rec.PRIMER_ERROR);
  if (rec.PRIMER_WARNING) out.push("Primer3 warning: " + rec.PRIMER_WARNING);
  for (const [tag, label] of [["PRIMER_LEFT_EXPLAIN", "Forward primers"], ["PRIMER_RIGHT_EXPLAIN", "Reverse primers"],
    ["PRIMER_INTERNAL_EXPLAIN", "Probes"], ["PRIMER_PAIR_EXPLAIN", "Pairs"]]) {
    if (rec[tag]) out.push(`${label}: ${rec[tag]}`);
  }
  return out;
}

const f1 = (v) => (v === null || v === undefined ? "" : v.toFixed(1));
const f2 = (v) => (v === null || v === undefined ? "" : v.toFixed(2));

export const PAIR_COLUMNS = ["pair", "sequence", "product_start", "product_end", "product_bp", "product_tm", "pair_penalty",
  "pair_compl_any", "pair_compl_end",
  "forward", "f_start", "f_end", "f_tm", "f_gc", "f_self_any", "f_self_end", "f_hairpin", "f_penalty",
  "reverse", "r_start", "r_end", "r_tm", "r_gc", "r_self_any", "r_self_end", "r_hairpin", "r_penalty",
  "probe", "p_start", "p_end", "p_tm", "p_gc"];

/** Primer pairs as a table (1-based inclusive positions). */
export function pairsToTsv(pairs) {
  const side = (o) => [o.seq, o.start + 1, o.end, f1(o.tm), f1(o.gc), f2(o.selfAny), f2(o.selfEnd), f2(o.hairpin), f2(o.penalty)];
  return toTsv(PAIR_COLUMNS, pairs.map((p) => [
    p.rank, p.chr, p.start + 1, p.end, p.productSize, f1(p.productTm), f2(p.penalty), f2(p.complAny), f2(p.complEnd),
    ...side(p.left), ...side(p.right),
    ...(p.internal ? [p.internal.seq, p.internal.start + 1, p.internal.end, f1(p.internal.tm), f1(p.internal.gc)] : ["", "", "", "", ""]),
  ]));
}

/** One feature per pair, the primers as blocks (for the track and for BED12). */
export function pairsToFeatures(pairs, prefix = "pair") {
  return pairs.map((p) => ({
    chr: p.chr, start: p.start, end: p.end, strand: "+",
    name: `${prefix} ${p.rank} (${p.productSize ?? p.end - p.start} bp)`,
    blocks: [{ start: p.left.start, end: p.left.end }, { start: p.right.start, end: p.right.end }],
    forward: p.left.seq, reverse: p.right.seq,
  }));
}

export const pairsToBed = (pairs, trackName = "primers") => toBed(pairsToFeatures(pairs), trackName);

// --- in-silico PCR -------------------------------------------------------------------------

/** Most binding sites listed for one primer before the search gives up. */
export const MAX_SITES = 20000;

/**
 * Where primers bind and what they would amplify.
 * A primer binds where the template matches it with at most `mismatches`
 * differences, none of them in the last `exact3` bases at its 3' end. A product
 * is made by a primer on the forward strand and one on the reverse strand facing
 * it, between minSize and maxSize apart (any two of the primers, or one primer
 * with itself).
 * @param {{ name: string, seq: string|Uint8Array }[]} contigs
 * @param {{ name: string, seq: string }[]} primers 5'->3'
 * @returns {{ sites: { primer, chr, start, end, strand, mismatches }[],
 *   products: { chr, start, end, size, forward, reverse, forwardMismatches, reverseMismatches,
 *   forwardSite, reverseSite }[], truncated: string[] }}
 */
export function inSilicoPcr(contigs, primers, opts = {}) {
  const { mismatches = 2, exact3 = 3, minSize = 30, maxSize = 5000 } = opts;
  const sites = [];
  const products = [];
  const truncated = new Set();
  for (const c of contigs) {
    const codes = typeof c.seq === "string" ? encode(c.seq) : c.seq;
    const plus = [];
    const minus = [];
    for (const p of primers) {
      const hits = findMotif(codes, p.seq, { mismatches, exact3, max: MAX_SITES });
      if (hits.length >= MAX_SITES) truncated.add(p.name);
      for (const h of hits) {
        const s = { primer: p.name, chr: c.name, start: h.start, end: h.end, strand: h.strand, mismatches: h.mismatches };
        sites.push(s);
        (h.strand === "+" ? plus : minus).push(s);
      }
      // a palindromic primer binds both strands at the same place
      if (revcomp(p.seq) === p.seq) for (const h of hits) minus.push({ primer: p.name, chr: c.name, start: h.start, end: h.end, strand: "-", mismatches: h.mismatches });
    }
    minus.sort((a, b) => a.end - b.end);
    let lo = 0;
    plus.sort((a, b) => a.start - b.start);
    for (const f of plus) {
      while (lo < minus.length && minus[lo].end < f.start + minSize) lo++;
      for (let j = lo; j < minus.length && minus[j].end - f.start <= maxSize; j++) {
        const r = minus[j];
        if (r.start < f.start) continue;
        products.push({
          chr: c.name, start: f.start, end: r.end, size: r.end - f.start,
          forward: f.primer, reverse: r.primer,
          forwardMismatches: f.mismatches, reverseMismatches: r.mismatches,
          forwardSite: { start: f.start, end: f.end }, reverseSite: { start: r.start, end: r.end },
        });
      }
    }
  }
  return { sites, products, truncated: [...truncated] };
}

/** Plain facts about a primer that need no thermodynamics: length and GC%. */
export function primerFacts(seq) {
  const c = composition(seq);
  return { length: seq.length, gc: 100 * c.gc };
}

export const PRODUCT_COLUMNS = ["sequence", "start", "end", "size_bp", "forward_primer", "forward_mismatches", "reverse_primer", "reverse_mismatches"];
export const productsToTsv = (products) => toTsv(PRODUCT_COLUMNS, products.map((p) => [p.chr, p.start + 1, p.end, p.size,
  p.forward, p.forwardMismatches, p.reverse, p.reverseMismatches]));
export const productsToFeatures = (products) => products.map((p, i) => ({
  chr: p.chr, start: p.start, end: p.end, strand: "+", name: `product ${i + 1} (${p.size} bp)`,
  blocks: [p.forwardSite, p.reverseSite],
}));
