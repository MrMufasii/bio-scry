#!/usr/bin/env node
// Compares the variant effects of web/js/lib/variant-effects.js with snpEff's, variant by
// variant and gene by gene, on a few thousand made-up variants against NCBI's E. coli
// K-12 MG1655 (make-variants.mjs), with snpEff run the way Snippy 4.6.0 runs it:
//
//   GenBank -> ref.fa + ref.gff (gbk2gff.pl, as Snippy writes them with BioPerl)
//   snpEff build -c snpeff.config -dataDir . -gff3 ref     (codon table Bacterial_and_Plant_Plastid)
//   snpEff ann -noLog -noStats -no-downstream -no-upstream -no-utr -c snpeff.config -dataDir . ref in.vcf
//
// Compared per row: effect terms, HGVS.c, HGVS.p, cDNA.pos (Snippy's NT_POS), CDS.pos and
// AA.pos (Snippy's AA_POS). Every difference is put in a class (CLASSES below, with the
// verdict on each); a difference no class explains is listed as "unexplained" and makes
// the run fail.
//
//   compare.mjs [--fixture] [--examples N] [--list CLASS]
//     --fixture    writes web/js/lib/test/fixtures/snpeff-mg1655.tsv, the sample of rows
//                  the regular test (variant-effects.test.mjs) checks without Java
//     --examples   examples printed per class (default 1)
//     --list       prints every row of one class
//
// Needs (all looked for under $BUILD_ROOT, default ~/.cache/bioinfo-universal; nothing is
// installed): java on the PATH or in $JAVA_HOME, snpEff 4.3t ($SNPEFF_JAR, default the one
// in Snippy's source tree, src/snippy/binaries/noarch/snpEff.jar), perl with BioPerl
// ($BIOPERL_LIB, default src/bioperl/lib), data/NC_000913.3.gbk, and optionally a second
// snpEff ($SNPEFF5_JAR, default the first snpEff.jar under snpeff-compare/snpeff5).
// Without them it says what is missing and exits 0.
import { readFileSync, writeFileSync, existsSync, mkdirSync, copyFileSync, readdirSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { gzipSync } from "node:zlib";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "../../../..");
const { annotationFromGenbank, trimVariant, transcript } = await import(join(repo, "web/js/lib/variant-effects.js"));
const { revcomp, codonToAa } = await import(join(repo, "web/js/browser/seqtools.js"));
const { snpeffRows, ourRows, FIELDS, FIXTURE_COLUMNS } = await import(join(repo, "web/js/lib/test/snpeff-rows.mjs"));

const args = process.argv.slice(2);
const flag = (n) => args.includes(n);
const opt = (n, d) => (args.includes(n) ? args[args.indexOf(n) + 1] : d);
const ROOT = process.env.BUILD_ROOT || join(homedir(), ".cache/bioinfo-universal");
const WORK = join(ROOT, "snpeff-compare");
const GBK = join(ROOT, "data/NC_000913.3.gbk");
const skip = (why) => { console.log(`skipped: ${why}`); process.exit(0); };

// --- what is needed ---------------------------------------------------------------------------
const JAVA = process.env.JAVA_HOME && existsSync(join(process.env.JAVA_HOME, "bin/java")) ? join(process.env.JAVA_HOME, "bin/java") : "java";
{
  const r = spawnSync(JAVA, ["-version"], { encoding: "utf8" });
  if (r.error || r.status !== 0) skip("no Java runtime (java -version failed)");
}
const findJar = (dir) => {
  if (!existsSync(dir)) return "";
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) { const j = findJar(p); if (j) return j; } else if (name === "snpEff.jar") return p;
  }
  return "";
};
const JAR = process.env.SNPEFF_JAR || join(ROOT, "src/snippy/binaries/noarch/snpEff.jar");
if (!existsSync(JAR)) skip(`no snpEff.jar at ${JAR} (set SNPEFF_JAR)`);
const JAR5 = process.env.SNPEFF5_JAR || findJar(join(WORK, "snpeff5"));
const CONFIG = process.env.SNPEFF_CONFIG || join(ROOT, "src/snippy/etc/snpeff.config");
if (!existsSync(CONFIG)) skip(`no snpeff.config at ${CONFIG} (Snippy's etc/snpeff.config; set SNPEFF_CONFIG)`);
if (!existsSync(GBK)) skip(`no reference at ${GBK}`);
const BIOPERL = process.env.BIOPERL_LIB || join(ROOT, "src/bioperl/lib");
if (spawnSync("perl", [`-I${BIOPERL}`, "-MBio::SeqIO", "-MBio::Tools::GFF", "-e", "1"]).status !== 0) skip("no perl with BioPerl (set BIOPERL_LIB)");

const run = (cmd, argv, o = {}) => {
  const r = spawnSync(cmd, argv, { encoding: "utf8", maxBuffer: 1 << 30, ...o });
  if (r.status !== 0) { console.error(`${cmd} ${argv.join(" ")}\n${r.stderr}`); process.exit(1); }
  return r.stdout;
};
const snpeffVersion = (jar) => run(JAVA, ["-jar", jar, "-version"]).trim().split(/\s+/)[1] || "?";

// --- the reference, the variants, snpEff --------------------------------------------------------
mkdirSync(WORK, { recursive: true });
const annotation = annotationFromGenbank(readFileSync(GBK, "utf8"));
const chrom = [...annotation.sequences.keys()][0];
const genome = annotation.sequences.get(chrom);
const VCF = join(WORK, "variants.vcf");
writeFileSync(VCF, run("node", [join(here, "make-variants.mjs"), GBK]));

