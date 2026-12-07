// Variant calling against a reference.
//
//   Illumina reads   Snippy 4.6.0 (bwa mem + freebayes). Snippy (Perl) runs on the page
//                    in the WebAssembly Perl; the programs it starts (bwa, samtools,
//                    freebayes, bcftools, vt, ... and its Perl helpers) run through the
//                    page's shell (engine/shell.js) as further WebAssembly instances.
//   long reads       tools/snippy/bin/snippy-long (ours, Perl, run the same way):
//                    minimap2, samtools sort, bcftools mpileup + call (haploid),
//                    filters, bcftools consensus. It writes Snippy's file names and
//                    Snippy's snps.tab columns, so everything after the run is shared.
//
// The reference is a FASTA file, a FASTA file with a GFF3 file of its genes, a GFF3
// file that carries the sequence (Bakta's), or a GenBank file. Snippy itself takes
// GenBank only together with snpEff (Java), which does not run here: a GenBank
// reference is converted to FASTA on the page (same sequence names), the run is the
// plain FASTA run, and the effect of each variant on the genes is worked out
// afterwards in JavaScript (lib/variant-effects.js). Snippy's own files are left as
// they are; the annotated ones are written next to them:
//   snps.annotated.tab   snps.tab with FTYPE ... PRODUCT filled, and a column NEARBY
//   snps.annotated.vcf   snps.vcf with snpEff's ANN field in INFO
//   reference.fa, reference.gff3   the reference as used (from a GenBank file)
import { chartsHost, figure, split, alongGenome } from "../ui/charts.js";
import { blobOf } from "../lib/bytes.js";
import { run as runTool } from "../engine/tools.js";
import { pairReads } from "./spades.js";
import { guessPlatform } from "./refasm.js";
import { isGzip, gunzip } from "../browser/formats.js";
import { formatFasta } from "../browser/seqtools.js";
import { annotationFromGenbank, annotationFromGff, annotateTab, annotateVcf, effectCounts, EFFECT_ORDER } from "../lib/variant-effects.js";

const $ = (sel, root) => root.querySelector(sel);
const FASTA_RE = /\.(fasta|fna|fa|fas|fsa|ffn)(\.gz)?$/i;
const FASTQ_RE = /\.(fastq|fq)(\.gz)?$/i;
const GENBANK_RE = /\.(gbk|gbff|gb|genbank)(\.gz)?$/i;
const GFF_RE = /\.gff3?(\.gz)?$/i;
const PERL_LIB = { url: "vendor/perl/perl-lib.zip", mount: "/opt/perl/lib/5.40.2" };
const OUT = "/work/out";

/**
 * Read types: the caller and its default filters. Long-read values are the ones
 * tools/snippy/test-long-node.sh was run with (snippy-long's own defaults).
 */
export const READ_TYPES = {
  illumina: { label: "Illumina", long: false, mincov: 10, minfrac: 0, minqual: 100, homopolymer: 0 },
  ont: { label: "Nanopore", long: true, mincov: 5, minfrac: 0.6, minqual: 30, homopolymer: 4 },
  hifi: { label: "PacBio HiFi", long: true, mincov: 5, minfrac: 0.7, minqual: 30, homopolymer: 0 },
  clr: { label: "PacBio CLR", long: true, mincov: 5, minfrac: 0.6, minqual: 15, homopolymer: 0 },
};
const FILTER_FIELDS = ["mincov", "minfrac", "minqual", "homopolymer"];

/** Reference (FASTA, GenBank, GFF3) and reads (FASTQ) among the given paths or names. */
export function classifyInputs(paths) {
  const refs = paths.filter((p) => FASTA_RE.test(p));
  const reads = paths.filter((p) => FASTQ_RE.test(p)).sort();
  return {
    ref: refs[0] || null, extraRefs: refs.slice(1), reads,
    genbank: paths.find((p) => GENBANK_RE.test(p)) || null,
    gff: paths.find((p) => GFF_RE.test(p)) || null,
  };
}

