// Reading and writing single sequences with their features: GenBank, FASTA and
// SnapGene (.dna, read only). No DOM, so it runs on the page and under Node
// (test/seqio.test.mjs).
//
// A sequence record: { name, type: "dna" | "protein", seq, circular, description,
// features: [{ name, type, start, end, strand, color, q }] }. Feature positions are
// 0-based, half-open, on the forward strand; strand is 1, -1 or 0. On a circular
// sequence a feature that crosses the origin has start >= end.
import { parseGenbank, parseLocation } from "../browser/formats.js";
import { parseFasta, looksLikeProtein } from "../browser/seqtools.js";

const DNA_RE = /[^ACGTURYSWKMBDHVN]/gi;
const PROTEIN_RE = /[^A-Z*]/gi;

/** What kind of sequence file a name says it is: "genbank", "fasta", "snapgene", "abif" or null. */
export function seqFileKind(name) {
  const n = String(name).toLowerCase().replace(/\.gz$/, "");
  if (/\.(gb|gbk|gbff|genbank|ape)$/.test(n)) return "genbank";
  if (/\.(fa|fasta|fna|faa|ffn|fas|seq|txt)$/.test(n)) return "fasta";
  if (/\.dna$/.test(n)) return "snapgene";
  if (/\.(ab1|abi)$/.test(n)) return "abif";
  return null;
}

const FEATURE_NAME_KEYS = ["label", "gene", "product", "standard_name", "locus_tag", "note"];
export const featureName = (type, q = {}) => {
  for (const k of FEATURE_NAME_KEYS) if (q[k]) return String(q[k]).replace(/\s+/g, " ").slice(0, 80);
  return type;
};

/** A GenBank location as { start, end, strand } on a sequence of `length` (see the header). */
export function spanOfLocation(loc, length, circular) {
  const { parts } = parseLocation(loc);
  if (!parts.length) return null;
  const strand = parts[0].strand === "-" ? -1 : 1;
  const first = parts[0];
  const last = parts[parts.length - 1];
  // in the order transcribed, a feature across the origin runs to the end, then on from base 1
  const wraps = circular && parts.length > 1 && (strand === 1 ? first.start > last.start : first.start < last.start);
  let start, end;
  if (wraps) {
    start = (strand === 1 ? first.start : last.start) - 1;
    end = strand === 1 ? last.end : first.end;
  } else {
    start = Math.min(...parts.map((p) => p.start)) - 1;
    end = Math.max(...parts.map((p) => p.end));
  }
  start = Math.max(0, Math.min(length, start));
  end = Math.max(0, Math.min(length, end));
  if (!wraps && end <= start) return null;
  return { start, end, strand };
}

/** The records of a GenBank file as sequence records. */
export function fromGenbank(text) {
  return parseGenbank(text).map((r) => {
    const seq = r.sequence.toUpperCase();
    const tagged = new Set(r.features.filter((f) => f.type !== "gene" && f.q.locus_tag).map((f) => f.q.locus_tag + "|" + f.loc));
    const source = r.features.find((f) => f.type === "source");
    const features = [];
    for (const f of r.features) {
      if (f.type === "source") continue;
      // a gene drawn again under its CDS or RNA says nothing new
      if (f.type === "gene" && f.q.locus_tag && tagged.has(f.q.locus_tag + "|" + f.loc)) continue;
      const span = spanOfLocation(f.loc, seq.length, r.circular);
      if (!span) continue;
      const q = { ...f.q };
      delete q.translation;
      features.push({ name: featureName(f.type, q), type: f.type, start: span.start, end: span.end, strand: span.strand, color: colorOf(q), q });
    }
    const type = looksLikeProtein(seq) ? "protein" : "dna";
    return { name: r.name, type, seq, circular: r.circular, description: source?.q.organism || "", features };
  });
}
// colours other editors write into GenBank files (ApE, SnapGene, Benchling exports)
function colorOf(q) {
  const c = q.ApEinfo_fwdcolor || q.color || q.colour || "";
  const m = /#[0-9a-f]{6}/i.exec(c);
  return m ? m[0].toLowerCase() : null;
}

/** FASTA records as sequence records (no features). */
export function fromFasta(text) {
  return parseFasta(text).map((r) => {
    const protein = looksLikeProtein(r.seq);
    return { name: r.name, type: protein ? "protein" : "dna", seq: r.seq.replace(protein ? PROTEIN_RE : DNA_RE, ""),
      circular: /\b(circular|topology=circular)\b/i.test(r.desc), description: r.desc, features: [] };
  });
}

