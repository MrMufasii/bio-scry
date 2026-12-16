// The start page: what do you want to do? Each task says what it needs and what it gives,
// and opens a short set-up: the files, the few choices that matter, then Start.
//
// Nothing here runs anything of its own. A sample's steps run through core/project.js (the
// same pipeline as "Run pipeline", limited to the steps ticked here); a tool runs as its own
// page's step (core/runner.js); the bench tasks hand their files to the library. The
// settings are the workflows' own forms: a sample's steps are shown as forms made for the
// set-up and whatever the user changes in them is copied into the real steps at Start; a
// tool's form is its page's own, borrowed while the set-up is open.
import { h, fill, icon, toast, pref, plural, bp } from "../ui/dom.js";
import { dialog } from "../ui/overlay.js";
import { app } from "../ui/ctx.js";
import * as project from "../core/project.js";
import * as library from "../core/library.js";
import { createStep, missing, fileSize, hooks } from "../core/runner.js";
import { WORKFLOWS } from "../workflows/index.js";
import { guessReadType } from "../lib/reads.js";
import { seqFileKind, readSequenceFile } from "../lib/seqio.js";
import { sampleDot, dataChips, viewGenome } from "./common.js";
import { genomeKnown, genomeTitle } from "./genome.js";
import * as databases from "../core/databases.js";

const wfById = (id) => WORKFLOWS.find((w) => w.id === id && !w.mount);
const hasPage = (name) => (app.pages || []).includes(name);

// --- what a file is -----------------------------------------------------------------------
const FASTQ = /\.(fastq|fq)(\.gz)?$/i;
const FASTA = /\.(fasta|fna|fa|fas|fsa)(\.gz)?$/i;
const PROJECT = /\.(bioscry|zip)$/i;
const KIND = {
  short: "short reads", long: "long reads", assembly: "genome or assembly", reference: "reference sequence",
  sequence: "sequence for the library", trace: "Sanger trace", gff3: "annotation (GFF3)", bam: "read alignments (BAM)",
  vcf: "variant calls (VCF)", track: "track for the genome browser", none: "not used",
};
// how the kinds are said in "These look like …"
const SAID = {
  short: ["short reads", "short reads"], long: ["long reads", "long reads"], assembly: ["a genome (FASTA)", "genomes (FASTA)"],
  sequence: ["a sequence file", "sequence files"], trace: ["a Sanger trace", "Sanger traces"], gff3: ["an annotation (GFF3)", "annotations (GFF3)"],
  bam: ["read alignments (BAM)", "read alignments (BAM)"], vcf: ["variant calls (VCF)", "variant calls (VCF)"], track: ["a browser track", "browser tracks"],
};

/** What the file is by its name (and, for reads, its read lengths): { file, format, found, role }. */
async function recognise(file) {
  const n = file.name;
  let format = "other", found = "none";
  if (FASTQ.test(n)) {
    format = "reads";
    found = "short";
    try { found = await guessReadType(file); } catch { /* unreadable: short */ }
  } else if (FASTA.test(n)) { format = "fasta"; found = "assembly"; }
  else if (seqFileKind(n) === "genbank") { format = "genbank"; found = "sequence"; }
  else if (seqFileKind(n) === "snapgene") { format = "snapgene"; found = "sequence"; }
  else if (seqFileKind(n) === "abif") { format = "trace"; found = "trace"; }
  else if (/\.gff3?(\.gz)?$/i.test(n)) { format = "gff3"; found = "gff3"; }
  else if (/\.(bam|bai|csi)$/i.test(n)) { format = "bam"; found = "bam"; }
  else if (/\.vcf(\.gz)?$/i.test(n)) { format = "vcf"; found = "vcf"; }
  else if (/\.(bed|wig|bedgraph|bdg)(\.gz)?$/i.test(n)) { format = "track"; found = "track"; }
  else if (seqFileKind(n) === "fasta") { format = "fasta"; found = "sequence"; } // .seq, .txt, .faa
  return { file, format, found, role: null };
}
/** What a file of this format can be used as, in the order they are offered. */
const USES = {
  reads: ["short", "long"], fasta: ["assembly", "reference", "sequence"], genbank: ["reference", "sequence"], snapgene: ["sequence", "reference"],
  trace: ["trace"], gff3: ["gff3"], bam: ["bam"], vcf: ["vcf"], track: ["track"], other: [],
};

// --- the tasks ---------------------------------------------------------------------------------
const READS = (k) => k.has("short") || k.has("long");
const GENOME = (k) => READS(k) || k.has("assembly");
/**
 * type: "sample" (a sample's steps), "tool" (a tool's own page), "sanger", "seq" (one library
 * sequence), "seqs" (several), "browse", "open" (a page, nothing to set up).
 * uses: the roles a file can have here. fits(kinds, recs): offered for dropped files of these kinds.
 */
