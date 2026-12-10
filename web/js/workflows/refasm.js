// Reference-guided assembly: the sample's genome, guided by a reference genome.
//
// Two modes, chosen from the files (and switchable in the form):
//
//   consensus  reads + reference -> consensus genome. The reads are mapped to the
//              reference (minimap2 for long reads, bwa mem for short reads), sorted
//              (samtools) and the consensus is called by `samtools consensus`;
//              positions below the minimum depth become N. The driver is a Perl
//              script (tools/refasm/bin/refasm-consensus) that runs on the page in
//              the WebAssembly Perl, as Snippy does; the programs it starts run
//              through the page's shell, `minimap2 | samtools sort` as a stream.
//
//   scaffold   contigs + reference -> ordered, oriented scaffolds. RagTag 2.1.0
//              (Python) runs in Pyodide in a worker of its own
//              (engine/refasm-worker.js), minimap2 as a WebAssembly tool.
//
// Both drivers are the ones tools/refasm/test-node.sh compares with native runs.
import { run as runTool, serveTools } from "../engine/tools.js";
import { blobOf } from "../lib/bytes.js";
import { dataTable } from "../ui/table.js";
import { pairReads } from "./spades.js";

const $ = (sel, root) => root.querySelector(sel);
const NS = "http://www.w3.org/2000/svg";
const FASTA_RE = /\.(fasta|fna|fa|fas|fsa|ffn)(\.gz)?$/i;
const FASTQ_RE = /\.(fastq|fq)(\.gz)?$/i;
const READ_SUFFIX = /([._-](R?[12]))(_001)?$/i;
const PERL_LIB = { url: "vendor/perl/perl-lib.zip", mount: "/opt/perl/lib/5.40.2" };
const PACKAGE = { url: "vendor/refasm/refasm.zip", mount: "/opt/refasm" };
const OUT = "/work/out";
const PLOTS = 12; // reference sequences drawn (a draft reference can have hundreds)

const PLATFORMS = {
  illumina: { label: "Illumina", long: false, depth: 10 },
  "ont-r10": { label: "Nanopore R10.4", long: true, depth: 5 },
  ont: { label: "Nanopore", long: true, depth: 5 },
  hifi: { label: "PacBio HiFi", long: true, depth: 5 },
  clr: { label: "PacBio CLR", long: true, depth: 5 },
};

/** A name for the sample from a file name (without extension, and _R1/_2 for reads). */
function stem(name) {
  const base = name.replace(/\.gz$/i, "").replace(/\.[^.]+$/, "");
  return (FASTQ_RE.test(name) ? base.replace(READ_SUFFIX, "") : base).replace(/[^A-Za-z0-9._-]+/g, "_");
}

/** FASTA and FASTQ files among the given names. */
export function classifyFiles(names) {
  return { fastas: names.filter((n) => FASTA_RE.test(n)), reads: names.filter((n) => FASTQ_RE.test(n)) };
}

/** "consensus" when there are reads, "scaffold" for two or more FASTA files and no reads. */
export function detectMode(names) {
  const { fastas, reads } = classifyFiles(names);
  if (reads.length) return "consensus";
  return fastas.length >= 2 ? "scaffold" : "";
}

async function textStream(blob) {
  const head = new Uint8Array(await blob.slice(0, 2).arrayBuffer());
  const stream = blob.stream();
  return head[0] === 0x1f && head[1] === 0x8b ? stream.pipeThrough(new DecompressionStream("gzip")) : stream;
}

/** Number of sequences in a FASTA file (to tell a complete reference from a draft). */
const seqCounts = new WeakMap();
function countSequences(file) {
  if (!seqCounts.has(file)) {
    seqCounts.set(file, (async () => {
      let n = 0;
      try {
        const reader = (await textStream(file)).getReader();
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          for (let i = 0; i < value.length; i++) if (value[i] === 62) n++;
        }
      } catch { /* unreadable: counted as far as it went */ }
      return n;
    })());
  }
  return seqCounts.get(file);
}

/**
 * The read type, from the first reads of a FASTQ file: mean length, mean quality
 * and the first read name. A guess, shown in the form and changeable there.
 */
