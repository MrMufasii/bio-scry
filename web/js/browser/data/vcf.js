// VCF variants: the whole file parsed into records, with a region query. For the
// VCFs of bacterial genomics (Snippy / freebayes, bcftools call), which are small;
// the file is read whole (plain, gzip or bgzip). No DOM, no dependencies.
//
//   const vcf = await openVcf(blob)        or  parseVcf(text)
//   vcf.contigs    [{ name, length }]      from ##contig lines (length null when
//                                          absent), then any other CHROM seen
//   vcf.samples    [name]
//   vcf.records    all records, in contig order then by position
//   vcf.info, vcf.format   { ID: { number, type, description } } from the header
//   vcf.header     the header lines (text)
//   vcf.query(chr, start, end)   records overlapping [start, end) (0-based,
//                  half-open), sorted by position; uses an interval index
//   vcf.next(chr, pos) / vcf.prev(chr, pos)   the nearest record starting after /
//                  before pos, or null (for "next variant")
//   queryVcf(vcf, chr, start, end)            the same as vcf.query
//
// record: {
//   chr, pos (0-based start), end (pos + length of REF, or INFO END when larger),
//   id (null for "."), ref, alts: [string] (empty when ALT is "."),
//   qual (number or null), filter ("PASS", null for ".", or the names as written),
//   info: { KEY: value }   typed from the header: Flag -> true; Number=1 -> one
//         value; any other Number -> an array; Integer/Float -> numbers ("." ->
//         null); a key the header does not declare stays a string,
//   type: "snp" | "mnp" | "ins" | "del" | "complex" | "ref" (no ALT) | "sv"
//         (symbolic or breakend ALT), of the first ALT: INFO TYPE when the caller
//         wrote one of these (freebayes, Snippy), else worked out from REF/ALT,
//   sample: { GT: "1/1", DP: 58, AO: [58], ... }  the first sample's FORMAT fields,
//         typed like info (null when the file has no samples),
//   genotype: { gt, dp, ro, ao, af }   a summary for drawing, for the first sample:
//         gt   the GT string or null
//         dp   depth: FORMAT DP, else INFO DP, else null
//         ro   reads supporting REF, ao: [reads supporting each ALT], from FORMAT
//              RO/AO (freebayes), else FORMAT AD, else INFO RO/AO, else INFO DP4
//              (bcftools: all ALTs together, so ao has one number), else null
//         af   [fraction of reads supporting each ALT] = ao / (ro + sum of ao), or
//              ao / dp without ro; INFO AF when there are no counts; else null
// }
// BCF (binary) is refused with a message saying how to convert it.

import { readWhole } from "./bgzf.js";
import { buildIntervalIndex } from "./intervals.js";

const TYPES = new Set(["snp", "mnp", "ins", "del", "complex"]);

function variantType(ref, alt) {
  if (alt === undefined || alt === "." || alt === "") return "ref";
  if (alt === "*") return "del"; // the allele is missing because of a deletion that starts upstream
  if (alt[0] === "<" || alt.includes("[") || alt.includes("]")) return alt === "<*>" || alt === "<NON_REF>" ? "ref" : "sv";
  if (ref.length === alt.length) return ref.length === 1 ? "snp" : "mnp";
  if (alt.length > ref.length && (alt.startsWith(ref) || alt.endsWith(ref))) return "ins";
  if (ref.length > alt.length && (ref.startsWith(alt) || ref.endsWith(alt))) return "del";
  return "complex";
}

const NUMERIC = /^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i;
const num = (s) => (s === "." || s === "" ? null : NUMERIC.test(s) ? Number(s) : s === "nan" || s === "NaN" ? NaN : s);

function typed(value, def) {
  if (!def) return value;
  if (def.type === "Flag") return true;
  const numeric = def.type === "Integer" || def.type === "Float";
  if (def.number === "1") return numeric ? num(value) : value;
  const parts = value.split(",");
  return numeric ? parts.map(num) : parts;
}

function metaLine(line) {
  // ##INFO=<ID=DP,Number=1,Type=Integer,Description="...">
  const m = /^##(\w+)=<(.*)>\s*$/.exec(line);
  if (!m) return null;
  const out = { kind: m[1] };
  const re = /(\w+)=("(?:[^"\\]|\\.)*"|[^,]*)/g;
  for (let a; (a = re.exec(m[2]));) out[a[1]] = a[2][0] === '"' ? a[2].slice(1, -1) : a[2];
  return out;
}

const first = (v) => (Array.isArray(v) ? v[0] : v);
const list = (v) => (v == null ? null : Array.isArray(v) ? v : [v]);
const isNum = (v) => typeof v === "number" && Number.isFinite(v);

function summarize(info, sample, nAlt) {
  const gt = sample && typeof sample.GT === "string" ? sample.GT : null;
  let dp = sample && isNum(first(sample.DP)) ? first(sample.DP) : isNum(first(info.DP)) ? first(info.DP) : null;
  let ro = null, ao = null, af = null;
  const counts = (src) => {
    if (!src) return false;
    const a = list(src.AO);
    if (a && a.every(isNum)) { ao = a; ro = isNum(first(src.RO)) ? first(src.RO) : null; return true; }
    return false;
  };
  const ad = (src) => {
    const a = src && list(src.AD);
    if (a && a.length >= 2 && a.every(isNum)) { ro = a[0]; ao = a.slice(1); return true; }
    return false;
  };
  if (!counts(sample) && !ad(sample) && !counts(info) && !ad(info)) {
    const d = list(info.DP4);
    if (d && d.length === 4 && d.every(isNum)) { ro = d[0] + d[1]; ao = [d[2] + d[3]]; }
  }
  if (ao) {
    const total = ro != null ? ro + ao.reduce((x, y) => x + y, 0) : dp;
    af = total > 0 ? ao.map((v) => v / total) : ao.map(() => 0);
  } else {
    const a = list(info.AF);
    if (a && a.every(isNum)) af = a;
  }
  if (dp == null && ro != null && ao) dp = ro + ao.reduce((x, y) => x + y, 0);
  if (ao && nAlt === 0) { ao = []; af = []; }
  return { gt, dp, ro, ao, af };
}