const GOALS = [
  { group: "Genomes", id: "assemble", ic: "dna", title: "Assemble a genome from reads", type: "sample", uses: ["short", "long", "reference"],
    needs: "Short reads, long reads or both (FASTQ)", gives: "Contigs, checked for completeness and contamination",
    needReads: true, target: "assemble", ticks: ["qc", "assemble", "polish", "quality"], fits: READS },
  { group: "Genomes", id: "readqc", ic: "samples", title: "Check the quality of reads", type: "sample", uses: ["short", "long"],
    needs: "Reads (FASTQ)", gives: "Read lengths and qualities, cleaned reads and the likely species",
    needReads: true, target: "qc", ticks: ["qc"], fits: READS },
  { group: "Genomes", id: "annotate", ic: "dna", title: "Annotate a genome", type: "sample", uses: ["short", "long", "assembly", "reference"],
    needs: "An assembly (FASTA), or reads to assemble first", gives: "Genes and features, as GenBank and GFF3",
    target: "annotate", ticks: ["qc", "assemble", "polish", "annotate"], fits: GENOME },
  { group: "Genomes", id: "amr", ic: "dna", title: "Find resistance and virulence genes", type: "sample", uses: ["short", "long", "assembly", "reference"],
    needs: "An assembly (FASTA), or reads to assemble first", gives: "Resistance and virulence genes, with the drug classes they affect",
    target: "amr", ticks: ["qc", "assemble", "polish", "amr"], fits: GENOME },
  { group: "Genomes", id: "plasmids", ic: "plasmid", title: "Find plasmids", type: "sample", uses: ["short", "long", "assembly", "reference"],
    needs: "An assembly (FASTA), or reads to assemble first", gives: "Which contigs are plasmids, and their replicon and mobility types",
    target: "plasmids", ticks: ["qc", "assemble", "polish", "plasmids"], fits: GENOME },
  { group: "Genomes", id: "isolate", ic: "flow", title: "Do everything for an isolate", type: "sample", uses: ["short", "long", "assembly", "reference"],
    needs: "Reads (FASTQ) or an assembly (FASTA)", gives: "Assembly, quality, genes, resistance genes and plasmids, one after another",
    target: null, ticks: ["qc", "assemble", "polish", "quality", "annotate", "amr", "plasmids"], fits: GENOME },

  { group: "Compare", id: "variants", ic: "compare", title: "Call variants against a reference", type: "tool", wf: "variants", uses: ["short", "long", "reference"],
    needs: "Reads (FASTQ) and a reference genome (FASTA or GenBank)", gives: "SNPs and indels, with what each does to the genes",
    from: ["short", "long"], one: true, fits: READS },
  { group: "Compare", id: "tree", ic: "tree", title: "Build a tree of samples", type: "tool", wf: "phylo", uses: ["assembly", "short", "long", "reference"],
    needs: "Two or more genomes or read sets, and a reference genome", gives: "A core-genome tree and the SNP distances between samples",
    from: ["assembly", "short"], fits: (k, recs) => recs.filter((r) => ["assembly", "short", "long"].includes(r.found)).length >= 2 },
  { group: "Compare", id: "pangenome", ic: "tree", title: "Find the shared and unique genes", type: "tool", wf: "pangenome", uses: ["gff3"],
    needs: "Two or more annotated genomes (GFF3), e.g. samples you have annotated", gives: "Core and accessory genes, gene by genome",
    from: ["gff3"], fits: (k, recs) => recs.filter((r) => r.found === "gff3").length >= 2 },
  { group: "Compare", id: "wga", ic: "compare", title: "Compare whole genomes", type: "tool", wf: "wga", uses: ["assembly", "reference"],
    needs: "Two or more genomes (FASTA)", gives: "How the genomes line up: shared blocks, rearrangements and differences",
    from: ["assembly"], fits: (k, recs) => recs.filter((r) => r.found === "assembly").length >= 2 },
  { group: "Compare", id: "compare-genes", ic: "compare", title: "Compare resistance genes across samples", type: "open", page: "compare",
    needs: "Samples screened for resistance genes", gives: "A table of genes by sample",
    open: () => { pref.set("compare.tab", "genes"); app.go("#/compare"); } },
  { group: "Compare", id: "compare-variants", ic: "compare", title: "Compare variants across samples", type: "open", page: "variants",
    needs: "Variant calls of several samples on one reference", gives: "One table of variants by sample, with SNP distances",
    open: () => app.go("#/variants") },

  { group: "Clones and sequences", id: "sanger", ic: "trace", title: "Check a clone with Sanger reads", type: "sanger", uses: ["trace", "reference"],
    needs: "Sanger traces (.ab1) and the sequence you expect", gives: "Each read placed on the plasmid, every difference and what it changes",
    fits: (k) => k.has("trace") },
  { group: "Clones and sequences", id: "primers", ic: "dna", title: "Design primers", type: "seq", uses: ["sequence"],
    needs: "A sequence (GenBank, SnapGene or FASTA) or one from the library", gives: "Primer pairs with melting temperatures and their products",
    fits: (k, recs) => recs.some((r) => r.format === "genbank" || r.format === "snapgene") },
  { group: "Clones and sequences", id: "cloning", ic: "clone", title: "Plan a cloning", type: "seqs", page: "cloning", pick: "cloningPick", min: 1, uses: ["sequence"],
    needs: "The vector and the insert, from files or the library", gives: "The construct, by restriction, Gibson, Golden Gate or PCR",
    fits: (k, recs) => recs.some((r) => r.format === "genbank" || r.format === "snapgene") },
  { group: "Clones and sequences", id: "align", ic: "align", title: "Align sequences", type: "seqs", page: "align", pick: "alignPick", min: 2, uses: ["sequence"],
    needs: "Two or more sequences, from files or the library", gives: "An alignment to read column by column, and keep",
    fits: (k, recs) => recs.filter((r) => r.format === "genbank" || r.format === "snapgene").length >= 2 },

  { group: "Look", id: "browse", ic: "browser", title: "Look at a genome", type: "browse", uses: ["assembly", "reference", "gff3", "bam", "vcf", "track"],
    needs: "A sample's assembly, or a genome with its tracks (FASTA, GenBank, BAM, VCF, GFF)", gives: "The genome browser: genes, reads and variants in place",
    fits: (k) => k.has("bam") || k.has("vcf") || k.has("gff3") || k.has("track") || k.has("assembly") },
];
const GROUP_NOTE = { Genomes: "Bacterial genomes, from reads to results", Compare: "Across samples", "Clones and sequences": "Bench work", Look: "" };

/** The tasks this copy of the app can do (a tool or page that is not built in is left out). */
function goals() {
  return GOALS.filter((g) => (g.type !== "tool" || wfById(g.wf)) && (!g.page || hasPage(g.page)));
}

// --- recent work ------------------------------------------------------------------------------
const recentKey = () => "recent." + project.projects.current().id;
const TRACKED = /^#\/(s|genome|seq|traces|align|tool)\/[^/]+|^#\/(compare|variants|cloning|oligos|browser|pipeline|report)$/;
function track(hash) {
  const m = TRACKED.exec(hash || "");
  if (!m) return;
  const key = m[0];
  const list = pref.get(recentKey(), []).filter((x) => x.h !== key);
  list.unshift({ h: key, at: Date.now() });
  pref.set(recentKey(), list.slice(0, 40));
}
addEventListener("hashchange", () => track(location.hash));
track(location.hash);