function annotateWith(jar) {
  const version = snpeffVersion(jar);
  const db = join(WORK, `db-${version}`);
  if (!existsSync(join(db, "ref/snpEffectPredictor.bin"))) {
    mkdirSync(join(db, "ref"), { recursive: true });
    mkdirSync(join(db, "genomes"), { recursive: true });
    run("perl", [`-I${BIOPERL}`, join(here, "gbk2gff.pl"), GBK, join(db, "ref.fa"), join(db, "ref.gff")]);
    const ids = [...readFileSync(join(db, "ref.fa"), "utf8").matchAll(/^>(\S+)/gm)].map((m) => m[1]);
    writeFileSync(join(db, "snpeff.config"), readFileSync(CONFIG, "utf8") + "ref.genome : Snippy Reference\n" +
      `\tref.chromosome : ${ids.join(", ")}\n` + ids.map((id) => `\tref.${id}.codonTable : Bacterial_and_Plant_Plastid\n`).join(""));
    copyFileSync(join(db, "ref.fa"), join(db, "genomes/ref.fa"));
    writeFileSync(join(db, "ref/genes.gff.gz"), gzipSync(readFileSync(join(db, "ref.gff"))));
    // snpEff 5 refuses to build without cds.fa and protein.fa to check against, unless told not to
    const noCheck = /^5/.test(version) ? ["-noCheckCds", "-noCheckProtein"] : [];
    run(JAVA, ["-Xmx4g", "-jar", jar, "build", ...noCheck, "-c", "snpeff.config", "-dataDir", ".", "-gff3", "ref"], { cwd: db });
  }
  const out = run(JAVA, ["-Xmx4g", "-jar", jar, "ann", "-noLog", "-noStats", "-no-downstream", "-no-upstream", "-no-utr",
    "-c", "snpeff.config", "-dataDir", ".", "ref", VCF], { cwd: db });
  writeFileSync(join(WORK, `snpeff-${version}.vcf`), out);
  return { version, lines: out.split("\n").filter((l) => l && l[0] !== "#").map((l) => l.split("\t")) };
}

