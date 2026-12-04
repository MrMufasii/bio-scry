// File handling for the genome browser: what each file is, a FASTA indexer
// (samtools faidx's .fai, built while streaming the file once), GenBank to
// FASTA + GFF3, and a GFA reader for the assembly graph view. No DOM here, so
// these run under Node for testing too.

const KINDS = [
  ["fasta", /\.(fasta|fna|fa|fas|fsa|fsta|ffn|seq)(\.gz)?$/i],
  ["fai", /\.fai$/i],
  ["gff", /\.(gff3?|gtf)(\.gz)?$/i],
  ["genbank", /\.(gbk|gbff|gb|genbank)(\.gz)?$/i],
  ["bam", /\.bam$/i],
  ["bai", /\.bai$/i],
  ["cram", /\.cram$/i],
  ["crai", /\.crai$/i],
  ["vcf", /\.(vcf|bcf)(\.gz|\.bgz)?$/i],
  ["tabix", /\.(tbi|csi)$/i],
  ["bed", /\.(bed|bedgraph|bdg|narrowpeak)(\.gz)?$/i],
  ["wig", /\.(bw|bigwig|wig)$/i],
  ["gfa", /\.gfa(\.gz)?$/i],
];

/** The kind of a file, from its name: fasta, bam, vcf, ... or null. */
export function kindOf(name) {
  for (const [kind, re] of KINDS) if (re.test(name)) return kind;
  return null;
}

/** For a data file, the index among `files` that belongs to it (x.bam -> x.bam.bai or x.bai). */
export function findIndex(file, files, kinds) {
  const base = file.name;
  const stem = base.replace(/\.[^.]+$/, "");
  const cands = files.filter((f) => kinds.includes(kindOf(f.name)));
  return cands.find((f) => f.name.startsWith(base + ".")) ||
    cands.find((f) => f.name.replace(/\.[^.]+$/, "") === stem) || null;
}

export const isGzip = async (blob) => {
  const b = new Uint8Array(await blob.slice(0, 2).arrayBuffer());
  return b[0] === 0x1f && b[1] === 0x8b;
};

/** A gzipped file decompressed to a File in memory (FASTA/GenBank/GFA are read whole anyway). */
export async function gunzip(file, name = file.name.replace(/\.(gz|bgz)$/i, "")) {
  const stream = file.stream().pipeThrough(new DecompressionStream("gzip"));
  return new File([await new Response(stream).blob()], name);
}

/**
 * samtools faidx's index of a FASTA: one line per sequence,
 * name, length, offset of the first base, bases per line, bytes per line.
 * Returns { fai, names, lengths } or { fai: null, reason } when the file cannot
 * be indexed (lines of uneven length inside a record, like samtools refuses).
 */
export async function faidx(blob) {
  const rows = [];
  let cur = null;
  let bad = null;
  const finishRecord = () => {
    if (!cur) return;
    if (!cur.linebases) { cur.linebases = 0; cur.linewidth = 0; }
    rows.push(cur);
  };
  let header = null; // pieces of a header line
  let lineStart = 0;
  let lineBytes = 0;
  let lastByte = -1;
  let first = -1;
  const dec = new TextDecoder();
  const onLine = (start, width, bases, eof = false) => {
    if (first === 62) { // '>'
      finishRecord();
      const text = dec.decode(concat(header)).slice(1);
      cur = { name: text.trim().split(/\s+/)[0], length: 0, offset: start + width, linebases: 0, linewidth: 0, short: false };
      return;
    }
    if (bases === 0) { if (cur && cur.length) cur.short = true; return; }
    if (!cur) { bad ||= "the file does not start with a '>' header line"; return; }
    if (cur.short) { bad ||= `lines of uneven length in ${cur.name}`; return; }
    if (!cur.linebases) { cur.linebases = bases; cur.linewidth = width; }
    else if (bases > cur.linebases || (bases === cur.linebases && width !== cur.linewidth && !eof)) { bad ||= `lines of uneven length in ${cur.name}`; }
    else if (bases < cur.linebases) cur.short = true;
    cur.length += bases;
  };
  const reader = blob.stream().getReader();
  for (;;) {
    const { value: c, done } = await reader.read();
    if (done) break;
    let i = 0;
    while (i < c.length) {
      if (first === -1) { first = c[i]; header = first === 62 ? [] : null; }
      const nl = c.indexOf(10, i);
      const end = nl === -1 ? c.length : nl;
      if (header) header.push(c.subarray(i, end));
      if (end > i) lastByte = c[end - 1];
      lineBytes += end - i;
      if (nl === -1) break;
      onLine(lineStart, lineBytes + 1, lineBytes && lastByte === 13 ? lineBytes - 1 : lineBytes);
      lineStart += lineBytes + 1;
      lineBytes = 0;
      first = -1;
      i = nl + 1;
    }
  }
  if (lineBytes) onLine(lineStart, lineBytes, lastByte === 13 ? lineBytes - 1 : lineBytes, true);
  finishRecord();
  if (!rows.length) bad ||= "no sequences found";
  if (bad) return { fai: null, reason: bad };
  return {
    fai: rows.map((r) => `${r.name}\t${r.length}\t${r.offset}\t${r.linebases}\t${r.linewidth}\n`).join(""),
    names: rows.map((r) => r.name),
    lengths: rows.map((r) => r.length),
  };
}