/** What a remembered place is now: { label, kind, ic } or null if it is gone. */
function describe(hash) {
  const [, what, raw] = /^#\/([^/]+)\/?(.*)$/.exec(hash) || [];
  const id = decodeURIComponent(raw || "");
  if (what === "s") { const s = project.samples.find((x) => x.id === id); return s && { label: s.name, kind: "Sample", dot: s }; }
  if (what === "genome") return genomeKnown(id) ? { label: genomeTitle(id), kind: "Genome", ic: "browser" } : null;
  if (what === "seq") { const x = library.sequences.find((r) => r.id === id); return x && { label: x.name, kind: x.circular ? "Plasmid" : "Sequence", ic: x.circular ? "plasmid" : "dna" }; }
  if (what === "traces") { const x = library.traceSets.find((r) => r.id === id); return x && { label: x.name, kind: "Sanger traces", ic: "trace" }; }
  if (what === "align") { const x = library.alignments.find((r) => r.id === id); return x && { label: x.name, kind: "Alignment", ic: "align" }; }
  if (what === "tool") { const w = wfById(id); return w && { label: w.name, kind: "Tool", ic: "tool" }; }
  const pages = { compare: ["Compare samples", "tree"], variants: ["Compare variants", "compare"], cloning: ["Cloning", "clone"], oligos: ["Primers", "dna"],
    browser: ["Genome browser", "browser"], pipeline: ["Pipeline", "flow"], report: ["Project report", "report"] };
  return pages[what] && hasPage(what) ? { label: pages[what][0], kind: "Page", ic: pages[what][1] } : null;
}
function recentItems(n = 8) {
  const out = [];
  const seen = new Set();
  const add = (hash, at) => {
    if (seen.has(hash) || out.length >= n) return;
    const d = describe(hash);
    if (!d) return;
    seen.add(hash);
    out.push({ hash, at, ...d });
  };
  for (const x of pref.get(recentKey(), [])) add(x.h, x.at);
  // the tabs that were open, and the samples that ran last (from before this was tracked)
  for (const hash of pref.get("tabs." + project.projects.current().id, null)?.open || []) add(TRACKED.exec(hash)?.[0], 0);
  const ran = project.samples.map((s) => [s, Math.max(0, ...(s.history || []).map((r) => r.at || 0))]).sort((a, b) => b[1] - a[1]);
  for (const [s, at] of ran) add(`#/s/${s.id}`, at);
  return out;
}
const when = (t) => {
  if (!t) return "";
  const d = new Date(t), now = new Date();
  return d.toDateString() === now.toDateString() ? d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })
    : d.toLocaleDateString(undefined, { day: "numeric", month: "short" });
};

// --- the page ---------------------------------------------------------------------------------
export function startView(main) {
  const list = h("div.start-goals");
  const recent = h("div.start-recent");
  const input = h("input", { type: "file", multiple: true, hidden: true, onchange: () => { const f = [...input.files]; input.value = ""; if (f.length) offerFiles(f, { direct: app.addFiles }); } });
  const zone = h("div.start-drop", { tabIndex: 0, role: "button", onclick: () => input.click(), onkeydown: (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); input.click(); } } },
    icon("plus"), h("div", h("strong", "Drop files anywhere"), h("span", "or click to choose them. You are asked what to do with them.")));
  fill(main, h("div.start",
    h("div.doc-head", h("div", h("h1", "What do you want to do?"),
      h("p.step-sub", "Pick a task. It asks for the files it needs, starts with sensible settings and shows where the results appear."))),
    h("div.start-body", list, h("aside.start-side", input, zone, databases.card(h), recent))));

  function renderGoals() {
    const gs = goals();
    fill(list, [...new Set(gs.map((g) => g.group))].map((group) => h("section.start-group",
      h("h2", group, GROUP_NOTE[group] ? h("small", GROUP_NOTE[group]) : null),
      h("div.start-list", gs.filter((g) => g.group === group).map((g) => h("button.start-goal", { type: "button", onclick: () => startGoal(g.id) },
        h("span.start-ic", icon(g.ic)),
        h("span.start-text", h("span.start-title", g.title),
          h("span.start-line", h("b", "Needs "), g.needs), h("span.start-line", h("b", "Gives "), g.gives)),
        icon("chev")))))));
  }
  function renderRecent() {
    const items = recentItems();
    const empty = !project.samples.length && !library.sequences.length && !library.traceSets.length;
    fill(recent, h("h3", "Recent"),
      items.length ? h("ul", items.map((x) => h("li", h("a", { href: x.hash, title: `${x.kind}: ${x.label}` },
        x.dot ? sampleDot(x.dot) : icon(x.ic), h("span.start-r-label", x.label), h("span.start-r-kind", x.kind), h("span.start-r-when", when(x.at))))))
        : h("p.muted", "Samples, genomes and tools you open in this project appear here."),
      empty ? h("div.start-example", h("p.muted", "No data at hand? The example is an E. coli genome's long reads (8 MB)."),
        h("button.btn", { type: "button", onclick: () => app.loadExample() }, "Load the example")) : null);
  }
  renderGoals();
  renderRecent();
  // (the tasks are drawn once: a run elsewhere refreshes the page every second, and focus should stay put)
  return { update: renderRecent, shown: () => { renderGoals(); renderRecent(); } };
}

/** Command palette entries: one per task. */
export function goalItems() {
  return goals().map((g) => ({ group: "Start a task", label: g.title, hint: g.needs, keywords: g.gives, run: () => startGoal(g.id) }));
}

/** Open a task's set-up (or its page, for a task with nothing to set up). */
export function startGoal(id, recs = []) {
  const g = goals().find((x) => x.id === id);
  if (!g) return;
  if (g.type === "open") return g.open();
  setup(g, recs);
}

// --- files dropped where nothing else takes them ---------------------------------------------------
/**
 * Ask what to do with dropped files: the tasks that fit them, or add them as before (`direct`).
 * "Add dropped files without asking" (a preference) goes straight to `direct`.
 */
