// QUAST's reference-free assembly metrics (QUAST 5.2.0, quast_libs/basic_stats.py,
// N50.py, qutils.py), computed as QUAST computes them, so report.tsv is the same
// bytes as QUAST's (tools/checkm/test-quast.sh checks this):
//
//   - "# contigs (>= t bp)" / "Total length (>= t bp)" from the input as given,
//     by contig name (QUAST keeps the last of duplicate names), t = 0,1000,...,50000
//   - every other metric from the "corrected" assembly: contigs >= 500 bp (--min-contig),
//     upper case, IUPAC codes M,K,R,Y,W,S,V,B,H,D as N; any other non-ACGTN
//     character makes QUAST skip the assembly (an error here too)
//   - N50/L50, N90/L90: QUAST's NG50_and_LG50 with the total length; auN = sum(l²)/total
//   - GC (%) over A/C/G/T only; # N's per 100 kbp; numbers formatted as Python's '%.Nf'

export const DEFAULT_MIN_CONTIG = 500;
export const DEFAULT_THRESHOLDS = [0, 1000, 5000, 10000, 25000, 50000];

/** Python's '%.<digits>f' (exact ties round half to even; JS toFixed rounds them up). */
export function pyFixed(x, digits) {
  // A double is exactly halfway between two candidates only if x = K / 2^(digits+1)
  // with K odd (e.g. 50.125 for 2 digits). Both toFixed and Python use the exact
  // binary value otherwise, so they agree.
  const K = x * 2 ** (digits + 1);                 // exact (power of two)
  if (Number.isInteger(K) && K % 2 !== 0) {
    const down = Math.floor(Math.abs(x) * 10 ** digits); // exact for such x
    const even = down % 2 === 0 ? down : down + 1;
    return (Math.sign(x) * even / 10 ** digits).toFixed(digits);
  }
  return x.toFixed(digits);
}

/** FASTA records as QUAST's fastaparser.read_fasta: [{ name, seq }] (lines split on \r too). */
function readFasta(text) {
  const recs = [];
  let cur = null;
  for (const raw of text.split("\n")) {
    for (const line of raw.split("\r")) {
      if (!line) continue;
      if (line[0] === ">") {
        cur = { name: line.slice(1).trim().split(/\s+/)[0] || "", parts: [] };
        recs.push(cur);
      } else if (cur) {
        cur.parts.push(line.trim());
      } else {
        cur = { name: "", parts: [line.trim()] }; // sequence before any header
        recs.push(cur);
      }
    }
  }
  return recs.map((r) => ({ name: r.name, seq: r.parts.join("") }));
}

/** Lengths by name, as get_chr_lengths_from_fastafile (an OrderedDict keyed by name). */
function lengthsByName(recs) {
  const m = new Map();
  recs.forEach((r, i) => {
    // QUAST stores a record when the next header arrives only if its length is
    // non-zero; the last record always.
    if (r.seq.length || i === recs.length - 1) m.set(r.name, r.seq.length);
  });
  return [...m.values()];
}

const IUPAC_TO_N = /[MKRYWSVBHD]/g;

/** QUAST's NG50_and_LG50 on lengths sorted in decreasing order. */
function ngx(sorted, refLen, pct) {
  let s = refLen;
  const limit = refLen * (100 - pct) / 100;
  let l = 0;
  for (const len of sorted) {
    s -= len;
    l += 1;
    if (s <= limit) return [len, l];
  }
  return [null, null];
}

/**
 * QUAST's basic metrics for one assembly.
 * @returns {{label, rows: [string, string|number|null][], error?: string}}
 */
export function quastBasic(text, { label = "assembly", minContig = DEFAULT_MIN_CONTIG,
  thresholds = DEFAULT_THRESHOLDS } = {}) {
  const recs = readFasta(text);
  const original = lengthsByName(recs);
  if (!original.some((l) => l >= minContig)) {
    return { label, rows: [], error: `no contigs >= ${minContig} bp` };
  }
  const corrected = [];
  for (const r of recs) {
    if (r.seq.length < minContig) continue;
    const seq = r.seq.toUpperCase().replace(IUPAC_TO_N, "N");
    if (/[^ACGTN]/.test(seq)) return { label, rows: [], error: "contains non-ACGTN characters" };
    corrected.push(seq);
  }
  const lengths = corrected.map((s) => s.length).sort((a, b) => b - a);
  const total = lengths.reduce((a, b) => a + b, 0);
  let ns = 0, gc = 0, acgt = 0;
  for (const s of corrected) {
    let n = 0, g = 0;
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      if (c === 78) n++;                    // N
      else if (c === 71 || c === 67) g++;   // G, C
    }
    ns += n;
    if (s.length - n) { gc += g; acgt += s.length - n; }
  }
  const [n50, l50] = ngx(lengths, total, 50);
  const [n90, l90] = ngx(lengths, total, 90);
  let sq = 0n;
  for (const l of lengths) sq += BigInt(l) * BigInt(l);
  const auN = Number(sq) / total;

  const rows = [];
  for (const t of thresholds) rows.push([`# contigs (>= ${t} bp)`, original.filter((l) => l >= t).length]);
  for (const t of thresholds) {
    rows.push([`Total length (>= ${t} bp)`, original.filter((l) => l >= t).reduce((a, b) => a + b, 0)]);
  }
  rows.push(["# contigs", lengths.length]);
  rows.push(["Largest contig", lengths[0]]);
  rows.push(["Total length", total]);
  rows.push(["GC (%)", acgt ? pyFixed(gc * 100 / acgt, 2) : null]);
  rows.push(["N50", n50], ["N90", n90], ["auN", pyFixed(auN, 1)], ["L50", l50], ["L90", l90]);
  rows.push(["# N's per 100 kbp", pyFixed(ns * 100000 / total, 2)]);
  return { label, rows, ns };
}

/** report.tsv as QUAST writes it for these assemblies (reference-free run). */
export function quastReportTsv(results) {
  const ok = results.filter((r) => !r.error);
  if (!ok.length) return "";
  const lines = [["Assembly", ...ok.map((r) => r.label)].join("\t")];
  ok[0].rows.forEach(([name], i) => {
    lines.push([name, ...ok.map((r) => (r.rows[i][1] === null ? "-" : String(r.rows[i][1])))].join("\t"));
  });
  return lines.join("\n") + "\n";
}

/** QUAST's label for a file: the name without its FASTA extension(s). */
export function quastLabel(fileName) {
  return fileName.replace(/\.(gz|bz2|zip)$/i, "").replace(/\.(fasta|fa|fna|ffn|fas|fsa|frn|faa|seq|contig|contigs|scaffold|scaffolds)$/i, "");
}