const SCRIPTS = {
  snippy: "/opt/snippy/bin/snippy",
  "snippy-vcf_to_tab": "/opt/snippy/bin/snippy-vcf_to_tab",
  "snippy-vcf_report": "/opt/snippy/bin/snippy-vcf_report",
  "snippy-vcf_extract_subs": "/opt/snippy/bin/snippy-vcf_extract_subs",
  samclip: "/opt/snippy/binaries/noarch/samclip",
  any2fasta: "/opt/snippy/binaries/noarch/any2fasta",
  "freebayes-parallel": "/opt/snippy/helpers/freebayes-parallel",
  vcfstreamsort: "/opt/snippy/helpers/vcfstreamsort",
  vcfuniq: "/opt/snippy/helpers/vcfuniq",
  vcffirstheader: "/opt/snippy/helpers/vcffirstheader",
  "fasta_generate_regions.py": "/opt/snippy/helpers/fasta_generate_regions.py",
  // long reads: our driver (tools/snippy/bin/snippy-long), packed with the helpers
  "snippy-long": "/opt/snippy/helpers/snippy-long",
  // Snippy checks these exist; snpEff (Java) is not run: gene effects are worked
  // out on the page instead (lib/variant-effects.js).
  snpEff: "/opt/snippy/helpers/unavailable",
  java: "/opt/snippy/helpers/unavailable",
  parallel: "/opt/snippy/helpers/unavailable",
};

export const tools = {
  perl: {
    base: "vendor/perl/perl", spawn: true,
    preload: [PERL_LIB, { url: "vendor/snippy/snippy.zip", mount: "/opt/snippy" },
      { url: "vendor/snippy/bioperl.zip", mount: "/opt/bioperl" }],
  },
  minimap2: "vendor/refasm/minimap2",
};
for (const t of ["samtools", "bcftools", "bwa", "seqtk", "freebayes", "vt", "bgzip", "tabix"]) {
  tools[t] = "vendor/snippy/" + t;
}
for (const [name, path] of Object.entries(SCRIPTS)) tools[name] = { runner: "perl", path };

// Log lines to progress lanes: Snippy's ("Running: bwa mem ..."), snippy-long's
// ("=== step: map") and this file's ("[effects] ...").
const STAGES = [
  [/Running: (samtools faidx|bwa index|mkdir -p reference)/, "prepare"],
  [/Running: bwa mem/, "map"],
  [/Running: (samtools index|fasta_generate_regions)/, "map"],
  [/Running: freebayes-parallel/, "call"],
  [/Running: bcftools view/, "filter"],
  [/Running: (snippy-vcf_to_tab|snippy-vcf_extract_subs)/, "annotate"],
  [/Running: bcftools (convert|consensus)/, "consensus"],
  [/^\[\S+\] Done\./, "consensus"],
  [/=== step: reference/, "prepare"],
  [/=== step: map/, "map"],
  [/=== step: call/, "call"],
  [/=== step: filter/, "filter"],
  [/=== step: consensus/, "consensus"],
  [/^\[effects\]/, "effects"],
];

// --- the form ---------------------------------------------------------------------------
/** The filters of the chosen read type, in the fields the user has not changed. */
function applyReadType(root) {
  const type = READ_TYPES[$("#readtype", root).value] || READ_TYPES.illumina;
  for (const id of FILTER_FIELDS) {
    const el = $("#" + id, root);
    if (el && !el.dataset.user) el.value = type[id];
  }
  for (const el of root.querySelectorAll("[data-long-only]")) el.hidden = !type.long;
  const note = $("#readtype-note", root);
  if (note) {
    note.textContent = type.long
      ? "Long reads: minimap2, then bcftools (haploid calls). " + ({
        ont: "Nanopore reads often show a run of one base (4 or more) shorter than it is. In such runs insertions are kept, " +
          "and a deletion only when nearly all reads show it (quality 60, 90 % of the reads); the others are left out, " +
          "counted with the result and written to snps.homopolymer.vcf. Advanced has the options to leave out or keep them all.",
        hifi: "",
        clr: "Substitutions only: insertions and deletions are not called from CLR reads. Checked on one read set (RS II, P5-C3, 26x): " +
          "9 of 10 planted substitutions found; more depth finds more.",
      })[$("#readtype", root).value]
      : "Short reads: Snippy (bwa mem, freebayes).";
  }
}