export async function offerFiles(files, { direct }) {
  if (pref.get("drop.direct", false)) return direct(files);
  const recs = await Promise.all(files.map(recognise));
  const kinds = new Set(recs.map((r) => r.found));
  const fit = goals().filter((g) => g.fits?.(kinds, recs));
  if (!fit.length) return direct(files);
  const counts = {};
  for (const r of recs) if (r.found !== "none") counts[r.found] = (counts[r.found] || 0) + 1;
  const said = Object.entries(counts).map(([k, n]) => SAID[k][n > 1 || k === "short" || k === "long" ? 1 : 0]);
  const phrase = said.length > 1 ? `${said.slice(0, -1).join(", ")} and ${said.at(-1)}` : said[0] || "files this app does not read";
  const quiet = h("input", { type: "checkbox" });
  let d = null;
  const pick = (g) => { d.close(); startGoal(g.id, recs); };
  d = dialog({ title: "What do you want to do with these files?", wide: true, cls: "gs-offer", body: [
    h("p.dialog-lede", files.length === 1 ? `${files[0].name} looks like ${phrase}.` : `These ${files.length} files look like ${phrase}.`),
    h("div.start-list.gs-offer-list", fit.map((g) => h("button.start-goal", { type: "button", onclick: () => pick(g) },
      h("span.start-ic", icon(g.ic)), h("span.start-text", h("span.start-title", g.title), h("span.start-line", h("b", "Gives "), g.gives)), icon("chev")))),
    h("label.check-row.gs-quiet", quiet, h("div", h("span.label", "Next time, just add dropped files"), h("p.hint", "Reads and assemblies become samples, sequences go to the library, alignments and tracks to the genome browser. The tasks stay on the Start page."))),
  ], buttons: [{ label: "Cancel" }, { label: "Just add them", run: () => { if (quiet.checked) pref.set("drop.direct", true); direct(files); } }] });
  quiet.addEventListener("change", () => pref.set("drop.direct", quiet.checked));
}

// --- the set-up ---------------------------------------------------------------------------------
const STEP_KEYS = ["qc", "assemble", "polish", "quality", "annotate", "amr", "plasmids"];
const STEP_LABEL = Object.fromEntries(project.PIPELINE_STEPS.map((p) => [p.id, p]));
STEP_LABEL.amr = { ...STEP_LABEL.amr, label: "Resistance and virulence" };
const METHOD_LABEL = Object.fromEntries(project.methodsFor({ short: [1], long: [1] }).map((m) => [m.id, m.label]));
const WF_OF = { qc: "qc", polish: "polish", quality: "quality", annotate: "annotate", amr: "amr", plasmids: "plasmids" };