// --- classes of difference ----------------------------------------------------------------------
// verdict: "snpEff" (its quirk or bug: ours is kept), "ours" (a deliberate difference),
// "hgvs" (ours follows the HGVS recommendations or the Sequence Ontology where snpEff does not).
export const CLASSES = {
  splice_region: ["snpEff", "snpEff adds splice_region_variant to anything in the last three bases of a gene (the stop codon) and beside the parts of a join(); a bacterial CDS has no splice site"],
  start_codon_p: ["hgvs", "a change to the start codon: p.Met1? here (HGVS: the consequence is not known, and the first amino acid is Met whatever the codon); snpEff writes the codon's table amino acid (p.Val1?, p.Leu1?) and p.Met1fs, p.Met1del, p.Met1delins..."],
  start_retained: ["snpEff", "TTG to CTG at the start: initiator_codon_variant here as for any other change from one start codon to another; snpEff 4.3t adds non_canonical_start_codon, snpEff 5.2 calls only this case start_retained_variant"],
  start_lost_by_position: ["snpEff", "snpEff writes start_lost for every insertion or deletion that touches the start codon, also when the first codon is still a start codon afterwards; here the new first codon is read"],
  minus_insertion_codon_position: ["snpEff", "conservative or disruptive in-frame insertion on the minus strand: snpEff takes the codon position one base off (of the base before the insertion), so an insertion between two codons is called disruptive and one after a codon's first base conservative; here the Sequence Ontology's definition on both strands"],
  complex_extra: ["snpEff", "a replacement of unequal length: snpEff adds missense_variant or synonymous_variant (once stop_gained, with no stop in its own p.) to frameshift_variant or to the in-frame term, and calls it conservative or disruptive by its position; here it is conservative when amino acids are only removed or only added and disruptive when one changes as well"],
  start_codon_indel: ["ours", "an in-frame insertion or deletion that turns the start codon into another start codon (ATG to ATA, ATC, ...): initiator_codon_variant with p.Met1? here, as for a substitution; snpEff gives only the in-frame term and p.Met1delinsIle..."],
  stop_lost_by_position: ["snpEff", "stop_lost for an insertion or deletion: snpEff writes it when the variant touches the stop codon, whatever comes of it; here when the stop codon is changed or is the first thing that changes (p.Ter406fs, also from the codon before it) and the protein goes on past its old end"],
  frameshift_stop_gained: ["ours", "frameshift_variant&stop_gained: here when the first changed amino acid is a stop; snpEff when the codons the variant touches contain a stop after the change (it misses a stop formed with the following bases, and reports one that comes after other new amino acids)"],
  protein_unchanged: ["snpEff", "an insertion or deletion at the stop codon that leaves a stop codon in the same place and the protein as it was: stop_retained_variant here; snpEff calls it a frameshift, an in-frame change or stop_gained"],
  stop_gained_p: ["hgvs", "a stop brought by an in-frame insertion: p.Lys75* when the stop comes first (HGVS: a nonsense variant), otherwise ins...Ter or delins...Ter ending at the stop; snpEff writes insTer and lists amino acids after the stop (insTerGly). A stop inserted right before the old stop only adds amino acids at the end: no stop_gained here"],
  mnp_stop_p: ["snpEff", "a replacement of several bases that brings a stop after other changed amino acids: snpEff leaves those out (p.GluLysGlu506* for Asp-Glu-stop)"],
  mnp_synonymous_p: ["snpEff", "a synonymous replacement of several bases: snpEff writes p.<number> without amino acids"],
  protein_dup: ["hgvs", "an insertion that repeats the amino acids before it: dup here (HGVS), ins in snpEff"],
  protein_3prime: ["hgvs", "amino acids in a repeat: the last possible position here (HGVS 3' rule for proteins); snpEff numbers the codons the DNA change touches"],
  frameshift_first_changed: ["hgvs", "frameshift in the last codons of a gene or over its 3' end: p. names the first amino acid that changes (HGVS), read on past the old stop; snpEff names an earlier codon whose amino acid stays the same"],
  snpeff_p_wrong: ["snpEff", "snpEff's HGVS.p does not give the protein of the changed sequence (p.Ile58dup for an inserted Leu after Ile58)"],
  p_missing_in_43: ["hgvs", "snpEff 4.3t leaves HGVS.p empty for a frameshift in the stop codon (5.2 writes p.Ter289fs, as here)"],
  snpeff_wrong_position: ["snpEff", "snpEff's HGVS.c does not describe the variant: applied to the reference it gives another sequence. Seen for variants in the last bases of a plus-strand gene, after snpEff's own 3' realignment (INFO_REALIGN_3_PRIME); effect, p. and positions are then those of the wrong place"],
  placement_minus_unaligned: ["hgvs", "input not left-aligned, minus-strand gene: snpEff realigns towards 3' on the plus strand only; here on both (does not occur with Snippy, which runs vt normalize)"],
  placement_over_end: ["hgvs", "a deletion over the 3' end of a gene, written at its last possible position here (HGVS 3' rule); snpEff does not move a variant that runs over the gene's edge. Effect and p. follow the position"],
  placement_into_start: ["hgvs", "a deletion over the 5' end that is the same change as one inside the gene: written inside the gene here (HGVS 3' rule)"],
  placement_intergenic: ["hgvs", "between genes: insertions and deletions at their last possible position and tandem copies as dup (HGVS); snpEff writes them where the VCF has them, always as ins"],
  edge_positions: ["ours", "a variant over a gene's edge: cDNA.pos, CDS.pos or AA.pos empty in snpEff where a position is given here, or the reverse"],
  over_start_inframe: ["snpEff", "a deletion over the start codon: snpEff counts only the coding bases removed (start_lost&conservative_inframe_deletion when that is a multiple of three); here the same rule, but after moving the deletion into the gene where it can be"],
  rna_gene: ["ours", "RNA genes (tRNA, rRNA, ncRNA): snpEff gives non_coding_transcript_variant without HGVS or position (and biotype protein_coding with Snippy's GFF); here n. notation and the position in the gene"],
  pseudo_cds: ["ours", "CDS marked /pseudo: snpEff reads it as a protein (with WARNING_TRANSCRIPT_MULTIPLE_STOP_CODONS or _INCOMPLETE); here a pseudogene is not translated: non_coding_transcript_variant with n. notation"],
  pseudo_gene_row: ["ours", "a pseudogene the GenBank file gives only as a gene feature: Snippy leaves gene features out of the GFF, so snpEff sees no gene (intergenic_region); here non_coding_transcript_variant for it"],
  shared_locus_tag: ["snpEff", "two features with one locus tag (dnaX and copA with their programmed-frameshift products, istR-1/istR-2): Snippy's GFF gives both the same ID and snpEff builds one transcript from them; here each is read on its own, as the GenBank file translates them"],
  join: ["snpEff", "prfB, join() with one base skipped: snpEff sees an intron (intron_variant, splice_region_variant) and loses the frame; here the parts are read as the GenBank file translates them"],
  transl_except: ["snpEff", "genes with /transl_except (selenocysteine in fdhF, fdnG, fdoG): snpEff reads the TGA as a stop (stop_lost, p.Ter196...); here it is Sec"],
  intergenic_row_extra: ["ours", "a variant that touches a gene and the space next to it: snpEff adds an intergenic_region row; here only the gene rows"],
  boundary_insertion: ["snpEff", "an insertion right before a gene's first base or right after its last: snpEff puts it in the gene (frameshift_variant&start_lost, c.-1_1ins...; frameshift at c.N_*1ins...); here it is between genes, the gene's sequence being unchanged"],
  moved_past_end: ["hgvs", "an insertion or deletion in the last bases of a gene that is the same change as one after the gene: no row for the gene here (HGVS 3' rule: it is written after the gene); snpEff, which does not move it on the minus strand or past the end, reports the gene"],
  structural_rows: ["snpEff", "large deletions: snpEff 4.3t writes gene_fusion, bidirectional_gene_fusion, feature_ablation or intragenic_variant rows in place of or next to the rows per gene (5.2 writes both)"],
  whole_gene: ["ours", "a gene deleted whole: transcript_ablation with p.0? on its row here"],
};

const RNA = new Set(["tRNA", "rRNA", "ncRNA", "tmRNA", "misc_RNA"]);
const byTag = new Map();
for (const f of annotation.features) { if (!byTag.has(f.locusTag)) byTag.set(f.locusTag, []); byTag.get(f.locusTag).push(f); }