export async function guessPlatform(blob) {
  let stream = blob.slice(0, 4 << 20).stream();
  const head = new Uint8Array(await blob.slice(0, 2).arrayBuffer());
  if (head[0] === 0x1f && head[1] === 0x8b) stream = stream.pipeThrough(new DecompressionStream("gzip"));
  const reader = stream.getReader();
  let field = 0, n = 0, bases = 0, qsum = 0, qn = 0, name = "", cur = 0;
  try {
    outer: for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      for (const c of value) {
        if (c !== 10) {
          if (field === 1) cur++;
          else if (field === 3) { qsum += c - 33; qn++; }
          else if (field === 0 && n === 0 && name.length < 200) name += String.fromCharCode(c);
          continue;
        }
        if (field === 1) { n++; bases += cur; cur = 0; if (n >= 2000) break outer; }
        field = (field + 1) & 3;
      }
    }
    reader.cancel().catch(() => {});
  } catch { /* a truncated slice: what was read is enough */ }
  if (!n) return "illumina";
  const meanLen = bases / n, meanQ = qn ? qsum / qn : 0;
  if (meanLen <= 400) return "illumina";
  if (/\/ccs\b/.test(name) || meanQ >= 30) return "hifi";
  return meanQ >= 17 ? "ont-r10" : "ont";
}

// --- the form ---------------------------------------------------------------------------
function showMode(root) {
  const mode = $("#ra-mode", root).value;
  for (const el of root.querySelectorAll("[data-ra-mode]")) el.hidden = el.dataset.raMode !== mode;
  const run = $("#run", root);
  if (run && !run.disabled && root.dataset.state !== "done" && root.dataset.state !== "failed") {
    run.textContent = mode === "scaffold" ? "Scaffold" : "Build consensus";
  }
}

function describe(root, files) {
  const note = $("#ra-detected", root);
  const mode = $("#ra-mode", root).value;
  const { fastas, reads } = classifyFiles(files.map((f) => f.name));
  if (!files.length) { note.textContent = ""; return; }
  if (!fastas.length) { note.textContent = "Add the reference genome as a FASTA file."; return; }
  if (mode === "consensus") {
    note.textContent = reads.length
      ? `${reads.length} read file${reads.length === 1 ? "" : "s"} will be mapped to ${$("#ref-pick", root).value}.`
      : "Add the reads as FASTQ files, or switch to scaffolding contigs.";
  } else {
    note.textContent = fastas.length >= 2
      ? `The contigs of ${$("#ra-draft", root).value} will be ordered and oriented along ${$("#ref-pick", root).value}.`
      : "Add the draft assembly (contigs, FASTA) as well as the reference.";
  }
}

function fillDraft(root, fastas) {
  const draft = $("#ra-draft", root);
  const ref = $("#ref-pick", root).value;
  const others = fastas.filter((n) => n !== ref);
  const prev = draft.value;
  draft.replaceChildren(...others.map((n) => new Option(n, n)));
  if (others.includes(prev)) draft.value = prev;
  draft.disabled = !others.length;
}

// --- results ----------------------------------------------------------------------------
const fmt = (n) => (n == null || n === "" || Number.isNaN(Number(n)) ? "–" : Number(n).toLocaleString());
const stat = (label, v, unit = "") => `<div><dt>${label}</dt><dd>${v}${unit ? `<small>${unit}</small>` : ""}</dd></div>`;
const plural = (n, word) => `${fmt(n)} ${word}${Number(n) === 1 ? "" : "s"}`;

async function tsv(blob) {
  if (!blob) return [];
  return (await blob.text()).split("\n").filter(Boolean).map((l) => l.split("\t"));
}
async function table(blob) {
  const rows = await tsv(blob);
  const head = rows.shift() || [];
  return rows.map((r) => Object.fromEntries(head.map((h, i) => [h, r[i] ?? ""])));
}
/**
 * A results table (ui/table.js: every row, sortable, filterable). cols: [{ label, num, value(r) }]
 * (value: the text shown; a number column sorts by the number in it); more: { id, locus(r), browse }.
 */
function fillTable(el, cols, rows, more = {}) {
  el.replaceChildren();
  if (!rows.length) return;
  const numOf = (c) => (r) => parseFloat(String(c.value(r)).replace(/,/g, ""));
  dataTable(el, {
    id: more.id, rows, filter: "Filter", save: (more.id || "table") + ".tsv",
    columns: cols.map((c, i) => ({ key: "c" + i, label: c.label, num: c.num, value: c.value,
      sort: c.num ? numOf(c) : null, copy: c.num ? (r) => String(c.value(r)).replace(/,/g, "") : null })),
    locus: more.locus, browse: more.locus ? more.browse : null,
  });
}

