// Pan-genome: Panaroo 1.8.1. Takes the annotations of several genomes (GFF3 with the
// sequence embedded: Bakta's .gff3, Prokka's .gff), clusters their proteins with
// CD-HIT, builds a graph of gene families joined by their neighbours on the
// contigs, cleans annotation errors out of it (fragmented, mistranslated and missed
// genes) and reports which gene family is in which genome. Panaroo (Python) runs
// in Pyodide; CD-HIT is WebAssembly. Gene alignments (-a, needs MAFFT) are not run.
import { chartsHost, figure, split, bars } from "../ui/charts.js";

const $ = (sel, root) => root.querySelector(sel);
const GFF_RE = /\.gff3?$/i;
const OUT = "/work/out";
const SHOWN = 300;

/** summary_statistics.txt: { core, soft, shell, cloud, total }. */
export function parseSummary(text) {
  const out = { core: 0, soft: 0, shell: 0, cloud: 0, total: 0 };
  const key = { "Core genes": "core", "Soft core genes": "soft", "Shell genes": "shell", "Cloud genes": "cloud", "Total genes": "total" };
  for (const line of text.split("\n")) {
    const c = line.split("\t");
    if (key[c[0]]) out[key[c[0]]] = Number(c[c.length - 1]) || 0;
  }
  return out;
}

/** gene_presence_absence.Rtab: { genomes: string[], genes: [{ name, present: boolean[] }] }. */
export function parseRtab(text) {
  const lines = text.split("\n").filter((l) => l.length);
  const genomes = lines[0].split("\t").slice(1);
  return { genomes, genes: lines.slice(1).map((l) => {
    const c = l.split("\t");
    return { name: c[0], present: c.slice(1).map((v) => v !== "0") };
  }) };
}

