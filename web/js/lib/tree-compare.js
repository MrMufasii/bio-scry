// A core-genome tree read next to its samples: which project sample each tip is, how many
// SNPs apart the isolates are (snp-dists' matrix, or counted from the core SNP alignment),
// and the largest group of isolates all close to each other. Plain data, no page: tested
// in Node (lib/test/tree-compare.test.mjs).

// How the core-genome tree workflow (workflows/phylo.js) names a sample, and so its tip:
// the file name without its extension (and without _R1/_2 for reads), made folder-safe.
// (The same rules as phylo.js's stem() and safe(); the test checks they have not drifted.)
const FASTA_RE = /\.(fasta|fna|fa|fas|fsa|ffn|gbk|gb|gbff)(\.gz)?$/i;
const FASTQ_RE = /\.(fastq|fq)(\.gz)?$/i;
const READ_SUFFIX = /([._-](R?[12]))(_001)?$/i;
const safe = (s) => s.replace(/[^A-Za-z0-9_.-]+/g, "_");

/** The tip a sample file becomes in the tree, or null for a file the workflow does not take as a sample. */
export function tipNameOf(fileName) {
  const path = String(fileName || "");
  if (!FASTA_RE.test(path) && !FASTQ_RE.test(path)) return null;
  const base = path.split("/").pop().replace(/\.gz$/i, "").replace(/\.[^.]+$/, "");
  return safe(FASTQ_RE.test(path) ? base.replace(READ_SUFFIX, "") : base);
}

/** The name snippy-core gives the reference in the alignment (and so in the tree). */
export const REFERENCE_TIP = "Reference";

/**
 * Which project sample each tip is. rec: a saved result ({ inputs: [{ name, sampleId? }],
 * values: { "ref-pick" } }); samples: [{ id, name }]. Returns Map tip -> { sampleId, how }:
 *   how "input": the tip was made from a file of that sample (certain)
 *   how "name":  a loose file whose tip has the same name as one sample (a guess, said so)
 *   sampleId null: not a sample of this project (how "none"), or two samples' files gave the
 *     same tip name (how "ambiguous")
 * The reference tip is the sample the reference file came from, if it came from one.
 */
export function matchTips(tips, rec, samples = []) {
  const known = new Set(samples.map((s) => String(s.id)));
  const refName = rec?.values?.["ref-pick"] || null;
  const fromInputs = new Map(); // tip -> Set of sample ids ("" for a loose file)
  let refSample = null;
  for (const i of rec?.inputs || []) {
    const sid = i.sampleId != null ? String(i.sampleId) : "";
    if (refName && i.name === refName) { if (sid) refSample = sid; continue; }
    const tip = tipNameOf(i.name);
    if (!tip) continue;
    if (!fromInputs.has(tip)) fromInputs.set(tip, new Set());
    fromInputs.get(tip).add(sid);
  }
  const byName = new Map();
  for (const s of samples) {
    const k = safe(String(s.name || ""));
    byName.set(k, byName.has(k) ? null : String(s.id)); // (null: two samples of that name)
  }
  const out = new Map();
  for (const tip of tips) {
    if (tip === REFERENCE_TIP && !fromInputs.has(tip)) {
      out.set(tip, refSample && known.has(refSample) ? { sampleId: refSample, how: "input" } : { sampleId: null, how: "none" });
      continue;
    }
    const ids = fromInputs.get(tip);
    const real = ids ? [...ids].filter(Boolean) : [];
    if (real.length > 1 || (real.length === 1 && ids.size > 1)) { out.set(tip, { sampleId: null, how: "ambiguous" }); continue; }
    if (real.length === 1) {
      out.set(tip, known.has(real[0]) ? { sampleId: real[0], how: "input" } : { sampleId: null, how: "none" });
      continue;
    }
    const guess = byName.get(tip);
    out.set(tip, guess ? { sampleId: guess, how: "name" } : { sampleId: null, how: "none" });
  }
  return out;
}

/**
 * snp-dists' matrix (tab-separated: a header of names, then a row per name) as
 * { names, d } (d[i][j] numbers), or null when it is not a square matrix of numbers.
 */
export function parseDistances(text) {
  const lines = String(text || "").split(/\r?\n/).filter((l) => l.trim());
  if (lines.length < 2) return null;
  const names = lines[0].split("\t").slice(1);
  if (!names.length || lines.length - 1 !== names.length) return null;
  const d = [];
  for (let i = 0; i < names.length; i++) {
    const cells = lines[i + 1].split("\t");
    if (cells[0] !== names[i] || cells.length - 1 !== names.length) return null;
    const row = cells.slice(1).map(Number);
    if (row.some((x) => !Number.isFinite(x) || x < 0)) return null;
    d.push(row);
  }
  return { names, d };
}

/** Sequences of a FASTA text: [{ name, seq }] (name: the first word of the header). */
export function readFasta(text) {
  const out = [];
  for (const rec of String(text || "").split(/^>/m).slice(1)) {
    const nl = rec.indexOf("\n");
    const head = nl < 0 ? rec : rec.slice(0, nl);
    out.push({ name: head.trim().split(/\s+/)[0], seq: nl < 0 ? "" : rec.slice(nl + 1).replace(/\s+/g, "") });
  }
  return out;
}