function svgEl(tag, attrs, text) {
  const e = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  if (text != null) e.textContent = text;
  return e;
}
const mb = (bp) => (bp >= 1e6 ? (bp / 1e6).toFixed(bp >= 1e7 ? 0 : 1) + " Mb" : bp >= 1e3 ? Math.round(bp / 1e3) + " kb" : bp + " bp");
function positionTicks(length) {
  const steps = [1e2, 2e2, 5e2, 1e3, 2e3, 5e3, 1e4, 2e4, 5e4, 1e5, 2e5, 5e5, 1e6, 2e6, 5e6, 1e7];
  const step = steps.find((s) => length / s <= 8) || 2e7;
  const ticks = [];
  for (let p = 0; p <= length; p += step) ticks.push([p / length, mb(p)]);
  return ticks;
}
function figure(title, svg, caption) {
  const fig = document.createElement("figure");
  fig.className = "ra-figure";
  const h = document.createElement("h4");
  h.className = "sub-head";
  h.textContent = title;
  fig.append(h, svg);
  if (caption) {
    const c = document.createElement("figcaption");
    c.textContent = caption;
    fig.append(c);
  }
  return fig;
}

/** Depth along one reference sequence: windows [{start, end, depth, pct}]. */
function depthPlot(name, length, windows, minDepth) {
  const W = 760, H = 190, L = 52, R = 16, T = 12, B = 40;
  const svg = svgEl("svg", { viewBox: `0 0 ${W} ${H}`, class: "chart", role: "img", "aria-label": `Read depth along ${name}` });
  const sorted = windows.map((w) => w.depth).sort((a, b) => a - b);
  const p99 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.99))] || 0;
  const top = Math.max(minDepth * 2, Math.ceil(p99 * 1.15), 1); // spikes (repeats) are cut off
  const px = (bp) => L + (bp / length) * (W - L - R);
  const py = (d) => H - B - (Math.min(d, top) / top) * (H - T - B);
  for (const d of [0, top / 2, top]) {
    svg.append(svgEl("line", { x1: L, x2: W - R, y1: py(d), y2: py(d), class: "grid" }));
    svg.append(svgEl("text", { x: L - 8, y: py(d) + 4, "text-anchor": "end", class: "tick" }, Math.round(d) + "×"));
  }
  for (const [f, label] of positionTicks(length)) {
    svg.append(svgEl("text", { x: L + f * (W - L - R), y: H - B + 18, "text-anchor": "middle", class: "tick" }, label));
  }
  svg.append(svgEl("text", { x: (L + W - R) / 2, y: H - 6, "text-anchor": "middle", class: "axis" }, "Position on " + name));
  let d = `M${px(0).toFixed(1)},${py(0).toFixed(1)}`;
  for (const w of windows) d += `L${px(w.start - 1).toFixed(1)},${py(w.depth).toFixed(1)}L${px(w.end).toFixed(1)},${py(w.depth).toFixed(1)}`;
  d += `L${px(length).toFixed(1)},${py(0).toFixed(1)}Z`;
  svg.append(svgEl("path", { d, class: "area s1" }));
  svg.append(svgEl("line", { x1: L, x2: W - R, y1: py(minDepth), y2: py(minDepth), class: "ra-min" }));
  // windows with positions below the minimum depth (N in the consensus)
  for (const w of windows) {
    if (w.pct >= 100) continue;
    const x = px(w.start - 1);
    svg.append(svgEl("rect", { x: x.toFixed(1), y: H - B + 1, width: Math.max(1.5, px(w.end) - x).toFixed(1), height: 4, class: "ra-low" }));
  }
  return svg;
}

/** The contigs of one scaffold, as blocks in their order (dark: reverse-complemented). */
function scaffoldPlot(name, length, placed) {
  const W = 760, H = 74, L = 16, R = 16;
  const svg = svgEl("svg", { viewBox: `0 0 ${W} ${H}`, class: "chart", role: "img", "aria-label": `Contigs of ${name}` });
  const px = (bp) => L + (bp / length) * (W - L - R);
  svg.append(svgEl("rect", { x: L, y: 16, width: W - L - R, height: 18, class: "ra-gap" }));
  placed.forEach((c, i) => {
    const x = px(c.start - 1);
    const rect = svgEl("rect", { x: x.toFixed(1), y: 16, width: Math.max(1, px(c.end) - x - 0.6).toFixed(1), height: 18,
      class: (c.orientation === "-" ? "ra-rev" : "ra-fwd") + (i % 2 ? " alt" : "") });
    rect.append(svgEl("title", {}, `${c.contig} (${fmt(c.length)} bp, ${c.orientation === "-" ? "reverse-complemented" : "as given"})`));
    svg.append(rect);
  });
  for (const [f, label] of positionTicks(length)) {
    svg.append(svgEl("text", { x: L + f * (W - L - R), y: 52, "text-anchor": "middle", class: "tick" }, label));
  }
  svg.append(svgEl("text", { x: (L + W - R) / 2, y: H - 4, "text-anchor": "middle", class: "axis" }, "Position in " + name));
  return svg;
}