/** Whether an HGVS c./n. description of a one-piece feature gives the variant's sequence. null: cannot tell. */
function describes(f, hgvs, v) {
  if (!f || f.parts.length !== 1) return null;
  const m = /^[cn]\.([-*]?\d+)(?:_([-*]?\d+))?(?:(del)([ACGT]*)(?:ins([ACGT]+))?|(dup)([ACGT]*)|ins([ACGT]+)|([ACGT])>([ACGT]))$/.exec(hgvs);
  if (!m) return null;
  const FL = 4000;
  const lo = Math.max(0, f.start - FL);
  const hi = Math.min(genome.length, f.end + FL);
  if (v.start < lo + 10 || v.start + v.ref.length > hi - 10) return null;
  const minus = f.strand === "-";
  const orient = (s) => (minus ? revcomp(s) : s);
  const truth = orient(genome.slice(lo, v.start) + v.alt + genome.slice(v.start + v.ref.length, hi));
  const w = orient(genome.slice(lo, hi));
  const U = minus ? hi - f.end : f.start - lo; // bases before the gene in w
  const at = (p) => (p[0] === "-" ? U - Number(p.slice(1)) : p[0] === "*" ? U + f.length + Number(p.slice(1)) - 1 : U + Number(p) - 1);
  const a = at(m[1]);
  const b = m[2] ? at(m[2]) : a;
  let got;
  if (m[3]) { if (m[4] && w.slice(a, b + 1) !== m[4]) return false; got = w.slice(0, a) + (m[5] || "") + w.slice(b + 1); }
  else if (m[6]) { if (m[7] && w.slice(a, b + 1) !== m[7]) return false; got = w.slice(0, b + 1) + w.slice(a, b + 1) + w.slice(b + 1); }
  else if (m[8]) { if (b !== a + 1) return false; got = w.slice(0, b) + m[8] + w.slice(b); }
  else { if (w[a] !== m[9]) return false; got = w.slice(0, a) + m[10] + w.slice(a + 1); }
  return got === truth;
}

const AA = { Ala: "A", Arg: "R", Asn: "N", Asp: "D", Cys: "C", Gln: "Q", Glu: "E", Gly: "G", His: "H", Ile: "I", Leu: "L", Lys: "K", Met: "M",
  Phe: "F", Pro: "P", Ser: "S", Thr: "T", Trp: "W", Tyr: "Y", Val: "V", Ter: "*" };
const one = (s) => (s.match(/[A-Z][a-z][a-z]|\*/g) || []).map((x) => AA[x] || x).join("");
const START = new Set(["ATG", "GTG", "TTG", "CTG", "ATT", "ATC", "ATA"]);
/**
 * Whether an HGVS p. description gives the protein of the changed sequence, read here from
 * the changed genome (one-piece CDS without /transl_except, variant after the start codon).
 * null: cannot tell (p.Met1?, p.0?, nothing written).
 */
function describesProtein(f, hgvs, v) {
  if (!f || f.type !== "CDS" || f.pseudo || f.parts.length !== 1 || f.except || f.codonStart !== 1 || !hgvs || (/\?$/.test(hgvs) && !/ext\*\?$/.test(hgvs))) return null;
  const minus = f.strand === "-";
  // the variant must lie after the start codon, so that the gene's first base stays where it is
  if (minus ? v.start + v.ref.length > f.end - 3 : v.start < f.start + 3) return null;
  const FL = 4000;
  const read = (dna) => {
    let out = "";
    for (let i = 0; i + 3 <= dna.length; i += 3) {
      const aa = i === 0 && START.has(dna.slice(0, 3)) ? "M" : codonToAa(dna.slice(i, i + 3), f.table);
      out += aa;
      if (aa === "*") break;
    }
    return out;
  };
  const lo = minus ? Math.max(0, f.start - FL) : f.start;
  const hi = minus ? f.end : Math.min(genome.length, f.end + FL);
  if (v.start < lo || v.start + v.ref.length > hi) return null;
  const changed = genome.slice(lo, v.start) + v.alt + genome.slice(v.start + v.ref.length, hi);
  const ref = read(transcript(f, genome));
  const mut = read(minus ? revcomp(changed) : changed);
  if (!ref.endsWith("*")) return null;
  let m;
  const h = hgvs.replace(/^p\./, "");
  const firstDiff = () => { let k = 0; while (k < ref.length && k < mut.length && ref[k] === mut[k]) k++; return k; };
  if ((m = /^([A-Z][a-z][a-z])(\d+)fs$/.exec(h))) return firstDiff() === Number(m[2]) - 1 && ref[m[2] - 1] === AA[m[1]];
  if ((m = /^((?:[A-Z][a-z][a-z])+)(\d+)((?:[A-Z][a-z][a-z])*)ext\*\?$/.exec(h))) {
    const a = one(m[1]); const n = Number(m[2]) - 1; const b = one(m[3]);
    return ref.slice(n, n + a.length) === a && ref.slice(0, n) === mut.slice(0, n) && mut.slice(n, n + b.length) === b && mut.length > ref.length;
  }
  if ((m = /^((?:[A-Z][a-z][a-z])+)(\d+)((?:[A-Z][a-z][a-z])*)(\*?)$/.exec(h))) { // substitution, one or several amino acids
    const a = one(m[1]); const n = Number(m[2]) - 1; const b = one(m[3]) + m[4];
    if (ref.slice(n, n + a.length) !== a) return false;
    return b.endsWith("*") ? mut === ref.slice(0, n) + b : mut === ref.slice(0, n) + b + ref.slice(n + a.length);
  }
  if ((m = /^([A-Z][a-z][a-z])(\d+)(?:_([A-Z][a-z][a-z])(\d+))?(del|dup|ins|delins)((?:[A-Z][a-z][a-z])*)$/.exec(h))) {
    const a = Number(m[2]) - 1; const b = m[4] ? Number(m[4]) - 1 : a;
    if (ref[a] !== AA[m[1]] || (m[3] && ref[b] !== AA[m[3]])) return false;
    const seq = one(m[6]);
    let want;
    if (m[5] === "del") want = ref.slice(0, a) + ref.slice(b + 1);
    else if (m[5] === "dup") want = ref.slice(0, b + 1) + ref.slice(a, b + 1) + ref.slice(b + 1);
    else if (m[5] === "ins") { if (b !== a + 1) return false; want = ref.slice(0, b) + seq + ref.slice(b); }
    else want = ref.slice(0, a) + seq + ref.slice(b + 1);
    if (want.includes("*")) want = want.slice(0, want.indexOf("*") + 1);
    // the old stop removed: what follows is not written, so only the start is compared
    return ref[b] === "*" && m[5] !== "ins" && m[5] !== "dup" && !seq.endsWith("*") ? mut.startsWith(want) && mut.length > want.length : mut === want;
  }
  return null;
}

