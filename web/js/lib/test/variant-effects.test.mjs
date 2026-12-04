// Tests of the variant effects (web/js/lib/variant-effects.js) against answers worked out by hand.
//   node web/js/lib/test/variant-effects.test.mjs
//
// 1. A small made-up reference with every case, given once as GenBank and once as
//    GFF3 + FASTA; the expected rows are written out below, codon by codon.
// 2. With real annotations in the build cache ($BUILD_ROOT/data/NC_000913.3.gbk, NCBI
//    RefSeq E. coli K-12 MG1655; $BUILD_ROOT/bakta-native-mg1655, Bakta's output):
//    every protein read from the features equals the file's own /translation
//    (locations, join(), complement, /codon_start, /transl_except), GenBank and GFF3
//    give the same rows, and a few variants in known genes are checked.
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseGenbank, parseLocation, genbankToFastaGff } from "../../browser/formats.js";
import { translate, codonToAa, revcomp } from "../../browser/seqtools.js";
import {
  annotationFromGenbank, annotationFromGff, annotate, annotateTab, annotateVcf, effectCounts, trimVariant,
  proteinOf, transcript,
} from "../variant-effects.js";
import { FIELDS, FIXTURE_COLUMNS, ourRows } from "./snpeff-rows.mjs";

let passed = 0;
const test = (name, fn) => {
  try { fn(); passed++; } catch (e) { console.error(`FAIL ${name}\n`, e); process.exitCode = 1; }
};

// --- the made-up reference -----------------------------------------------------------------
// chr1 (150 bp), positions 1-based:
//    1.. 10  spacer
//   11.. 37  geneA (+)  ATG GCT CTG AAA GAA CAG TTT GGC TAA   M A L K E Q F G *
//   38.. 47  spacer     CCGGTTAACC
//   48.. 65  geneB (-)  its coding strand: ATG AAA CGT GAT TGG TAA   M K R D W *
//   66.. 70  spacer
//   71.. 90  tRNA (+)   GCGGATTTAGCTCAGTTGGG
//   91.. 95  spacer
//   96..111  geneC (+), open at its 5' end, /codon_start=2: C GCT GAA TTT CAC TAA   A E F H *
//  112..120  spacer
//  121..138  geneD (+)  join(121..126,130..138): ATG CCC [TTT] GGG AAA TAA   M P G K *
//  139..150  spacer
// circ (30 bp, circular): geneO (+) join(25..30,1..6): ATG AAA | GGG TAA   M K G *
// myco (24 bp): geneT (+) 1..12, /transl_table=4: ATG TGA AAA TAA   M W K *
const GENE_A = "ATGGCTCTGAAAGAACAGTTTGGCTAA";
const GENE_B = "ATGAAACGTGATTGGTAA";
const CHR1 = "TTGACATTTA" + GENE_A + "CCGGTTAACC" + revcomp(GENE_B) + "GGGCC" + "GCGGATTTAGCTCAGTTGGG" + "AATTA" +
  "CGCTGAATTTCACTAA" + "GGATCCGGA" + "ATGCCC" + "TTT" + "GGGAAATAA" + "CCCCGGGGTTTT";
const CIRC = "GGGTAA" + "CCTTCCTTCCTTCCTTCC" + "ATGAAA";
const MYCO = "ATGTGAAAATAA" + "CCGGCCGGCCGG";
assert.equal(CHR1.length, 150);
assert.equal(CHR1.slice(47, 65), "TTACCAATCACGTTTCAT");

const origin = (seq) => {
  const out = [];
  for (let i = 0; i < seq.length; i += 60) {
    out.push(String(i + 1).padStart(9) + " " + seq.slice(i, i + 60).toLowerCase().match(/.{1,10}/g).join(" "));
  }
  return out.join("\n");
};
const feature = (type, loc, quals) => `     ${type.padEnd(16)}${loc}\n` + quals.map((q) => `                     /${q}\n`).join("");
const GENBANK = [
  `LOCUS       chr1                     150 bp    DNA     linear   BCT 01-JAN-2026\nFEATURES             Location/Qualifiers\n` +
  feature("source", "1..150", ['organism="Made up"']) +
  feature("gene", "11..37", ['gene="geneA"', 'locus_tag="T_0001"']) +
  feature("CDS", "11..37", ['gene="geneA"', 'locus_tag="T_0001"', "codon_start=1", "transl_table=11", 'product="protein A"']) +
  feature("gene", "complement(48..65)", ['gene="geneB"', 'locus_tag="T_0002"']) +
  feature("CDS", "complement(48..65)", ['gene="geneB"', 'locus_tag="T_0002"', "codon_start=1", "transl_table=11", 'product="protein B"']) +
  feature("tRNA", "71..90", ['locus_tag="T_0003"', 'product="tRNA-Ala"']) +
  feature("CDS", "<96..111", ['gene="geneC"', 'locus_tag="T_0004"', "codon_start=2", "transl_table=11", 'product="protein C"']) +
  feature("repeat_region", "113..118", ['note="not a gene"']) +
  feature("CDS", "join(121..126,130..138)", ['gene="geneD"', 'locus_tag="T_0005"', "codon_start=1", "transl_table=11",
    'product="protein D, with a long name that continues', 'on a second line"']).replace("/on a second line", "on a second line") +
  `ORIGIN\n${origin(CHR1)}\n//\n`,
  `LOCUS       circ                      30 bp    DNA     circular BCT 01-JAN-2026\nFEATURES             Location/Qualifiers\n` +
  feature("CDS", "join(25..30,1..6)", ['gene="geneO"', 'locus_tag="T_0006"', "transl_table=11", 'product="protein O"']) +
  `ORIGIN\n${origin(CIRC)}\n//\n`,
  `LOCUS       myco                      24 bp    DNA     linear   BCT 01-JAN-2026\nFEATURES             Location/Qualifiers\n` +
  feature("CDS", "1..12", ['gene="geneT"', 'locus_tag="T_0007"', "transl_table=4", 'product="protein T"']) +
  `ORIGIN\n${origin(MYCO)}\n//\n`,
].join("");