async function renderConsensus(root, outputs, find) {
  const s = Object.fromEntries(await tsv(outputs[find(".summary.tsv")]));
  const contigs = await table(outputs[find(".contigs.tsv")]);
  const depth = await table(outputs[find(".depth.tsv")]);
  const minDepth = Number(s.min_depth) || 1;
  const verdict = $("#verdict", root);
  verdict.className = "verdict";
  verdict.textContent = `Consensus of ${fmt(s.consensus_length)} bp: ${s.pct_at_min_depth}% of the reference is covered ` +
    `at depth ${minDepth} or more; ${plural(s.snps, "substitution")}, ${plural(s.insertions, "insertion")} and ` +
    `${plural(s.deletions, "deletion")} against the reference.`;
  $("#results h3", root).textContent = "Consensus genome";
  $("#stats", root).innerHTML = [
    stat("Reads mapped", s.pct_reads_mapped, "%"),
    stat("Mean depth", Number(s.mean_depth).toFixed(0), "×"),
    stat(`Covered at ≥${minDepth}×`, s.pct_at_min_depth, "%"),
    stat("Identity to reference", s.identity_pct, "%"),
    stat("Uncalled (N)", fmt(s.n_bases), "bp"),
    stat("Substitutions", fmt(s.snps)),
    stat("Insertions", fmt(s.insertions)),
    stat("Deletions", fmt(s.deletions)),
  ].join("");

  $("#ra-h1", root).textContent = "Per reference sequence";
  fillTable($("#ra-table", root), [
    { label: "Reference sequence", value: (r) => r.reference },
    { label: "Length", num: true, value: (r) => fmt(r.length) },
    { label: "Consensus", num: true, value: (r) => (Number(r.consensus_length) ? fmt(r.consensus_length) : "no reads") },
    { label: "Mean depth", num: true, value: (r) => Number(r.mean_depth).toFixed(1) + "×" },
    { label: `≥${minDepth}×`, num: true, value: (r) => r.pct_at_min_depth + "%" },
    { label: "N", num: true, value: (r) => fmt(r.n_bases) },
    { label: "Subst.", num: true, value: (r) => fmt(r.snps) },
    { label: "Ins.", num: true, value: (r) => fmt(r.insertions) },
    { label: "Del.", num: true, value: (r) => fmt(r.deletions) },
    { label: "Identity", num: true, value: (r) => (r.identity_pct === "NA" ? "–" : r.identity_pct + "%") },
  ], contigs, { id: "refasm-references", browse: root.showInBrowser,
    locus: (r) => ({ chr: r.reference, start: 1, end: Number(r.length) || 1, pad: 0 }) });

  const byRef = new Map();
  for (const w of depth) {
    if (!byRef.has(w.reference)) byRef.set(w.reference, []);
    byRef.get(w.reference).push({ start: Number(w.start), end: Number(w.end), depth: Number(w.mean_depth), pct: Number(w.pct_at_min_depth) });
  }
  const plots = $("#ra-plots", root);
  const drawn = [...contigs].sort((a, b) => Number(b.length) - Number(a.length)).slice(0, PLOTS);
  for (const c of drawn) {
    const windows = byRef.get(c.reference);
    if (!windows) continue;
    plots.append(figure(`Read depth along ${c.reference}`, depthPlot(c.reference, Number(c.length), windows, minDepth)));
  }
  if (plots.children.length) {
    const cap = document.createElement("p");
    cap.className = "hint";
    cap.textContent = `Mean depth per window; the dashed line is the minimum depth (${minDepth}×), and marks under the axis ` +
      "show windows with positions below it (N in the consensus). Peaks above the scale (repeats) are cut off." +
      (contigs.length > drawn.length ? ` The ${drawn.length} longest of ${contigs.length} reference sequences are drawn.` : "");
    plots.append(cap);
  }

  const changes = await table(outputs[find(".changes.tsv")]);
  $("#ra-h2", root).textContent = changes.length ? "Differences from the reference" : "";
  fillTable($("#ra-table2", root), [
    { label: "Reference sequence", value: (r) => r.reference },
    { label: "Position", num: true, value: (r) => fmt(r.position) },
    { label: "Type", value: (r) => ({ snp: "substitution", ins: "insertion", del: "deletion" })[r.type] || r.type },
    { label: "Reference", value: (r) => (r.reference_bases.length > 30 ? r.reference_bases.length + " bp" : r.reference_bases) },
    { label: "Consensus", value: (r) => (r.consensus_bases.length > 30 ? r.consensus_bases.length + " bp" : r.consensus_bases) },
  ], changes, { id: "refasm-changes", browse: root.showInBrowser,
    locus: (r) => ({ chr: r.reference, start: Number(r.position), end: Number(r.position) + Math.max(r.reference_bases.length, 1) - 1, pad: 60 }) });
}

