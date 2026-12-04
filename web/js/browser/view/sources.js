// What the genome view shows, read from local files: the reference, feature tracks
// (GFF3, BED), signal (wig, bedGraph), variants (VCF) and alignments (BAM).
import { parseGff3 } from "../seqtools.js";

/** A FASTA file as { contigs: [{ name, length }], seq(chr, start, end) }, held in memory (bacterial genomes are small). */
export async function readReference(blob) {
  const text = await blob.text();
  const seqs = new Map();
  const contigs = [];
  let pos = text.indexOf(">");
  while (pos >= 0 && pos < text.length) {
    let nl = text.indexOf("\n", pos);
    if (nl < 0) nl = text.length;
    const name = text.slice(pos + 1, nl).trim().split(/\s+/)[0];
    let next = text.indexOf("\n>", nl);
    if (next < 0) next = text.length;
    const seq = text.slice(nl + 1, next).replace(/[\s\d]+/g, "");
    if (name && seq.length && !seqs.has(name)) { seqs.set(name, seq); contigs.push({ name, length: seq.length }); }
    pos = next < text.length ? next + 1 : -1;
  }
  return { contigs, seq: async (chr, start, end) => (seqs.get(chr) || "").slice(Math.max(0, start), end) };
}

/** Features of a GFF3 or BED file in the model of tracks.js FeatureTrack. */
export async function readFeatures(blob, kind) {
  const text = await blob.text();
  if (kind === "bed") return parseBed(text);
  const all = parseGff3(text);
  // a gene and its CDS (or RNA) cover the same span: show the one that says what it is
  const key = (f) => `${f.chr}\t${f.start}\t${f.end}\t${f.strand}`;
  const genes = new Map();
  for (const f of all) if (f.type === "gene" || f.type === "pseudogene") genes.set(key(f), f);
  const covered = new Set();
  for (const f of all) {
    if (f.type === "gene" || f.type === "pseudogene") continue;
    const g = genes.get(key(f));
    if (!g) continue;
    covered.add(g);
    if (!f.gene && g.gene) f.gene = g.gene;
    if (!f.locusTag && g.locusTag) f.locusTag = g.locusTag;
  }
  return all.filter((f) => !covered.has(f) && f.type !== "exon");
}

function parseBed(text) {
  const out = [];
  for (const line of text.split("\n")) {
    if (!line || line.startsWith("#") || line.startsWith("track") || line.startsWith("browser")) continue;
    const c = line.split("\t").length > 2 ? line.split("\t") : line.trim().split(/\s+/);
    const start = Number(c[1]), end = Number(c[2]);
    if (c.length < 3 || !(end > start)) continue;
    const f = { chr: c[0], start, end, name: c[3] && c[3] !== "." ? c[3] : "", strand: c[5] === "+" || c[5] === "-" ? c[5] : ".", type: "interval" };
    if (c[8] && /^\d+,\d+,\d+$/.test(c[8]) && c[8] !== "0,0,0") f.color = `rgb(${c[8]})`;
    if (Number(c[9]) > 1 && c[10] && c[11]) {
      const sizes = c[10].split(",").filter(Boolean).map(Number), starts = c[11].split(",").filter(Boolean).map(Number);
      f.blocks = sizes.map((sz, i) => [start + starts[i], start + starts[i] + sz]);
    }
    out.push(f);
  }
  return out;
}

/** Points { chr, start, end, value } of a wiggle (fixedStep, variableStep) or bedGraph file. */
export async function readSignal(blob) {
  const stream = /\.gz$/i.test(blob.name || "") ? blob.stream().pipeThrough(new DecompressionStream("gzip")) : null;
  const text = stream ? await new Response(stream).text() : await blob.text();
  const out = [];
  let mode = "bed", chr = "", span = 1, step = 1, at = 0;
  for (const line of text.split("\n")) {
    if (!line || line.startsWith("#") || line.startsWith("track") || line.startsWith("browser")) continue;
    if (line.startsWith("fixedStep") || line.startsWith("variableStep")) {
      const arg = (k, d) => (new RegExp(`${k}=(\\S+)`).exec(line) || [])[1] ?? d;
      mode = line.startsWith("fixedStep") ? "fixed" : "variable";
      chr = arg("chrom", ""); span = Number(arg("span", 1)); step = Number(arg("step", 1)); at = Number(arg("start", 1)) - 1;
      continue;
    }
    const c = line.trim().split(/\s+/);
    if (mode === "fixed") { const v = Number(c[0]); if (Number.isFinite(v)) out.push({ chr, start: at, end: at + span, value: v }); at += step; }
    else if (mode === "variable") { const p = Number(c[0]) - 1, v = Number(c[1]); if (Number.isFinite(v)) out.push({ chr, start: p, end: p + span, value: v }); }
    else if (c.length >= 4) { const v = Number(c[3]); if (Number.isFinite(v)) out.push({ chr: c[0], start: Number(c[1]), end: Number(c[2]), value: v }); }
  }
  return out;
}

/** A VCF file (plain, gzip or bgzip) as { records } (data/vcf.js). */
export async function readVariants(blob) {
  const { openVcf } = await import("../data/vcf.js");
  return openVcf(blob);
}

/** A BAM file opened for region queries (data/bam.js); without an index one is built, with progress 0…1. */
export async function openAlignments(blob, index, onProgress) {
  const { openBam } = await import("../data/bam.js");
  return openBam(blob, index || undefined, { onProgress: (p) => onProgress?.(p.fraction ?? 0) });
}