/** A VCF text parsed (see the top of this file). */
export function parseVcf(text) {
  if (text.startsWith("BCF")) throw new Error("this is a BCF (binary) file, which is not read here: convert it with bcftools view -O v (or -O z)");
  const header = [];
  const info = {};
  const format = {};
  const contigs = [];
  const contigIndex = new Map();
  let samples = [];
  const byChr = new Map();
  let sawColumns = false;
  let pos = 0;
  const n = text.length;
  let lineNo = 0;
  while (pos < n) {
    let nl = text.indexOf("\n", pos);
    if (nl < 0) nl = n;
    let line = text.slice(pos, nl);
    pos = nl + 1;
    lineNo++;
    if (line.charCodeAt(line.length - 1) === 13) line = line.slice(0, -1);
    if (!line) continue;
    if (line.charCodeAt(0) === 35) {
      header.push(line);
      if (line.startsWith("##")) {
        const m = metaLine(line);
        if (!m || !m.ID) continue;
        if (m.kind === "INFO") info[m.ID] = { number: m.Number, type: m.Type, description: m.Description || "" };
        else if (m.kind === "FORMAT") format[m.ID] = { number: m.Number, type: m.Type, description: m.Description || "" };
        else if (m.kind === "contig" && !contigIndex.has(m.ID)) {
          contigIndex.set(m.ID, contigs.length);
          contigs.push({ name: m.ID, length: m.length ? Number(m.length) : null });
        }
      } else if (line.startsWith("#CHROM")) {
        sawColumns = true;
        samples = line.split("\t").slice(9);
      }
      continue;
    }
    const c = line.split("\t");
    if (c.length < 8) {
      if (!sawColumns && lineNo < 5) throw new Error("not a VCF file (no #CHROM header line, and the lines are not tab-separated variant records)");
      continue;
    }
    const chr = c[0];
    const start = Number(c[1]) - 1;
    if (!Number.isFinite(start)) continue;
    const ref = c[3];
    const alts = c[4] === "." || c[4] === "" ? [] : c[4].split(",");
    const inf = {};
    if (c[7] !== "." && c[7] !== "") {
      for (const kv of c[7].split(";")) {
        if (!kv) continue;
        const eq = kv.indexOf("=");
        if (eq < 0) inf[kv] = true;
        else { const k = kv.slice(0, eq); inf[k] = typed(kv.slice(eq + 1), info[k]); }
      }
    }
    let sample = null;
    if (c.length > 9) {
      sample = {};
      const keys = c[8].split(":");
      const vals = c[9].split(":");
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        const v = vals[i] === undefined ? "." : vals[i];
        sample[k] = k === "GT" ? v : typed(v, format[k]);
      }
    }
    let end = start + ref.length;
    const infoEnd = first(inf.END);
    if (isNum(infoEnd) && infoEnd > end) end = infoEnd;
    const t = first(inf.TYPE);
    const rec = {
      chr, pos: start, end, id: c[2] === "." ? null : c[2], ref, alts,
      qual: c[5] === "." || c[5] === "" ? null : Number(c[5]),
      filter: c[6] === "." || c[6] === "" ? null : c[6],
      info: inf,
      type: typeof t === "string" && TYPES.has(t) && alts.length ? t : variantType(ref, alts[0]),
      sample,
      genotype: summarize(inf, sample, alts.length),
    };
    let arr = byChr.get(chr);
    if (!arr) {
      byChr.set(chr, arr = []);
      if (!contigIndex.has(chr)) { contigIndex.set(chr, contigs.length); contigs.push({ name: chr, length: null }); }
    }
    arr.push(rec);
  }
  if (!sawColumns && !byChr.size) throw new Error("not a VCF file (no #CHROM header line and no variant records)");
  const indexes = new Map();
  const records = [];
  for (const c of contigs) {
    const arr = byChr.get(c.name);
    if (!arr) continue;
    // interval items carry start/end; the records keep `pos` as their own name for it
    const idx = buildIntervalIndex(arr.map((r) => ({ start: r.pos, end: r.end, r })));
    indexes.set(c.name, idx);
    for (const it of idx.items) records.push(it.r);
  }
  const vcf = {
    contigs, samples, records, info, format, header: header.join("\n"),
    query(chr, start, end) { const i = indexes.get(chr); return i ? i.query(start, end).map((it) => it.r) : []; },
    next(chr, at) { const it = indexes.get(chr)?.next(at); return it ? it.r : null; },
    prev(chr, at) { const it = indexes.get(chr)?.prev(at); return it ? it.r : null; },
  };
  return vcf;
}

/** A VCF file (plain, gzip or bgzip Blob) parsed. */
export async function openVcf(blob) {
  const bytes = await readWhole(blob);
  if (bytes[0] === 66 && bytes[1] === 67 && bytes[2] === 70) throw new Error("this is a BCF (binary) file, which is not read here: convert it with bcftools view -O v (or -O z)");
  return parseVcf(new TextDecoder().decode(bytes));
}

export const queryVcf = (vcf, chr, start, end) => vcf.query(chr, start, end);