async function renderScaffold(root, outputs, find) {
  const s = Object.fromEntries(await tsv(outputs[find(".summary.tsv")]));
  const scaffolds = await table(outputs[find(".scaffolds.tsv")]);
  const placed = await table(outputs[find(".placement.tsv")]);
  const unplaced = await table(outputs[find(".unplaced.tsv")]);
  const verdict = $("#verdict", root);
  verdict.className = "verdict";
  verdict.textContent = `${fmt(s.placed_contigs)} of ${plural(s.contigs, "contig")} placed (${s.pct_bp_placed}% of the bases) in ` +
    `${plural(s.scaffolds, "scaffold")} along the reference; ` +
    (Number(s.unplaced_contigs) ? `${plural(s.unplaced_contigs, "contig")} left unplaced (${fmt(s.unplaced_bp)} bp).` : "none left unplaced.");
  $("#results h3", root).textContent = "Scaffolds";
  $("#stats", root).innerHTML = [
    stat("Contigs", fmt(s.contigs)),
    stat("Placed", fmt(s.placed_contigs)),
    stat("Bases placed", s.pct_bp_placed, "%"),
    stat("Unplaced", fmt(s.unplaced_contigs)),
    stat("Reverse-complemented", fmt(s.reverse_oriented)),
    stat("Scaffolds", fmt(s.scaffolds)),
    stat("Gaps", fmt(s.gaps)),
    stat("Total length", fmt(s.total_length), "bp"),
  ].join("");

  const real = scaffolds.filter((r) => r.reference);
  // the genome browser shows the scaffolds (when no reference.fa came with them: it would be the browser's sequence)
  const browse = outputs["reference.fa"] ? null : root.showInBrowser;
  $("#ra-h1", root).textContent = "Scaffolds";
  fillTable($("#ra-table", root), [
    { label: "Scaffold", value: (r) => r.sequence },
    { label: "Reference sequence", value: (r) => r.reference },
    { label: "Reference length", num: true, value: (r) => fmt(r.reference_length) },
    { label: "Scaffold length", num: true, value: (r) => fmt(r.length) },
    { label: "Contigs", num: true, value: (r) => fmt(r.contigs) },
    { label: "Gaps", num: true, value: (r) => fmt(r.gaps) },
    { label: "Contig bases / reference", num: true, value: (r) => (r.pct_of_reference ? r.pct_of_reference + "%" : "–") },
  ], real, { id: "refasm-scaffolds", browse,
    locus: (r) => ({ chr: r.sequence, start: 1, end: Number(r.length) || 1, pad: 0 }) });

  const plots = $("#ra-plots", root);
  for (const sc of [...real].sort((a, b) => Number(b.length) - Number(a.length)).slice(0, PLOTS)) {
    const mine = placed.filter((p) => p.scaffold === sc.sequence)
      .map((p) => ({ ...p, start: Number(p.start), end: Number(p.end) }));
    plots.append(figure(sc.sequence, scaffoldPlot(sc.sequence, Number(sc.length), mine)));
  }
  if (plots.children.length) {
    const cap = document.createElement("p");
    cap.className = "hint";
    cap.textContent = "Each block is a contig, in the order and orientation RagTag gave it (darker: reverse-complemented); " +
      `the spaces between blocks are gaps of N (${s.gap_sizes || "100 bp"}).`;
    plots.append(cap);
  }

  $("#ra-h2", root).textContent = "Placed contigs";
  fillTable($("#ra-table2", root), [
    { label: "Contig", value: (r) => r.contig },
    { label: "Length", num: true, value: (r) => fmt(r.length) },
    { label: "Reference sequence", value: (r) => r.reference },
    { label: "Start", num: true, value: (r) => fmt(r.start) },
    { label: "End", num: true, value: (r) => fmt(r.end) },
    { label: "Orientation", value: (r) => (r.orientation === "-" ? "reverse" : "forward") },
    { label: "Grouping", num: true, value: (r) => Number(r.grouping_confidence).toFixed(2) },
    { label: "Location", num: true, value: (r) => Number(r.location_confidence).toFixed(2) },
    { label: "Orientation conf.", num: true, value: (r) => Number(r.orientation_confidence).toFixed(2) },
  ], placed, { id: "refasm-placed", browse,
    locus: (r) => (r.scaffold && Number(r.end) ? { chr: r.scaffold, start: Number(r.start), end: Number(r.end) } : null) });
  $("#ra-h3", root).textContent = unplaced.length ? "Unplaced contigs (kept as they are)" : "";
  fillTable($("#ra-table3", root), [
    { label: "Contig", value: (r) => r.contig },
    { label: "Length", num: true, value: (r) => fmt(r.length) },
  ], [...unplaced].sort((a, b) => Number(b.length) - Number(a.length)), { id: "refasm-unplaced", browse,
    locus: (r) => ({ chr: r.contig, start: 1, end: Number(r.length) || 1, pad: 0 }) });
}