const swapInframe = (e) => e.replace(/(conservative|disruptive)_inframe/g, "X_inframe");
const without = (list, ...names) => list.filter((e) => !names.includes(e));

/** The classes that explain how our row o differs from snpEff's row t; "unexplained ..." when none does. */
function explain(o, t, v, version) {
  const diffs = FIELDS.filter((k) => o[k] !== t[k]);
  if (!diffs.length) return [];
  const f = o.feature;
  if (o.key === "intergenic") {
    // n. numbers are positions in the sequence
    const whole = { parts: [0], start: 0, end: v.start + v.ref.length + 200, length: 0, strand: "+" };
    return o.effects === t.effects && diffs.join() === "c" && describes(whole, o.c, v) !== false && describes(whole, t.c, v) !== false
      ? ["placement_intergenic"] : [`unexplained intergenic (${o.c} / ${t.c})`];
  }
  if (RNA.has(f.type)) return ["rna_gene"];
  if (f.type === "CDS" && f.pseudo) return ["pseudo_cds"];
  if (f.type !== "CDS") return [`unexplained ${f.type}`];
  if (byTag.get(f.locusTag).length > 1) return ["shared_locus_tag"];
  if (f.parts.length > 1) return ["join"];
  if (f.except) return ["transl_except"];
  const cls = new Set();
  let te = t.effects.split("&");
  let oe = o.effects.split("&");
  if (te.includes("splice_region_variant")) { te = without(te, "splice_region_variant"); cls.add("splice_region"); }
  if (te.includes("non_canonical_start_codon")) { te = without(te, "non_canonical_start_codon"); cls.add("start_retained"); }
  if (te.join() === "start_retained_variant" && oe.join() === "initiator_codon_variant") { te = oe; cls.add("start_retained"); }
  if (o.effects === "transcript_ablation" || t.effects === "transcript_ablation") return ["whole_gene"];

  // the position
  if (o.c !== t.c) {
    const ours = describes(f, o.c, v);
    const theirs = describes(f, t.c, v);
    if (ours === false) return [`unexplained: our c. does not give the variant (${o.c})`];
    if (theirs === false) return [...cls, "snpeff_wrong_position"];
    if (ours && theirs) {
      const where = /\*/.test(o.c + t.c) ? "placement_over_end" : /-/.test(t.c) ? "placement_into_start" : f.strand === "-" ? "placement_minus_unaligned" : "";
      if (where) return [...cls, where];
    }
    return [`unexplained c (${o.c} / ${t.c})`];
  }
  const over = /[-*]/.test(o.c);

  // the effect terms
  if (oe.join("&") !== te.join("&")) {
    if (v.kind !== "snp" && te.includes("start_lost") && !oe.includes("start_lost")) {
      te = without(te, "start_lost"); cls.add("start_lost_by_position");
      if (oe.includes("initiator_codon_variant")) oe = without(oe, "initiator_codon_variant");
    }
    if (oe.join() === "stop_retained_variant" && v.kind !== "snp" && v.kind !== "mnp") { te = oe; cls.add("protein_unchanged"); }
    if (v.kind === "complex" && !oe.includes("frameshift_variant") && swapInframe(without(te, "missense_variant", "synonymous_variant", "stop_gained").join("&")) === swapInframe(without(oe, "stop_gained").join("&")) && (!oe.includes("stop_gained") || te.includes("stop_gained"))) { te = oe; cls.add("complex_extra"); }
    if (v.kind === "complex" && (te.includes("missense_variant") || te.includes("synonymous_variant"))) { te = without(te, "missense_variant", "synonymous_variant"); cls.add("complex_extra"); }
    if (v.kind !== "snp" && oe.includes("initiator_codon_variant") && !te.includes("initiator_codon_variant")) { oe = without(oe, "initiator_codon_variant"); cls.add("start_codon_indel"); }
    if (v.kind !== "snp" && v.kind !== "mnp" && te.includes("stop_lost") !== oe.includes("stop_lost")) { te = without(te, "stop_lost"); oe = without(oe, "stop_lost"); cls.add("stop_lost_by_position"); }
    if (v.kind === "ins" && te.includes("stop_gained") && !oe.includes("stop_gained") && /_Ter\d+ins/.test(o.p)) { te = without(te, "stop_gained"); cls.add("stop_gained_p"); }
    if (oe.includes("frameshift_variant") && te.includes("frameshift_variant")) {
      if (te.includes("stop_gained") !== oe.includes("stop_gained")) { te = without(te, "stop_gained"); oe = without(oe, "stop_gained"); cls.add("frameshift_stop_gained"); }
    }
    if (oe.join("&") !== te.join("&") && swapInframe(oe.join("&")) === swapInframe(te.join("&")) && f.strand === "-" && v.kind === "ins") { te = oe; cls.add("minus_insertion_codon_position"); }
    if (oe.join("&") !== te.join("&") && over && /^-/.test(o.c.slice(2))) { te = oe; cls.add("over_start_inframe"); }
    if (oe.join("&") !== te.join("&")) return [`unexplained effects (${o.effects} / ${t.effects})`];
  }

  // HGVS.p: ours gives the changed protein (checked for every row, below); does snpEff's?
  if (o.p !== t.p) {
    const stop = oe.includes("stop_gained");
    const theirs = describesProtein(f, t.p, v);
    if (o.p === "p.Met1?") cls.add("start_codon_p");
    else if (cls.has("start_lost_by_position") || cls.has("protein_unchanged") || cls.has("stop_lost_by_position") || cls.has("stop_gained_p")) { /* follows from the effect */ }
    else if (t.p === "" && version.startsWith("4") && /^p\.Ter\d+fs$/.test(o.p)) cls.add("p_missing_in_43");
    else if (stop && (v.kind === "mnp" || v.kind === "complex") && /\*$/.test(t.p) && theirs === false) cls.add("mnp_stop_p");
    else if (stop && /ins.*Ter/.test(t.p)) cls.add("stop_gained_p");
    else if (/^p\.\d+$/.test(t.p)) cls.add("mnp_synonymous_p");
    else if (/fs$/.test(o.p) && /fs$/.test(t.p) && theirs === false) cls.add("frameshift_first_changed");
    else if (/dup$/.test(o.p) && /ins/.test(t.p) && theirs === true) cls.add("protein_dup");
    else if (theirs === true) cls.add("protein_3prime");
    else if (theirs === false) cls.add("snpeff_p_wrong");
    else return [`unexplained p (${o.p} / ${t.p})`];
  }
  // positions
  for (const k of ["nt", "cds", "aa"]) {
    if (o[k] === t[k]) continue;
    if (over && (o[k] === "" || t[k] === "")) cls.add("edge_positions");
    else return [`unexplained ${k} (${o[k]} / ${t[k]})`];
  }
  return [...cls];
}

