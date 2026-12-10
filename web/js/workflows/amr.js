// AMR and virulence: AMRFinderPlus 4.2.7 (NCBI's curated database: resistance
// genes, point mutations with --organism, and with --plus virulence, stress and
// Shiga toxin types) and abricate 1.4.0 (BLAST against VFDB, PlasmidFinder,
// ResFinder, CARD, ...), each genome screened by both, shown as one table.
// amrfinder (WebAssembly) runs BLAST+, HMMER and its helpers through the page's
// process host; abricate is Perl in the WebAssembly Perl with the WebAssembly BLAST+.
import { chartsHost, figure, split, bars } from "../ui/charts.js";
import { dataTable } from "../ui/table.js";
import { run as runTool } from "../engine/tools.js";

const $ = (sel, root) => root.querySelector(sel);
const FASTA_RE = /\.(fasta|fna|fa|fas|fsa)(\.gz)?$/i;
const ABRICATE = { url: "vendor/amr/abricate.zip", mount: "/opt/abricate" };
const AMRBIN = { url: "vendor/amrfinder/amrfinder-bin.zip", mount: "/opt/amrfinder" };
const AMRDB = "/db/amrfinderplus-db/latest";
const decoder = new TextDecoder();

// AMRFinderPlus --organism values (database 2026-10-29.1), and how a FASTA
// header names them. Genus-only entries match the genus.
export const ORGANISMS = [
  "Acinetobacter_baumannii", "Bordetella_pertussis", "Burkholderia_cepacia", "Burkholderia_mallei",
  "Burkholderia_pseudomallei", "Campylobacter", "Citrobacter_freundii", "Clostridioides_difficile",
  "Corynebacterium_diphtheriae", "Enterobacter_asburiae", "Enterobacter_cloacae", "Enterococcus_faecalis",
  "Enterococcus_faecium", "Escherichia", "Haemophilus_influenzae", "Helicobacter_pylori",
  "Klebsiella_oxytoca", "Klebsiella_pneumoniae", "Neisseria_gonorrhoeae", "Neisseria_meningitidis",
  "Pseudomonas_aeruginosa", "Salmonella", "Serratia_marcescens", "Staphylococcus_aureus",
  "Staphylococcus_epidermidis", "Staphylococcus_pseudintermedius", "Streptococcus_agalactiae",
  "Streptococcus_pneumoniae", "Streptococcus_pyogenes", "Vibrio_cholerae", "Vibrio_parahaemolyticus",
  "Vibrio_vulnificus",
];
const ALIASES = [
  [/\bShigella\b/i, "Escherichia"],
  [/\bClostridium difficile\b/i, "Clostridioides_difficile"],
  [/\bKlebsiella (quasipneumoniae|variicola)\b/i, "Klebsiella_pneumoniae"],
  [/\bCampylobacter\b/i, "Campylobacter"],
];
/** The --organism a FASTA header (or a GenBank ORGANISM line) points to, or "". */
export function guessOrganism(text) {
  for (const o of ORGANISMS) {
    const [genus, species] = o.split("_");
    const re = species ? new RegExp(`\\b${genus}\\s+${species}\\b`, "i") : new RegExp(`\\b${genus}\\b`, "i");
    if (re.test(text)) return o;
  }
  for (const [re, o] of ALIASES) if (re.test(text)) return o;
  return "";
}

// abricate's databases offered here (all bundled with abricate 1.4.0)
export const ABRICATE_DBS = [
  { id: "vfdb", label: "VFDB (virulence factors)", on: true },
  { id: "plasmidfinder", label: "PlasmidFinder (plasmid replicons)", on: true },
  { id: "resfinder", label: "ResFinder (acquired resistance)", on: false },
  { id: "card", label: "CARD (resistance)", on: false },
  { id: "ncbi", label: "NCBI AMRFinderPlus genes (as nucleotide BLAST)", on: false },
  { id: "ecoli_vf", label: "E. coli virulence factors", on: false },
];