const GFF = `##gff-version 3
##sequence-region chr1 1 150
chr1\ttest\tregion\t1\t150\t.\t+\t.\tID=chr1
chr1\ttest\tgene\t11\t37\t.\t+\t.\tID=gene-T_0001;gene=geneA;locus_tag=T_0001
chr1\ttest\tCDS\t11\t37\t.\t+\t0\tID=cds-1;Parent=gene-T_0001;product=protein A
chr1\ttest\tCDS\t48\t65\t.\t-\t0\tID=T_0002;gene=geneB;locus_tag=T_0002;product=protein B
chr1\ttest\ttRNA\t71\t90\t.\t+\t.\tID=T_0003;locus_tag=T_0003;product=tRNA-Ala
chr1\ttest\tCDS\t96\t111\t.\t+\t1\tID=T_0004;gene=geneC;locus_tag=T_0004;product=protein C;partial=true
chr1\ttest\trepeat_region\t113\t118\t.\t+\t.\tID=rep1
chr1\ttest\tCDS\t121\t126\t.\t+\t0\tID=T_0005;gene=geneD;locus_tag=T_0005;product=protein D%2C with a long name that continues on a second line
chr1\ttest\tCDS\t130\t138\t.\t+\t0\tID=T_0005;gene=geneD;locus_tag=T_0005;product=protein D%2C with a long name that continues on a second line
circ\ttest\tregion\t1\t30\t.\t+\t.\tID=circ;Is_circular=true
circ\ttest\tCDS\t25\t36\t.\t+\t0\tID=T_0006;gene=geneO;locus_tag=T_0006;product=protein O
myco\ttest\tCDS\t1\t12\t.\t+\t0\tID=T_0007;gene=geneT;locus_tag=T_0007;product=protein T;transl_table=4
##FASTA
>chr1 made up
${CHR1.match(/.{1,70}/g).join("\n")}
>circ
${CIRC}
>myco
${MYCO}
`;

const gb = annotationFromGenbank(GENBANK);
const gf = annotationFromGff(GFF);
// VCF-style REF/ALT from the sequence: del(pos, n) deletes n bases after pos; ins(pos, s) inserts s after pos
const base = (chr, pos) => gb.sequences.get(chr)[pos - 1];
const del = (pos, n, chrom = "chr1") => ({ chrom, pos, ref: gb.sequences.get(chrom).slice(pos - 1, pos + n), alt: base(chrom, pos) });
const ins = (pos, s, chrom = "chr1") => ({ chrom, pos, ref: base(chrom, pos), alt: base(chrom, pos) + s });
const snp = (pos, ref, alt, chrom = "chr1") => { assert.equal(gb.sequences.get(chrom).slice(pos - 1, pos - 1 + ref.length), ref, `reference at ${chrom}:${pos}`); return { chrom, pos, ref, alt }; };
/** Checks the same answer from the GenBank and the GFF3 annotation; returns the rows. */
const eff = (variant, expected) => {
  const a = annotate(gb, variant);
  const b = annotate(gf, variant);
  const flat = (rows) => rows.map((r) => [r.ftype, r.strand, r.ntPos, r.aaPos, r.effect, r.locusTag, r.gene, r.product, r.nearby].join(" | "));
  assert.deepEqual(flat(b), flat(a), "GFF3 and GenBank agree");
  if (expected) assert.deepEqual(a.map((r) => r.effect), [].concat(expected));
  return a;
};

test("reading the annotations", () => {
  assert.deepEqual(parseLocation("complement(join(10..20,30..40))").parts,
    [{ start: 30, end: 40, strand: "-" }, { start: 10, end: 20, strand: "-" }]);
  assert.deepEqual(parseLocation("join(complement(30..40),complement(10..20))").parts,
    [{ start: 30, end: 40, strand: "-" }, { start: 10, end: 20, strand: "-" }]);
  assert.deepEqual(parseLocation("<96..111"), { parts: [{ start: 96, end: 111, strand: "+" }], partial5: true, partial3: false });
  assert.deepEqual(parseLocation("complement(<5..>20)"), { parts: [{ start: 5, end: 20, strand: "-" }], partial5: true, partial3: true });
  assert.equal(parseLocation("complement(5..>20)").partial5, true); // the high end is the 5' end on the minus strand
  assert.equal(parseLocation("complement(5..>20)").partial3, false);
  assert.deepEqual(parseLocation("join(25..30,1..6)").parts.map((p) => p.start), [25, 1]);
  assert.deepEqual(parseLocation("J00194.1:100..202,300").parts, [{ start: 300, end: 300, strand: "+" }]);
  assert.deepEqual(parseGenbank(GENBANK).map((r) => [r.name, r.circular, r.sequence.length]), [["chr1", false, 150], ["circ", true, 30], ["myco", false, 24]]);
  assert.equal(gb.sequences.get("chr1"), CHR1);
  assert.equal(gf.sequences.get("chr1"), CHR1);
  // genes: the gene rows that a CDS stands for are left out, the repeat is ignored
  const names = (a) => a.features.map((f) => `${f.chr}:${f.type}:${f.locusTag}:${f.gene}:${f.strand}:${f.codonStart}:${f.table}`);
  assert.deepEqual(names(gb), ["chr1:CDS:T_0001:geneA:+:1:11", "chr1:CDS:T_0002:geneB:-:1:11", "chr1:tRNA:T_0003::+:1:11",
    "chr1:CDS:T_0004:geneC:+:2:11", "chr1:CDS:T_0005:geneD:+:1:11", "circ:CDS:T_0006:geneO:+:1:11", "myco:CDS:T_0007:geneT:+:1:4"]);
  assert.deepEqual(names(gf), names(gb));
  const prot = (a) => a.features.filter((f) => f.type === "CDS").map((f) => proteinOf(f, a.sequences.get(f.chr)));
  assert.deepEqual(prot(gb), ["MALKEQFG*", "MKRDW*", "AEFH*", "MPGK*", "MKG*", "MWK*"]);
  assert.deepEqual(prot(gf), prot(gb));
  assert.equal(gb.features[4].product, "protein D, with a long name that continues on a second line");
  assert.equal(gb.features[5].wraps, true);
  assert.equal(gf.features[5].wraps, true);
  assert.equal(gf.features[3].partial5, true);
  // the FASTA and GFF3 made from the GenBank file name the sequences alike
  assert.match(gb.fasta, /^>chr1\n/);
  assert.match(gb.gff, /^chr1\tGenBank\tCDS\t11\t37\t/m);
});