let checks;
/** Whether an insertion or deletion in a feature is the same change as one after the feature's 3' end. */
function canLeave(f, v) {
  let g = v.start;
  const n = v.ref.length;
  if (v.kind === "del") {
    if (f.strand === "-") { while (g > 0 && genome[g - 1] === genome[g + n - 1]) g--; return g + n <= f.start; }
    while (g + n < genome.length && genome[g] === genome[g + n]) g++;
    return g >= f.end;
  }
  if (v.kind !== "ins") return false;
  let a = v.alt;
  if (f.strand === "-") { while (g > 0 && genome[g - 1] === a[a.length - 1]) { a = a[a.length - 1] + a.slice(0, -1); g--; } return g <= f.start; }
  while (g < genome.length && genome[g] === a[0]) { a = a.slice(1) + a[0]; g++; }
  return g >= f.end;
}

/** Rows of one variant, both sides, with the classes of each. */
function compareVariant(c, version) {
  const [, pos, id, ref, alt, , , info] = c;
  const v = trimVariant(Number(pos), ref, alt);
  const theirs = snpeffRows(info);
  const ours = ourRows(annotation, chrom, Number(pos), ref, alt);
  const tk = new Map();
  for (const r of theirs) if (!tk.has(r.key)) tk.set(r.key, r);
  const ok = new Map();
  for (const r of ours) if (!ok.has(r.key)) ok.set(r.key, r);
  const structural = theirs.some((r) => /gene_fusion|feature_ablation|intragenic_variant/.test(r.effects));
  const rows = [];
  for (const o of ours) {
    // our own notation must give the variant's sequence and protein, whatever snpEff says
    const f = o.feature;
    if (!f || f.type === "gene") continue;
    const dna = describes(f, o.c, v);
    const prot = describesProtein(f, o.p, v);
    if (dna !== null) checks.c++;
    if (prot !== null) checks.p++;
    if (dna === false) checks.badC.push(`${pos} ${ref}>${alt} ${o.key} ${o.c}`);
    if (prot === false) checks.badP.push(`${pos} ${ref}>${alt} ${o.key} ${o.c} ${o.p}`);
  }
  for (const r of theirs) {
    const fs = byTag.get(r.key) || [];
    if (fs.length !== 1) continue;
    const prot = describesProtein(fs[0], r.p, v);
    if (prot !== null) checks.theirP++;
    if (prot === false) checks.theirBadP++;
    const dna = /^c\./.test(r.c) && fs[0].type === "CDS" && !fs[0].pseudo ? describes(fs[0], r.c, v) : null;
    if (dna !== null) checks.theirC++;
    if (dna === false) checks.theirBadC++;
  }
  for (const [key, t] of tk) {
    const o = ok.get(key);
    if (o) { rows.push({ key, o, t, classes: explain(o, t, v, version) }); continue; }
    let cls;
    const fs = byTag.get(key) || [];
    if (/gene_fusion|feature_ablation|intragenic_variant/.test(t.effects)) cls = "structural_rows";
    else if (key === "intergenic") cls = ours.some((r) => r.feature?.type === "gene") ? "pseudo_gene_row" : "intergenic_row_extra";
    else if (fs.some((f) => RNA.has(f.type))) cls = "rna_gene";
    else if (fs.some((f) => f.pseudo)) cls = "pseudo_cds";
    else if (fs.length > 1) cls = "shared_locus_tag";
    else if (fs.length === 1 && fs[0].parts.length > 1) cls = "join";
    else if (v.kind === "ins" && fs.length === 1 && (v.start === fs[0].start || v.start === fs[0].end)) cls = "boundary_insertion";
    else if (fs.length === 1 && canLeave(fs[0], v)) cls = "moved_past_end";
    else cls = `unexplained row only in snpEff (${t.effects} ${t.c})`;
    rows.push({ key, o: null, t, classes: [cls] });
  }
  for (const [key, o] of ok) {
    if (tk.has(key)) continue;
    let cls;
    if (o.feature?.type === "gene") cls = "pseudo_gene_row";
    else if (structural) cls = "structural_rows";
    else if (key === "intergenic" && v.kind === "ins" && annotation.features.some((f) => v.start === f.start || v.start === f.end)) cls = "boundary_insertion";
    else if (key === "intergenic" && theirs.some((r) => (byTag.get(r.key) || []).some((f) => canLeave(f, v)))) cls = "moved_past_end";
    else if (key === "intergenic" && theirs.some((r) => (byTag.get(r.key) || []).some((f) => f.parts.length > 1 && !f.pseudo))) cls = "join";
    else if (o.feature && RNA.has(o.feature.type)) cls = "rna_gene";
    else if (o.feature?.pseudo) cls = "pseudo_cds";
    else if ((byTag.get(key) || []).length > 1) cls = "shared_locus_tag";
    else cls = `unexplained row only here (${o.effects} ${o.c})`;
    rows.push({ key, o, t: null, classes: [cls] });
  }
  return { pos: Number(pos), id, ref, alt, rows };
}