function describeReference(root, names) {
  const note = $("#ref-note", root);
  if (!note) return;
  const { ref, genbank, gff } = classifyInputs(names);
  if (genbank) note.textContent = `Reference: ${genbank} (GenBank). The effect of each variant on its genes will be reported.`;
  else if (ref && gff) note.textContent = `Reference: ${ref} with the genes of ${gff}. The effect of each variant on its genes will be reported.`;
  else if (gff) note.textContent = `Reference: ${gff}, if it carries the sequence (##FASTA, as Bakta's does); otherwise add the FASTA file too.`;
  else if (ref) note.textContent = `Reference: ${ref}. Add its GFF3 file, or use a GenBank file instead, to see which genes the variants change.`;
  else note.textContent = names.length ? "Add the reference genome: GenBank (.gbk, .gbff), or FASTA with or without a GFF3 file." : "";
}

// --- the reference ----------------------------------------------------------------------
const stemOf = (name) => name.replace(/\.gz$/i, "").replace(/\.[^.]+$/, "").replace(/[^A-Za-z0-9._-]+/g, "_") || "reference";
async function textOf(file) {
  return (await isGzip(file) ? await gunzip(file) : file).text();
}

/**
 * The reference to run with, from the files given.
 * @returns {{ refFile: File, given: boolean, annotation: object|null, gffText: string|null, warning: string }}
 *   refFile: the FASTA to map to (the user's own file when given is true); annotation:
 *   the genes (lib/variant-effects.js) or null; gffText: the genes as GFF3 when they
 *   came from a GenBank file
 */
export async function prepareReference(files) {
  const byName = (n) => files.find((f) => f.name === n);
  const { ref, genbank, gff } = classifyInputs(files.map((f) => f.name));
  if (genbank) {
    const annotation = annotationFromGenbank(await textOf(byName(genbank)));
    const empty = [...annotation.sequences.values()].every((s) => !s.length);
    if (!annotation.sequences.size || empty) {
      throw new Error(`${genbank} has no sequence in it. Download the GenBank file with its sequence ("GenBank (full)" at NCBI), or use FASTA.`);
    }
    return { refFile: new File([annotation.fasta], stemOf(genbank) + ".ref.fa"), given: false, annotation, gffText: annotation.gff, warning: "" };
  }
  if (gff) {
    const fastaText = ref ? await textOf(byName(ref)) : "";
    const annotation = annotationFromGff(await textOf(byName(gff)), fastaText);
    if (!annotation.sequences.size) {
      throw new Error(`${gff} has no sequence in it (no ##FASTA part): add the reference genome as a FASTA file as well.`);
    }
    const known = annotation.features.filter((f) => annotation.sequences.has(f.chr)).length;
    const warning = !annotation.features.length ? `${gff} has no genes that could be read.`
      : !known ? `The sequence names in ${gff} do not match those of ${ref}: gene effects are not reported.` : "";
    if (ref) return { refFile: byName(ref), given: true, annotation: known ? annotation : null, gffText: null, warning };
    const fasta = [...annotation.sequences].map(([name, seq]) => formatFasta(name, seq, 80)).join("");
    return { refFile: new File([fasta], stemOf(gff) + ".ref.fa"), given: false, annotation: known ? annotation : null, gffText: null, warning };
  }
  if (!ref) throw new Error("Add the reference genome: a GenBank file (.gbk, .gbff), or FASTA (.fasta, .fna, .fa) with or without a GFF3 file.");
  return { refFile: byName(ref), given: true, annotation: null, gffText: null, warning: "" };
}

// --- results ----------------------------------------------------------------------------
const pretty = (term) => term.replace(/_variant$/, "").replace(/_region$/, "").replace(/_/g, " ");
const SHOWN = 1000;