// --- the workflow -----------------------------------------------------------------------
const CONSENSUS_OUTPUTS = [
  { suffix: ".consensus.fasta", label: "Consensus genome (FASTA)", primary: true },
  { suffix: ".bam", label: "Reads mapped to the reference (BAM)" },
  { suffix: ".bam.bai", label: "BAM index" },
  { suffix: ".contigs.tsv", label: "Per reference sequence (TSV)" },
  { suffix: ".depth.tsv", label: "Depth along the reference (TSV)" },
  { suffix: ".changes.tsv", label: "Differences from the reference (TSV)" },
  { suffix: ".changes.bed", label: "Differences and uncalled regions (BED)" },
  { suffix: ".summary.tsv", label: "Summary (TSV)" },
  { name: "reference.fa", label: "Reference as used (FASTA)" },
  { name: "refasm.log", label: "Full log" },
];
const SCAFFOLD_OUTPUTS = [
  { suffix: ".scaffolds.fasta", label: "Scaffolds (FASTA)", primary: true },
  { suffix: ".scaffolds.agp", label: "Scaffold layout (AGP)" },
  { suffix: ".placement.tsv", label: "Placed contigs (TSV)" },
  { suffix: ".unplaced.tsv", label: "Unplaced contigs (TSV)" },
  { suffix: ".scaffolds.tsv", label: "Per scaffold (TSV)" },
  { suffix: ".placement.bed", label: "Contigs on the scaffolds (BED)" },
  { suffix: ".summary.tsv", label: "Summary (TSV)" },
  { suffix: ".ragtag.stats", label: "RagTag statistics" },
  { suffix: ".corrected.fa", label: "Contigs after correction (FASTA)" },
  { suffix: ".corrected.agp", label: "Where contigs were broken (AGP)" },
  { name: "ragtag.scaffold.asm.paf", label: "Contig alignments (PAF)" },
  { name: "refasm.log", label: "Full log" },
];

