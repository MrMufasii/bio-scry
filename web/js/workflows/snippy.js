// Variant calling against a reference with Snippy 4.6.0.
//
// Snippy (Perl) runs on the page in the WebAssembly Perl; the programs it starts
// (bwa, samtools, freebayes, bcftools, vt, ... and its Perl helpers) run through
// the page's shell (engine/shell.js) as further WebAssembly instances.
import { run as runTool } from "../engine/tools.js";

const $ = (sel, root) => root.querySelector(sel);
const FASTA_RE = /\.(fasta|fna|fa|fas|fsa|ffn)(\.gz)?$/i;
const FASTQ_RE = /\.(fastq|fq)(\.gz)?$/i;
const PERL_LIB = { url: "vendor/perl/perl-lib.zip", mount: "/opt/perl/lib/5.40.2" };

/** Reference (one FASTA) and reads (FASTQ; R1/R2 by name) from the dropped files. */
export function classifyInputs(paths) {
  const refs = paths.filter((p) => FASTA_RE.test(p));
  const reads = paths.filter((p) => FASTQ_RE.test(p)).sort();
  return { ref: refs[0] || null, extraRefs: refs.slice(1), reads };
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
  // Snippy checks these exist; snpEff (Java) is needed only for GenBank
  // references with genes, which the browser version does not take yet.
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
};
for (const t of ["samtools", "bcftools", "bwa", "seqtk", "freebayes", "vt", "bgzip", "tabix"]) {
  tools[t] = "vendor/snippy/" + t;
}
for (const [name, path] of Object.entries(SCRIPTS)) tools[name] = { runner: "perl", path };

// Snippy's log lines ("Running: bwa mem ...") to progress lanes.
const STAGES = [
  [/Running: (samtools faidx|bwa index|mkdir -p reference)/, "prepare"],
  [/Running: bwa mem/, "map"],
  [/Running: (samtools index|fasta_generate_regions)/, "map"],
  [/Running: freebayes-parallel/, "call"],
  [/Running: bcftools view/, "filter"],
  [/Running: (snippy-vcf_to_tab|snippy-vcf_extract_subs)/, "annotate"],
  [/Running: bcftools (convert|consensus)/, "consensus"],
  [/^\[\S+\] Done\./, "consensus"],
];