const AMR_TOOLS = {
  blastp: "vendor/blast/blastp",
  blastx: "vendor/blast/blastx",
  tblastn: "vendor/blast/tblastn",
  makeblastdb: "vendor/blast/makeblastdb",
  hmmsearch: "vendor/bakta/hmmsearch",
  amrfinder: { base: "vendor/amrfinder/amrfinder", spawn: true, preload: [AMRBIN] },
  stxtyper: { base: "vendor/amrfinder/stxtyper", spawn: true, preload: [AMRBIN] },
  amr_report: "vendor/amrfinder/amr_report",
  fasta_check: "vendor/amrfinder/fasta_check",
  fasta_extract: "vendor/amrfinder/fasta_extract",
  fasta2parts: "vendor/amrfinder/fasta2parts",
  gff_check: "vendor/amrfinder/gff_check",
  dna_mutation: "vendor/amrfinder/dna_mutation",
  disruption2genesymbol: "vendor/amrfinder/disruption2genesymbol",
};

const tools = {
  ...AMR_TOOLS,
  perl: {
    base: "vendor/perl/perl", spawn: true,
    preload: [{ url: "vendor/perl/perl-lib.zip", mount: "/opt/perl/lib/5.40.2" },
      { url: "vendor/typing/perl-extra.zip", mount: "/opt/perl-extra" },
      { url: "vendor/amr/perl-extra.zip", mount: "/opt/abricate-perl" }, ABRICATE,
      { url: "vendor/snippy/snippy.zip", mount: "/opt/snippy" }],
  },
  abricate: { runner: "perl", path: "/opt/abricate/bin/abricate" },
  any2fasta: { runner: "perl", path: "/opt/snippy/binaries/noarch/any2fasta" },
  // abricate's BLAST databases are in its package (loaded once, shared)
  blastn: { base: "vendor/blast/blastn", preload: [ABRICATE] },
  blastdbcmd: { base: "vendor/blast/blastdbcmd", preload: [ABRICATE] },
};

/** The genomes to screen: FASTA files, and Bakta outputs grouped by name
 * (<name>.faa + <name>.gff3, with <name>.fna if given). */