function setup(goal, given = []) {
  const recs = [];
  const picked = new Set(); // sample ids, library ids, or a trace set id
  let page = 0;
  const pages = ["files", ...(goal.type === "sample" || goal.type === "tool" ? ["settings"] : []), "summary"];
  let ticks = new Set(goal.ticks || []);
  let method = null;
  const temps = new Map(); // the sample steps' forms for this set-up: key -> { step, changed }
  let borrowed = null; // a tool page's own step while its form is shown here: { step, parent, next, files }
  let started = false;
  const opened = new Set(); // the "More options" sections the user opened

  const bar = h("ol.gs-steps");
  const content = h("div.gs-page");
  const d = dialog({ title: goal.title, wide: true, cls: "gs", body: [bar, content], buttons: [{ label: "Cancel" }] });
  const foot = d.el.querySelector(".dialog-foot");
  // however it closes (Cancel, the X, Escape, a click outside): a borrowed tool form goes back to its
  // page with the files it had. (The dialog is removed as it closes, so its "close" event cannot be relied on.)
  new MutationObserver((_, o) => {
    if (d.el.isConnected) return;
    o.disconnect();
    if (borrowed && !started && !handedBack) borrowed.step.setFiles(borrowed.files);
    giveBack();
  }).observe(document.body, { childList: true });
  /** Close the set-up, its borrowed form back where it was first (before the next page is shown). */
  const finish = () => { giveBack(); d.close(); };

  // --- the files ---------------------------------------------------------------------------
  const usable = (r) => (USES[r.format] || []).filter((u) => goal.uses.includes(u) && (u !== "reference" || r.format !== "snapgene" || goal.type === "sanger"));
  function addRecs(list) {
    for (const r of list) {
      if (PROJECT.test(r.file.name)) continue;
      const i = recs.findIndex((x) => x.file.name === r.file.name);
      const ok = usable(r);
      // what it was found to be, if that is of use here; else the first use it can have
      r.role = ok.includes(r.found) ? r.found : ok[0] || "none";
      if (r.role === "assembly" && ok.includes("reference") && (/ref/i.test(r.file.name) || r.format === "genbank")) r.role = "reference";
      if (i >= 0) recs[i] = r; else recs.push(r);
    }
    render();
  }
  async function addFiles(files) {
    content.classList.add("busy");
    addRecs(await Promise.all(files.map(recognise)));
    content.classList.remove("busy");
  }
  const roleOf = (role) => recs.filter((r) => r.role === role);
  const used = () => recs.filter((r) => r.role !== "none");

  // what is in the project already, for this task
  function sources() {
    if (goal.type === "sample") {
      return project.samples.filter((s) => (goal.needReads ? s.short.length || s.long.length : s.short.length || s.long.length || project.currentAssembly(s)))
        .map((s) => ({ id: s.id, label: s.name, lead: sampleDot(s), sub: dataChips(s) }));
    }
    if (goal.type === "tool") {
      const out = [];
      for (const s of project.samples) {
        const kind = goal.from.find((k) => project.filesOfKind(s, k).length);
        if (kind) out.push({ id: s.id, label: s.name, lead: sampleDot(s), sub: h("span.tag", KIND[kind] === "genome or assembly" ? "assembly" : KIND[kind]), files: () => project.filesOfKind(s, kind) });
      }
      return out;
    }
    if (goal.type === "sanger") return library.traceSets.map((t) => ({ id: t.id, label: t.name, lead: icon("trace"), sub: h("span.tag", plural(t.files.length, "trace")) }));
    if (goal.type === "seq" || goal.type === "seqs") {
      return library.sequences.filter((x) => x.type !== "protein").map((x) => ({ id: x.id, label: x.name, lead: icon(x.circular ? "plasmid" : "dna"), sub: h("span.tag", bp(x.length)) }));
    }
    if (goal.type === "browse") return project.samples.filter((s) => project.currentAssembly(s)).map((s) => ({ id: s.id, label: s.name, lead: sampleDot(s), sub: h("span.tag", "assembly") }));
    return [];
  }
  const single = () => goal.one || goal.type === "sanger" || goal.type === "seq" || goal.type === "browse";
  const pickedSamples = () => project.samples.filter((s) => picked.has(s.id));

  /** The samples a sample task works on: [{ name, sample, short, long, assembly, files }] (files: new ones for it). */
  function plans() {
    const out = [];
    for (const r of recs.filter((x) => ["short", "long", "assembly"].includes(x.role))) {
      const name = project.stemOf(r.file.name);
      let p = out.find((x) => x.name === name);
      if (!p) {
        const s = project.samples.find((x) => x.name === name) || null;
        p = { name, sample: s, short: s ? s.short.slice() : [], long: s ? s.long.slice() : [], assembly: s ? !!project.currentAssembly(s) : false, files: [] };
        out.push(p);
      }
      p.files.push(r.file);
      if (r.role === "assembly") p.assembly = true; else p[r.role].push(r.file);
    }
    for (const s of pickedSamples()) {
      if (!out.some((p) => p.sample === s)) out.push({ name: s.name, sample: s, short: s.short, long: s.long, assembly: !!project.currentAssembly(s), files: [] });
    }
    return out;
  }
  const reference = () => roleOf("reference")[0]?.file || null;

  /** Why the files are not enough yet ("" when they are). */
  function filesProblem() {
    if (goal.type === "sample") {
      const ps = plans();
      if (!ps.length) return goal.needReads ? "Add reads, or tick a sample that has them." : "Add reads or an assembly, or tick a sample.";
      const bare = ps.find((p) => !p.short.length && !p.long.length && (goal.needReads || !p.assembly));
      if (bare) return goal.needReads ? `${bare.name} has no reads.` : `${bare.name} has no reads or assembly.`;
      return "";
    }
    if (goal.type === "tool") {
      const step = app.toolStep(goal.wf);
      if (step.state === "running" || step.state === "queued") return `${step.wf.name} is running. Wait for it to finish, then set up the next run.`;
      const inputs = toolFiles();
      if (goal.wf === "variants") {
        if (!inputs.some((f) => FASTQ.test(f.name))) return "Add reads (FASTQ), or pick a sample that has them.";
        if (!reference()) return "Add the reference genome (FASTA or GenBank).";
      }
      if (goal.wf === "phylo") {
        if (inputs.filter((f) => f !== reference()).length < 2) return "Add two or more genomes or read sets, or tick samples.";
        if (!inputs.some((f) => FASTA.test(f.name) || seqFileKind(f.name) === "genbank")) return "Add the reference genome (FASTA or GenBank).";
      }
      if (goal.wf === "pangenome" && inputs.length < 2) return "Add two or more annotated genomes (GFF3), or tick annotated samples.";
      if (goal.wf === "wga" && inputs.length < 2) return "Add two or more genomes (FASTA), or tick samples with an assembly.";
      return "";
    }
    if (goal.type === "sanger") return roleOf("trace").length || picked.size ? "" : "Add the Sanger traces (.ab1), or pick a set from the library.";
    if (goal.type === "seq") return roleOf("sequence").length || picked.size ? "" : "Add a sequence, or pick one from the library.";
    if (goal.type === "seqs") return roleOf("sequence").length + picked.size >= goal.min ? "" : goal.min > 1 ? "Add two or more sequences, or pick them from the library." : "Add a sequence, or pick one from the library.";
    if (goal.type === "browse") return used().length || picked.size ? "" : "Add a genome or tracks, or pick a sample with an assembly.";
    return "";
  }
  /** A tool task's input files: the chosen samples' files, then the files added here (the reference first). */
  function toolFiles() {
    const fromSamples = sources().filter((x) => picked.has(x.id)).flatMap((x) => x.files());
    const ref = reference();
    return [...(ref ? [ref] : []), ...fromSamples, ...used().map((r) => r.file).filter((f) => f !== ref)];
  }

  function filesPage() {
    const input = h("input", { type: "file", multiple: true, onchange: () => { const f = [...input.files]; input.value = ""; addFiles(f); } });
    const zone = h("label.drop.gs-drop",
      { ondragenter: (e) => { e.preventDefault(); zone.classList.add("over"); }, ondragover: (e) => { e.preventDefault(); zone.classList.add("over"); },
        ondragleave: () => zone.classList.remove("over"),
        ondrop: (e) => { e.preventDefault(); e.stopPropagation(); zone.classList.remove("over"); addFiles([...e.dataTransfer.files]); } },
      input, h("span.drop-icon", { "aria-hidden": "true" }, "⇣"), h("span.drop-text", h("strong", "Drop files here"), " or click to choose", h("br"), h("small", goal.needs)));
    const rows = recs.map((r) => {
      const opts = [...usable(r), "none"];
      const sel = h("select", { "aria-label": `Use ${r.file.name} as`, onchange: () => { r.role = sel.value; render(); } },
        opts.map((o) => h("option", { value: o, selected: o === r.role }, o === "none" ? "Leave out" : KIND[o])));
      let where = "";
      if (goal.type === "sample" && ["short", "long", "assembly"].includes(r.role)) {
        const stem = project.stemOf(r.file.name);
        where = project.samples.some((s) => s.name === stem) ? `adds to sample ${stem}` : `new sample ${stem}`;
      }
      const note = r.role !== r.found && r.found !== "none" && opts.includes(r.found) ? `found: ${KIND[r.found]}` : r.found === "none" && r.role === "none" ? "not a file this task reads" : "";
      return h("tr", { class: r.role === "none" ? "off" : "" },
        h("td.gs-name", h("span.mono", { title: r.file.name }, r.file.name)), h("td.num.muted", fileSize(r.file.size)),
        h("td", opts.length > 1 ? sel : h("span.muted", KIND.none)), h("td.muted.gs-where", where || note),
        h("td", h("button.icon-btn.mini", { type: "button", title: "Remove", "aria-label": `Remove ${r.file.name}`, onclick: () => { recs.splice(recs.indexOf(r), 1); render(); } }, icon("x"))));
    });
    const src = sources();
    const many = !single();
    const srcList = src.length ? h("div.gs-sources", src.map((x) => h("label.gs-source",
      h("input", { type: many ? "checkbox" : "radio", name: "gs-src", checked: picked.has(x.id),
        onchange: (e) => { if (!many) picked.clear(); if (e.target.checked) picked.add(x.id); else picked.delete(x.id); render(); } }),
      x.lead, h("span.gs-src-name", x.label), h("span.tags", x.sub)))) : null;
    const srcTitle = { sample: "Or use samples in this project", tool: "Or use samples in this project", sanger: "Or use traces in the library",
      seq: "Or use a sequence from the library", seqs: "Or use sequences from the library", browse: "Or look at a sample's assembly" }[goal.type];
    return [zone,
      recs.length ? h("table.gs-files", h("thead", h("tr", h("th", "File"), h("th.num", "Size"), h("th", "Use as"), h("th"), h("th"))), h("tbody", rows)) : null,
      srcList ? [h("h3.gs-h", srcTitle), srcList] : null,
      goal.type === "sample" && plans().length ? h("p.muted.gs-plan", plans().length === 1 ? `Works on ${planName(plans()[0])}.` : `Works on ${plans().length} samples: ${plans().map(planName).join(", ")}.`) : null];
  }
  const planName = (p) => (p.sample ? p.name : `${p.name} (new)`);

  // --- the settings ----------------------------------------------------------------------------
  function readsOf(p, m) {
    if (m === "hybrid") return [...p.short, ...p.long];
    if (m === "short-asm") return p.short;
    if (m === "ref-asm") return [...(reference() ? [reference()] : []), ...(p.long.length ? p.long : p.short)];
    return p.long;
  }
  /** The steps the samples can have, and the assembly methods that fit all of them. */
  function stepsFor(ps) {
    const reads = ps.some((p) => p.short.length || p.long.length);
    const both = ps.some((p) => p.short.length && p.long.length);
    const lists = ps.filter((p) => p.short.length || p.long.length).map((p) => project.methodsFor(p).map((m) => m.id));
    const methods = lists.length ? project.methodsFor(ps.find((p) => p.short.length || p.long.length)).filter((m) => lists.every((l) => l.includes(m.id))) : [];
    if (!methods.some((m) => m.id === method)) {
      const own = ps.find((p) => p.sample)?.sample;
      method = own && methods.some((m) => m.id === project.methodOf(own)) ? project.methodOf(own) : methods[0]?.id || null;
    }
    const keys = STEP_KEYS.filter((k) => (k === "qc" || k === "assemble" ? reads : k === "polish" ? both && ["flye", "raven"].includes(method) : true));
    return { keys, methods, reads };
  }
  /** Steps that must run for the ticked ones: the assembly, if a sample has none yet. */
  function needed(ps, keys) {
    const later = [...ticks].some((k) => keys.includes(k) && !["qc", "assemble"].includes(k));
    return later && ps.some((p) => !p.assembly) ? new Set(["assemble"]) : new Set();
  }
  const wfOfKey = (key) => (key === "assemble" ? method : WF_OF[key]);
  function temp(key) {
    const id = wfOfKey(key);
    const k = key + ":" + id;
    if (!temps.has(k)) {
      const wf = WORKFLOWS.find((w) => w.id === id);
      const step = createStep(wf, { fixedInputs: true });
      const changed = new Set();
      const mark = (e) => { if (e.isTrusted && e.target.id) changed.add(e.target.id); };
      step.root.addEventListener("input", mark, true);
      step.root.addEventListener("change", mark, true);
      // the workflow's own guesses from the reads (coverage, read type), as on the real step
      const p = plans()[0];
      const files = !p ? [] : key === "qc" ? (p.short.length ? p.short : p.long) : key === "assemble" ? readsOf(p, id) : [];
      if (files.length) step.setFiles(files);
      if (key === "qc") { const t = step.root.querySelector("#qc-type"); if (t && p) t.value = p.short.length ? "short" : "long"; }
      temps.set(k, { step, changed, key });
    }
    return temps.get(k);
  }
  function formBox(key, open) {
    const t = temp(key);
    const def = STEP_LABEL[key];
    const box = h("div.gs-form", t.step.root);
    return open ? box : h("details.gs-sub", { open: opened.has(key), ontoggle: (e) => { e.currentTarget.open ? opened.add(key) : opened.delete(key); } }, h("summary", def.label, h("small", ` ${t.step.wf.sub || ""}`)), box);
  }

  function settingsPage() {
    if (goal.type === "tool") {
      const step = app.toolStep(goal.wf);
      borrow(step);
      return [h("p.dialog-lede", `${step.wf.name} (${step.wf.sub}). The usual settings are already chosen; change them only if you need to.`),
        h("div.gs-form.gs-tool", step.root)];
    }
    const ps = plans();
    const { keys, methods } = stepsFor(ps);
    const must = needed(ps, keys);
    for (const k of must) ticks.add(k);
    const boxes = keys.map((k) => {
      const def = STEP_LABEL[k];
      const forced = must.has(k);
      return h("label.gs-tick", { title: forced ? "The steps after it need an assembly" : def.note },
        h("input", { type: "checkbox", checked: ticks.has(k), disabled: forced, onchange: (e) => { e.target.checked ? ticks.add(k) : ticks.delete(k); render(); } }),
        h("span", def.label), h("small", k === "assemble" && method ? METHOD_LABEL[method] || def.note : def.note));
    });
    const main = goal.target && keys.includes(goal.target) && ticks.has(goal.target) ? goal.target
      : ["assemble", "annotate", "amr", "plasmids", "quality", "qc"].find((k) => keys.includes(k) && ticks.has(k));
    const rest = keys.filter((k) => k !== main && ticks.has(k));
    const refNeeded = ticks.has("assemble") && method === "ref-asm" && !reference() && !ps.every((p) => p.sample?.reference);
    return [
      h("h3.gs-h", "Steps"), h("div.gs-ticks", boxes),
      ticks.has("assemble") && methods.length > 1 ? [h("h3.gs-h", "Assembly method"),
        h("div.seg", { role: "group", "aria-label": "Assembly method" }, methods.map((m) => h("button", { type: "button", "aria-pressed": String(m.id === method), title: m.note,
          onclick: () => { method = m.id; render(); } }, m.label))),
        h("p.hint", methods.find((m) => m.id === method)?.note || "")] : null,
      refNeeded ? h("div.callout", h("div", h("strong", "Add the reference genome."), " A reference-guided assembly needs it: go back and add it as a file.")) : null,
      main ? [h("h3.gs-h", STEP_LABEL[main].label, h("small", ` ${temp(main).step.wf.sub || ""}`)), formBox(main, true)] : null,
      rest.length ? h("details.gs-more", { open: opened.has("more"), ontoggle: (e) => { e.currentTarget.open ? opened.add("more") : opened.delete("more"); } }, h("summary", "More options", h("small", ` ${rest.map((k) => STEP_LABEL[k].label).join(", ")}`)),
        rest.map((k) => formBox(k, false))) : null,
    ];
  }
  function settingsProblem() {
    if (goal.type !== "sample") return "";
    const ps = plans();
    if (![...ticks].some((k) => stepsFor(ps).keys.includes(k))) return "Tick at least one step.";
    if (ticks.has("assemble") && method === "ref-asm" && !reference() && !ps.every((p) => p.sample?.reference)) return "A reference-guided assembly needs a reference genome.";
    return "";
  }
  /** Show a tool page's own form here; it goes back where it was when the set-up closes. */
  function borrow(step) {
    if (!borrowed) borrowed = { step, parent: step.root.parentNode, next: step.root.nextSibling, files: step.files };
  }
  let handedBack = false;
  function giveBack() {
    if (handedBack) return;
    handedBack = true;
    for (const t of temps.values()) t.step.root.remove();
    if (!borrowed) return;
    const { step, parent, next } = borrowed;
    if (parent) parent.insertBefore(step.root, next && next.parentNode === parent ? next : null);
    else step.root.remove();
  }

  // --- the summary ---------------------------------------------------------------------------
  function summaryPage() {
    const lines = [];
    const later = h("div.gs-later");
    if (goal.type === "sample") {
      const ps = plans();
      const { keys } = stepsFor(ps);
      const run = keys.filter((k) => ticks.has(k));
      for (const p of ps) {
        lines.push(p.files.length ? (p.sample ? `Add ${plural(p.files.length, "file")} to sample ${p.name}.` : `Make sample ${p.name} from ${plural(p.files.length, "file")}.`)
          : `Use sample ${p.name}.`);
      }
      if (reference() && method === "ref-asm" && ticks.has("assemble")) lines.push(`Use ${reference().name} as the reference for the assembly.`);
      const label = (k) => (k === "assemble" && method ? `Assembly (${METHOD_LABEL[method] || method})` : STEP_LABEL[k].label);
      lines.push(`Run, in order: ${run.map(label).join(", ")}. Steps already done are not run again.`);
      lines.push(ps.length === 1 ? "Results appear on the sample's page; progress shows in Activity." : "Results appear on each sample's page; progress shows in Activity.");
      // steps whose database is not installed are skipped: say so now
      Promise.all(run.filter((k) => WORKFLOWS.find((w) => w.id === wfOfKey(k))?.data).map(async (k) => { const t = temp(k); await t.step.settled; return t.step.dataReady ? null : k; }))
        .then((ks) => {
          const miss = ks.filter(Boolean);
          if (miss.length) fill(later, h("div.callout", h("div", h("strong", `${miss.map((k) => STEP_LABEL[k].label).join(", ")} ${miss.length === 1 ? "needs its database" : "need their databases"}.`),
            " Until it is installed the step is skipped; the others still run."), h("a.btn", { href: "#/data", onclick: () => d.close() }, "Databases & storage")));
        });
    } else if (goal.type === "tool") {
      const step = app.toolStep(goal.wf);
      const files = toolFiles();
      lines.push(`Run ${step.wf.name} (${step.wf.sub}) on ${plural(files.length, "file")}: ${files.map((f) => f.name).join(", ")}.`);
      lines.push("Progress shows in Activity. When it finishes, the result opens in its own tab and is kept under Results, with the samples it was made from.");
      step.settled.then(() => {
        if (!step.dataReady) fill(later, h("div.callout", h("div", h("strong", "This tool needs its database."), " Install it first."), h("a.btn", { href: "#/data", onclick: () => d.close() }, "Databases & storage")));
      });
    } else if (goal.type === "sanger") {
      const traces = roleOf("trace");
      const set = library.traceSets.find((t) => picked.has(t.id));
      lines.push(traces.length ? `Add ${plural(traces.length, "trace file")} to the library as one set.` : `Use ${set.name}.`);
      if (reference()) lines.push(`Add ${reference().name} to the library and check the reads against it.`);
      else lines.push("Choose the sequence to check against on the next page (Check against a reference).");
    } else if (goal.type === "seq") {
      const f = roleOf("sequence")[0]?.file;
      const x = library.sequences.find((r) => picked.has(r.id));
      lines.push(f ? `Add ${f.name} to the library and open it with the primer pane.` : `Open ${x.name} with the primer pane.`);
      lines.push("Select the part to amplify, or leave it as it is for the whole sequence.");
    } else if (goal.type === "seqs") {
      const n = roleOf("sequence").length;
      if (n) lines.push(`Add ${plural(n, "file")} to the library.`);
      lines.push(`Open ${goal.id === "cloning" ? "Cloning" : "Alignment"} with ${plural(n + picked.size, "sequence")}.`);
    } else if (goal.type === "browse") {
      const s = pickedSamples()[0];
      lines.push(s && !used().length ? `Open the genome of ${s.name}.` : `Open ${plural(used().length, "file")} in the genome browser.`);
    }
    return [h("h3.gs-h", "This will"), h("ul.gs-summary", lines.map((l) => h("li", l))), later,
      missing.length && (goal.type === "sample" || goal.type === "tool") ? h("p.warn", "This browser can't run the tools.") : null];
  }

  // --- starting --------------------------------------------------------------------------------
  /** Copy what the user changed in a set-up form into the real step's form. */
  function apply(t, step) {
    for (const id of t.changed) {
      const src = t.step.root.querySelector("#" + CSS.escape(id));
      const dst = step.root.querySelector("#" + CSS.escape(id));
      if (!src || !dst || src.type === "file" || id === "qc-type") continue;
      if (dst.type === "checkbox" || dst.type === "radio") dst.checked = src.checked; else dst.value = src.value;
      dst.dataset.user = "1";
      dst.dispatchEvent(new Event("input", { bubbles: true }));
      dst.dispatchEvent(new Event("change", { bubbles: true }));
    }
  }
  async function start() {
    started = true;
    const btn = foot.querySelector(".btn.primary");
    if (btn) { btn.disabled = true; btn.textContent = "Starting…"; }
    try {
      if (goal.type === "sample") await startSamples();
      else if (goal.type === "tool") await startTool();
      else if (goal.type === "sanger") await startSanger();
      else if (goal.type === "seq" || goal.type === "seqs") await startSeqs();
      else if (goal.type === "browse") startBrowse();
    } catch (err) {
      started = false;
      if (btn) { btn.disabled = false; btn.textContent = "Start"; }
      toast(String(err.message || err));
    }
  }
  async function startSamples() {
    const ps = plans();
    const { keys } = stepsFor(ps);
    const kindOf = new Map(recs.filter((r) => r.role === "short" || r.role === "long").map((r) => [r.file, r.role]));
    const files = recs.filter((r) => ["short", "long", "assembly"].includes(r.role)).map((r) => r.file);
    const list = pickedSamples();
    if (files.length) {
      const { added, updated } = await project.addFiles(files, null, { readKind: (f) => kindOf.get(f) || null });
      for (const s of [...added, ...updated]) if (!list.includes(s)) list.push(s);
    }
    const formsOf = [...temps.values()];
    finish();
    for (const s of list) {
      if (ticks.has("assemble") && method && project.methodsFor(s).some((m) => m.id === method) && project.methodOf(s) !== method) project.setMethod(s, method);
      if (ticks.has("assemble") && project.methodOf(s) === "ref-asm" && reference()) await project.setReference(s, reference());
      const only = new Set();
      for (const def of project.stepDefs(s)) {
        const base = def.key.startsWith("qc-") ? "qc" : def.key;
        if (!keys.includes(base) || !ticks.has(base)) continue;
        only.add(def.key);
        const step = await project.prepare(s, def.key);
        const t = formsOf.find((x) => x.key === base && x.step.wf.id === def.wf.id);
        if (t && step && step.state !== "running" && step.state !== "queued") apply(t, step);
      }
      if (!only.size) continue;
      if (missing.length) { toast("This browser can't run the tools."); break; }
      project.runPipeline(s, { only });
    }
    // where the results appear: the sample (its one step, or its overview), or the table for several
    if (list.length === 1) {
      const only = [...ticks].filter((k) => keys.includes(k));
      const key = only.length === 1 ? (only[0] === "qc" ? project.stepDefs(list[0]).find((x) => x.key.startsWith("qc-"))?.key : only[0]) : null;
      app.openSample(list[0], key && project.stepDefs(list[0]).some((x) => x.key === key) ? key : null);
    } else {
      app.go("#/");
      toast(`Started ${plural(list.length, "sample")}. Progress shows in Activity.`);
    }
  }
  async function startTool() {
    const step = app.toolStep(goal.wf);
    finish(); // (its form goes back to its page)
    app.go(`#/tool/${goal.wf}`);
    const r = await step.submit();
    if (r.blocked) toast(r.blocked);
  }
  async function addToLibrary(file) {
    const recsIn = await readSequenceFile(file);
    if (!recsIn.length) throw new Error(`${file.name}: no sequence in it`);
    const out = [];
    for (const r of recsIn) out.push(await library.addSequence({ ...r, name: library.nextName(r.name) }, { origin: file.name }));
    return out;
  }
  async function startSanger() {
    const traces = roleOf("trace").map((r) => r.file);
    let set = library.traceSets.find((t) => picked.has(t.id));
    if (traces.length) set = await library.addTraces(traces);
    const ref = reference();
    if (ref) { const [row] = await addToLibrary(ref); await library.updateTraces(set.id, { reference: row.id }); }
    finish();
    app.go(`#/traces/${set.id}`);
  }
  async function startSeqs() {
    const ids = [];
    for (const r of roleOf("sequence")) ids.push(...(await addToLibrary(r.file)).map((x) => x.id));
    ids.push(...library.sequences.filter((x) => picked.has(x.id)).map((x) => x.id));
    finish();
    if (goal.type === "seq") {
      pref.set("seq.pane", "primers");
      app.go(`#/seq/${ids[0]}`);
      return;
    }
    app[goal.pick] = ids;
    app.go(`#/${goal.page}`);
  }
  function startBrowse() {
    const s = pickedSamples()[0];
    finish();
    if (s && !used().length) return viewGenome(s);
    hooks.openBrowser(used().map((r) => r.file));
  }

  // --- the frame ---------------------------------------------------------------------------------
  const NAMES = { files: "Files", settings: "Settings", summary: goal.type === "sample" || goal.type === "tool" ? "Start" : "Open" };
  async function next() {
    if (pages[page] === "files" && goal.type === "tool") {
      const step = app.toolStep(goal.wf);
      borrow(step);
      await step.setFiles(toolFiles());
      const ref = reference();
      const pick = step.root.querySelector("#ref-pick");
      if (ref && pick && [...pick.options].some((o) => o.value === ref.name)) { pick.value = ref.name; pick.dispatchEvent(new Event("change", { bubbles: true })); }
    }
    page++;
    render();
  }
  function render() {
    if (started) return;
    fill(bar, pages.map((p, i) => h("li", { class: i === page ? "on" : i < page ? "done" : "" }, h("span.gs-n", String(i + 1)), NAMES[p])));
    const what = pages[page];
    // (a form shown here keeps its place while the rest is redrawn)
    fill(content, what === "files" ? filesPage() : what === "settings" ? settingsPage() : summaryPage());
    const problem = what === "files" ? filesProblem() : what === "settings" ? settingsProblem() : "";
    const last = page === pages.length - 1;
    const runs = goal.type === "sample" || goal.type === "tool";
    fill(foot,
      h("span.gs-problem", problem),
      h("button.btn", { type: "button", onclick: () => d.close() }, "Cancel"),
      page > 0 ? h("button.btn", { type: "button", onclick: () => { page--; render(); } }, "Back") : null,
      last ? h("button.btn.primary", { type: "button", disabled: !!problem || (runs && missing.length > 0), onclick: start }, runs ? "Start" : "Open")
        : h("button.btn.primary", { type: "button", disabled: !!problem, onclick: next }, "Next"));
  }
  // what was dropped, and what is selected in the samples table, to start from
  if (goal.type === "sample" || goal.type === "tool") {
    for (const s of app.selectedSamples?.() || []) if (sources().some((x) => x.id === s.id)) { if (single()) picked.clear(); picked.add(s.id); }
  }
  if (given.length) addRecs(given.map((r) => ({ ...r })));
  else render();
}