test("translation tables", () => {
  assert.equal(codonToAa("TGA"), "*");
  assert.equal(codonToAa("TGA", 4), "W");
  assert.equal(codonToAa("TGA", 25), "G");
  assert.equal(codonToAa("TAA", 4), "*");
  assert.equal(translate("ATGTGAAAATAA", { table: 4 }), "MWK*");
  assert.equal(translate("TTGTGA", { cds: true }), "M*");
});

test("trimVariant", () => {
  assert.deepEqual(trimVariant(10, "A", "G"), { start: 9, ref: "A", alt: "G", kind: "snp" });
  assert.deepEqual(trimVariant(10, "A", "ACG"), { start: 10, ref: "", alt: "CG", kind: "ins" });
  assert.deepEqual(trimVariant(10, "ACG", "A"), { start: 10, ref: "CG", alt: "", kind: "del" });
  assert.deepEqual(trimVariant(10, "CTTT", "CTT"), { start: 10, ref: "T", alt: "", kind: "del" });
  assert.deepEqual(trimVariant(10, "ACT", "AGA"), { start: 10, ref: "CT", alt: "GA", kind: "mnp" });
  assert.deepEqual(trimVariant(10, "ACT", "GA"), { start: 9, ref: "ACT", alt: "GA", kind: "complex" });
  assert.deepEqual(trimVariant(10, "TACG", "TGCG"), { start: 10, ref: "A", alt: "G", kind: "snp" });
});

test("substitutions on the plus strand (geneA)", () => {
  // codon 2 GCT (c.4-6, positions 14-16)
  const [m] = eff(snp(15, "C", "T"), "missense_variant c.5C>T p.Ala2Val"); // GCT -> GTT
  assert.deepEqual([m.ftype, m.strand, m.ntPos, m.aaPos, m.locusTag, m.gene, m.product, m.impact],
    ["CDS", "+", "5/27", "2/8", "T_0001", "geneA", "protein A", "MODERATE"]);
  eff(snp(16, "T", "C"), "synonymous_variant c.6T>C p.Ala2Ala"); // GCT -> GCC
  eff(snp(26, "C", "T"), "stop_gained c.16C>T p.Gln6*"); // CAG -> TAG
  eff(snp(35, "T", "C"), "stop_lost c.25T>C p.Ter9Glnext*?"); // TAA -> CAA
  eff(snp(37, "A", "G"), "stop_retained_variant c.27A>G p.Ter9Ter"); // TAA -> TAG
  eff(snp(12, "T", "C"), "start_lost c.2T>C p.Met1?"); // ATG -> ACG
  eff(snp(11, "A", "G"), "initiator_codon_variant c.1A>G p.Met1?"); // ATG -> GTG, a start codon of table 11
});

test("MNPs", () => {
  eff(snp(15, "CT", "TC"), "missense_variant c.5_6delCTinsTC p.Ala2Val"); // GCT -> GTC, one codon
  eff(snp(15, "CTC", "AAA"), "missense_variant c.5_7delCTCinsAAA p.AlaLeu2GluMet"); // GCT CTG -> GAA ATG
  eff(snp(16, "TC", "AA"), "missense_variant c.6_7delTCinsAA p.Leu3Met"); // GCT CTG -> GCA ATG: Ala stays
  eff(snp(16, "TC", "CT"), "synonymous_variant c.6_7delTCinsCT p.AlaLeu2AlaLeu"); // GCC TTG
  // GAA CAG -> GAG TAG; the last base is the same in both alleles and is not part of the change
  eff(snp(25, "ACA", "GTA"), "stop_gained c.15_16delACinsGT p.Gln6*");
});

test("insertions and deletions on the plus strand (geneA)", () => {
  // delete one A of AAA (c.10-12): written at its last position; ATG GCT CTG AAG AAC AGT TTG GCT AA
  const [fs] = eff(del(19, 1), "frameshift_variant c.12delA p.Glu5fs");
  // AA_POS is the codon of the deleted base (c.12, codon 4), as snpEff counts; the first amino acid that changes is Glu5
  assert.deepEqual([fs.ntPos, fs.aaPos, fs.impact], ["12/27", "4/8", "HIGH"]);
  eff(ins(13, "A"), "frameshift_variant c.3_4insA p.Ala2fs"); // ATG AGC TCT ...
  eff(ins(19, "A"), "frameshift_variant c.12dupA p.Glu5fs"); // one more A in AAA: ... AAA AGA ACA
  eff(del(22, 3), "conservative_inframe_deletion c.13_15delGAA p.Glu5del");
  eff(del(22, 6), "conservative_inframe_deletion c.13_18delGAACAG p.Glu5_Gln6del");
  // deleting TGA from CTG AAA leaves CAA: Leu and Lys become Gln
  eff(del(17, 3), "disruptive_inframe_deletion c.8_10delTGA p.Leu3_Lys4delinsGln");
  eff(ins(16, "GGG"), "conservative_inframe_insertion c.6_7insGGG p.Ala2_Leu3insGly");
  eff(ins(16, "GCT"), "conservative_inframe_insertion c.4_6dupGCT p.Ala2dup");
  // GC|TAG|T CTG = GCT AGT CTG: Ala stays, Ser is added; as an insertion of AGT one base on
  eff(ins(15, "TAG"), "conservative_inframe_insertion c.6_7insAGT p.Ala2_Leu3insSer");
  // GCT|TAA|CTG: a stop codon after Ala, between two codons (conservative is about the place, see below)
  eff(ins(16, "TAA"), "stop_gained&conservative_inframe_insertion c.6_7insTAA p.Leu3*");
  // GC|ACG|T -> GCA CGT: Ala stays and Arg is added, but the insertion is inside a codon: disruptive,
  // which the Sequence Ontology defines by the place (SO:0001824), as snpEff does
  eff(ins(15, "ACG"), "disruptive_inframe_insertion c.5_6insACG p.Ala2_Leu3insArg");
  // a complex change of 4 bases to 1: ATG [GCT C]TG -> ATG TTG: Ala is gone, Leu stays Leu
  eff({ chrom: "chr1", pos: 14, ref: "GCTC", alt: "T" }, "conservative_inframe_deletion c.4_7delGCTCinsT p.Ala2del");
  // and 4 to 1 with a change: ATG [GCT C]TG -> ATG ATG: Ala Leu -> Met
  eff({ chrom: "chr1", pos: 14, ref: "GCTC", alt: "A" }, "disruptive_inframe_deletion c.4_7delGCTCinsA p.Ala2_Leu3delinsMet");
  // deletion in the stop codon: T AA -> the frame runs on
  eff(del(34, 1), "frameshift_variant&stop_lost c.25delT p.Ter9fs");
});