export const refasm = {
  id: "ref-asm",
  name: "Reference-guided assembly",
  sub: "minimap2 · bwa · samtools consensus · RagTag",
  template: "tpl-refasm",
  busyLabel: "Assembling…",
  againLabel: "Run again",
  addHint: "Add a reference genome and reads or contigs to start",
  tools: {
    perl: { base: "vendor/perl/perl", spawn: true, preload: [PERL_LIB, PACKAGE] },
    "refasm-consensus": { runner: "perl", path: "/opt/refasm/bin/refasm-consensus" },
    minimap2: "vendor/refasm/minimap2",
    "refasm-depth": "vendor/refasm/refasm-depth",
    bwa: "vendor/snippy/bwa",
    samtools: "vendor/snippy/samtools",
  },
  example: null,
  stages: [
    { id: "prepare", label: "prepare" },
    { id: "map", label: "align to the reference" },
    { id: "build", label: "build the genome" },
    { id: "tables", label: "summarise" },
  ],
  stageFromLine(line) {
    const m = /=== step: (\w+)/.exec(line);
    if (m) return { reference: "prepare", map: "map", correct: "map", scaffold: "map", consensus: "build", tables: "tables" }[m[1]] || null;
    if (/Loading Python/.test(line)) return "prepare";
    if (/Ordering and orienting query sequences/.test(line)) return "build";
    return null;
  },
  // The one output ending in .fasta is the genome (<sample>.consensus.fasta or
  // <sample>.scaffolds.fasta); the download list is per mode (listOutputs).
  outputs: [{ suffix: ".fasta", label: "Genome (FASTA)", primary: true }],
  listOutputs(outputs) {
    return Object.keys(outputs).some((k) => k.endsWith(".scaffolds.fasta")) ? SCAFFOLD_OUTPUTS : CONSENSUS_OUTPUTS;
  },
  // consensus: the reference, the reads on it and the differences;
  // scaffolds: the scaffolds with their contigs as a track
  browse: [{ name: "reference.fa" }, { suffix: ".bam" }, { suffix: ".bam.bai" }, { suffix: ".changes.bed" },
    { suffix: ".scaffolds.fasta" }, { suffix: ".placement.bed" }],

  setup(root) {
    const mode = $("#ra-mode", root);
    mode.addEventListener("change", () => { mode.dataset.user = "1"; showMode(root); describe(root, root.raFiles || []); });
    $("#ra-platform", root).addEventListener("change", (e) => { e.currentTarget.dataset.user = "1"; });
    $("#ra-name", root).addEventListener("input", (e) => { e.currentTarget.dataset.user = "1"; });
    $("#ref-pick", root).addEventListener("change", () => {
      fillDraft(root, classifyFiles((root.raFiles || []).map((f) => f.name)).fastas);
      describe(root, root.raFiles || []);
    });
    $("#ra-draft", root).addEventListener("change", () => describe(root, root.raFiles || []));
    showMode(root);
  },

  /** Mode, reference, read type and sample name from the files (what the user set stays). */
  async onFiles(files, root) {
    root.raFiles = files;
    const names = files.map((f) => f.name);
    const { fastas, reads } = classifyFiles(names);
    const mode = $("#ra-mode", root);
    const detected = detectMode(names);
    if (detected && !mode.dataset.user) mode.value = detected;

    // the reference: the name says so, else the FASTA with the fewest sequences
    const pick = $("#ref-pick", root);
    const prev = pick.value;
    pick.replaceChildren(...fastas.map((n) => new Option(n, n)));
    pick.disabled = !fastas.length;
    if (fastas.includes(prev)) pick.value = prev;
    else if (fastas.length) {
      let guess = fastas.find((n) => /ref/i.test(n));
      if (!guess && fastas.length > 1) {
        const counts = await Promise.all(fastas.map((n) => countSequences(files.find((f) => f.name === n))));
        if (root.raFiles !== files) return; // the files changed meanwhile
        guess = fastas[counts.indexOf(Math.min(...counts))];
      }
      pick.value = guess || fastas[0];
    }
    fillDraft(root, fastas);

    const platform = $("#ra-platform", root);
    if (reads.length && !platform.dataset.user) {
      const guess = pairReads(reads).pairs.length ? "illumina" : await guessPlatform(files.find((f) => f.name === reads[0]));
      if (root.raFiles !== files) return;
      platform.value = guess;
    }
    const name = $("#ra-name", root);
    if (!name.dataset.user) {
      const from = mode.value === "scaffold" ? $("#ra-draft", root).value : reads[0];
      name.value = from ? stem(from) : "";
    }
    showMode(root);
    describe(root, files);
  },

  buildEnv() {
    return { TMPDIR: "/tmp", HOME: "/work" };
  },

  /** What to run, from the form: { mode, ref, name, ... } (throws with what is missing). */
  plan(values, inputPaths) {
    const names = inputPaths.map((p) => p.split("/").pop());
    const { fastas, reads } = classifyFiles(names);
    const mode = values["ra-mode"] || detectMode(names);
    const refName = values["ref-pick"] || fastas[0];
    if (!refName) throw new Error("Add the reference genome as a FASTA file (.fasta, .fna, .fa).");
    const input = (n) => "/input/" + n;
    const threads = Math.max(1, Number(values.threads) || 1);
    if (mode === "scaffold") {
      const draft = values["ra-draft"] && values["ra-draft"] !== refName ? values["ra-draft"] : fastas.find((n) => n !== refName);
      if (!draft) throw new Error("Add the draft assembly (contigs, FASTA) as well as the reference.");
      return {
        mode, ref: input(refName), contigs: input(draft), name: values["ra-name"] || stem(draft), threads,
        correct: values["ra-correct"] === true, inferGaps: values["ra-infer-gaps"] === true,
        minUnique: Number(values["ra-min-unique"]) || 1000, minMapq: 10, minGrouping: 0.2,
      };
    }
    if (!reads.length) throw new Error("Add the reads as FASTQ files (.fastq or .fq, gzipped or not).");
    const platform = PLATFORMS[values["ra-platform"]] ? values["ra-platform"] : "illumina";
    const args = ["--ref", input(refName), "--outdir", OUT, "--name", values["ra-name"] || stem(reads[0]),
      "--platform", platform, "--cpus", String(threads)];
    if (PLATFORMS[platform].long) {
      for (const r of reads) args.push("--long", input(r));
    } else {
      const { pairs, singles } = pairReads(reads.map(input));
      for (const [r1, r2] of pairs) args.push("--pe", `${r1},${r2}`);
      for (const r of singles) args.push("--se", r);
    }
    if (Number(values["ra-mindepth"]) >= 1) args.push("--mindepth", String(Math.round(Number(values["ra-mindepth"]))));
    if (Number(values["ra-minmapq"]) > 0) args.push("--minmapq", String(Math.round(Number(values["ra-minmapq"]))));
    args.push("--indels", values["ra-indels"] === "ignore" ? "ignore" : "apply");
    args.push("--ambig", values["ra-ambig"] === "iupac" ? "iupac" : "n");
    if (values["ra-config"] && values["ra-config"] !== "auto") args.push("--config", values["ra-config"]);
    return { mode: "consensus", args };
  },

  async runOnPage({ files, inputPaths, values, onLine, env }) {
    const plan = this.plan(values, inputPaths);
    const logLines = [];
    const say = (line) => { logLines.push(line); onLine(line); };
    const result = plan.mode === "scaffold"
      ? await runScaffold(plan, files, say)
      : await runConsensus(plan, files, say, env);
    result.outputs["refasm.log"] = new Blob([logLines.join("\n") + "\n"]);
    return result;
  },

  async renderResults(root, outputs, ok) {
    const find = (suffix) => Object.keys(outputs).find((k) => k.endsWith(suffix));
    for (const id of ["#stats", "#ra-table", "#ra-table2", "#ra-table3", "#ra-plots"]) $(id, root).replaceChildren();
    for (const id of ["#ra-h1", "#ra-h2", "#ra-h3"]) $(id, root).textContent = "";
    const summary = find(".summary.tsv");
    if (!ok || !summary) {
      const verdict = $("#verdict", root);
      verdict.textContent = "No genome was produced. Check the log for details.";
      verdict.className = "verdict partial";
      return;
    }
    if (find(".scaffolds.fasta")) await renderScaffold(root, outputs, find);
    else await renderConsensus(root, outputs, find);
  },
};