const group = (id) => id.replace(/_(plus|minus)(?=_|$)/g, "").replace(/_codon[123]$/, "").replace(/_\d+(?=_|$)/g, "").replace(/_(inframe|frameshift)$/, "");

// --- the comparison ------------------------------------------------------------------------------
const main = annotateWith(JAR);
const newChecks = () => ({ c: 0, p: 0, badC: [], badP: [], theirC: 0, theirBadC: 0, theirP: 0, theirBadP: 0 });
checks = newChecks();
const compared = main.lines.map((c) => compareVariant(c, main.version));
const mainChecks = checks;
const stats = new Map(); // group -> { variants, rows, same, classes: Map }
const classRows = new Map();
let unexplained = 0;
for (const cv of compared) {
  const g = group(cv.id);
  if (!stats.has(g)) stats.set(g, { variants: 0, rows: 0, same: 0, differ: 0, unexplained: 0 });
  const s = stats.get(g);
  s.variants++;
  for (const r of cv.rows) {
    s.rows++;
    if (!r.classes.length) s.same++;
    else if (r.classes.some((c) => c.startsWith("unexplained"))) { s.unexplained++; unexplained++; } else s.differ++;
    for (const c of r.classes) {
      const k = c.startsWith("unexplained") ? "unexplained" : c;
      if (!classRows.has(k)) classRows.set(k, []);
      classRows.get(k).push({ cv, r, c });
    }
  }
}
const show = ({ cv, r, c }) => `${cv.pos} ${cv.ref.length > 24 ? cv.ref.slice(0, 24) + "..(" + cv.ref.length + ")" : cv.ref}>${cv.alt} [${cv.id}] ${r.key}\n` +
  `        here:   ${r.o ? [r.o.effects, r.o.c, r.o.p, `nt ${r.o.nt}`, `aa ${r.o.aa}`].join(" | ") : "(no row)"}\n` +
  `        snpEff: ${r.t ? [r.t.effects, r.t.c, r.t.p, `nt ${r.t.nt}`, `aa ${r.t.aa}`, r.t.warning].join(" | ") : "(no row)"}` + (c.startsWith("unexplained") ? `\n        ${c}` : "");

console.log(`snpEff ${main.version}, run as Snippy 4.6.0 runs it; ${compared.length} variants, ${compared.reduce((n, cv) => n + cv.rows.length, 0)} rows (variant x gene)\n`);
console.log(["category", "variants", "rows", "same", "differ (classed)", "unexplained"].join("\t"));
const total = { variants: 0, rows: 0, same: 0, differ: 0, unexplained: 0 };
for (const [g, s] of [...stats].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
  console.log([g, s.variants, s.rows, s.same, s.differ, s.unexplained].join("\t"));
  for (const k of Object.keys(total)) total[k] += s[k];
}
console.log(["TOTAL", total.variants, total.rows, total.same, total.differ, total.unexplained].join("\t"));

// what Snippy's snps.tab would show: NT_POS, AA_POS and EFFECT of the first row
{
  let same = 0;
  let sameButSplice = 0;
  compared.forEach((cv, n) => {
    const first = snpeffRows(main.lines[n][7])[0];
    const o = ourRows(annotation, chrom, cv.pos, cv.ref, cv.alt)[0];
    if (!first || !o || o.nt !== first.nt || o.aa !== first.aa || o.c !== first.c || o.p !== first.p) return;
    if (o.effects === first.effects) same++;
    else if (o.effects === without(first.effects.split("&"), "splice_region_variant").join("&")) sameButSplice++;
  });
  console.log(`\nSnippy's table (NT_POS, AA_POS, EFFECT of the first ANN entry): the same for ${same} of ${compared.length} variants, ` +
    `and for ${sameButSplice} more but for snpEff's splice_region_variant`);
}

