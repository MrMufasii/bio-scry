// What the genome view shows, read from local files: the reference, feature tracks
// (GFF3, BED), signal (wig, bedGraph), variants (VCF) and alignments (BAM).
import { openReference } from "../data/reference.js";
import { openFeatures } from "../data/features.js";

/** A FASTA file as { contigs: [{ name, length }], seq(chr, start, end) } (data/reference.js). */
export async function readReference(blob) {
  return openReference(blob);
}

/**
 * Features of a GFF3 or BED file in the model of tracks.js FeatureTrack (data/features.js).
 * A gene and the CDS or RNA under it are one thing to look at: it is drawn once, as what it makes.
 */
export async function readFeatures(blob) {
  const set = await openFeatures(blob);
  return set.features.map((f) => {
    const kid = f.children?.length ? f.children.find((c) => c.type !== "exon") || f.children[0] : null;
    if (!kid || (f.type !== "gene" && f.type !== "pseudogene")) return f;
    return { ...f, type: f.type === "pseudogene" ? "pseudogene" : kid.type, product: f.product || kid.product,
      blocks: kid.blocks || f.blocks, attributes: { ...f.attributes, ...kid.attributes } };
  });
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