test("minus strand (geneB)", () => {
  // codon 3 CGT (c.7-9): c.8 is position 65 - 7 = 58, C on the plus strand
  const [m] = eff(snp(58, "C", "T"), "missense_variant c.8G>A p.Arg3His");
  assert.deepEqual([m.strand, m.ntPos, m.aaPos, m.gene], ["-", "8/18", "3/5", "geneB"]);
  eff(snp(51, "C", "T"), "stop_gained c.15G>A p.Trp5*"); // TGG -> TGA
  eff(snp(65, "T", "C"), "initiator_codon_variant c.1A>G p.Met1?");
  eff(snp(64, "A", "G"), "start_lost c.2T>C p.Met1?");
  eff(snp(48, "T", "C"), "stop_retained_variant c.18A>G p.Ter6Ter");
  // one T of TTT (60-62) deleted = one A of AAA (c.4-6): c.6 whichever T the VCF names
  eff(del(59, 1), "frameshift_variant c.6delA p.Lys2fs"); // ATG AAC GTG ATT GGT AA
  eff({ chrom: "chr1", pos: 61, ref: "TT", alt: "T" }, "frameshift_variant c.6delA p.Lys2fs");
  // CGT (59,58,57 read backwards) deleted: positions 57-59
  eff(del(56, 3), "conservative_inframe_deletion c.7_9delCGT p.Arg3del");
  // MNP over two codons: c.6-7 (AAA CGT -> AAC AGT), positions 59-60 "GT" -> "TG"
  eff(snp(59, "GT", "TG"), "missense_variant c.6_7delACinsCA p.LysArg2AsnSer");
  // insertion of CCC after position 59 = GGG between c.6 and c.7
  eff(ins(59, "CCC"), "conservative_inframe_insertion c.6_7insGGG p.Lys2_Arg3insGly");
});

test("RNA genes, codon_start, join, the origin, table 4", () => {
  const [t] = eff(snp(75, "A", "G"), "non_coding_transcript_variant n.5A>G");
  assert.deepEqual([t.ftype, t.ntPos, t.aaPos, t.product, t.impact], ["tRNA", "5/20", "", "tRNA-Ala", "MODIFIER"]);
  eff(del(75, 2), "non_coding_transcript_variant n.7_8delTT"); // deletes 76-77 (TT of ATTT): moved to the last TT
  // geneC: /codon_start=2, the first whole codon GCT is c.2-4 (97-99)
  const [c] = eff(snp(98, "C", "A"), "missense_variant c.3C>A p.Ala1Asp");
  assert.deepEqual([c.ntPos, c.aaPos], ["3/16", "1/4"]);
  eff(snp(96, "C", "T"), "coding_sequence_variant c.1C>T");
  eff(snp(109, "T", "C"), "stop_lost c.14T>C p.Ter5Glnext*?");
  // geneD: join(121..126,130..138); 131 is the second G of GGG, c.8
  eff(snp(131, "G", "C"), "missense_variant c.8G>C p.Gly3Ala");
  eff(snp(128, "T", "A"), "intron_variant");
  // geneO over the origin of circ: position 2 is c.8 (GGG)
  eff(snp(2, "G", "C", "circ"), "missense_variant c.8G>C p.Gly3Ala");
  eff(snp(29, "A", "T", "circ"), "missense_variant c.5A>T p.Lys2Ile"); // AAA -> ATA
  eff(snp(28, "A", "T", "circ"), "stop_gained c.4A>T p.Lys2*"); // AAA -> TAA
  // geneT, table 4: TGA is Trp
  eff(snp(6, "A", "G", "myco"), "synonymous_variant c.6A>G p.Trp2Trp");
  eff(snp(5, "G", "A", "myco"), "stop_gained c.5G>A p.Trp2*"); // TGA -> TAA
});