/** What a user pasted: FASTA, GenBank or bare letters. */
export function fromText(text, name = "New sequence") {
  const t = String(text || "").trim();
  if (/^LOCUS\s/m.test(t)) return fromGenbank(t);
  if (t.startsWith(">")) return fromFasta(t);
  const letters = t.replace(/[\s\d]+/g, "").toUpperCase();
  if (!letters) return [];
  const protein = looksLikeProtein(letters);
  return [{ name, type: protein ? "protein" : "dna", seq: letters.replace(protein ? PROTEIN_RE : DNA_RE, ""), circular: false, description: "", features: [] }];
}

// --- SnapGene (.dna) -------------------------------------------------------------------
// A file is a run of segments: one byte for the kind, four (big-endian) for the
// length, then the data. Segment 9 is the file header ("SnapGene"), 0 the sequence
// (one byte of flags, bit 0 = circular, then the bases), 10 the features and 5 the
// primers (both XML).
const unxml = (s) => String(s).replace(/<[^>]+>/g, "").replace(/&(#x?[0-9a-f]+|amp|lt|gt|quot|apos);/gi, (_, e) => {
  if (e[0] === "#") return String.fromCodePoint(e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : Number(e.slice(1)));
  return { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" }[e.toLowerCase()];
});
const attrs = (tag) => Object.fromEntries([...tag.matchAll(/([\w:.-]+)\s*=\s*"([^"]*)"/g)].map((m) => [m[1], unxml(m[2])]));

export function fromSnapgene(buf, name = "sequence") {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const dec = new TextDecoder();
  if (bytes[0] !== 9 || dec.decode(bytes.subarray(5, 13)) !== "SnapGene") throw new Error("This is not a SnapGene file.");
  let seq = "";
  let circular = false;
  let featuresXml = "";
  let primersXml = "";
  let notesXml = "";
  for (let p = 0; p + 5 <= bytes.length;) {
    const kind = bytes[p];
    const len = view.getUint32(p + 1);
    const data = bytes.subarray(p + 5, p + 5 + len);
    if (kind === 0) { circular = (data[0] & 1) === 1; seq = dec.decode(data.subarray(1)).toUpperCase(); }
    else if (kind === 10) featuresXml = dec.decode(data);
    else if (kind === 5) primersXml = dec.decode(data);
    else if (kind === 6) notesXml = dec.decode(data);
    p += 5 + len;
  }
  if (!seq) throw new Error("This SnapGene file holds no DNA sequence (protein files are not read).");
  const features = [];
  for (const m of featuresXml.matchAll(/<Feature\b([^>]*)>([\s\S]*?)<\/Feature>/g)) {
    const a = attrs(m[1]);
    const segs = [...m[2].matchAll(/<Segment\b([^>]*)\/?>/g)].map((s) => attrs(s[1])).filter((s) => /^\d+-\d+$/.test(s.range || ""));
    if (!segs.length) continue;
    const ranges = segs.map((s) => s.range.split("-").map(Number));
    const q = {};
    for (const qm of m[2].matchAll(/<Q\b([^>]*)>([\s\S]*?)<\/Q>/g)) {
      const v = /<V\b([^>]*)\/?>/.exec(qm[2]);
      const va = v ? attrs(v[1]) : {};
      q[attrs(qm[1]).name] = va.text ?? va.predef ?? va.int ?? "";
    }
    const strand = a.directionality === "1" ? 1 : a.directionality === "2" ? -1 : 0;
    // segments are listed along the sequence; across the origin the first starts after the last
    const wraps = circular && ranges.length > 1 && ranges[0][0] > ranges[ranges.length - 1][0];
    const start = (wraps ? ranges[0][0] : Math.min(...ranges.map((r) => r[0]))) - 1;
    const end = wraps ? ranges[ranges.length - 1][1] : Math.max(...ranges.map((r) => r[1]));
    features.push({ name: a.name || featureName(a.type || "misc_feature", q), type: a.type || "misc_feature", start, end, strand,
      color: /^#[0-9a-f]{6}$/i.test(segs[0].color || "") ? segs[0].color.toLowerCase() : null, q });
  }
  for (const m of primersXml.matchAll(/<Primer\b([^>]*)>([\s\S]*?)<\/Primer>/g)) {
    const a = attrs(m[1]);
    const sites = [...m[2].matchAll(/<BindingSite\b([^>]*)\/?>/g)].map((s) => attrs(s[1]));
    for (const s of sites.filter((x) => x.simplified === "1").length ? sites.filter((x) => x.simplified === "1") : sites) {
      if (!/^\d+-\d+$/.test(s.location || "")) continue;
      const [x, y] = s.location.split("-").map(Number);
      // (primer sites are written 0-based, unlike features)
      features.push({ name: a.name || "primer", type: "primer_bind", start: x, end: y + 1, strand: s.boundStrand === "1" ? -1 : 1, color: null,
        q: a.sequence ? { note: a.sequence } : {} });
    }
  }
  const desc = /<Description>([\s\S]*?)<\/Description>/.exec(notesXml);
  return [{ name: name.replace(/\.dna$/i, ""), type: "dna", seq, circular, description: desc ? unxml(desc[1]).trim() : "", features }];
}

/** Read a File into sequence records by its name. */
export async function readSequenceFile(file) {
  const kind = seqFileKind(file.name);
  if (kind === "snapgene") return fromSnapgene(await file.arrayBuffer(), file.name);
  let blob = file;
  if (/\.gz$/i.test(file.name)) blob = await new Response(file.stream().pipeThrough(new DecompressionStream("gzip"))).blob();
  const text = await blob.text();
  const stem = file.name.replace(/\.gz$/i, "").replace(/\.[^.]+$/, "");
  const recs = kind === "genbank" || /^LOCUS\s/m.test(text.slice(0, 2000)) ? fromGenbank(text) : fromText(text, stem);
  if (recs.length === 1 && (!recs[0].name || recs[0].name === "Exported" || /^\.+$/.test(recs[0].name))) recs[0].name = stem;
  return recs;
}

// --- writing -------------------------------------------------------------------------------
const MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
const gbDate = (d) => `${String(d.getDate()).padStart(2, "0")}-${MONTHS[d.getMonth()]}-${d.getFullYear()}`;

function gbLocation(f, length) {
  const wraps = f.start >= f.end;
  const span = wraps ? `join(${f.start + 1}..${length},1..${f.end})` : `${f.start + 1}..${f.end}`;
  return f.strand === -1 ? `complement(${span})` : span;
}
function wrapQualifier(key, value) {
  const quoted = /^\d+$/.test(String(value)) && ["codon_start", "transl_table"].includes(key) ? String(value) : `"${String(value).replace(/"/g, "'")}"`;
  const text = `/${key}=${quoted}`;
  const out = [];
  let rest = text;
  while (rest.length > 58) {
    let cut = rest.lastIndexOf(" ", 58);
    if (cut < 20) cut = 58;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^ /, "");
  }
  out.push(rest);
  return out.map((l) => " ".repeat(21) + l);
}

/** One record as GenBank flat-file text. */
export function toGenbank(rec, when = new Date()) {
  const locus = (rec.name || "sequence").replace(/\s+/g, "_").slice(0, 28);
  const protein = rec.type === "protein";
  const lines = [
    `LOCUS       ${locus.padEnd(16)} ${String(rec.seq.length).padStart(11)} ${protein ? "aa" : "bp"}    ${protein ? "   " : "DNA"}     ${(rec.circular ? "circular" : "linear").padEnd(8)} ${protein ? "   " : "SYN"} ${gbDate(when)}`,
    `DEFINITION  ${(rec.description || rec.name || ".").replace(/\s+/g, " ")}`,
    "ACCESSION   .", "VERSION     .", "KEYWORDS    .", "SOURCE      .", "  ORGANISM  .",
    "FEATURES             Location/Qualifiers",
    `     source          1..${rec.seq.length}`,
  ];
  if (!protein) lines.push(...wrapQualifier("mol_type", "other DNA"));
  for (const f of rec.features || []) {
    lines.push(`     ${(f.type || "misc_feature").padEnd(16)}${gbLocation(f, rec.seq.length)}`);
    const q = { ...(f.q || {}) };
    if (f.name && !FEATURE_NAME_KEYS.some((k) => q[k] === f.name)) q.label = f.name;
    if (f.color) q.ApEinfo_fwdcolor = f.color;
    for (const [k, v] of Object.entries(q)) if (v !== "" && v != null) lines.push(...wrapQualifier(k, v));
  }
  lines.push("ORIGIN");
  const s = rec.seq.toLowerCase();
  for (let i = 0; i < s.length; i += 60) {
    const chunk = s.slice(i, i + 60).match(/.{1,10}/g).join(" ");
    lines.push(`${String(i + 1).padStart(9)} ${chunk}`);
  }
  lines.push("//");
  return lines.join("\n") + "\n";
}

export function toFasta(rec, width = 70) {
  const head = `>${(rec.name || "sequence").replace(/\s+/g, "_")}${rec.circular ? " circular" : ""}`;
  const lines = [head];
  for (let i = 0; i < rec.seq.length; i += width) lines.push(rec.seq.slice(i, i + width));
  return lines.join("\n") + "\n";
}
