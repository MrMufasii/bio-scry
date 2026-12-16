// Plasmids: MOB-suite 3.1.9. mob_recon sorts an assembly's contigs into chromosome
// and plasmids (grouped by MOB-suite's plasmid clusters) and types each plasmid;
// mob_typer types sequences that are already plasmids. Typing: replicon, relaxase,
// mate-pair formation (MPF) and oriT; predicted mobility; nearest known plasmid
// (Mash) and host range. MOB-suite (Python) runs in Pyodide; BLAST+ and Mash are
// WebAssembly. Database: MOB-suite's (Zenodo 10304948) as tools/mobsuite/make-db.sh
// prepares it, in the browser's storage.
import { chartsHost, figure, split, bars, shortBp } from "../ui/charts.js";
import { dataTable } from "../ui/table.js";

const $ = (sel, root) => root.querySelector(sel);
const FASTA_RE = /\.(fasta|fna|fa|fas|fsa|ffn)$/i;
const OUT = "/work/out";

const baseName = (p) => p.split("/").pop().replace(FASTA_RE, "").replace(/[^A-Za-z0-9_.-]/g, "_") || "genome";

/** A MOB-suite report (TSV with a header line) as objects. */
export function parseReport(text) {
  const lines = text.split("\n").filter((l) => l.length);
  if (!lines.length) return [];
  const head = lines[0].split("\t");
  return lines.slice(1).map((l) => {
    const v = l.split("\t");
    return Object.fromEntries(head.map((h, i) => [h, v[i] ?? ""]));
  });
}

const dash = (v) => (v && v !== "-" && v !== "nan" ? v : "");
/** The contig's name in the assembly (its FASTA header's first word). */
const contigName = (c) => String(c.contig_id || "").split(" ")[0];

/** mob_recon's contig assignments of a run: [{ genome, row }] (genome: the folder of its report). */
export async function contigAssignments(outputs) {
  const out = [];
  for (const n of Object.keys(outputs).filter((x) => x.endsWith("contig_report.txt")).sort()) {
    for (const row of parseReport(await outputs[n].text())) out.push({ genome: n.split("/")[0], row });
  }
  return out;
}
/** The genome name a run gives an input file (its folder of results). */
export const genomeNameOf = (fileName) => baseName(fileName);

