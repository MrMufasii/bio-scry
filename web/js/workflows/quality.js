// Assembly quality: completeness and contamination with CheckM 1.2.10 (marker
// genes: prodigal, HMMER; lineage placement: pplacer), and QUAST's assembly
// metrics (N50, L50, GC, largest contig, ...; web/js/lib/quast.js).
//
// Marker sets:
//   domain Bacteria / Archaea   CheckM's taxonomy_wf with the domain's marker set
//                               (no tree placement; the default, light)
//   a named taxon               taxonomy_wf with that taxon's set (e.g. genus Escherichia)
//   lineage-specific (Advanced) lineage_wf --reduced_tree: places each genome in
//                               CheckM's reduced reference tree with pplacer and
//                               picks the marker set of its lineage; pplacer needs
//                               about 14 GB of memory (CheckM's full tree, ~40 GB,
//                               is not offered)
import { chartsHost, figure, gauge } from "../ui/charts.js";
import { formatBp } from "../lib/assembly.js";

const $ = (sel, root) => root.querySelector(sel);

/** Rows of a TSV with a header: [{column: value}]. */
function parseTsv(text) {
  const [head, ...rows] = text.split("\n").filter(Boolean).map((l) => l.split("\t"));
  return rows.map((r) => Object.fromEntries(head.map((h, i) => [h, r[i]])));
}

export const quality = {
  id: "quality",
  name: "Assembly quality",
  sub: "CheckM · QUAST metrics",
  template: "tpl-quality",
  worker: "js/engine/checkm-worker.js",
  busyLabel: "Checking…",
  againLabel: "Check again",
  addHint: "Add one or more genome assemblies",
  tools: {
    prodigal: "vendor/checkm/prodigal",
    hmmsearch: "vendor/checkm/hmmsearch",
    hmmfetch: "vendor/checkm/hmmfetch",
    hmmalign: "vendor/checkm/hmmalign",
    pplacer: "vendor/checkm/pplacer",
    guppy: "vendor/checkm/guppy",
  },
  // CheckM's data (checkm_data_2015_01_16), only the files these workflows read
  // (tools/checkm/make-db.sh; the full reference tree is left out).
  data: {
    name: "checkm-data-2015-01-16",
    version: "2015-01-16 (reduced tree)",
    bytes: 1423039572,
    mirror: globalThis.BENCHTOP_CONFIG?.checkmDbMirror || "vendor/checkm/db",
    check(paths) {
      for (const need of ["taxon_marker_sets.tsv", "selected_marker_sets.tsv", "hmms/checkm.hmm", "hmms/phylo.hmm"]) {
        if (!paths.includes(need)) {
          throw new Error(`That folder is not CheckM's data (no ${need}). ` +
            "Pick the folder made by tools/checkm/make-db.sh, or the unpacked checkm_data folder.");
        }
      }
    },
  },
  example: null,
  stages: [
    { id: "quast", label: "assembly metrics" },
    { id: "tree", label: "place in tree" },
    { id: "lineage_set", label: "choose markers" },
    { id: "analyze", label: "find marker genes" },
    { id: "qa", label: "completeness" },
  ],
  stageFor(name) {
    if (name === "taxon_set") return "lineage_set";
    if (name === "tree_qa") return "tree";
    return name;
  },
  outputs: [
    { name: "quality.tsv", label: "Quality summary (TSV)", primary: true },
    { name: "checkm.tsv", label: "CheckM results (TSV)" },
    { name: "quast-report.tsv", label: "Assembly metrics, QUAST report.tsv" },
    { name: "marker_gene_stats.tsv", label: "Marker genes found (per genome)" },
    { name: "bin_stats_ext.tsv", label: "CheckM statistics (per genome)" },
    { name: "checkm-tree.tre", label: "Reference tree with genomes placed (Newick)" },
    { name: "checkm.log", label: "CheckM log" },
  ],

  buildEnv() {
    return {};
  },

  /** The CheckM command (the worker writes the genomes to /work/bins/<name>.fna). */
  buildArgs(values) {
    const common = ["-t", String(values.threads), "-x", "fna", "--tab_table", "-f", "/work/checkm.tsv"];
    if (values.lineage) {
      return ["lineage_wf", "--reduced_tree", ...common, "/work/bins", "/work/out"];
    }
    let rank = "domain", taxon = "Bacteria";
    if (values.markers === "archaea") taxon = "Archaea";
    if (values.markers === "taxon") {
      rank = values["taxon-rank"];
      taxon = values["taxon-name"]; // CheckM reports an unknown name (checkm taxon_list)
    }
    return ["taxonomy_wf", ...common, rank, taxon, "/work/bins", "/work/out"];
  },

  async renderResults(root, outputs, ok) {
    const verdict = $("#verdict", root);
    const table = $("#quality-table", root);
    table.replaceChildren();
    if (!ok || !outputs["quality.tsv"]) {
      verdict.textContent = "CheckM did not finish. Check the log for details.";
      verdict.className = "verdict partial";
      return;
    }
    const rows = parseTsv(await outputs["quality.tsv"].text());
    const charts = chartsHost(root, verdict.closest(".results-head"));
    for (const r of rows.slice(0, 12)) {
      const comp = Number(r.Completeness), cont = Number(r.Contamination);
      if (Number.isNaN(comp)) continue;
      const box = document.createElement("div");
      box.className = "gauges";
      box.append(gauge("Completeness", comp, { limit: 90, want: "above" }), gauge("Contamination", cont, { max: Math.max(10, Math.ceil(cont)), limit: 5, want: "below" }));
      charts.append(figure(rows.length > 1 ? r.Genome : "Completeness and contamination", box,
        "Share of the marker genes expected for this lineage that were found once (completeness) and more than once (contamination). The marks are the usual limits for a high-quality genome."));
    }
    charts.hidden = !charts.children.length;
    // CheckM's guide: >90% complete and <5% contaminated is high quality (MIMAG)
    const high = rows.filter((r) => Number(r.Completeness) > 90 && Number(r.Contamination) < 5).length;
    verdict.className = high === rows.length ? "verdict" : "verdict partial";
    verdict.textContent = `${high} of ${rows.length} genome${rows.length === 1 ? "" : "s"} ` +
      "over 90% complete with under 5% contamination.";
    table.innerHTML = `<thead><tr><th>Genome</th><th>Marker set</th><th class="num">Completeness</th>
      <th class="num">Contamination</th><th class="num">Heterogeneity</th><th class="num">Contigs</th>
      <th class="num">Length</th><th class="num">N50</th><th class="num">L50</th><th class="num">Largest</th>
      <th class="num">GC</th></tr></thead>`;
    const tb = table.createTBody();
    const bp = (v) => (v === "-" ? "–" : formatBp(Number(v)).join(" "));
    for (const r of rows) {
      const tr = tb.insertRow();
      const cells = [r.Genome, r["Marker lineage"], r.Completeness + "%", r.Contamination + "%",
        r["Strain heterogeneity"] + "%", r["# contigs"], bp(r["Total length"]), bp(r.N50), r.L50,
        bp(r["Largest contig"]), r["GC (%)"] === "-" ? "–" : r["GC (%)"] + "%"];
      cells.forEach((v, i) => {
        const td = tr.insertCell();
        td.textContent = v;
        if (i >= 2) td.className = "num";
      });
      if (Number(r.Completeness) <= 90 || Number(r.Contamination) >= 5) tr.className = "flag";
    }
  },
};