/** The length of the first sequence of a FASTA text (the sites of an alignment). */
export function firstLength(text) {
  const s = readFasta(String(text || "").split(/^>/m).slice(0, 2).join(">"));
  return s[0]?.seq.length || 0;
}

// A, C, G, T (either case) -> 1..4; anything else (gap, N, IUPAC) -> 0, not counted
const CODE = new Uint8Array(256);
for (const [c, v] of [["A", 1], ["C", 2], ["G", 3], ["T", 4]]) { CODE[c.charCodeAt(0)] = v; CODE[c.toLowerCase().charCodeAt(0)] = v; }

/**
 * Pairwise SNP distances counted from an alignment, as snp-dists counts them by default:
 * the columns where both have A, C, G or T and they differ (gaps and N are left out).
 * Returns { names, d }, or null when the sequences are not all the same length, or when
 * comparing every pair would take more than `maxWork` column comparisons.
 */
export function alignmentDistances(fastaText, maxWork = Infinity) {
  const seqs = readFasta(fastaText);
  if (!seqs.length) return null;
  const L = seqs[0].seq.length;
  if (seqs.some((s) => s.seq.length !== L)) return null;
  if ((seqs.length * (seqs.length - 1)) / 2 * L > maxWork) return null;
  const codes = seqs.map((s) => { const a = new Uint8Array(L); for (let k = 0; k < L; k++) a[k] = CODE[s.seq.charCodeAt(k) & 255]; return a; });
  const n = seqs.length;
  const d = Array.from({ length: n }, () => new Array(n).fill(0));
  for (let i = 0; i < n; i++) {
    const a = codes[i];
    for (let j = i + 1; j < n; j++) {
      const b = codes[j];
      let c = 0;
      for (let k = 0; k < L; k++) { const x = a[k], y = b[k]; if (x && y && x !== y) c++; }
      d[i][j] = d[j][i] = c;
    }
  }
  return { names: seqs.map((s) => s.name), d };
}

/**
 * The largest group of isolates whose pairwise distances are all at or below `threshold`,
 * among the names in `among` (default: all). When two groups are as large, the one whose
 * widest pair is closer. Returns:
 *   { group: [names] | null (no pair is that close), widest, closest: { a, b, d } | null, exact }
 * `exact` is false when the search was cut short (very many close isolates): the group is
 * then a real group, but there may be a larger one.
 */
export function closeGroup({ names, d }, threshold = 5, among = null, budget = 200000) {
  const idx = names.map((_, i) => i).filter((i) => !among || among.includes(names[i]));
  let closest = null;
  for (const i of idx) for (const j of idx) {
    if (j <= i) continue;
    if (!closest || d[i][j] < closest.d) closest = { a: names[i], b: names[j], d: d[i][j] };
  }
  // the graph of close pairs, then its largest clique (Bron-Kerbosch with a pivot)
  const adj = new Map(idx.map((i) => [i, new Set(idx.filter((j) => j !== i && d[i][j] <= threshold))]));
  const widest = (set) => { let w = 0; for (const i of set) for (const j of set) if (d[i][j] > w) w = d[i][j]; return w; };
  let best = [];
  let bestW = Infinity;
  let calls = 0;
  let exact = true;
  const consider = (R) => {
    if (R.length < 2 || R.length < best.length) return;
    const w = widest(R);
    if (R.length > best.length || w < bestW) { best = R.slice(); bestW = w; }
  };
  (function bk(R, P, X) {
    if (++calls > budget) { exact = false; return; }
    if (!P.length && !X.length) { consider(R); return; }
    if (R.length + P.length < best.length) return;
    let pivot = -1, most = -1;
    for (const u of P.concat(X)) { const k = P.filter((v) => adj.get(u).has(v)).length; if (k > most) { most = k; pivot = u; } }
    for (const v of P.filter((x) => !adj.get(pivot).has(x))) {
      const nv = adj.get(v);
      bk([...R, v], P.filter((x) => nv.has(x)), X.filter((x) => nv.has(x)));
      if (!exact) return;
      P = P.filter((x) => x !== v);
      X = [...X, v];
    }
  })([], idx.filter((i) => adj.get(i).size), []);
  return { group: best.length >= 2 ? best.map((i) => names[i]) : null, widest: best.length >= 2 ? bestW : null, closest, exact };
}

/**
 * Short labels for a list of names: a prefix they all share, up to a separator, taken off
 * ("KP-0412", "KP-0415" -> "0412", "0415"). Names that would be left empty keep it.
 */
export function shortLabels(names) {
  if (names.length < 2) return names.slice();
  let p = names[0];
  for (const n of names) while (p && !n.startsWith(p)) p = p.slice(0, -1);
  const cut = Math.max(p.lastIndexOf("-"), p.lastIndexOf("_"), p.lastIndexOf("."), p.lastIndexOf(" ")) + 1;
  if (cut <= 0 || names.some((n) => n.length <= cut)) return names.slice();
  return names.map((n) => n.slice(cut));
}