console.log("\nNotation applied to the reference and compared with the changed sequence and its translation (genes in one piece):");
console.log(`  here:   HGVS.c/n. gives the changed sequence in ${mainChecks.c - mainChecks.badC.length} of ${mainChecks.c} rows, HGVS.p the changed protein in ${mainChecks.p - mainChecks.badP.length} of ${mainChecks.p}`);
console.log(`  snpEff: HGVS.c in ${mainChecks.theirC - mainChecks.theirBadC} of ${mainChecks.theirC}, HGVS.p in ${mainChecks.theirP - mainChecks.theirBadP} of ${mainChecks.theirP}`);
for (const b of [...mainChecks.badC, ...mainChecks.badP].slice(0, 40)) console.log("  WRONG here: " + b);
console.log("\nclasses of difference (rows; a row can be in several)");
const nEx = Number(opt("--examples", 1));
for (const [k, list] of [...classRows].sort((a, b) => b[1].length - a[1].length)) {
  const [verdict, text] = CLASSES[k] || ["?", ""];
  console.log(`\n${String(list.length).padStart(6)}  ${k}  [${verdict}]\n        ${text}`);
  for (const e of list.slice(0, k === "unexplained" ? 40 : nEx)) console.log("   e.g. " + show(e));
}
if (opt("--list", "")) for (const e of classRows.get(opt("--list")) || []) console.log(show(e));

// --- a second snpEff -----------------------------------------------------------------------------
if (JAR5 && existsSync(JAR5)) {
  const other = annotateWith(JAR5);
  let differ = 0;
  const agree = { [main.version]: 0, [other.version]: 0, neither: 0 };
  const kinds = new Map();
  other.lines.forEach((c, n) => {
    const a = new Map(snpeffRows(main.lines[n][7]).map((r) => [r.key, r]));
    const b = new Map(snpeffRows(c[7]).map((r) => [r.key, r]));
    const ours = new Map(ourRows(annotation, chrom, Number(c[1]), c[3], c[4]).map((r) => [r.key, r]));
    for (const key of new Set([...a.keys(), ...b.keys()])) {
      const ra = a.get(key);
      const rb = b.get(key);
      const eq = (x, y) => !!x && !!y && FIELDS.every((k) => x[k] === y[k]);
      if (eq(ra, rb)) continue;
      differ++;
      const o = ours.get(key);
      const which = eq(o, ra) || (!o && !ra) ? main.version : eq(o, rb) || (!o && !rb) ? other.version : "neither";
      agree[which]++;
      const kind = !ra ? `row only in ${other.version}: ${rb.effects.replace(/&.*/, "")}` : !rb ? `row only in ${main.version}: ${ra.effects}` :
        FIELDS.filter((k) => ra[k] !== rb[k]).map((k) => (k === "effects" ? `effects ${ra.effects} -> ${rb.effects}` : k === "p" && !ra.p ? "p empty -> filled" : k)).join(", ");
      kinds.set(kind, (kinds.get(kind) || 0) + 1);
    }
  });
  console.log(`\nsnpEff ${other.version} against ${main.version}: ${differ} rows differ; this code agrees with ${main.version} in ${agree[main.version]}, with ${other.version} in ${agree[other.version]}, with neither in ${agree.neither}`);
  for (const [k, n] of [...kinds].sort((x, y) => y[1] - x[1]).slice(0, 25)) console.log(`${String(n).padStart(6)}  ${k}`);
  checks = newChecks();
  const second = other.lines.map((c) => compareVariant(c, other.version));
  const rows2 = second.reduce((n, cv) => n + cv.rows.length, 0);
  const same2 = second.reduce((n, cv) => n + cv.rows.filter((r) => !r.classes.length).length, 0);
  const un2 = second.reduce((n, cv) => n + cv.rows.filter((r) => r.classes.some((x) => x.startsWith("unexplained"))).length, 0);
  console.log(`snpEff ${other.version}: ${rows2} rows, ${same2} the same in every field, ${un2} unexplained`);
}

// --- the fixture -----------------------------------------------------------------------------------
if (flag("--fixture")) {
  const PER = 4;
  const seen = new Map();
  const out = [`# snpEff ${main.version} (run as Snippy 4.6.0 runs it) against web/js/lib/variant-effects.js on NC_000913.3:`,
    "# a sample of tools/snippy/long/snpeff/compare.mjs --fixture, a few rows per category and class of difference.",
    "# class: empty when every field is the same; otherwise the classes of difference (compare.mjs: CLASSES).",
    "# The our_ columns are '=' where equal to snpEff's; a row that one side does not have is '-' in its columns.",
    FIXTURE_COLUMNS.join("\t")];
  let n = 0;
  for (const cv of compared) {
    if (cv.ref.length > 60) continue;
    for (const r of cv.rows) {
      if (r.classes.some((c) => c.startsWith("unexplained"))) continue;
      const k = group(cv.id) + "\t" + r.classes.join("+");
      seen.set(k, (seen.get(k) || 0) + 1);
      if (seen.get(k) > (r.classes.length ? 2 : PER)) continue;
      const t = r.t ? FIELDS.map((f) => r.t[f]) : FIELDS.map(() => "-");
      const o = r.o ? FIELDS.map((f, j) => (r.t && r.o[f] === t[j] ? "=" : r.o[f])) : FIELDS.map(() => "-");
      out.push([cv.pos, cv.ref, cv.alt, cv.id, r.key, r.classes.join("+"), ...t, ...o].join("\t"));
      n++;
    }
  }
  const path = join(repo, "web/js/lib/test/fixtures/snpeff-mg1655.tsv");
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, out.join("\n") + "\n");
  console.log(`\nwrote ${n} rows to ${path}`);
}
if (mainChecks.badC.length + mainChecks.badP.length) { console.error(`\n${mainChecks.badC.length + mainChecks.badP.length} of our own descriptions do not give the variant`); process.exitCode = 1; }
if (unexplained) { console.error(`\n${unexplained} rows differ in a way no class explains`); process.exit(1); }