/** Rows of snps.annotated.tab (or snps.tab): one object per row. */
function parseTab(text) {
  const lines = text.split("\n").filter(Boolean);
  const head = (lines.shift() || "").split("\t");
  const col = (n) => head.indexOf(n);
  const get = (c, n) => (col(n) >= 0 ? c[col(n)] || "" : "");
  const ids = new Map();
  return lines.map((line, order) => {
    const c = line.split("\t");
    const key = [get(c, "CHROM"), get(c, "POS"), get(c, "REF"), get(c, "ALT")].join("\t");
    if (!ids.has(key)) ids.set(key, ids.size);
    const [terms = "", ...change] = get(c, "EFFECT").split(" ");
    return {
      order, variant: ids.get(key), chrom: get(c, "CHROM"), pos: Number(get(c, "POS")), type: get(c, "TYPE"),
      ref: get(c, "REF"), alt: get(c, "ALT"), evidence: get(c, "EVIDENCE"), ftype: get(c, "FTYPE"), strand: get(c, "STRAND"),
      ntPos: get(c, "NT_POS"), aaPos: get(c, "AA_POS"), effects: terms ? terms.split("&") : [],
      hgvsP: change.find((x) => x.startsWith("p.")) || "", hgvsC: change.find((x) => /^[cn]\./.test(x)) || "",
      locusTag: get(c, "LOCUS_TAG"), gene: get(c, "GENE"), product: get(c, "PRODUCT"), nearby: get(c, "NEARBY"),
    };
  });
}

const COLUMNS = [
  { id: "chrom", label: "Sequence", value: (r) => r.chrom },
  { id: "pos", label: "Position", num: true, value: (r) => r.pos, text: (r) => r.pos.toLocaleString() },
  { id: "type", label: "Type", value: (r) => r.type },
  { id: "ref", label: "Ref", cls: "seq", value: (r) => r.ref, text: (r) => (r.ref.length > 30 ? r.ref.length + " bp" : r.ref), title: (r) => (r.ref.length > 30 ? r.ref : "") },
  { id: "alt", label: "Alt", cls: "seq", value: (r) => r.alt, text: (r) => (r.alt.length > 30 ? r.alt.length + " bp" : r.alt), title: (r) => (r.alt.length > 30 ? r.alt : "") },
  { id: "evidence", label: "Evidence", value: (r) => r.evidence, title: () => "Reads with the variant and with the reference" },
  { id: "gene", label: "Gene", cls: "gene", annotated: true, value: (r) => r.gene || r.locusTag, title: (r) => r.locusTag },
  { id: "effect", label: "Effect", annotated: true, cls: "effect",
    value: (r) => (r.effects.length ? Math.min(...r.effects.map((e) => (EFFECT_ORDER.indexOf(e) + 1 || 99))) : 99),
    text: (r) => r.effects.map(pretty).join(", "), title: (r) => r.effects.join("&") },
  { id: "change", label: "Change", annotated: true, cls: "change", value: (r) => r.hgvsP || r.hgvsC,
    title: (r) => [r.hgvsC, r.hgvsP, r.ntPos && `base ${r.ntPos}`, r.aaPos && `amino acid ${r.aaPos}`].filter(Boolean).join("  ") },
  { id: "product", label: "Product", annotated: true, cls: "product", value: (r) => r.product || r.nearby,
    title: (r) => (r.ftype && r.ftype !== "intergenic" ? `${r.ftype}, ${r.strand === "-" ? "minus" : "plus"} strand` : "") },
];