function concat(parts) {
  if (parts.length === 1) return parts[0];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

// --- GenBank ---------------------------------------------------------------------------

const gffEscape = (s) => String(s).replace(/[%;=&,\t\n\r]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0"));

/**
 * A GenBank location as its parts in the order they are transcribed:
 * "complement(join(10..20,30..40))" -> 30..40 then 10..20, both on the minus strand.
 * Positions are 1-based and inclusive, as written. Parts on another record
 * ("J00194.1:100..202") are left out.
 * @returns {{ parts: { start: number, end: number, strand: "+" | "-" }[], partial5: boolean, partial3: boolean }}
 */
export function parseLocation(loc) {
  const text = loc.replace(/\s+/g, "");
  let i = 0;
  let item = null;
  const list = () => {
    const out = [];
    for (;;) {
      out.push(...item());
      if (text[i] === ",") { i++; continue; }
      return out;
    }
  };
  item = () => {
    const op = /^(complement|join|order)\(/.exec(text.slice(i, i + 12));
    if (op) {
      i += op[0].length;
      const inner = list();
      if (text[i] === ")") i++;
      if (op[1] !== "complement") return inner;
      // first/last swap: what was open at the low end is now open at the end transcribed last
      return inner.reverse().map((p) => ({ ...p, strand: p.strand === "+" ? "-" : "+", open5: p.open3, open3: p.open5 }));
    }
    const m = /^(?:([A-Za-z0-9_.]+):)?(<?)(\d+)(?:(?:\.\.|\^)(>?)(\d+))?/.exec(text.slice(i));
    if (!m) { // something not understood: skip to the next separator
      const from = i;
      while (i < text.length && text[i] !== "," && text[i] !== ")") i++;
      if (i === from) i++;
      return [];
    }
    i += m[0].length;
    if (m[1]) return [];
    const a = Number(m[3]);
    const b = Number(m[5] || m[3]);
    return [{ start: Math.min(a, b), end: Math.max(a, b), strand: "+", open5: m[2] === "<", open3: m[4] === ">" }];
  };
  const parts = [];
  while (i < text.length) {
    parts.push(...list());
    if (text[i] === ")" || text[i] === ",") i++;
  }
  return {
    parts: parts.map(({ start, end, strand }) => ({ start, end, strand })),
    partial5: parts.length > 0 && parts[0].open5,
    partial3: parts.length > 0 && parts[parts.length - 1].open3,
  };
}

/**
 * The records of a (multi-record) GenBank flat file: name (from LOCUS), sequence,
 * whether LOCUS says circular, and the features as written
 * ({ type, loc, q: { qualifier: value } }; a qualifier without a value is "").
 */
export function parseGenbank(text) {
  const records = [];
  const lines = text.split(/\r?\n/);
  let i = 0;
  while (i < lines.length) {
    const locus = /^LOCUS\s+(\S+)/.exec(lines[i]);
    if (!locus) { i++; continue; }
    let name = locus[1];
    const circular = /\scircular\s/i.test(lines[i]);
    const feats = [];
    let section = null;
    const seq = [];
    let feat = null;
    let qual = null;
    let open = false; // inside a quoted qualifier value
    for (i++; i < lines.length && !lines[i].startsWith("//"); i++) {
      const line = lines[i];
      if (/^VERSION\s+(\S+)/.test(line) && name === "") name = /^VERSION\s+(\S+)/.exec(line)[1];
      if (/^FEATURES/.test(line)) { section = "features"; continue; }
      if (/^ORIGIN/.test(line)) { section = "origin"; continue; }
      if (/^[A-Z]/.test(line)) { section = null; continue; }
      if (section === "origin") { seq.push(line.replace(/[^A-Za-z]/g, "")); continue; }
      if (section !== "features") continue;
      const key = open ? null : /^ {5}(\S+)\s+(.*)$/.exec(line);
      if (key) {
        feat = { type: key[1], loc: key[2].trim(), q: {} };
        qual = null;
        feats.push(feat);
        continue;
      }
      const body = line.replace(/^\s+/, "");
      // A line starting with "/" opens a qualifier, unless a quoted value is still
      // open: a wrapped product can continue with "/acylaminoacyl-peptidase".
      if (body.startsWith("/") && !open) {
        const m = /^\/([^=]+)(?:=(.*))?$/.exec(body);
        qual = m[1];
        // (a repeated qualifier: the last one stays, except /transl_except, kept together)
        const before = qual === "transl_except" && feat.q[qual] ? feat.q[qual].replace(/"$/, "") + " " : "";
        feat.q[qual] = before + (m[2] ?? "").replace(/^"/, "");
        open = (m[2] ?? "").startsWith('"') && ((m[2].match(/"/g) || []).length & 1) === 1;
      } else if (qual) {
        // Continuation of a qualifier. Translations join without spaces. So does a
        // word too long for one line, which GenBank writers cut at the margin: the
        // line before is then full and has no space in it. (A full line of one word
        // that happened to end at a space looks the same and loses that space; cut
        // words are the more common of the two in Bakta and NCBI files.)
        const prev = lines[i - 1];
        const cut = prev.length >= 80 && !/\s/.test(prev.trim());
        feat.q[qual] += (qual === "translation" || cut ? "" : " ") + body;
        if (open && ((body.match(/"/g) || []).length & 1) === 1) open = false;
      } else if (feat) feat.loc += body; // continuation of a location
    }
    i++;
    for (const f of feats) for (const k of Object.keys(f.q)) f.q[k] = f.q[k].replace(/"$/, "");
    records.push({ name, circular, sequence: seq.join(""), features: feats });
  }
  return records;
}

/**
 * A (multi-record) GenBank file as FASTA text and GFF3 text. igv.js reads
 * GenBank only as a single-sequence genome; Bakta's .gbff has one record per
 * contig, so it is converted here instead.
 */
export function genbankToFastaGff(text) {
  const fasta = [];
  const gff = ["##gff-version 3"];
  let auto = 0;
  const used = new Set();
  for (const { name, sequence, features: feats } of parseGenbank(text)) {
    fasta.push(">" + name + "\n");
    for (let p = 0; p < sequence.length; p += 80) fasta.push(sequence.slice(p, p + 80) + "\n");
    // A gene with the same locus tag as a CDS/RNA feature would draw twice.
    const tagged = new Set(feats.filter((f) => f.type !== "gene" && f.q.locus_tag).map((f) => f.q.locus_tag));
    for (const f of feats) {
      if (f.type === "source") continue;
      if (f.type === "gene" && tagged.has(f.q.locus_tag)) continue;
      const strand = f.loc.includes("complement(") ? "-" : "+";
      const ranges = [...f.loc.matchAll(/<?(\d+)(?:\.\.>?(\d+))?/g)].map((m) => [Number(m[1]), Number(m[2] || m[1])]);
      if (!ranges.length) continue;
      let id = f.q.locus_tag ? `${f.q.locus_tag}_${f.type}` : `feature_${++auto}`;
      // an ID is shared only by the parts of one feature (a join), not by two features
      if (used.has(id)) { let k = 2; while (used.has(`${id}_${k}`)) k++; id = `${id}_${k}`; }
      used.add(id);
      const attrs = [`ID=${gffEscape(id)}`];
      const label = f.q.gene || f.q.locus_tag || f.q.product;
      if (label) attrs.push(`Name=${gffEscape(label)}`);
      for (const k of ["locus_tag", "gene", "product", "note", "inference", "db_xref"]) {
        if (f.q[k]) attrs.push(`${k}=${gffEscape(f.q[k])}`);
      }
      for (const [a, b] of ranges) {
        gff.push([name, "GenBank", f.type, Math.min(a, b), Math.max(a, b), ".", strand, f.type === "CDS" ? "0" : ".", attrs.join(";")].join("\t"));
      }
    }
  }
  return { fasta: fasta.join(""), gff: gff.join("\n") + "\n" };
}

// --- GFA -------------------------------------------------------------------------------

/**
 * Segments and links of a GFA (v1) file. Segment length from LN:i: or the
 * sequence; depth from dp:i:/DP:f: (Flye), KC:i:/len (SPAdes), RC:i: (Raven, reads).
 */
export function parseGfa(text) {
  const segs = [];
  const byName = new Map();
  const links = [];
  for (const line of text.split("\n")) {
    if (line.startsWith("S\t")) {
      const f = line.split("\t");
      const tags = {};
      for (const t of f.slice(3)) {
        const m = /^([A-Za-z]{2}):[ifAZ]:(.*)$/.exec(t);
        if (m) tags[m[1]] = m[2];
      }
      const length = tags.LN ? Number(tags.LN) : (f[2] && f[2] !== "*" ? f[2].trimEnd().length : 0);
      let depth = null;
      if (tags.dp) depth = Number(tags.dp);
      else if (tags.DP) depth = Number(tags.DP);
      else if (tags.KC && length) depth = Number(tags.KC) / length;
      else if (tags.RC) depth = Number(tags.RC);
      const s = { name: f[1], length, depth, index: segs.length };
      byName.set(s.name, s);
      segs.push(s);
    } else if (line.startsWith("L\t")) {
      const f = line.split("\t");
      links.push({ from: f[1], fromStrand: f[2], to: f[3], toStrand: f[4] });
    }
  }
  return {
    segments: segs,
    links: links.filter((l) => byName.has(l.from) && byName.has(l.to))
      .map((l) => ({ ...l, a: byName.get(l.from).index, b: byName.get(l.to).index })),
  };
}