test("between genes and over their edges", () => {
  const [i] = eff(snp(42, "T", "C"), "intergenic_region n.42T>C");
  assert.deepEqual([i.ftype, i.gene, i.locusTag, i.nearby, i.impact],
    ["intergenic", "geneA-geneB", "T_0001-T_0002", "5 bp downstream of geneA (T_0001); 6 bp downstream of geneB (T_0002)", "MODIFIER"]);
  assert.equal(eff(snp(68, "G", "A"))[0].nearby, "3 bp upstream of geneB (T_0002); 3 bp upstream of T_0003");
  assert.equal(eff(snp(5, "C", "A"))[0].nearby, "6 bp upstream of geneA (T_0001)");
  assert.equal(eff(ins(42, "GG"))[0].effect, "intergenic_region n.42_43insGG");
  assert.equal(eff(del(41, 2))[0].effect, "intergenic_region n.42_43delTT");
  // on the circular sequence the nearest gene is found across the origin
  assert.equal(eff(snp(15, "C", "A", "circ"))[0].nearby, "9 bp downstream of geneO (T_0006); 10 bp upstream of geneO (T_0006)");
  // and across it: chr1 is linear (nothing before geneA), a circular one has a gene on both sides
  // deletion of 9-12 (TAAT, after the T at 8), which is also the deletion of 8-11 (TTAA): HGVS names the
  // last of the two, c.-2_2; two bases of the start codon go, which shifts the frame
  const [s] = eff(del(8, 4), "frameshift_variant&start_lost c.-2_2delTAAT p.Met1?");
  assert.deepEqual([s.gene, s.ntPos, s.cdsPos, s.aaPos], ["geneA", "", "1/27", "1/8"]);
  // deletion of 46-67: all of geneB (on the minus strand)
  eff(del(45, 22), "transcript_ablation c.-2_*2delCCATGAAACGTGATTGGTAAGG p.0?");
  // deletion of 30-67: the end of geneA and all of geneB: a row for each
  const two = eff(del(29, 38));
  // geneA keeps c.1-19, ATG GCT CTG AAA GAA CAG T, and reads on in GGCC...: Phe7 (TTT) becomes Trp (TGG);
  // 8 coding bases are gone, so the frame shifts
  assert.deepEqual(two.map((r) => `${r.gene}:${r.effects.join("&")}`), ["geneB:transcript_ablation", "geneA:frameshift_variant&stop_lost"]);
  assert.match(two[1].effect, /^frameshift_variant&stop_lost c\.20_\*30del\S+ p\.Phe7fs$/);
  // an insertion right after the last base of a gene is outside it; 38-39 are CC, so one more C is a dup of the last
  const [after] = eff(ins(37, "C"), "intergenic_region n.39dupC");
  assert.equal(after.nearby, "1 bp downstream of geneA (T_0001); 11 bp downstream of geneB (T_0002)");
  // one more A after TAA: the gene is as it was, the A comes after it
  const [dupA] = eff(ins(37, "A"), "intergenic_region n.37dupA");
  assert.deepEqual([dupA.gene, dupA.nearby], ["geneA-geneB", "1 bp downstream of geneA (T_0001); 11 bp downstream of geneB (T_0002)"]);
});