function drawTable(root) {
  const st = root.varState;
  const table = $("#variant-table", root);
  const cols = COLUMNS.filter((c) => !c.annotated || st.annotated);
  const q = st.query.toLowerCase();
  let rows = st.rows.filter((r) => (!st.effect || r.effects.includes(st.effect)) &&
    (!q || [r.chrom, r.gene, r.locusTag, r.product, r.nearby, r.effects.join(" "), r.hgvsP, r.hgvsC, r.type].some((x) => x.toLowerCase().includes(q))));
  if (st.sort.by) {
    const c = COLUMNS.find((x) => x.id === st.sort.by);
    rows = [...rows].sort((a, b) => {
      const x = c.value(a), y = c.value(b);
      const d = typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y), undefined, { numeric: true });
      return (d || a.order - b.order) * st.sort.dir;
    });
  }
  table.replaceChildren();
  const hr = table.createTHead().insertRow();
  for (const c of cols) {
    const th = document.createElement("th");
    th.textContent = c.label;
    if (c.num) th.className = "num";
    th.tabIndex = 0;
    th.title = "Sort by " + c.label.toLowerCase();
    if (st.sort.by === c.id) th.setAttribute("aria-sort", st.sort.dir > 0 ? "ascending" : "descending");
    const sort = () => {
      st.sort = st.sort.by !== c.id ? { by: c.id, dir: 1 } : st.sort.dir > 0 ? { by: c.id, dir: -1 } : { by: null, dir: 1 };
      drawTable(root);
    };
    th.addEventListener("click", sort);
    th.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); sort(); } });
    hr.append(th);
  }
  const tb = table.createTBody();
  for (const r of rows.slice(0, SHOWN)) {
    const tr = tb.insertRow();
    if (root.showInBrowser) {
      // the variant in the genome browser, with the reads that support it
      const show = () => {
        if (String(getSelection()) !== "") return; // selecting text in the row
        const len = Math.max(r.ref.length, 1);
        root.showInBrowser({ chr: r.chrom, start: r.pos - 1 - 60, end: r.pos - 1 + len + 60 });
      };
      tr.tabIndex = 0;
      tr.classList.add("go");
      tr.title = "Show in the genome browser";
      tr.addEventListener("click", show);
      tr.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); show(); } });
    }
    for (const c of cols) {
      const td = tr.insertCell();
      td.textContent = c.text ? c.text(r) : String(c.value(r) ?? "");
      td.className = [c.num ? "num" : "", c.cls || ""].filter(Boolean).join(" ");
      const title = c.title?.(r);
      if (title) td.title = title;
      if (c.id === "product" && !r.product && r.nearby) td.classList.add("hypo");
      if (c.id === "effect" && r.effects.length) td.dataset.impact = st.impact(r);
    }
  }
  if (!rows.length) {
    const td = tb.insertRow().insertCell();
    td.colSpan = cols.length;
    td.className = "more";
    td.textContent = st.rows.length ? "No variant matches the filter." : "No variants.";
  } else if (rows.length > SHOWN) {
    const td = tb.insertRow().insertCell();
    td.colSpan = cols.length;
    td.className = "more";
    td.textContent = `…and ${(rows.length - SHOWN).toLocaleString()} more (all are in the downloads)`;
  }
  const count = $("#var-count", root);
  if (count) count.textContent = rows.length === st.rows.length ? "" : `${rows.length.toLocaleString()} of ${st.rows.length.toLocaleString()} rows`;
}

const HIGH = new Set(["transcript_ablation", "frameshift_variant", "stop_gained", "stop_lost", "start_lost"]);
const MODERATE = new Set(["missense_variant", "conservative_inframe_insertion", "conservative_inframe_deletion",
  "disruptive_inframe_insertion", "disruptive_inframe_deletion"]);