/** Reads -> consensus: the Perl driver on the page; its output folder's files. */
async function runConsensus(plan, files, say, env) {
  const res = await runTool("refasm-consensus", plan.args, null, { files: [], dirs: ["/work"] }, files, say, env,
    { cwd: "/work", liveStdout: true });
  const outputs = {};
  for (const [path, data] of res.changed) {
    if (!path.startsWith(OUT + "/") || !data) continue;
    const name = path.slice(OUT.length + 1);
    if (name.includes("/") || name === "reference.fa.fai") continue; // (tmp/: the mapper's index)
    outputs[name] = blobOf(data);
  }
  return { code: res.code, outputs };
}

/** Contigs -> scaffolds: RagTag in a Pyodide worker; its tool runs are served here. */
function runScaffold(plan, files, say) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("../engine/refasm-worker.js", import.meta.url), { type: "module" });
    // The runner ends a run's tools on Stop but does not know this worker: end it
    // when the run is over (the page's "running" mark is cleared then).
    const watch = new MutationObserver(() => {
      if (!("running" in document.body.dataset)) finish(() => reject(new Error("Stopped")));
    });
    let over = false;
    function finish(settle) {
      if (over) return;
      over = true;
      watch.disconnect();
      worker.terminate();
      settle();
    }
    serveTools(worker, { inputs: files, onLine: say });
    worker.onmessage = (e) => {
      const m = e.data;
      if (m.type === "log") say(m.text);
      else if (m.type === "done") finish(() => resolve({ code: m.code, outputs: m.outputs }));
      else if (m.type === "error") finish(() => reject(new Error(m.message)));
    };
    worker.onerror = (e) => finish(() => reject(new Error("Worker error: " + e.message)));
    if ("running" in document.body.dataset) watch.observe(document.body, { attributes: true, attributeFilter: ["data-running"] });
    const { mode, ...args } = plan;
    worker.postMessage({ type: "run", files, args });
  });
}