export const pangenome = {
  id: "pangenome",
  name: "Pan-genome",
  sub: "Panaroo",
  template: "tpl-pangenome",
  worker: "js/engine/panaroo-worker.js",
  busyLabel: "Building the pan-genome…",
  againLabel: "Run again",
  addHint: "Add annotated genomes (GFF3) to start",
  tools: {
    "cd-hit": "vendor/panaroo/cd-hit",
    "cd-hit-est": "vendor/panaroo/cd-hit-est",
  },
  example: null,
  stages: [
    { id: "read", label: "read annotations" },
    { id: "cluster", label: "cluster proteins" },
    { id: "graph", label: "gene graph" },
    { id: "families", label: "merge gene families" },
    { id: "refind", label: "re-find missed genes" },
    { id: "write", label: "write results" },
  ],
  stageFor(name) {
    if (/^pre-processing/.test(name)) return "read";
    if (/^running cmd/.test(name)) return "cluster";
    if (/^(generating initial network|Processing paralogs)/.test(name)) return "graph";
    if (/^(trimming|refinding|collapse gene families with refound)/.test(name)) return "refind";
    if (/^collapse/.test(name)) return "families";
    return "write";
  },
  outputs: [
    { name: "gene_presence_absence.csv", label: "Gene presence and absence (CSV)", primary: true },
    { name: "gene_presence_absence.Rtab", label: "Presence/absence matrix (Rtab)" },
    { name: "gene_presence_absence_roary.csv", label: "Presence and absence, Roary's columns (CSV)" },
    { name: "summary_statistics.txt", label: "Core, shell and cloud counts" },
    { name: "pan_genome_reference.fa", label: "One sequence per gene family (FASTA)" },
    { name: "final_graph.gml", label: "Pan-genome graph (GML, for Cytoscape)" },
    { name: "struct_presence_absence.Rtab", label: "Gene order differences (Rtab)" },
    { name: "panaroo.log", label: "Log" },
  ],

  buildEnv() {
    return {};
  },

  /** Panaroo's arguments. Its defaults except --remove-invalid-genes (see the template). */
  buildArgs(values, inputPaths) {
    const gffs = inputPaths.filter((p) => GFF_RE.test(p));
    if (gffs.length < 2) throw new Error("Add the GFF3 annotation of at least two genomes.");
    const num = (v, def, name) => {
      const x = v === "" || v == null ? def : Number(v);
      if (!(x > 0 && x <= 1)) throw new Error(`${name} must be between 0 and 1.`);
      return String(x);
    };
    const mode = ["strict", "moderate", "sensitive"].includes(values.mode) ? values.mode : "strict";
    return ["-i", ...gffs, "-o", OUT, "--clean-mode", mode,
      "-c", num(values.identity, 0.98, "The identity threshold"),
      "--core_threshold", num(values.core, 0.95, "The core threshold"),
      "-t", String(values.threads), "--remove-invalid-genes"];
  },

  async renderResults(root, outputs, ok) {
    const verdict = $("#verdict", root);
    const table = $("#gene-table", root);
    const section = $("#gene-section", root);
    table.replaceChildren();
    section.hidden = true;
    if (!ok || !outputs["summary_statistics.txt"] || !outputs["gene_presence_absence.Rtab"]) {
      verdict.textContent = "Panaroo did not finish. Check the log for details.";
      verdict.className = "verdict partial";
      return;
    }
    const s = parseSummary(await outputs["summary_statistics.txt"].text());
    const { genomes, genes } = parseRtab(await outputs["gene_presence_absence.Rtab"].text());
    const n = genomes.length;
    const count = (g) => g.present.reduce((a, p) => a + (p ? 1 : 0), 0);
    const counts = genes.map(count);
    // the run's core threshold (the log starts with Panaroo's command line)
    const cmd = outputs["panaroo.log"] ? (await outputs["panaroo.log"].slice(0, 20000).text()).split("\n")[0] : "";
    const core = Number(/--core_threshold (\S+)/.exec(cmd)?.[1]) || 0.95;
    const atCore = counts.filter((c) => c >= core * n).length;
    verdict.className = "verdict";
    verdict.textContent = `${s.total.toLocaleString()} gene families in ${n} genomes: ` +
      `${s.core.toLocaleString()} core, ${s.soft.toLocaleString()} soft core, ` +
      `${s.shell.toLocaleString()} shell, ${s.cloud.toLocaleString()} cloud. ` +
      `${atCore.toLocaleString()} are in at least ${Math.round(core * 1000) / 10}% of the genomes (your core threshold).`;

    const charts = chartsHost(root, verdict.closest(".results-head"));
    charts.append(figure("Pan-genome", split([
      { label: "core", value: s.core, cls: "s1" }, { label: "soft core", value: s.soft, cls: "s2" },
      { label: "shell", value: s.shell, cls: "s0" }, { label: "cloud", value: s.cloud, cls: "s3" }]),
    "Panaroo's classes (summary_statistics.txt): core genes are in 99% of the genomes or more, soft core in 95 to 99%, shell in 15 to 95%, cloud in fewer than 15%."));
    const only = genomes.map((_, i) => genes.filter((g, k) => counts[k] === 1 && g.present[i]).length);
    charts.append(figure("Gene families per genome", bars(genomes.map((name, i) => ({
      label: name, mono: true, value: genes.filter((g) => g.present[i]).length,
      note: only[i] ? `${only[i].toLocaleString()} only here` : "", cls: "s1" }))),
    "Gene families found in each genome, and how many of them no other genome has."));
    if (n <= 40) {
      const by = Array.from({ length: n }, (_, i) => counts.filter((c) => c === i + 1).length);
      charts.append(figure("Shared by how many genomes", bars(by.map((v, i) => ({
        label: i + 1 === n ? `all ${n}` : String(i + 1), value: v, cls: i + 1 === n ? "s1" : "s0" }))),
      "Gene families by the number of genomes they are in."));
    }

    // Accessory genes (not in every genome), the most widely shared first
    const csv = outputs["gene_presence_absence.csv"] ? (await outputs["gene_presence_absence.csv"].text()).split("\n") : [];
    const product = new Map(csv.slice(1).filter(Boolean).map((l) => { const c = l.split(","); return [c[0], c[2] || ""]; }));
    const acc = genes.map((g, k) => ({ g, c: counts[k] })).filter((x) => x.c < n).sort((a, b) => b.c - a.c);
    section.hidden = !acc.length;
    if (!acc.length) return;
    $("h4", section).textContent = `Genes not in every genome (${acc.length.toLocaleString()})`;
    table.innerHTML = `<thead><tr><th>Gene family</th><th>Product</th><th class="num">Genomes</th><th>In</th></tr></thead>`;
    const tb = table.createTBody();
    for (const { g, c } of acc.slice(0, SHOWN)) {
      const tr = tb.insertRow();
      const cell = (text, cls) => { const td = tr.insertCell(); td.textContent = text; if (cls) td.className = cls; };
      cell(g.name, "id");
      cell((product.get(g.name) || "").split(";").filter(Boolean).slice(0, 2).join("; "));
      cell(`${c} of ${n}`, "num");
      const names = genomes.filter((_, i) => g.present[i]);
      cell(names.length <= 6 ? names.join(", ") : names.slice(0, 6).join(", ") + ` and ${names.length - 6} more`);
    }
    if (acc.length > SHOWN) {
      const tr = tb.insertRow();
      const td = tr.insertCell();
      td.colSpan = 4;
      td.className = "more";
      td.textContent = `…and ${(acc.length - SHOWN).toLocaleString()} more (all are in the downloads)`;
    }
  },
};