export function groupInputs(paths) {
  const byStem = new Map();
  const stemOf = (p) => p.split("/").pop().replace(/\.gz$/i, "").replace(/\.[^.]+$/, "");
  for (const p of paths) {
    const s = stemOf(p);
    const g = byStem.get(s) || { name: s.replace(/[^A-Za-z0-9_.-]+/g, "_") };
    if (/\.faa$/i.test(p)) g.faa = p;
    else if (/\.gff3?$/i.test(p)) g.gff = p;
    else if (FASTA_RE.test(p)) g.fna = p;
    else continue;
    byStem.set(s, g);
  }
  // proteins need their GFF (and the other way round)
  return [...byStem.values()].filter((g) => g.fna || (g.faa && g.gff))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** Rows of a TSV with a header line, as objects keyed by column name. */
export function parseTsv(text) {
  const lines = text.split("\n").filter(Boolean);
  if (!lines.length) return [];
  const head = lines[0].replace(/^#/, "").split("\t");
  return lines.slice(1).map((l) => {
    const c = l.split("\t");
    return Object.fromEntries(head.map((h, i) => [h, c[i] ?? ""]));
  });
}

/** One row of the combined table from an AMRFinderPlus hit. */
export function fromAmrfinder(r) {
  const point = r.Subtype === "POINT" || r.Subtype === "POINT_DISRUPT";
  const kind = r.Type === "AMR" ? (point ? "mutation" : "resistance")
    : r.Type === "VIRULENCE" ? "virulence" : "stress";
  const loc = r["Contig id"] && r["Contig id"] !== "NA"
    ? `${r["Contig id"]}:${r.Start}-${r.Stop} ${r.Strand}` : (r["Protein id"] || "");
  return {
    genome: r.Name, gene: r["Element symbol"], product: r["Element name"], kind,
    cls: r.Class === "NA" ? "" : r.Class, subclass: r.Subclass === "NA" ? "" : r.Subclass,
    identity: r["% Identity to reference"], coverage: r["% Coverage of reference"], loc,
    method: r.Method, db: "AMRFinderPlus", scope: r.Scope,
  };
}

/** One row of the combined table from an abricate hit. */
export function fromAbricate(r, genomeOf) {
  const db = r.DATABASE;
  const kind = /vf|victors/.test(db) ? "virulence" : db === "plasmidfinder" ? "plasmid" : "resistance";
  return {
    genome: genomeOf(r.FILE), gene: r.GENE, product: r.PRODUCT, kind,
    cls: (r.RESISTANCE || "").replace(/;/g, "; "), subclass: "",
    identity: r["%IDENTITY"], coverage: r["%COVERAGE"],
    loc: `${r.SEQUENCE}:${r.START}-${r.END} ${r.STRAND}`, method: "BLASTN", db: "abricate " + db,
  };
}

/** Where a hit is on its genome: { chr, start, end, strand } (0-based, half-open), or null (a protein-only hit). */
export function hitPlace(r) {
  const m = /^(.+):(\d+)-(\d+)(?: ([+-]))?$/.exec(r.loc || "");
  if (!m) return null;
  const a = Number(m[2]), b = Number(m[3]);
  return { chr: m[1], start: Math.min(a, b) - 1, end: Math.max(a, b), strand: m[4] || "." };
}
/** The genome name a screen gives an input file (as groupInputs does). */
export const genomeNameOf = (fileName) => fileName.split("/").pop().replace(/\.gz$/i, "").replace(/\.[^.]+$/, "").replace(/[^A-Za-z0-9_.-]+/g, "_");

export const KINDS = {
  resistance: "Resistance gene", mutation: "Point mutation", virulence: "Virulence factor",
  stress: "Stress / other", plasmid: "Plasmid replicon",
};
const COLUMNS = ["genome", "gene", "kind", "cls", "subclass", "identity", "coverage", "loc", "method", "db", "product"];
const HEAD = ["Genome", "Gene", "Type", "Class", "Subclass", "% Identity", "% Coverage", "Location", "Method", "Database", "Product"];

let last = null; // { genomes, rows, organisms }

export const amr = {
  id: "amr",
  name: "AMR, virulence",
  sub: "AMRFinderPlus · abricate",
  template: "tpl-amr",
  busyLabel: "Screening…",
  againLabel: "Screen again",
  addHint: "Add one or more genome assemblies",
  tools,
  example: null,
  // AMRFinderPlus's database (2026-10-29.1), kept in this browser: the same copy
  // the annotation workflow (Bakta) uses.
  data: {
    name: "amrfinderplus-db-2026-10-29.1",
    version: "2026-10-29.1",
    bytes: 252e6,
    mount: "amrfinderplus-db/latest",
    mirror: globalThis.BENCHTOP_CONFIG?.amrDbMirror || "vendor/amrfinderplus-db",
    check(paths) {
      for (const need of ["AMRProt.fa", "AMR.LIB", "version.txt", "AMRProt.fa.psq"]) {
        if (!paths.includes(need)) {
          throw new Error(`That folder is not an indexed AMRFinderPlus database (no ${need}). ` +
            "Pick the folder that amrfinder -u (or amrfinder_index) prepared.");
        }
      }
    },
  },
  stages: [
    { id: "amrfinder", label: "AMRFinderPlus" },
    { id: "abricate", label: "abricate (BLAST)" },
    { id: "summary", label: "combine" },
  ],
  stageFromLine(line) {
    const m = /^>>> stage (\S+)/.exec(line);
    return m ? m[1] : null;
  },
  outputs: [
    { name: "amr-combined.tsv", label: "Combined table (TSV)", primary: true },
    { name: "amrfinder.tsv", label: "AMRFinderPlus results (TSV)" },
    ...ABRICATE_DBS.map((d) => ({ name: `abricate.${d.id}.tsv`, label: `abricate: ${d.id} (TSV)` })),
    { name: "drug-classes.tsv", label: "Drug classes per genome (TSV)" },
    { name: "amr.log", label: "Full log" },
  ],

  /** Shows which organism each genome looks like (from its first FASTA header). */
  async onFiles(files, root) {
    const note = $("#organism-note", root);
    const fromBakta = $("#bakta-organism", root).value;
    const found = [];
    for (const f of files) {
      if (!FASTA_RE.test(f.name) || /\.gz$/i.test(f.name)) continue;
      const o = guessOrganism((await f.slice(0, 4096).text()).split("\n")[0]) || fromBakta;
      found.push(`${f.name}: ${o ? o.replace(/_/g, " ") : "not recognised (choose the organism below for point mutations)"}`);
    }
    note.textContent = found.length ? "Detected from the FASTA headers: " + found.join(" · ") : "";
  },

  buildEnv() {
    return {
      PERL5LIB: "/opt/abricate-perl/lib:/opt/perl-extra/lib", TMPDIR: "/tmp", HOME: "/work",
      // abricate checks its programs are on PATH (placeholders; the shell runs the real ones)
      PATH: "/opt/abricate/stubs:/usr/local/bin:/usr/bin:/bin",
    };
  },

  async runOnPage({ files, inputPaths, values, onLine, env }) {
    const genomes = groupInputs(inputPaths);
    if (!genomes.length) throw new Error("Add genome assemblies (FASTA), or Bakta's .faa and .gff3 files.");
    const log = [];
    const say = (line) => { log.push(line); onLine(line); };
    const outputs = {};
    const finish = (code) => {
      outputs["amr.log"] = new Blob([log.join("\n") + "\n"]);
      return { code, outputs };
    };
    const byName = new Map(files.map((f) => [f.name, f]));
    const threads = String(values.threads);

    // --- AMRFinderPlus, one genome at a time (each uses every thread) -------------
    say(">>> stage amrfinder");
    const organisms = {};
    let amrHeader = "";
    const amrRows = [];
    for (const g of genomes) {
      let org = values.organism;
      if (org === "auto") {
        org = "";
        const src = g.fna && !/\.gz$/i.test(g.fna) ? byName.get(g.fna.split("/").pop()) : null;
        if (src) org = guessOrganism((await src.slice(0, 4096).text()).split("\n")[0]);
        if (!org && values["bakta-organism"]) org = values["bakta-organism"];
      }
      organisms[g.name] = org;
      const args = ["--database", AMRDB, "--threads", threads, "--name", g.name, "-o", `/work/${g.name}.amrfinder.tsv`];
      if (g.fna) args.push("-n", g.fna);
      if (g.faa) args.push("-p", g.faa, "-g", g.gff, "--annotation_format", "bakta");
      if (org) args.push("-O", org);
      if (values.plus) args.push("--plus");
      say(`$ amrfinder ${args.join(" ")}`);
      const res = await runTool("amrfinder", args, null, { files: [], dirs: ["/work"] }, files, say, env, { cwd: "/work" });
      const out = res.changed.find(([p]) => p === `/work/${g.name}.amrfinder.tsv`);
      if (res.code !== 0 || !out) {
        say(`AMRFinderPlus failed for ${g.name} (exit ${res.code}).`);
        return finish(res.code || 1);
      }
      const text = decoder.decode(out[1]);
      const [head, ...rest] = text.split("\n").filter(Boolean);
      amrHeader ||= head;
      amrRows.push(...rest);
      say(`${g.name}: ${rest.length} AMRFinderPlus hit${rest.length === 1 ? "" : "s"}${org ? ` (organism ${org})` : " (no organism: no point mutations)"}`);
    }
    outputs["amrfinder.tsv"] = new Blob([[amrHeader, ...amrRows].join("\n") + "\n"]);

    // --- abricate: one database after another, each over all genomes, as native ---
    // (all at once held every database's BLAST run in memory together)
    say(">>> stage abricate");
    const dbs = ABRICATE_DBS.filter((d) => values["abr-" + d.id]).map((d) => d.id);
    const nuc = genomes.filter((g) => g.fna);
    const abrTexts = {};
    if (dbs.length && nuc.length) {
      for (const db of dbs) {
        const args = ["--db", db, "--threads", String(values.threads), "--minid", values.minid || "80",
          "--mincov", values.mincov || "80", ...nuc.map((g) => g.fna)];
        say(`$ abricate ${args.join(" ")}`);
        const res = await runTool("abricate", args, null, { files: [], dirs: ["/work"] }, files, say, env, { cwd: "/work" });
        if (res.code !== 0) {
          say(`abricate failed for ${db} (exit ${res.code}).`);
          return finish(res.code);
        }
        abrTexts[db] = decoder.decode(res.stdout);
        outputs[`abricate.${db}.tsv`] = new Blob([abrTexts[db]]);
      }
    } else if (dbs.length) {
      say("abricate needs genome sequences (FASTA); skipped for protein-only inputs.");
    }

    // --- combined table -----------------------------------------------------------
    say(">>> stage summary");
    const rows = parseTsv([amrHeader, ...amrRows].join("\n")).map(fromAmrfinder);
    const fnaToName = new Map(nuc.map((g) => [g.fna, g.name]));
    for (const db of dbs) {
      if (abrTexts[db]) rows.push(...parseTsv(abrTexts[db]).map((r) => fromAbricate(r, (f) => fnaToName.get(f) || f)));
    }
    const names = genomes.map((g) => g.name);
    last = { genomes: names, rows, organisms };
    const cell = (r, c) => String(c === "kind" ? KINDS[r.kind] : r[c] ?? "").replace(/\t/g, " ");
    outputs["amr-combined.tsv"] = new Blob([[HEAD.join("\t"), ...rows.map((r) => COLUMNS.map((c) => cell(r, c)).join("\t"))]
      .join("\n") + "\n"]);
    const classes = drugClasses(rows, names);
    outputs["drug-classes.tsv"] = new Blob([[["Class", ...names], ...classes.map((c) =>
      [c.cls, ...names.map((n) => c.genes[n]?.join(",") || "")])].map((r) => r.join("\t")).join("\n") + "\n"]);
    say(`${rows.length} hits in ${names.length} genome${names.length === 1 ? "" : "s"}.`);
    return finish(0);
  },

  /** The last run's results, to show them again later (restore). */
  snapshot() { return last; },
  restore(s) { last = s; },

  async renderResults(root, outputs, ok) {
    const verdict = $("#verdict", root);
    const matrix = $("#class-table", root);
    const table = $("#amr-table", root);
    if (!ok || !last) {
      verdict.textContent = "Screening did not finish. Check the log for details.";
      verdict.className = "verdict partial";
      matrix.replaceChildren();
      root.amrKind ||= $("#amr-kind", root);
      root.amrGenome ||= $("#amr-genome", root);
      table.replaceChildren();
      return;
    }
    const { genomes, rows, organisms } = last;
    const count = (k) => rows.filter((r) => r.kind === k).length;
    const amrf = rows.filter((r) => r.db === "AMRFinderPlus");
    const nRes = amrf.filter((r) => r.kind === "resistance").length;
    const nMut = amrf.filter((r) => r.kind === "mutation").length;
    const nVir = new Set(rows.filter((r) => r.kind === "virulence").map((r) => r.genome + "\t" + r.gene)).size;
    verdict.className = "verdict";
    verdict.textContent = `${genomes.length} genome${genomes.length === 1 ? "" : "s"}: ` +
      `${nRes} resistance gene${nRes === 1 ? "" : "s"} and ${nMut} point mutation${nMut === 1 ? "" : "s"} (AMRFinderPlus), ` +
      `${nVir} virulence factor${nVir === 1 ? "" : "s"}` + (count("plasmid") ? `, ${count("plasmid")} plasmid replicon hits.` : ".");
    const noOrg = genomes.filter((g) => !organisms[g]);
    if (noOrg.length) {
      verdict.textContent += ` No organism for ${noOrg.join(", ")}: point mutations were not searched (choose the organism under Organism).`;
      verdict.className = "verdict partial";
    }

    // drug classes x genomes
    const classes = drugClasses(rows, genomes);
    const charts = chartsHost(root, verdict.closest(".results-head"));
    const kinds = [["resistance", "resistance genes", "s1"], ["mutation", "point mutations", "s3"], ["virulence", "virulence factors", "s2"], ["stress", "stress and other", "s0"], ["plasmid", "plasmid replicons", "s4"]]
      .map(([k, label, cls]) => ({ label, cls, value: new Set(rows.filter((r) => r.kind === k).map((r) => r.genome + "\t" + r.gene)).size }));
    if (kinds.some((k) => k.value)) {
      charts.append(figure("What was found", split(kinds), "Distinct genes and mutations by kind, over every database searched."));
      if (classes.length) {
        charts.append(figure("Resistance by drug class", bars(classes.map((c) => {
          const genes = [...new Set(genomes.flatMap((g) => c.genes[g] || []))];
          return { label: c.cls.toLowerCase(), value: genes.length, note: genes.slice(0, 6).join(", ") + (genes.length > 6 ? "…" : ""), cls: "s1" };
        }).sort((a, b) => b.value - a.value)), "Genes and mutations AMRFinderPlus assigns to each class. A gene found is not proof of resistance: confirm with susceptibility testing."));
      }
    }
    charts.hidden = !charts.children.length;
    matrix.innerHTML = "";
    const mh = matrix.createTHead().insertRow();
    mh.insertCell().outerHTML = "<th>Drug class (AMRFinderPlus)</th>";
    for (const g of genomes) {
      const th = document.createElement("th");
      th.textContent = g + (organisms[g] ? "" : " *");
      th.title = organisms[g] ? organisms[g].replace(/_/g, " ") : "no organism: no point mutations";
      mh.append(th);
    }
    const mb = matrix.createTBody();
    if (!classes.length) {
      const tr = mb.insertRow();
      const td = tr.insertCell();
      td.colSpan = genomes.length + 1;
      td.className = "more";
      td.textContent = "No acquired resistance genes or resistance mutations found.";
    }
    for (const c of classes) {
      const tr = mb.insertRow();
      tr.insertCell().textContent = c.cls.toLowerCase();
      for (const g of genomes) {
        const td = tr.insertCell();
        td.className = "genes" + (c.genes[g] ? " hit" : "");
        td.textContent = c.genes[g] ? c.genes[g].join(", ") : "";
      }
    }

    // full table, filterable by type and genome (the selects live in the table's bar once drawn)
    const kindSel = (root.amrKind ||= $("#amr-kind", root));
    const genomeSel = (root.amrGenome ||= $("#amr-genome", root));
    genomeSel.replaceChildren(new Option("All genomes", ""), ...genomes.map((g) => new Option(g, g)));
    const canShow = (r) => !!(root.showInGenome && hitPlace(r) && root.showInGenome.can(r.genome));
    const t = dataTable(table, {
      id: "amr-hits", label: "Hits", rows, filter: "Filter by gene, class, product…",
      columns: COLUMNS.map((c, i) => ({ key: c, label: HEAD[i], num: i === 5 || i === 6,
        value: c === "kind" ? (r) => KINDS[r.kind] : c === "identity" || c === "coverage" ? (r) => (r[c] === "" || r[c] == null ? "" : Number(r[c])) : (r) => r[c] ?? "",
        text: c === "identity" || c === "coverage" ? (r) => r[c] ?? "" : null,
        cls: c === "gene" ? "gene" : c === "product" ? "product" : "" })),
      where: (r) => (!kindSel.value || r.kind === kindSel.value) && (!genomeSel.value || r.genome === genomeSel.value),
      tools: [kindSel, genomeSel],
      rowCls: (r) => "kind-" + r.kind,
      // the hit in its genome, when the genome screened is still at hand (a sample's assembly,
      // or the file given on this page); otherwise the location can still be copied
      ...(root.showInGenome ? {
        activate: (r) => { if (canShow(r)) root.showInGenome(r.genome, { ...hitPlace(r), exact: true, name: r.gene, list: "amr" }); },
        activateLabel: "Show in genome", canActivate: (r) => canShow(r),
      } : {}),
      locus: (r) => { const m = /^(.+):(\d+)-(\d+)(?: [+-])?$/.exec(r.loc || ""); return m ? { chr: m[1], start: Number(m[2]), end: Number(m[3]) } : null; },
      save: "amr-hits.tsv", empty: "Nothing found.", none: "Nothing of this type found.",
    });
    kindSel.onchange = () => t.refresh();
    genomeSel.onchange = () => t.refresh();
  },
};

/** Drug classes (AMRFinderPlus AMR genes and mutations) -> genes per genome. */
export function drugClasses(rows, genomes) {
  const byClass = new Map();
  for (const r of rows) {
    if (r.db !== "AMRFinderPlus" || (r.kind !== "resistance" && r.kind !== "mutation") || !r.cls) continue;
    for (const cls of r.cls.split("/")) {
      const c = byClass.get(cls) || { cls, genes: {} };
      (c.genes[r.genome] ||= []).push(r.gene);
      byClass.set(cls, c);
    }
  }
  return [...byClass.values()].filter((c) => genomes.some((g) => c.genes[g]))
    .sort((a, b) => a.cls.localeCompare(b.cls));
}