export const plasmids = {
  id: "plasmids",
  name: "Plasmids",
  sub: "MOB-suite",
  template: "tpl-plasmids",
  worker: "js/engine/mobsuite-worker.js",
  busyLabel: "Finding plasmids…",
  againLabel: "Run again",
  addHint: "Add a genome assembly to start",
  tools: {
    blastn: "vendor/blast/blastn",
    tblastn: "vendor/blast/tblastn",
    makeblastdb: "vendor/blast/makeblastdb",
    mash: "vendor/mash/mash",
  },
  // MOB-suite's database (Zenodo 10.5281/zenodo.10304948) with the BLAST and Mash
  // databases mob_init builds, and the taxonomy MOB-suite can look up; 0.62 GB.
  data: {
    name: "mobsuite-db-10304948",
    version: "Zenodo 10304948 (2023-12-08)",
    bytes: 621000000,
    mirror: globalThis.BENCHTOP_CONFIG?.mobsuiteDbMirror || "vendor/mobsuite-db",
    check(paths) {
      for (const need of ["clusters.txt", "ncbi_plasmid_full_seqs.fas.nsq", "ncbi_plasmid_full_seqs.fas.msh", "taxa.sqlite"]) {
        if (!paths.includes(need)) {
          throw new Error(`That folder is not a prepared MOB-suite database (no ${need}). ` +
            "Choose the folder made by tools/mobsuite/make-db.sh (mobsuite-db/web).");
        }
      }
    },
  },
  example: null,
  stages: [
    { id: "markers", label: "replicons, relaxases, MPF, oriT" },
    { id: "repeats", label: "repetitive elements" },
    { id: "reference", label: "match known plasmids" },
    { id: "assign", label: "group contigs" },
    { id: "report", label: "type + report" },
  ],
  stageFor(name) {
    if (/^(Writing cleaned|Running Mob-typer|Blasting (replicon|relaxase|MPF|orit))/.test(name)) return "markers";
    if (/repetitive/.test(name)) return "repeats";
    if (/reference/.test(name)) return "reference";
    if (/Assigning/.test(name)) return "assign";
    return "report";
  },
  outputs: [{ suffix: ".txt", label: "Reports", primary: true }],

  /** Every report and FASTA MOB-suite wrote, per genome. */
  listOutputs(outputs) {
    const label = (n) => {
      const f = n.split("/").pop();
      if (f === "contig_report.txt") return "Contig assignments";
      if (f === "mobtyper_results.txt") return "Plasmid typing (MOB-typer)";
      if (f === "chromosome.fasta") return "Chromosome contigs (FASTA)";
      if (f.startsWith("plasmid_")) return `Plasmid ${f.slice(8, -6)} (FASTA)`;
      if (f.startsWith("mge")) return "Mobile elements";
      if (f.startsWith("biomarkers")) return "Marker BLAST hits";
      return f;
    };
    const rank = (n) => ["mobtyper_results.txt", "contig_report.txt"].indexOf(n.split("/").pop());
    return Object.keys(outputs).sort((a, b) => (rank(b) - rank(a)) || a.localeCompare(b))
      .map((n) => ({ name: n, label: label(n), primary: n.endsWith("mobtyper_results.txt") }));
  },

  buildEnv() {
    return {};
  },

  /** { program, argv[] }: one MOB-suite run per input file. */
  buildArgs(values, inputPaths) {
    const fastas = inputPaths.filter((p) => FASTA_RE.test(p));
    const inputs = fastas.length ? fastas : inputPaths;
    const threads = String(values.threads);
    if (values.mode === "typer") {
      return {
        program: "mob_typer",
        argv: inputs.map((p) => {
          const b = baseName(p);
          return ["-i", p, "-d", "/db", "-n", threads, "-o", `${OUT}/${b}/mobtyper_results.txt`,
            "-a", `/work/tmp/${b}`, "--mge_report_file", `${OUT}/${b}/mge.report.txt`,
            "--biomarker_report_file", `${OUT}/${b}/biomarkers.blast.txt`, ...(values.multi ? ["--multi"] : [])];
        }),
      };
    }
    return {
      program: "mob_recon",
      argv: inputs.map((p) => ["-i", p, "-d", "/db", "-n", threads, "-o", `${OUT}/${baseName(p)}`, "--force",
        ...(values.circular ? ["-c"] : [])]),
    };
  },

  async renderResults(root, outputs, ok) {
    const verdict = $("#verdict", root);
    const ptable = $("#plasmid-table", root);
    const ctable = $("#contig-table", root);
    ptable.replaceChildren();
    ctable.replaceChildren();
    const names = Object.keys(outputs);
    const typed = [];
    for (const n of names.filter((x) => x.endsWith("mobtyper_results.txt")).sort()) {
      for (const r of parseReport(await outputs[n].text())) typed.push({ genome: n.split("/")[0], ...r });
    }
    const contigs = [];
    const genomeOf = new Map(); // row -> the genome it is of
    for (const n of names.filter((x) => x.endsWith("contig_report.txt")).sort()) {
      for (const r of parseReport(await outputs[n].text())) { contigs.push(r); genomeOf.set(r, n.split("/")[0]); }
    }
    if (!ok && !typed.length && !contigs.length) {
      verdict.textContent = "MOB-suite did not finish. Check the log for details.";
      verdict.className = "verdict partial";
      return;
    }
    const genomes = new Set(names.map((n) => n.split("/")[0]));
    const mobile = typed.filter((r) => r.predicted_mobility !== "non-mobilizable").length;
    verdict.className = "verdict";
    verdict.textContent = typed.length
      ? `${typed.length} plasmid${typed.length === 1 ? "" : "s"}` +
        (genomes.size > 1 ? ` in ${genomes.size} genomes` : "") +
        `; ${mobile} predicted conjugative or mobilizable.`
      : "No plasmids found.";

    const charts = chartsHost(root, verdict.closest(".results-head"));
    if (typed.length) {
      const dashed = (v) => (v && v !== "-" ? v : "");
      charts.append(figure("Plasmids by size", bars(typed.map((r) => ({ label: (genomes.size > 1 ? r.genome + " " : "") + r.sample_id.split(":").pop(), mono: true, value: Number(r.size) || 0,
        text: shortBp(Number(r.size) || 0), note: [dashed(r["rep_type(s)"]).replaceAll(",", ", "), r.predicted_mobility].filter(Boolean).join(" · "),
        cls: r.predicted_mobility === "conjugative" ? "s1" : r.predicted_mobility === "mobilizable" ? "s2" : "s0" })).sort((a, b) => b.value - a.value)),
      "Conjugative plasmids (accent) can move themselves to another cell; mobilizable ones need a helper; the rest stay put."));
    }
    const chrom = contigs.filter((c) => c.molecule_type === "chromosome").reduce((a, c) => a + Number(c.size || 0), 0);
    const plas = contigs.filter((c) => c.molecule_type === "plasmid").reduce((a, c) => a + Number(c.size || 0), 0);
    if (chrom && plas) {
      charts.append(figure("Where the sequence went", split([{ label: "chromosome", value: chrom, cls: "s0" }, { label: "plasmids", value: plas, cls: "s1" }], { format: shortBp }),
        "Contigs are assigned by their similarity to known plasmids and by replicon and relaxase genes. Small unassigned contigs stay with the chromosome."));
    }
    charts.hidden = !charts.children.length;

    // Plasmids
    if (typed.length) {
      // contigs of each reconstructed plasmid (mob_recon), by genome and cluster
      const members = {};
      for (const c of contigs) {
        if (c.molecule_type !== "plasmid") continue;
        (members[`${c.sample_id}:${c.primary_cluster_id}`] ||= []).push(c.contig_id);
      }
      ptable.innerHTML = `<thead><tr><th>Plasmid</th><th class="num">Size</th><th>Contigs</th>
        <th>Replicon</th><th>Relaxase</th><th>MPF</th><th>Mobility</th>
        <th>Nearest known plasmid</th><th>Host range</th></tr></thead>`;
      const tb = ptable.createTBody();
      for (const r of typed) {
        const tr = tb.insertRow();
        const cell = (text, cls) => {
          const td = tr.insertCell();
          td.textContent = text;
          if (cls) td.className = cls;
          return td;
        };
        cell(r.sample_id, "id");
        cell(Number(r.size).toLocaleString() + " bp", "num");
        const ids = members[r.sample_id] || [];
        cell(ids.length ? ids.map((c) => c.split(" ")[0]).join(", ") : r.num_contigs, "contigs");
        cell(dash(r["rep_type(s)"]).replaceAll(",", ", "));
        cell(dash(r["relaxase_type(s)"]).replaceAll(",", ", "));
        cell(dash(r.mpf_type));
        cell(r.predicted_mobility, "mobility " + r.predicted_mobility);
        const nn = cell("");
        if (dash(r.mash_nearest_neighbor)) {
          const a = document.createElement("a");
          a.href = "https://www.ncbi.nlm.nih.gov/nuccore/" + encodeURIComponent(r.mash_nearest_neighbor);
          a.target = "_blank";
          a.rel = "noopener";
          a.textContent = r.mash_nearest_neighbor;
          const small = document.createElement("small");
          small.textContent = ` d=${Number(r.mash_neighbor_distance).toFixed(4)} · ${dash(r.mash_neighbor_identification)}`;
          nn.append(a, small);
        }
        const host = dash(r.predicted_host_range_overall_name);
        cell(host ? `${host} (${r.predicted_host_range_overall_rank})` : "");
      }
    }

    // Contig assignments (mob_recon)
    $("#contig-section", root).hidden = !contigs.length;
    const canShow = (c) => !!(root.showInGenome && contigName(c) && root.showInGenome.can(genomeOf.get(c)));
    if (contigs.length) {
      dataTable(ctable, {
        id: "plasmid-contigs", label: "Contigs", rows: contigs, filter: "Filter contigs",
        columns: [
          { key: "contig_id", label: "Contig" },
          { key: "assigned", label: "Assigned to", value: (c) => (c.molecule_type === "plasmid" ? `plasmid ${c.primary_cluster_id}` : "chromosome"),
            cellCls: (c) => (c.molecule_type === "plasmid" ? "plasmid" : "chrom") },
          { key: "size", label: "Size", num: true, value: (c) => Number(c.size), text: (c) => Number(c.size).toLocaleString() },
          { key: "circularity_status", label: "Circular" },
          { key: "rep", label: "Replicon", value: (c) => dash(c["rep_type(s)"]) },
          { key: "relaxase", label: "Relaxase", value: (c) => dash(c["relaxase_type(s)"]) },
          { key: "note", label: "Note", value: (c) => dash(c.filtering_reason) },
        ],
        // the contig in its genome, when the assembly screened is still at hand
        ...(root.showInGenome ? {
          activate: (c) => { if (canShow(c)) root.showInGenome(genomeOf.get(c), { chr: contigName(c), start: 0, end: Number(c.size) || 1, exact: true, name: contigName(c), list: "plasmids" }); },
          activateLabel: "Show in genome", canActivate: (c) => canShow(c),
        } : {}),
        locus: (c) => (contigName(c) ? { chr: contigName(c), start: 1, end: Number(c.size) || 1, pad: 0 } : null),
        save: "plasmid-contigs.tsv", empty: "No contigs.", none: "No contig matches the filter.",
      });
    }
  },
};
