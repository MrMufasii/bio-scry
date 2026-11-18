// Genome annotation with Bakta (light database).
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
  },
  python: {
    packages: [{ url: "vendor/bakta/bakta-py.zip", extractDir: "/opt/bakta" }],
  },
  // Bakta's light database v6.0 (Zenodo 10.5281/zenodo.14916843), kept in the
  // browser's storage. Installed from the unpacked db-light folder, or from a
  // mirror when one is configured (manifest.json; see tools/bakta/make-db-mirror.sh).
  data: {
    name: "bakta-db-light-6.0",
    version: "6.0 light",
    bytes: 3994877552,
    mirror: globalThis.BENCHTOP_CONFIG?.baktaDbMirror || "vendor/bakta-db-light",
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

  buildEnv() {
    return {};
  },

  /** bakta arguments (database, temp and output directories fixed by the worker). */
  buildArgs(values, inputPaths) {
    const genome = inputPaths.find((p) => FASTA_RE.test(p)) || inputPaths[0];
    const base = genome.split("/").pop().replace(FASTA_RE, "").replace(/[^A-Za-z0-9_.-]/g, "_") || "genome";
    // BLAST+ (oriC/oriT) is not in the browser build yet.
    const args = ["--db", "/db", "--skip-ori", "--tmp-dir", "/work/tmp",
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
    if (svg) $("img", fig).src = URL.createObjectURL(outputs[svg]);

    const tsv = outputName({ suffix: ".tsv" });
    const table = $("#feature-table", root);
    table.innerHTML = `<thead><tr><th>Locus</th><th>Type</th><th class="num">Start</th><th class="num">End</th>
      <th>Gene</th><th>Product</th></tr></thead>`;
    if (!tsv) return;
    const SHOWN = 400;
    const text = await outputs[tsv].text();
    const rows = parseBaktaTsv(text, SHOWN + 1);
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