test("Snippy's table and the VCF", () => {
  const tab = "CHROM\tPOS\tTYPE\tREF\tALT\tEVIDENCE\tFTYPE\tSTRAND\tNT_POS\tAA_POS\tEFFECT\tLOCUS_TAG\tGENE\tPRODUCT\n" +
    "chr1\t15\tsnp\tC\tT\tT:30 C:0\t\t\t\t\t\t\t\t\n" +
    "chr1\t42\tsnp\tT\tC\tC:25 T:1\t\t\t\t\t\t\t\t\n" +
    `chr1\t29\tdel\t${CHR1.slice(28, 67)}\t${CHR1[28]}\tx:9 y:0\t\t\t\t\t\t\t\t\n`;
  const { text, rows } = annotateTab(tab, gb);
  const lines = text.trimEnd().split("\n");
  assert.equal(lines[0], "CHROM\tPOS\tTYPE\tREF\tALT\tEVIDENCE\tFTYPE\tSTRAND\tNT_POS\tAA_POS\tEFFECT\tLOCUS_TAG\tGENE\tPRODUCT\tNEARBY");
  assert.equal(lines[1], "chr1\t15\tsnp\tC\tT\tT:30 C:0\tCDS\t+\t5/27\t2/8\tmissense_variant c.5C>T p.Ala2Val\tT_0001\tgeneA\tprotein A\t");
  assert.equal(lines[2], "chr1\t42\tsnp\tT\tC\tC:25 T:1\tintergenic\t\t\t\tintergenic_region n.42T>C\tT_0001-T_0002\tgeneA-geneB\t\t" +
    "5 bp downstream of geneA (T_0001); 6 bp downstream of geneB (T_0002)");
  assert.equal(lines.length, 5); // the deletion has two rows
  assert.deepEqual(rows.map((r) => r.variant), [0, 1, 2, 2]);
  assert.deepEqual(effectCounts(rows), [["transcript_ablation", 1], ["missense_variant", 1], ["intergenic_region", 1]]);

  const vcf = "##fileformat=VCFv4.2\n#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\tFORMAT\ts\n" +
    "chr1\t15\t.\tC\tT\t99\t.\tDP=30\tGT\t1\nchr1\t42\t.\tT\tC\t99\t.\t.\tGT\t1\n";
  const out = annotateVcf(vcf, gb).split("\n");
  assert.match(out[1], /^##INFO=<ID=ANN,/);
  assert.equal(out[2], "#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\tFORMAT\ts");
  assert.equal(out[3].split("\t")[7], "DP=30;ANN=T|missense_variant|MODERATE|geneA|T_0001|transcript|T_0001|protein_coding|1/1|c.5C>T|p.Ala2Val|5/27|5/27|2/8||");
  assert.equal(out[4].split("\t")[7], "ANN=C|intergenic_region|MODIFIER|geneA-geneB|T_0001-T_0002|intergenic_region|T_0001-T_0002|||n.42T>C|||||5|");
});

// The cases below were first found as differences from snpEff 4.3t and 5.2 on E. coli MG1655
// (tools/snippy/long/snpeff/compare.mjs) and are worked out here by hand on the made-up genes.
//   geneA: c.N is position N + 10; codons 1 ATG, 2 GCT, 3 CTG, 4 AAA, 5 GAA, 6 CAG, 7 TTT, 8 GGC, 9 TAA; then CCGGTTAACC
//   geneB: c.N is position 66 - N; codons 1 ATG, 2 AAA, 3 CGT, 4 GAT, 5 TGG, 6 TAA
const pos3 = (r) => [r.ntPos, r.cdsPos, r.aaPos];
test("NT_POS and AA_POS as snpEff counts them", () => {
  // the stop codon is codon 9 of a protein of 8: not clamped to 8/8
  assert.deepEqual(pos3(eff(snp(35, "T", "C"))[0]), ["25/27", "25/27", "9/8"]);
  assert.deepEqual(pos3(eff(snp(48, "T", "C"))[0]), ["18/18", "18/18", "6/5"]);
  // an insertion on the plus strand: the base after it (c.12dupA is between c.12 and c.13)
  assert.deepEqual(pos3(eff(ins(19, "A"), "frameshift_variant c.12dupA p.Glu5fs")[0]), ["13/27", "13/27", "5/8"]);
  // minus strand. A deletion of 57-59 (c.9, c.8, c.7): NT_POS (snpEff's cDNA.pos) is that of the first
  // base on the forward strand, 57 = c.9; CDS.pos and the codon are those of the first base in the gene, c.7
  assert.deepEqual(pos3(eff(del(56, 3), "conservative_inframe_deletion c.7_9delCGT p.Arg3del")[0]), ["9/18", "7/18", "3/5"]);
  // an MNP at 59-60 (c.7, c.6)
  assert.deepEqual(pos3(eff(snp(59, "GT", "TG"))[0]), ["7/18", "6/18", "2/5"]);
  // an insertion between 59 and 60 (c.7 and c.6): the base before it in the gene
  assert.deepEqual(pos3(eff(ins(59, "CCC"), "conservative_inframe_insertion c.6_7insGGG p.Lys2_Arg3insGly")[0]), ["6/18", "6/18", "2/5"]);
  // a deletion over the 5' end: no NT_POS when its first base on the forward strand is outside the gene (geneA),
  // one when it is inside (geneB: 63-67 deleted, 63 = c.3; CC before the gene and ATG, three coding bases)
  assert.deepEqual(pos3(eff(del(62, 5), "start_lost&conservative_inframe_deletion c.-2_3delCCATG p.Met1?")[0]), ["3/18", "1/18", "1/5"]);
  // the ANN field has both: cDNA.pos and CDS.pos
  const vcf = "##fileformat=VCFv4.2\n#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\n" + `chr1\t56\t.\t${CHR1.slice(55, 59)}\t${CHR1[55]}\t99\t.\t.\n`;
  assert.equal(annotateVcf(vcf, gb).split("\n")[3].split("\t")[7].split("|").slice(9, 14).join("|"), "c.7_9delCGT|p.Arg3del|9/18|7/18|3/5");
});

test("conservative and disruptive by place, after moving to the 3' end", () => {
  // CTG removed, codon 3 exactly; and TGA of CTG AAA, inside two codons
  eff(del(16, 3), "conservative_inframe_deletion c.7_9delCTG p.Leu3del");
  eff(del(17, 3), "disruptive_inframe_deletion c.8_10delTGA p.Leu3_Lys4delinsGln");
  // AGA of AAA GAA removed (c.12-14) is the same as GAA removed (c.13-15): the last place is the one that counts
  eff(del(21, 3), "conservative_inframe_deletion c.13_15delGAA p.Glu5del");
  // geneB: GGG after c.7 (C|GT) is the same as after c.8 (CG|T): CGG GGT, Arg stays, Gly added, inside codon 3
  eff(ins(58, "CCC"), "disruptive_inframe_insertion c.8_9insGGG p.Arg3_Asp4insGly");
  // C|TAA|TG = CTA ATG: no stop; written as AAT after c.8, Leu stays (CTA), Met added
  eff(ins(17, "TAA"), "disruptive_inframe_insertion c.8_9insAAT p.Leu3_Lys4insMet");
});

test("stop codons: gained by an insertion, lost, kept", () => {
  // GCT|GGG TAA|CTG: Gly and a stop after Ala2; what follows the stop is not written
  eff(ins(16, "GGGTAA"), "stop_gained&conservative_inframe_insertion c.6_7insGGGTAA p.Ala2_Leu3insGlyTer");
  // GG|CTA|C TAA = GGC TAC TAA: Tyr before the stop, which stays; CTA is a copy of c.24-26
  const [y] = eff(ins(33, "CTA"), "disruptive_inframe_insertion c.24_26dupCTA p.Gly8_Ter9insTyr");
  assert.deepEqual(pos3(y), ["27/27", "27/27", "9/8"]);
  // GGC|GGG|TAA: one more Gly
  eff(ins(34, "GGG"), "conservative_inframe_insertion c.24_25insGGG p.Gly8dup");
  // TAA removed: the protein runs on into CCG GTT AAC ... (no stop before the end of chr1)
  eff(del(34, 3), "stop_lost&conservative_inframe_deletion c.25_27delTAA p.Ter9del");
  // the last A removed: TAC, Tyr; inserted C in TA|A: TAC as well
  eff(del(36, 1), "frameshift_variant&stop_lost c.27delA p.Ter9fs");
  eff(ins(36, "C"), "frameshift_variant&stop_lost c.26_27insC p.Ter9fs");
  // A and the CC after the gene removed (37-39): TA and the G that follows are TAG, the protein is as it was
  const [k] = eff(del(36, 3), "stop_retained_variant c.27_*2delACC");
  assert.deepEqual(pos3(k), ["27/27", "27/27", "9/8"]);
  // geneB, 47-49 removed (the C after the gene and c.18, c.17): T of TAA, then TT from the other strand of 45-46: Phe
  const [m] = eff(del(46, 3), "frameshift_variant&stop_lost c.17_*1delAAG p.Ter6fs");
  assert.deepEqual(pos3(m), ["", "17/18", "6/5"]);
});

test("changes that are the same as one after the gene", () => {
  // GGC|TAA|TAA: the gene and its stop are as they were, a TAA more follows: written after the gene (HGVS 3' rule)
  const [t] = eff(ins(34, "TAA"), "intergenic_region n.35_37dupTAA");
  assert.deepEqual([t.ftype, t.gene, t.nearby], ["intergenic", "geneA-geneB", "1 bp downstream of geneA (T_0001); 11 bp downstream of geneB (T_0002)"]);
  // geneB ends at 48 on the minus strand (TT at 48-49 are the AA of its TAA): a T more is an A more after the stop
  eff(ins(47, "T"), "intergenic_region n.49dupT");
  // between genes: one of the two T at 42-43 doubled, one of the two G at 40-41 removed or doubled
  eff(ins(42, "T"), "intergenic_region n.43dupT");
  eff(ins(40, "G"), "intergenic_region n.41dupG");
  eff(del(39, 1), "intergenic_region n.41delG");
});

test("the start codon and whole genes", () => {
  // ATG removed: the gene begins with GCT
  eff(del(10, 3), "start_lost&conservative_inframe_deletion c.1_3delATG p.Met1?");
  // A|TGT|TG = ATG TTG: the start codon stays, Leu is added after it
  eff(ins(11, "TGT"), "conservative_inframe_insertion c.3_4insTTG p.Met1_Ala2insLeu");
  // ATG G -> GTG A: another start codon of table 11, and GCT -> ACT; what comes of it is not known
  eff(snp(11, "ATGG", "GTGA"), "initiator_codon_variant c.1_4delATGGinsGTGA p.Met1?");
  eff(snp(11, "ATG", "TTA"), "start_lost c.1_3delATGinsTTA p.Met1?"); // TTA is not a start codon
  // GTG before ATG: the gene's own bases are as they were
  eff(ins(10, "GTG"), "intergenic_region n.10_11insGTG");
  // geneA deleted exactly, and with two bases on each side: no protein
  const [w] = eff(del(10, 27), "transcript_ablation c.1_27delATGGCTCTGAAAGAACAGTTTGGCTAA p.0?");
  assert.deepEqual(pos3(w), ["1/27", "", ""]);
  eff(del(8, 31), "transcript_ablation c.-2_*2delTAATGGCTCTGAAAGAACAGTTTGGCTAACC p.0?");
});

// --- real annotations (when they are in the build cache) -------------------------------------
const BUILD_ROOT = process.env.BUILD_ROOT || join(homedir(), ".cache/bioinfo-universal");
const NCBI = join(BUILD_ROOT, "data/NC_000913.3.gbk");
if (existsSync(NCBI)) {
  const text = readFileSync(NCBI, "utf8");
  let ann;
  test("NCBI RefSeq MG1655: every protein equals its /translation", () => {
    const t0 = performance.now();
    ann = annotationFromGenbank(text);
    const seq = ann.sequences.get("NC_000913");
    assert.equal(seq.length, 4641652);
    // the features again, with their /translation, in the same order as ann.features' CDSs by place
    // (by place: a gene can have several CDS features, e.g. dnaX's two products)
    const place = (parts) => parts.map((p) => `${p.start}-${p.end}`).join(",");
    const want = new Map();
    for (const f of parseGenbank(text)[0].features) {
      if (f.type !== "CDS" || !f.q.translation) continue;
      want.set(place(parseLocation(f.loc).parts.map((p) => ({ start: p.start - 1, end: p.end }))), f.q.translation.replace(/\s+/g, ""));
    }
    let checked = 0;
    const bad = [];
    for (const f of ann.features) {
      if (f.type !== "CDS" || f.pseudo || !want.has(place(f.parts))) continue;
      const p = proteinOf(f, seq);
      if (p !== want.get(place(f.parts)) + "*") bad.push(f.locusTag);
      checked++;
    }
    console.log(`  NC_000913.3: ${ann.features.length} genes, ${checked} proteins compared with /translation, ` +
      `${ann.features.filter((f) => f.parts.length > 1).length} with join(), ${ann.features.filter((f) => f.except).length} with /transl_except ` +
      `(${Math.round(performance.now() - t0)} ms)`);
    assert.deepEqual(bad, []);
    assert.ok(checked > 4200);
  });
  test("NCBI RefSeq MG1655: known genes", () => {
    const one = (pos, ref, alt) => annotate(ann, { chrom: "NC_000913", pos, ref, alt })[0];
    // thrL, 190..255: ATG AAA CGC ...; position 193 is c.4
    let r = one(193, "A", "G");
    assert.deepEqual([r.effect, r.gene, r.locusTag, r.ntPos, r.aaPos], ["missense_variant c.4A>G p.Lys2Glu", "thrL", "b0001", "4/66", "2/21"]);
    // rpoB (4181245..4185273, +): codon 526 CAC (His) starts at c.1576; H526Y is c.1576C>T, the classic rifampicin change
    r = one(4181245 + 1575, "C", "T");
    assert.deepEqual([r.effect, r.gene, r.aaPos], ["missense_variant c.1576C>T p.His526Tyr", "rpoB", "526/1342"]);
    // gyrA (complement 2336793..2339420): codon 83 TCG (Ser), c.248 is its C; S83L is c.248C>T, G>A on the plus strand
    r = one(2339420 - 247, "G", "A");
    assert.deepEqual([r.effect, r.gene, r.strand, r.aaPos], ["missense_variant c.248C>T p.Ser83Leu", "gyrA", "-", "83/875"]);
    // fdhF (complement 4297219..4299366): selenocysteine at codon 140 (TGA, /transl_except)
    const fdhF = ann.features.find((f) => f.gene === "fdhF");
    assert.equal(proteinOf(fdhF, ann.sequences.get("NC_000913"))[139], "U");
    r = one(4298947, "T", "C"); // c.420A>G: TGA -> TGG
    assert.equal(r.effect, "missense_variant c.420A>G p.Sec140Trp");
    // rrsH (16S rRNA, 223771..225312)
    r = one(223800, ann.sequences.get("NC_000913")[223799], "N");
    assert.deepEqual([r.ftype, r.effects[0], r.gene], ["rRNA", "non_coding_transcript_variant", "rrsH"]);
    // between thrL (ends 255) and thrA (starts 337)
    r = one(300, ann.sequences.get("NC_000913")[299], "N");
    assert.equal(r.nearby, "45 bp downstream of thrL (b0001); 37 bp upstream of thrA (b0002)");
    // prfB: join(complement), a programmed frameshift; its protein was compared above. A pseudogene:
    const pseudo = ann.features.find((f) => f.pseudo && f.type === "CDS");
    r = annotate(ann, { chrom: "NC_000913", pos: pseudo.start + 5, ref: ann.sequences.get("NC_000913")[pseudo.start + 4], alt: "N" })
      .find((x) => x.locusTag === pseudo.locusTag);
    assert.equal(r.effects[0], "non_coding_transcript_variant");
  });
  // snpEff's own answers, kept from a run of tools/snippy/long/snpeff/compare.mjs --fixture (snpEff 4.3t,
  // database and options as Snippy 4.6.0 has them): a few rows of every kind of variant. Rows without a
  // class must equal snpEff's in every field; the others must still differ in the way that was looked at
  // and written down (the classes are explained in compare.mjs), so a change here shows up either way.
  const FIXTURE = new URL("fixtures/snpeff-mg1655.tsv", import.meta.url);
  test("NCBI RefSeq MG1655: snpEff's rows (fixtures/snpeff-mg1655.tsv)", () => {
    const lines = readFileSync(FIXTURE, "utf8").split("\n").filter((l) => l && !l.startsWith("#"));
    assert.deepEqual(lines[0].split("\t"), FIXTURE_COLUMNS);
    let same = 0;
    let classed = 0;
    const bad = [];
    const cache = new Map();
    for (const line of lines.slice(1)) {
      const c = line.split("\t");
      const [pos, ref, alt, , gene, cls] = c;
      const theirs = c.slice(6, 6 + FIELDS.length);
      const stored = c.slice(6 + FIELDS.length).map((x, k) => (x === "=" ? theirs[k] : x));
      const id = `${pos} ${ref} ${alt}`;
      if (!cache.has(id)) cache.set(id, ourRows(ann, "NC_000913", Number(pos), ref, alt));
      const mine = cache.get(id).filter((r) => r.key === gene).map((r) => FIELDS.map((f) => r[f]).join("\t"));
      const absent = stored.every((x) => x === "-");
      if (!cls) { assert.equal(theirs.join("\t"), stored.join("\t"), id); same++; } else classed++;
      if (absent ? mine.length : !mine.includes(stored.join("\t"))) bad.push(`${id} ${gene}: ${mine.join(" ; ") || "(no row)"}, kept: ${stored.join("\t")}`);
    }
    console.log(`  snpEff 4.3t: ${same} kept rows the same in every field, ${classed} with a known difference`);
    assert.deepEqual(bad, []);
    assert.ok(same > 200 && classed > 400);
  });
  test("genbankToFastaGff is unchanged by parseGenbank", () => {
    const { fasta, gff } = genbankToFastaGff(text);
    assert.equal(fasta.length, 4641652 + Math.ceil(4641652 / 80) + ">NC_000913\n".length);
    assert.ok(gff.split("\n").length > 4600);
  });
}

const BAKTA = join(BUILD_ROOT, "bakta-native-mg1655");
if (existsSync(join(BAKTA, "mg1655.gbff")) && existsSync(join(BAKTA, "mg1655.gff3"))) {
  test("Bakta: .gbff and .gff3 (+ .fna) give the same genes, proteins and effects", () => {
    const a = annotationFromGenbank(readFileSync(join(BAKTA, "mg1655.gbff"), "utf8"));
    const gffText = readFileSync(join(BAKTA, "mg1655.gff3"), "utf8");
    const b = annotationFromGff(gffText, /^##FASTA/m.test(gffText) ? "" : readFileSync(join(BAKTA, "mg1655.fna"), "utf8"));
    const chr = [...a.sequences.keys()][0];
    assert.equal(b.sequences.get(chr), a.sequences.get(chr));
    const sig = (x) => x.features.map((f) => `${f.type} ${f.start} ${f.end} ${f.strand} ${f.locusTag} ${f.pseudo}`);
    const sa = new Set(sig(a));
    const sb = sig(b);
    const common = sb.filter((s) => sa.has(s)).length;
    console.log(`  Bakta MG1655: ${a.features.length} genes from .gbff, ${b.features.length} from .gff3, ${common} the same`);
    assert.ok(common >= 0.99 * Math.max(a.features.length, b.features.length));
    // proteins against Bakta's own .faa
    const faa = new Map(readFileSync(join(BAKTA, "mg1655.faa"), "utf8").split(">").slice(1).map((r) => {
      const [head, ...rest] = r.split("\n");
      return [head.split(" ")[0], rest.join("")];
    }));
    for (const x of [a, b]) {
      let n = 0;
      for (const f of x.features) {
        if (f.type !== "CDS" || f.pseudo || !faa.has(f.locusTag)) continue;
        assert.equal(proteinOf(f, x.sequences.get(f.chr)).replace(/\*$/, ""), faa.get(f.locusTag), f.locusTag);
        n++;
      }
      assert.ok(n > 4000);
    }
    // the same effects from both, for a substitution every 997 bases and a deletion every 4999
    const seq = a.sequences.get(chr);
    let n = 0;
    const flat = (rows) => rows.map((r) => [r.ftype, r.strand, r.ntPos, r.aaPos, r.effect, r.locusTag].join("|")).join("\n");
    for (let pos = 500; pos < seq.length - 10; pos += 997) {
      const ref = seq[pos - 1];
      const v = { chrom: chr, pos, ref, alt: ref === "A" ? "C" : "A" };
      assert.equal(flat(annotate(b, v)), flat(annotate(a, v)), `${chr}:${pos}`);
      n++;
    }
    for (let pos = 700; pos < seq.length - 10; pos += 4999) {
      const v = { chrom: chr, pos, ref: seq.slice(pos - 1, pos + 1), alt: seq[pos - 1] };
      assert.equal(flat(annotate(b, v)), flat(annotate(a, v)), `${chr}:${pos} del`);
      n++;
    }
    console.log(`  ${n} variants: the same rows from .gbff and .gff3`);
  });
}

if (!process.exitCode) console.log(`ok: ${passed} test groups passed`);