export const snippy = {
  id: "variants",
  name: "Variants vs reference",
  sub: "Snippy · minimap2 + bcftools",
  template: "tpl-snippy",
  busyLabel: "Calling variants…",
  againLabel: "Call variants again",
  addHint: "Add reads and a reference to start",
  tools,
  example: null,
  stages: [
    { id: "prepare", label: "index reference" },
    { id: "map", label: "map reads" },
    { id: "call", label: "call variants" },
    { id: "filter", label: "filter + normalise" },
    { id: "annotate", label: "variant table" },
    { id: "consensus", label: "consensus" },
    { id: "effects", label: "gene effects" },
  ],
  stageFromLine(line) {
    for (const [re, id] of STAGES) if (re.test(line)) return id;
    return null;
  },
  outputs: [
    { name: "snps.tab", label: "Variant table (TSV)", primary: true },
    { name: "snps.annotated.tab", label: "Variant table with gene effects (TSV)" },
    { name: "snps.vcf", label: "Variants (VCF)" },
    { name: "snps.annotated.vcf", label: "Variants with gene effects (VCF, ANN field)" },
    { name: "snps.consensus.fa", label: "Consensus genome (FASTA)" },
    { name: "snps.bam", label: "Alignments (BAM)" },
    { name: "snps.bam.bai", label: "BAM index" },
    { name: "snps.html", label: "Report (HTML)" },
    { name: "snps.aligned.fa", label: "Core alignment input (FASTA)" },
    { name: "snps.raw.vcf", label: "Calls before the filters (VCF)" },
    { name: "snps.homopolymer.vcf", label: "Insertions and deletions in runs of one base that were left out (VCF)" },
    { name: "snps.txt", label: "Summary" },
    { name: "reference.fa", label: "Reference as used (FASTA)" },
    { name: "reference.gff3", label: "Genes of the reference (GFF3)" },
    { name: "snps.log", label: "Full log" },
  ],
  // the reference (the user's FASTA, or the one made from GenBank), its genes, then
  // the reads against it and the calls
  browse: [{ name: "reference.fa" }, { input: FASTA_RE }, { name: "reference.gff3" }, { input: GFF_RE },
    { name: "snps.bam" }, { name: "snps.bam.bai" }, { name: "snps.vcf" }],

  setup(root) {
    const type = $("#readtype", root);
    type.addEventListener("change", () => { type.dataset.user = "1"; applyReadType(root); });
    for (const id of FILTER_FIELDS) $("#" + id, root)?.addEventListener("input", (e) => { e.currentTarget.dataset.user = "1"; });
    applyReadType(root);
  },

  /** The read type from the reads (what the user chose stays), and what the reference is. */
  async onFiles(files, root) {
    root.varFiles = files;
    const names = files.map((f) => f.name);
    describeReference(root, names);
    const { reads } = classifyInputs(names);
    const type = $("#readtype", root);
    if (reads.length && !type.dataset.user) {
      let guess = "illumina";
      if (!pairReads(reads).pairs.length) {
        const g = await guessPlatform(files.find((f) => f.name === reads[0]));
        if (root.varFiles !== files) return; // the files changed meanwhile
        guess = g === "ont-r10" ? "ont" : g;
      }
      type.value = READ_TYPES[guess] ? guess : "illumina";
    }
    applyReadType(root);
  },

  buildEnv() {
    return { PERL5LIB: "/opt/bioperl/lib", TMPDIR: "/tmp", HOME: "/work" };
  },

  /**
   * The program and its arguments: Snippy for Illumina reads, snippy-long otherwise.
   * @param {object} values  the form: threads, readtype, mincov, minfrac, minqual, homopolymer, hpindels
   * @param {string} ref     path of the reference FASTA
   * @param {string[]} reads paths of the read files
   */
  plan(values, ref, reads) {
    if (!reads.length) throw new Error("Add the reads as FASTQ files (.fastq or .fq, gzipped or not).");
    const type = READ_TYPES[values.readtype] ? values.readtype : "illumina";
    const num = (v) => (v === "" || v == null || Number.isNaN(Number(v)) ? null : Number(v));
    const threads = String(Math.max(1, Number(values.threads) || 1));
    if (READ_TYPES[type].long) {
      const args = ["--ref", ref, "--outdir", OUT, "--prefix", "snps", "--platform", type, "--cpus", threads];
      for (const r of reads) args.push("--reads", r);
      if (num(values.mincov) != null) args.push("--mincov", String(Math.round(num(values.mincov))));
      if (num(values.minfrac) > 0) args.push("--minfrac", String(num(values.minfrac)));
      if (num(values.minqual) != null) args.push("--minqual", String(num(values.minqual)));
      // runs of one base: "strong" keeps what has strong evidence, "drop" leaves all out, "keep" keeps all
      if (values.hpindels === "keep") args.push("--homopolymer", "0");
      else {
        if (num(values.homopolymer) != null) args.push("--homopolymer", String(Math.round(num(values.homopolymer))));
        if (values.hpindels === "strong" || values.hpindels === "drop") args.push("--hpindels", values.hpindels);
      }
      return { tool: "snippy-long", args, type };
    }
    const args = ["--cpus", threads, "--outdir", OUT, "--prefix", "snps", "--ref", ref];
    if (reads.length >= 2) args.push("--R1", reads[0], "--R2", reads[1]);
    else args.push("--se", reads[0]);
    if (values.mincov) args.push("--mincov", String(values.mincov));
    if (Number(values.minfrac)) args.push("--minfrac", String(values.minfrac));
    if (values.minqual) args.push("--minqual", String(values.minqual));
    // Safari: a tool's memory has a lower ceiling there (tools.js: ceilingsFor), and
    // Snippy's samtools sorts take their whole allowance (8 GB) at once
    const ua = globalThis.navigator?.userAgent || "";
    if (/\bSafari\//.test(ua) && !/\bChrom(e|ium)\//.test(ua)) args.push("--ram", "4");
    return { tool: "snippy", args, type };
  },

  /** Runs the caller on the page, then adds the gene effects; returns the output files. */
  async runOnPage({ files, values, onLine, env }) {
    const names = files.map((f) => f.name);
    const { reads } = classifyInputs(names);
    const reference = await prepareReference(files);
    if (reference.warning) onLine("[effects] " + reference.warning);
    const input = (n) => "/input/" + n;
    const plan = this.plan(values, input(reference.refFile.name), reads.map(input));
    const inputs = [...files.filter((f) => reads.includes(f.name)), reference.refFile];
    const res = await runTool(plan.tool, plan.args, null, { files: [], dirs: ["/work"] }, inputs, onLine, env,
      { cwd: "/work", liveStdout: true });
    const outputs = {};
    for (const [path, data] of res.changed) {
      if (!path.startsWith(OUT + "/") || !data) continue;
      const name = path.slice(OUT.length + 1);
      if (name.includes("/") || name === "ref.fa" || name === "ref.fa.fai") continue;
      outputs[name] = blobOf(data);
    }
    if (!reference.given) outputs["reference.fa"] = reference.refFile;
    if (reference.gffText) outputs["reference.gff3"] = new Blob([reference.gffText]);
    if (res.code === 0 && reference.annotation && outputs["snps.tab"]) {
      try {
        onLine(`[effects] Working out what the variants do to the ${reference.annotation.features.length.toLocaleString()} genes of the reference`);
        const { text, rows } = annotateTab(await outputs["snps.tab"].text(), reference.annotation);
        outputs["snps.annotated.tab"] = new Blob([text]);
        if (outputs["snps.vcf"]) outputs["snps.annotated.vcf"] = new Blob([annotateVcf(await outputs["snps.vcf"].text(), reference.annotation)]);
        onLine("[effects] " + (effectCounts(rows).map(([e, n]) => `${n} ${pretty(e)}`).join(", ") || "no variants"));
      } catch (err) {
        onLine("[effects] Gene effects could not be worked out: " + String((err && err.message) || err));
      }
    }
    return { code: res.code, outputs };
  },

  /** Variant counts, counts by effect, and the table (sortable, filterable). */
  async renderResults(root, outputs, ok) {
    const verdict = $("#verdict", root);
    const filters = $("#var-filters", root);
    const effectStats = $("#effect-stats", root);
    effectStats.replaceChildren();
    $("#effect-head", root).hidden = true;
    if (!ok || !outputs["snps.tab"]) {
      verdict.textContent = "No variants were produced. Check the log for details.";
      verdict.className = "verdict partial";
      $("#stats", root).replaceChildren();
      $("#variant-table", root).replaceChildren();
      filters.hidden = true;
      { const c = $("#result-charts", root); if (c) c.hidden = true; }
      return;
    }
    const annotated = !!outputs["snps.annotated.tab"];
    const rows = parseTab(await (outputs["snps.annotated.tab"] || outputs["snps.tab"]).text());
    const variants = new Map(); // one entry per variant (a variant in two genes has two rows)
    for (const r of rows) if (!variants.has(r.variant)) variants.set(r.variant, r);
    const n = variants.size;
    const counts = {};
    for (const r of variants.values()) counts[r.type] = (counts[r.type] || 0) + 1;
    const byEffect = annotated ? effectCounts(rows) : [];
    const worst = new Map(); // variant -> rank of its most severe effect
    for (const r of rows) {
      const rank = r.effects.some((e) => HIGH.has(e)) ? 0 : r.effects.some((e) => MODERATE.has(e)) ? 1 : 2;
      worst.set(r.variant, Math.min(worst.get(r.variant) ?? 2, rank));
    }
    const changing = [...worst.values()].filter((x) => x < 2).length;
    verdict.className = "verdict";
    // long reads: what the rule for runs of one base left out (they are not in the table)
    const leftOut = outputs["snps.homopolymer.vcf"]
      ? (await outputs["snps.homopolymer.vcf"].text()).split("\n").filter((l) => l && !l.startsWith("#")).length : 0;
    verdict.textContent = (!n ? "No variants: the reads match the reference."
      : `${n.toLocaleString()} variant${n === 1 ? "" : "s"} against the reference` +
        (annotated ? `; ${changing.toLocaleString()} change${changing === 1 ? "s" : ""} a protein.` : ".")) +
      (leftOut ? ` ${leftOut.toLocaleString()} insertion${leftOut === 1 ? "" : "s"} or deletion${leftOut === 1 ? "" : "s"} in runs of one base ` +
        `${leftOut === 1 ? "was" : "were"} left out (weak evidence, or all by choice): see snps.homopolymer.vcf in the downloads.` : "");
    const stat = (label, v) => `<div><dt>${label}</dt><dd>${Number(v).toLocaleString()}</dd></div>`;
    $("#stats", root).innerHTML = [
      stat("Variants", n),
      stat("SNPs", counts.snp || 0),
      stat("MNPs", counts.mnp || 0),
      stat("Insertions", counts.ins || 0),
      stat("Deletions", counts.del || 0),
      stat("Complex", counts.complex || 0),
    ].join("");
    if (byEffect.length) {
      $("#effect-head", root).hidden = false;
      for (const [e, c] of byEffect) {
        const div = document.createElement("div");
        const dt = document.createElement("dt");
        const dd = document.createElement("dd");
        dt.textContent = pretty(e)[0].toUpperCase() + pretty(e).slice(1);
        dt.title = e;
        dd.textContent = c.toLocaleString();
        div.append(dt, dd);
        effectStats.append(div);
      }
    }

    // where the variants are, and of which kind
    const charts = chartsHost(root, $("#stats", root));
    if (n) {
      const seqs = [];
      const vcfHead = outputs["snps.vcf"] ? await outputs["snps.vcf"].slice(0, 1 << 20).text() : "";
      for (const m of vcfHead.matchAll(/^##contig=<ID=([^,>]+),length=(\d+)/gm)) seqs.push({ name: m[1], length: Number(m[2]) });
      if (!seqs.length) for (const r of variants.values()) { let c = seqs.find((x) => x.name === r.chrom); if (!c) seqs.push((c = { name: r.chrom, length: 0 })); c.length = Math.max(c.length, r.pos); }
      charts.append(figure("Variants along the reference", alongGenome(seqs, [...variants.values()].map((r) => ({ seq: r.chrom, pos: r.pos, cls: worst.get(r.variant) < 2 ? "hi" : "" })), { yLabel: "Variants", label: "Variants along the reference" }),
        annotated ? "Each bar is a stretch of the reference; the accent part is the variants that change a protein. A tall cluster often marks a recombined or misaligned region." : "Each bar is a stretch of the reference. A tall cluster often marks a recombined or misaligned region.", "wide"));
      charts.append(figure("Kinds of variant", split([["snp", "SNPs", "s1"], ["mnp", "MNPs", "s2"], ["ins", "insertions", "s3"], ["del", "deletions", "s4"], ["complex", "complex", "s0"]]
        .map(([k, label, cls]) => ({ label, cls, value: counts[k] || 0 }))), "", "wide"));
    }
    charts.hidden = !n;

    const impact = (r) => (r.effects.some((e) => HIGH.has(e)) ? "high" : r.effects.some((e) => MODERATE.has(e)) ? "moderate" : "low");
    root.varState = { rows, annotated, sort: { by: null, dir: 1 }, effect: "", query: "", impact };
    const sel = $("#var-effect", root);
    const search = $("#var-search", root);
    filters.hidden = !n;
    sel.hidden = !annotated;
    const present = new Map();
    for (const r of rows) for (const e of r.effects) present.set(e, (present.get(e) || 0) + 1);
    sel.replaceChildren(new Option("All effects", ""), ...[...present.keys()]
      .sort((a, b) => (EFFECT_ORDER.indexOf(a) + 1 || 99) - (EFFECT_ORDER.indexOf(b) + 1 || 99))
      .map((e) => new Option(`${pretty(e)[0].toUpperCase()}${pretty(e).slice(1)} (${present.get(e).toLocaleString()})`, e)));
    search.value = "";
    search.placeholder = annotated ? "Filter by gene, product, change…" : "Filter by sequence or type…";
    sel.onchange = () => { root.varState.effect = sel.value; drawTable(root); };
    search.oninput = () => { root.varState.query = search.value.trim(); drawTable(root); };
    drawTable(root);
  },
};
