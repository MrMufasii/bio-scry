// Genome annotation with Bakta (light database).
import { chartsHost, figure, split, histogram } from "../ui/charts.js";
import { formatBp } from "../lib/assembly.js";

const $ = (sel, root) => root.querySelector(sel);

/** Counts from Bakta's summary (.txt): "Annotation:" section, "key: value" lines. */
export function parseBaktaSummary(text) {
  const out = { sequence: {}, annotation: {} };
  let section = null;
  for (const line of text.split("\n")) {
    if (/^Sequence\(s\):/.test(line)) section = "sequence";
    else if (/^Annotation:/.test(line)) section = "annotation";
    else if (/^\S.*:$/.test(line) && !/^(Sequence|Annotation)/.test(line)) section = null;
    const m = /^([^:]+):\s*(.+)$/.exec(line);
    if (m && section) out[section][m[1].trim()] = m[2].trim();
  }
  return out;
}

/** Bakta's feature table (.tsv): rows of { seq, type, start, stop, strand, locus, gene, product }. */
export function parseBaktaTsv(text, limit = Infinity) {
  const rows = [];
  for (const line of text.split("\n")) {
    if (!line || line.startsWith("#")) continue;
    const [seq, type, start, stop, strand, locus, gene, product] = line.split("\t");
    rows.push({ seq, type, start: Number(start), stop: Number(stop), strand, locus, gene, product });
    if (rows.length >= limit) break;
  }
  return rows;
}

const FASTA_RE = /\.(fasta|fna|fa|fas|fsa)(\.gz)?$/i;

