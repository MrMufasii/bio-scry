#!/usr/bin/env node
// The gene-effect step of "Variants vs reference" outside the browser, with the
// page's own code (web/js/lib/variant-effects.js), for tools/snippy/test-long-node.sh.
//
//   effects.mjs fasta <reference.gbk> <out.fa> [out.gff3]
//       the reference of a GenBank file as FASTA (and its genes as GFF3), as the page makes them
//   effects.mjs annotate <reference.gbk | genes.gff3 [reference.fa]> <snps.tab> <snps.vcf> <outdir>
//       writes <outdir>/snps.annotated.tab and snps.annotated.vcf, prints the counts by effect
import { readFileSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const lib = join(dirname(fileURLToPath(import.meta.url)), "../../../web/js/lib/variant-effects.js");
const { annotationFromGenbank, annotationFromGff, annotateTab, annotateVcf, effectCounts } = await import(lib);
const read = (p) => readFileSync(p, "utf8");
const isGenbank = (p) => /\.(gbk|gbff|gb|genbank)$/i.test(p);

const [mode, ...args] = process.argv.slice(2);
if (mode === "fasta") {
  const ann = annotationFromGenbank(read(args[0]));
  writeFileSync(args[1], ann.fasta);
  if (args[2]) writeFileSync(args[2], ann.gff);
  console.log(`${ann.sequences.size} sequence(s), ${ann.features.length} genes`);
} else if (mode === "annotate") {
  const outdir = args.pop();
  const vcf = args.pop();
  const tab = args.pop();
  const ann = isGenbank(args[0]) ? annotationFromGenbank(read(args[0])) : annotationFromGff(read(args[0]), args[1] ? read(args[1]) : "");
  const { text, rows } = annotateTab(read(tab), ann);
  writeFileSync(join(outdir, "snps.annotated.tab"), text);
  writeFileSync(join(outdir, "snps.annotated.vcf"), annotateVcf(read(vcf), ann));
  const variants = new Set(rows.map((r) => r.variant)).size;
  console.log(`${variants} variants, ${rows.length} rows: ` + effectCounts(rows).map(([e, n]) => `${n} ${e}`).join(", "));
} else {
  console.error("usage: effects.mjs fasta <reference.gbk> <out.fa> [out.gff3] | annotate <annotation> [reference.fa] <snps.tab> <snps.vcf> <outdir>");
  process.exit(2);
}