export const snippy = {
  id: "variants",
  name: "Variants vs reference",
  sub: "Snippy",
  template: "tpl-snippy",
  busyLabel: "Calling variants…",
  againLabel: "Call variants again",
  addHint: "Add reads and a reference to start",
  tools,
  example: null,
  stages: [
    { id: "prepare", label: "index reference" },
    { id: "map", label: "map reads (bwa)" },
    { id: "call", label: "call variants (freebayes)" },
    { id: "filter", label: "filter + normalise" },
    { id: "annotate", label: "variant table" },
    { id: "consensus", label: "consensus" },
  ],
  stageFromLine(line) {
    for (const [re, id] of STAGES) if (re.test(line)) return id;
    return null;
  },
  outputs: [
    { name: "snps.tab", label: "Variant table (TSV)", primary: true },
    { name: "snps.vcf", label: "Variants (VCF)" },
    { name: "snps.consensus.fa", label: "Consensus genome (FASTA)" },
    { name: "snps.bam", label: "Alignments (BAM)" },
    { name: "snps.bam.bai", label: "BAM index" },
    { name: "snps.html", label: "Report (HTML)" },
    { name: "snps.aligned.fa", label: "Core alignment input (FASTA)" },
    { name: "snps.log", label: "Full log" },
  ],
  // the reference the user gave, then the reads against it and the calls
  browse: [{ input: FASTA_RE }, { name: "snps.bam" }, { name: "snps.bam.bai" }, { name: "snps.vcf" }],

  buildEnv() {
    return { PERL5LIB: "/opt/bioperl/lib", TMPDIR: "/tmp", HOME: "/work" };
  },

  /** Snippy's arguments: one reference FASTA, one or two FASTQ files. */
  buildArgs(values, inputPaths) {
    const { ref, reads } = classifyInputs(inputPaths);
    if (!ref) throw new Error("Add the reference genome as a FASTA file (.fasta, .fna, .fa).");
    if (!reads.length) throw new Error("Add the reads as FASTQ files (.fastq or .fq, gzipped or not).");
    const args = ["--cpus", String(values.threads), "--outdir", "/work/out", "--prefix", "snps", "--ref", ref];
    if (reads.length >= 2) args.push("--R1", reads[0], "--R2", reads[1]);
    else args.push("--se", reads[0]);
    if (values.mincov) args.push("--mincov", String(values.mincov));
    if (values.minfrac) args.push("--minfrac", String(values.minfrac));
    if (values.minqual) args.push("--minqual", String(values.minqual));
    return args;
  },

  /** Runs Snippy on the page; returns its output files. */
  async runOnPage({ files, inputPaths, values, onLine, env }) {
    const args = this.buildArgs(values, inputPaths);
    const res = await runTool("snippy", args, null, { files: [], dirs: ["/work"] }, files, onLine, env,
      { cwd: "/work", liveStdout: true });
    const outputs = {};
    for (const [path, data] of res.changed) {
      if (path.startsWith("/work/out/") && !path.slice(10).includes("/")) {
        outputs[path.slice(10)] = new Blob([data]);
      }
    }
    return { code: res.code, outputs };
  },

  /** Variant counts and table. */
  async renderResults(root, outputs, ok) {
    const verdict = $("#verdict", root);
    if (!ok || !outputs["snps.tab"]) {
      verdict.textContent = "No variants were produced. Check the log for details.";
      verdict.className = "verdict partial";
      $("#stats", root).replaceChildren();
      $("#variant-table", root).replaceChildren();
      return;
    }
    const rows = (await outputs["snps.tab"].text()).split("\n").filter(Boolean).map((l) => l.split("\t"));
    const head = rows.shift();
    const col = (n) => head.indexOf(n);
    const counts = {};
    for (const r of rows) counts[r[col("TYPE")]] = (counts[r[col("TYPE")]] || 0) + 1;
    verdict.className = "verdict";
    verdict.textContent = rows.length
      ? `${rows.length.toLocaleString()} variant${rows.length === 1 ? "" : "s"} against the reference.`
      : "No variants: the reads match the reference.";
    const stat = (label, v) => `<div><dt>${label}</dt><dd>${v}</dd></div>`;
    $("#stats", root).innerHTML = [
      stat("Variants", rows.length.toLocaleString()),
      stat("SNPs", counts.snp || 0),
      stat("MNPs", counts.mnp || 0),
      stat("Insertions", counts.ins || 0),
      stat("Deletions", counts.del || 0),
      stat("Complex", counts.complex || 0),
    ].join("");
    const table = $("#variant-table", root);
    const show = ["CHROM", "POS", "TYPE", "REF", "ALT", "EVIDENCE", "GENE", "PRODUCT"].filter((n) => col(n) >= 0);
    table.innerHTML = `<thead><tr>${show.map((n) => `<th${n === "POS" ? ' class="num"' : ""}>${n[0] + n.slice(1).toLowerCase()}</th>`).join("")}</tr></thead>`;
    const tbody = document.createElement("tbody");
    const SHOWN = 1000;
    for (const r of rows.slice(0, SHOWN)) {
      const tr = document.createElement("tr");
      for (const n of show) {
        const td = document.createElement("td");
        td.textContent = n === "POS" ? Number(r[col(n)]).toLocaleString() : r[col(n)] || "";
        if (n === "POS") td.className = "num";
        if (n === "REF" || n === "ALT") td.className = "seq";
        tr.append(td);
      }
      tbody.append(tr);
    }
    if (rows.length > SHOWN) {
      const tr = document.createElement("tr");
      tr.innerHTML = `<td colspan="${show.length}" class="more"></td>`;
      tr.firstChild.textContent = `…and ${(rows.length - SHOWN).toLocaleString()} more (all are in the downloads)`;
      tbody.append(tr);
    }
    table.append(tbody);
  },
};