export const bakta = {
  id: "annotate",
  name: "Annotation",
  sub: "Bakta",
  template: "tpl-bakta",
  worker: "js/engine/bakta-worker.js",
  busyLabel: "Annotating…",
  againLabel: "Annotate again",
  addHint: "Add a genome to start",
  tools: {
    aragorn: "vendor/bakta/aragorn",
    pilercr: "vendor/bakta/pilercr",
    cmscan: "vendor/bakta/cmscan",
    cmsearch: "vendor/bakta/cmsearch",
    diamond: "vendor/bakta/diamond",
    // tRNAscan-SE (Perl) in the WebAssembly Perl, with its own small C programs
    perl: {
      base: "vendor/perl/perl", spawn: true,
      preload: [{ url: "vendor/perl/perl-lib.zip", mount: "/opt/perl/lib/5.40.2" },
        { url: "vendor/trnascan/trnascan.zip", mount: "/opt/trnascan" }],
    },
    "tRNAscan-SE": { runner: "perl", path: "/opt/trnascan/bin/tRNAscan-SE" },
    eufindtRNA: "vendor/trnascan/eufindtRNA",
    "trnascan-1.4": "vendor/trnascan/trnascan-1.4",
    "covels-SE": "vendor/trnascan/covels-SE",
    "coves-SE": "vendor/trnascan/coves-SE",
    // oriC/oriT (blastn) and AMR genes: AMRFinderPlus runs blastp, hmmsearch and
    // its helpers; its directory holds placeholders for its existence checks
    blastn: "vendor/blast/blastn",
    blastp: "vendor/blast/blastp",
    hmmsearch: "vendor/bakta/hmmsearch",
    amrfinder: {
      base: "vendor/amrfinder/amrfinder", spawn: true,
      preload: [{ url: "vendor/amrfinder/amrfinder-bin.zip", mount: "/opt/amrfinder" }],
    },
    amr_report: "vendor/amrfinder/amr_report",
    fasta_check: "vendor/amrfinder/fasta_check",
    fasta_extract: "vendor/amrfinder/fasta_extract",
    fasta2parts: "vendor/amrfinder/fasta2parts",
    gff_check: "vendor/amrfinder/gff_check",
    dna_mutation: "vendor/amrfinder/dna_mutation",
    disruption2genesymbol: "vendor/amrfinder/disruption2genesymbol",
  },
  python: {
    packages: [{ url: "vendor/bakta/bakta-py.zip", extractDir: "/opt/bakta" }],
    // Helper Pythons run Bakta's process pools (sORF overlap filter): they need
    // what bakta.features.s_orf imports (Biopython, pyhmmer).
    helperSetup: `
sys.path[:0] = ["/opt/bakta"]
import types
psutil = types.ModuleType("psutil")  # pyhmmer asks it for the CPU count (as in bakta-worker.js)
psutil.cpu_count = lambda logical=True: 1
sys.modules["psutil"] = psutil
import js, pyodide_js
from pyodide.http import pyfetch
_root = str(js.bioRoot)
_wheels = await (await pyfetch(_root + "vendor/bakta/wheels.json")).json()
await pyodide_js.loadPackage(["biopython"] + [_root + "vendor/bakta/wheels/" + w for w in _wheels if w.startswith("pyhmmer")])
`,
  },
  // Bakta's light database v6.0 (Zenodo 10.5281/zenodo.14916843), kept in the
  // browser's storage. Installed from the unpacked db-light folder, or from a
  // mirror when one is configured (manifest.json; see tools/bakta/make-db-mirror.sh).
  data: {
    name: "bakta-db-light-6.0",
    version: "6.0 light",
    bytes: 3994877552,
    mirror: globalThis.BENCHTOP_CONFIG?.baktaDbMirror || "vendor/bakta-db-light",
    // The light DB v6.0 carries AMRFinderPlus database 2024-12-18.1; AMRFinderPlus
    // 4.2.7 needs 2025-09-22.2 or newer (Bakta's docs: run amrfinder_update). A
    // current one, indexed (tools/amrfinder/make-db.sh), replaces it here.
    extras: [{
      name: "amrfinderplus-db-2026-10-29.1",
      label: "AMRFinderPlus database 2026-10-29.1",
      mount: "amrfinderplus-db/latest",
      mirror: globalThis.BENCHTOP_CONFIG?.amrDbMirror || "vendor/amrfinderplus-db",
    }],
    check(paths) {
      for (const need of ["bakta.db", "version.json", "pscc.dmnd", "rRNA.i1m"]) {
        if (!paths.includes(need)) {
          throw new Error(`That folder is not Bakta's db-light database (no ${need}). ` +
            "Pick the folder named db-light from the unpacked download.");
        }
      }
    },
  },
  example: {
    url: "vendor/examples/GCF_000008865.2.fna.gz",
    name: "GCF_000008865.2.fna.gz",
    settings: { genus: "Escherichia", species: "coli", strain: "O157:H7 Sakai", complete: true },
  },
  stages: [
    { id: "setup", label: "read genome" },
    { id: "rna", label: "RNA genes + CRISPR" },
    { id: "cds", label: "protein genes" },
    { id: "sorf", label: "small ORFs + gaps" },
    { id: "finish", label: "refine + label" },
    { id: "export", label: "write files" },
  ],
  stageFor(name) {
    if (/^(Parse genome|Start annotation)/.test(name)) return "setup";
    if (/^predict (tRNA|tmRNA|rRNA|ncRNA|CRISPR)/.test(name)) return "rna";
    if (/CDS/.test(name)) return "cds";
    if (/sORF|gaps|ori/.test(name)) return "sorf";
    if (/^(apply|select|improve)/.test(name)) return "finish";
    if (/^Export/.test(name)) return "export";
    return name;
  },
  outputs: [
    { suffix: ".gbff", label: "GenBank (.gbff)", primary: true },
    { suffix: ".gff3", label: "GFF3" },
    { suffix: ".embl", label: "EMBL" },
    { suffix: ".tsv", label: "Feature table (TSV)" },
    { suffix: ".faa", label: "Proteins (FASTA)" },
    { suffix: ".ffn", label: "Gene sequences (FASTA)" },
    { suffix: ".json", label: "Full results (JSON)" },
    { suffix: ".svg", label: "Genome plot (SVG)" },
    { suffix: ".txt", label: "Summary" },
  ],
  browse: [{ suffix: ".fna" }, { suffix: ".gff3" }],

  buildEnv() {
    return {};
  },

  /** bakta arguments (database, temp and output directories fixed by the worker). */
  buildArgs(values, inputPaths) {
    const genome = inputPaths.find((p) => FASTA_RE.test(p)) || inputPaths[0];
    const base = genome.split("/").pop().replace(FASTA_RE, "").replace(/[^A-Za-z0-9_.-]/g, "_") || "genome";
    const args = ["--db", "/db", "--tmp-dir", "/work/tmp",
      "-o", "/work/out", "--prefix", base, "-t", String(values.threads)];
    if (values.genus) args.push("--genus", values.genus);
    if (values.species) args.push("--species", values.species);
    if (values.strain) args.push("--strain", values.strain);
    if (values["locus-tag"]) args.push("--locus-tag", values["locus-tag"]);
    if (values.complete) args.push("--complete");
    if (values["translation-table"] && values["translation-table"] !== "11") {
      args.push("--translation-table", values["translation-table"]);
    }
    if (values["keep-headers"]) args.push("--keep-contig-headers");
    args.push(genome);
    return args;
  },

  /** Summary, genome plot and feature table. */
  async renderResults(root, outputs, ok, { outputName }) {
    const verdict = $("#verdict", root);
    const txt = outputName({ suffix: ".txt" });
    if (!ok || !txt) {
      verdict.textContent = "No annotation was produced. Check the log for details.";
      verdict.className = "verdict partial";
      $("#stats", root).replaceChildren();
      $("#feature-table", root).replaceChildren();
      $("#genome-plot", root).hidden = true;
      return;
    }
    const sum = parseBaktaSummary(await outputs[txt].text());
    const a = sum.annotation;
    const n = (k) => Number(a[k] || 0);
    verdict.className = "verdict";
    verdict.textContent = `${n("CDSs").toLocaleString()} protein-coding genes, ` +
      `${n("tRNAs")} tRNAs, ${n("rRNAs")} rRNAs, ${n("ncRNAs")} ncRNAs` +
      (n("CRISPR arrays") ? `, ${n("CRISPR arrays")} CRISPR array${n("CRISPR arrays") === 1 ? "" : "s"}` : "") + ".";

    // Hand the proteins, GFF3 and genome to the AMR and virulence workflow
    const amrFiles = [".faa", ".gff3", ".fna"].map((suffix) => outputName({ suffix })).filter(Boolean);
    root.querySelector("#to-amr")?.remove();
    if (amrFiles.length === 3 && globalThis.bioOpenWith) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "link";
      btn.id = "to-amr";
      btn.textContent = "Screen this genome for resistance and virulence genes →";
      btn.addEventListener("click", async () => {
        const gbff = outputName({ suffix: ".gbff" });
        const head = gbff ? await outputs[gbff].slice(0, 8192).text() : "";
        const organism = (/^\s+ORGANISM\s+(.+)$/m.exec(head) || [])[1] || "";
        const { guessOrganism } = await import("./amr.js");
        globalThis.bioOpenWith("amr", amrFiles.map((n) => new File([outputs[n]], n)),
          { "bakta-organism": guessOrganism(organism) });
      });
      verdict.after(btn);
    }

    const stat = (label, v, unit = "") => `<div><dt>${label}</dt><dd>${v}<small>${unit}</small></dd></div>`;
    const len = Number(sum.sequence.Length || 0);
    $("#stats", root).innerHTML = [
      len ? stat("Genome", ...formatBp(len)) : "",
      stat("GC", sum.sequence.GC || "–", "%"),
      stat("Protein genes", n("CDSs").toLocaleString()),
      stat("Hypothetical", n("hypotheticals").toLocaleString()),
      stat("tRNA", n("tRNAs")),
      stat("rRNA · tmRNA", `${n("rRNAs")} · ${n("tmRNAs")}`),
      stat("ncRNA", `${n("ncRNAs")}`),
      stat("CRISPR arrays", n("CRISPR arrays")),
      stat("Small ORFs", n("sORFs")),
    ].join("");

    const fig = $("#genome-plot", root);
    const svg = outputName({ suffix: ".svg" });
    fig.hidden = !svg;
    if (svg) $("img", fig).src = URL.createObjectURL(new Blob([outputs[svg]], { type: "image/svg+xml" }));

    const tsv = outputName({ suffix: ".tsv" });
    const table = $("#feature-table", root);
    table.innerHTML = `<thead><tr><th>Locus</th><th>Type</th><th class="num">Start</th><th class="num">End</th>
      <th>Gene</th><th>Product</th></tr></thead>`;
    const charts = chartsHost(root, $("#stats", root));
    charts.hidden = true;
    if (!tsv) return;
    const SHOWN = 400;
    const text = await outputs[tsv].text();
    const every = parseBaktaTsv(text);
    const rows = every.slice(0, SHOWN + 1);
    const cds = every.filter((r) => r.type === "cds");
    if (cds.length >= 20) {
      const hypo = cds.filter((r) => /hypothetical/i.test(r.product || "")).length;
      const named = cds.filter((r) => r.gene).length;
      charts.hidden = false;
      charts.append(
        figure("What the protein genes are", split([
          { label: "named gene", value: named, cls: "s1" },
          { label: "known product, no gene name", value: cds.length - hypo - cds.filter((r) => r.gene && !/hypothetical/i.test(r.product || "")).length, cls: "s2" },
          { label: "hypothetical", value: hypo, cls: "s0" }]),
        "Hypothetical proteins have no match with a known function. A high share is usual for poorly studied species, and for the light database."),
        figure("Protein lengths", histogram(cds.map((r) => Math.round((r.stop - r.start + 1) / 3)), { bins: 40, range: [0, 1200], xLabel: "Amino acids", xFmt: (v) => v.toLocaleString(), label: "Protein lengths" }),
          "Most bacterial proteins are 100 to 500 amino acids long. A pile-up of very short ones can mean a fragmented assembly or frameshifts from sequencing errors."));
    }
    const tbody = document.createElement("tbody");
    for (const r of rows.slice(0, SHOWN)) {
      const tr = document.createElement("tr");
      tr.innerHTML = `<td></td><td></td><td class="num"></td><td class="num"></td><td class="gene"></td><td class="product"></td>`;
      const td = tr.children;
      td[0].textContent = r.locus || "";
      td[1].textContent = r.type;
      td[2].textContent = r.start.toLocaleString();
      td[3].textContent = r.stop.toLocaleString();
      td[4].textContent = r.gene || "";
      td[5].textContent = r.product || "";
      if (/hypothetical/i.test(r.product || "")) td[5].classList.add("hypo");
      tbody.append(tr);
    }
    if (rows.length > SHOWN) {
      const total = text.split("\n").filter((l) => l && !l.startsWith("#")).length;
      const tr = document.createElement("tr");
      tr.innerHTML = `<td colspan="6" class="more"></td>`;
      tr.firstChild.textContent = `…and ${(total - SHOWN).toLocaleString()} more features (all are in the downloads)`;
      tbody.append(tr);
    }
    table.append(tbody);
  },
};

// Helper Pythons also run the split hmmsearch jobs (tools/bakta/accel/bakta_fast.py):
// they read the HMM files, so the database is mounted at /db in each of them too.
const HELPER_DB = { name: bakta.data.name,
  extras: (bakta.data.extras || []).map(({ name, mount }) => ({ name, mount })) };
bakta.python.helperSetup += `
from pyodide.code import run_js
_dbmount = await run_js(f'import("{_root}js/engine/dbmount.js")')
await _dbmount.mountData(pyodide_js.FS, js.JSON.parse(${JSON.stringify(JSON.stringify(HELPER_DB))}), "/db")
`;
