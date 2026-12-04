// Rows for comparing the variant effects (../variant-effects.js) with snpEff's ANN field:
// one row per variant and gene, with the same fields from both. Used by the comparison
// with a real snpEff (tools/snippy/long/snpeff/compare.mjs) and by the test that reads
// the committed results of that comparison (variant-effects.test.mjs).
import { annotate } from "../variant-effects.js";

export const FIELDS = ["effects", "c", "p", "nt", "cds", "aa"];
/** Columns of fixtures/snpeff-mg1655.tsv. */
export const FIXTURE_COLUMNS = ["pos", "ref", "alt", "category", "gene", "class", ...FIELDS.map((f) => "snpeff_" + f), ...FIELDS.map((f) => "our_" + f)];

/**
 * snpEff's rows for one VCF line (INFO with ANN=...). Snippy builds its snpEff database
 * from a GFF3 without gene rows, where snpEff names the transcript of a CDS
 * TRANSCRIPT_<locus tag>.
 * @returns {{ key, effects, c, p, nt, cds, aa, biotype, warning }[]}  key: locus tag, or "intergenic"
 */
export function snpeffRows(info) {
  const ann = /(?:^|;)ANN=([^;]*)/.exec(info);
  if (!ann) return [];
  return ann[1].split(",").map((entry) => {
    const f = entry.split("|");
    const intergenic = f[5] === "intergenic_region";
    return {
      key: intergenic ? "intergenic" : (f[6] || "").replace(/^TRANSCRIPT_/, ""),
      effects: f[1], c: f[9] || "", p: f[10] || "", nt: f[11] || "", cds: f[12] || "", aa: f[13] || "",
      biotype: f[7] || "", warning: f[15] || "",
    };
  });
}

/** This project's rows for the same variant, in the same shape. */
export function ourRows(annotation, chrom, pos, ref, alt) {
  return annotate(annotation, { chrom, pos, ref, alt }).map((e) => ({
    key: e.ftype === "intergenic" ? "intergenic" : e.locusTag,
    effects: e.effects.join("&"), c: e.hgvsC, p: e.hgvsP, nt: e.ntPos, cds: e.cdsPos ?? e.ntPos, aa: e.aaPos,
    feature: e.feature,
  }));
}

/** What Snippy's snps.tab shows from a list of rows: NT_POS, AA_POS and EFFECT of the first. */
export const snippyColumns = (rows) => (rows.length ? { nt: rows[0].nt, aa: rows[0].aa, effect: [rows[0].effects, rows[0].c, rows[0].p].join(" ") } : null);
