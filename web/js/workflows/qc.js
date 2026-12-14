// Read QC: fastp for short reads (adapter and quality trimming, with its report)
// and Filtlong or chopper for long reads, optionally after Porechop_ABI's adapter
// trimming (tools/qc's C++ driver of it). All run in this browser; read
// statistics before and after come from readstats (tools/qc). The species check
// is fracgather (tools/qc): sourmash's sketch + gather against GTDB R214
// representative genomes, kept in the browser's storage once downloaded.
import { run as runTool, setDataFiles } from "../engine/tools.js";
import { blobOf } from "../lib/bytes.js";
import { gzipSink } from "../engine/gzip-sink.js";
import * as datastore from "../engine/datastore.js";
import { parseReadstats, guessReadType } from "../lib/reads.js";
import { formatBp } from "../lib/assembly.js";

const $ = (sel, root) => root.querySelector(sel);
const FASTQ_RE = /\.(fastq|fq)(\.gz)?$/i;
const FASTA_RE = /\.(fasta|fa|fna|fas)(\.gz)?$/i;

// GTDB R214 representative genomes (sourmash's gtdb-rs214-reps.k31 LCA database,
// converted by tools/qc/make-gtdb-db.py). A mirror is a folder with the file and
// a manifest.json ({ files: [{ path, size }] }), as for Bakta's database.
export const GTDB = {
  name: "gtdb-rs214-reps-k31",
  file: "gtdb-rs214-reps.k31.fgdb",
  bytes: 190889712,
  version: "GTDB R214 reps, k=31, scaled 10000",
  mirror: globalThis.BENCHTOP_CONFIG?.gtdbSketchMirror || "vendor/gtdb-sketches",
};
const NS = "http://www.w3.org/2000/svg";

/** Output name for a read file: S1_R1.fastq.gz -> S1_R1.qc.fastq.gz */
const qcName = (path) => path.split("/").pop().replace(/\.(fastq|fq)(\.gz)?$/i, "") + ".qc.fastq.gz";

async function gzip(bytes) {
  const s = blobOf(bytes).stream().pipeThrough(new CompressionStream("gzip"));
  return new Response(s).blob();
}

let lastRun = null; // statistics for the results screen
let assemblyOnly = false; // the last run was a species check of an assembly
const decoder = new TextDecoder();

const READ_OUTPUTS = [
  { suffix: ".qc.fastq.gz", label: "Cleaned reads", primary: true },
  { name: "species.csv", label: "Species check (sourmash gather CSV)" },
  { name: "fastp.html", label: "fastp report (HTML)" },
  { name: "fastp.json", label: "fastp report (JSON)" },
  { name: "qc.log", label: "Full log" },
];
const ASSEMBLY_OUTPUTS = [
  { name: "species.csv", label: "Species check (sourmash gather CSV)", primary: true },
  { name: "qc.log", label: "Full log" },
];

export const qc = {
  id: "qc",
  name: "Read QC",
  sub: "fastp · Porechop · Filtlong · chopper · species",
  template: "tpl-qc",
  busyLabel: "Checking reads…",
  againLabel: "Run QC again",
  addHint: "Add reads to start",
  tools: {
    fastp: "vendor/qc/fastp", filtlong: "vendor/qc/filtlong", readstats: "vendor/qc/readstats",
    chopper: "vendor/qc/chopper", fracgather: "vendor/qc/fracgather", porechop: "vendor/qc/porechop",
  },
  example: null,
  stages: [
    { id: "inspect", label: "inspect reads" },
    { id: "species", label: "species check" },
    { id: "adapters", label: "long-read adapters" },
    { id: "filter", label: "trim + filter" },
    { id: "summary", label: "summary" },
  ],
  stageFromLine(line) {
    const m = /^>>> stage (\S+)/.exec(line);
    return m ? m[1] : null;
  },
  get outputs() { return assemblyOnly ? ASSEMBLY_OUTPUTS : READ_OUTPUTS; },
  /** Downloads: one per cleaned read file (named after the input), then the reports. */
  listOutputs(outputs) {
    const reads = Object.keys(outputs).filter((k) => k.endsWith(".qc.fastq.gz")).sort();
    return [
      ...reads.map((name, i) => ({ name, label: reads.length > 1 ? `Cleaned reads (${i ? "R2" : "R1"})` : "Cleaned reads", primary: i === 0 })),
      ...this.outputs.filter((o) => o.name),
    ];
  },

  buildEnv() { return {}; },

  /** The species-check database panel: install from the mirror or a file, or remove. */
  setup(root) {
    const panel = $("#species-db", root);
    if (!panel) return;
    const state = $("#species-db-state", panel);
    const bar = $("#species-db-progress", panel);
    const dl = $("#species-db-download", panel);
    const fileInput = $("#species-db-file", panel);
    const remove = $("#species-db-remove", panel);
    const mb = (b) => Math.round(b / 1e6) + " MB";
    async function show() {
      const st = await datastore.status(GTDB.name);
      panel.classList.toggle("ready", !!st);
      state.textContent = st
        ? `Installed (${mb(st.bytes)}). Stored in this browser; nothing is uploaded.`
        : `Not installed: QC runs without the species check. Needs ${mb(GTDB.bytes)} of browser storage, once.`;
      remove.hidden = !st;
    }
    async function install(fn) {
      panel.classList.add("busy");
      bar.hidden = false;
      try {
        datastore.persist(); // (not awaited: Firefox asks the user)
        await fn(({ done, total }) => {
          bar.value = total ? done / total : 0;
          state.textContent = `Installing… ${mb(done)} of ${mb(total)}`;
        });
      } catch (err) {
        state.textContent = "Install failed: " + (err.message || err);
        panel.classList.remove("busy");
        bar.hidden = true;
        return;
      }
      panel.classList.remove("busy");
      bar.hidden = true;
      show();
    }
    dl.hidden = true;
    fetch(GTDB.mirror.replace(/\/$/, "") + "/manifest.json", { method: "HEAD" })
      .then((r) => { dl.hidden = !r.ok; }, () => {});
    dl.addEventListener("click", () =>
      install((onProgress) => datastore.installFromUrl(GTDB.name, GTDB.mirror, { onProgress, version: GTDB.version })));
    fileInput.addEventListener("change", () => {
      const f = fileInput.files[0];
      if (!f) return;
      if (f.name !== GTDB.file) {
        state.textContent = `That is not ${GTDB.file}.`;
        return;
      }
      install((onProgress) => datastore.installFromFolder(GTDB.name, [f], { onProgress, version: GTDB.version }));
    });
    remove.addEventListener("click", async () => { await datastore.remove(GTDB.name); show(); });
    show();
  },

  async runOnPage({ files, inputPaths, values, onLine }) {
    const log = [];
    const say = (line) => { log.push(line); onLine(line); };
    const reads = inputPaths.filter((p) => FASTQ_RE.test(p)).sort();
    const assemblies = inputPaths.filter((p) => FASTA_RE.test(p)).sort();
    assemblyOnly = !reads.length && assemblies.length > 0;
    lastRun = null;
    if (assemblyOnly) return this.checkAssembly({ assemblies, values, say, log, files });
    if (!reads.length) throw new Error("Add reads as FASTQ files (.fastq or .fq, gzipped or not), or an assembly (FASTA).");
    if (reads.length > 2) throw new Error("Add the reads of one sample at a time (one file, or an R1/R2 pair).");
    const byPath = (p) => files.find((f) => "/input/" + f.name === p);
    // counts, lengths, GC and quality of a read file: an input, or (file) a result,
    // read from its gzipped Blob as readstats goes, not from a copy in memory
    const statsOf = async (path, file) => {
      if (file) path = "/input/" + file.name;
      const r = await runTool("readstats", [path], null, { files: [], dirs: [] }, file ? [file] : files, null, {}, {});
      if (r.code !== 0) throw new Error("readstats failed: " + decoder.decode(r.stderr));
      return parseReadstats(decoder.decode(r.stdout));
    };

    say(">>> stage inspect");
    let type = values["qc-type"];
    if (type === "auto") {
      type = await guessReadType(byPath(reads[0]));
      say(`Read type: ${type} reads (from the first 2,000 reads' lengths)`);
    }
    const before = [];
    for (const p of reads) before.push(await statsOf(p));
    say(`Input: ${before.reduce((a, s) => a + s.reads, 0).toLocaleString()} reads, ` +
      `${before.reduce((a, s) => a + s.bases, 0).toLocaleString()} bp`);

    // species check of the raw reads (k-mer abundances weight the result)
    const outputs = {};
    const species = await speciesCheck({ paths: reads, abund: true, values, say, outputs, files });

    // long reads: Porechop_ABI's end trimming and middle-adapter splitting, if asked
    say(">>> stage adapters");
    let longIn = reads[0], longFiles = [];
    if (type === "short" || !values.porechop) {
      say(type === "short" ? "Adapters of short reads are trimmed by fastp." : "Long-read adapter trimming: off.");
    } else {
      if (reads.length > 1) throw new Error("Porechop takes one long-read file; add one file at a time.");
      // trimmed reads on stdout, its log on stderr
      const args = ["-i", reads[0], "-t", String(Math.min(values.threads, 16))];
      say("$ porechop " + args.join(" "));
      const pc = await runTool("porechop", args, null, { files: [], dirs: [] }, files, say, {}, {});
      if (pc.code !== 0) return { code: pc.code, outputs: { "qc.log": new Blob([log.join("\n") + "\n"]) } };
      longIn = "/work/porechop.fastq";
      longFiles = [[longIn, pc.stdout]]; // (handed over to the filter below: opts.give)
    }

    say(">>> stage filter");
    const kept = {}; // cleaned reads (gzipped), for their statistics
    // A long-read filter writes the kept reads to stdout: they go through a pipe
    // into gzip as they are written (as `filtlong ... | gzip > kept.fastq.gz`),
    // not into memory whole and then again as gzip's input.
    const filterLong = async (tool, args) => {
      const sink = gzipSink();
      let r;
      try {
        r = await runTool(tool, args, null, { files: longFiles, dirs: ["/work"] }, files, say, {},
          { cwd: "/work", give: true, ...(sink ? { pipeOut: sink.pipe } : {}) });
      } catch (e) { sink?.cancel(); throw e; }
      longFiles = [];
      if (r.code !== 0) { sink?.cancel(); return r; }
      if (tool === "chopper") say(decoder.decode(r.stderr).trim());
      say("Compressing the kept reads…");
      const blob = sink ? await sink.blob : await gzip(r.stdout);
      outputs[qcName(reads[0])] = blob;
      kept[qcName(reads[0])] = blob;
      return r;
    };
    let res;
    if (type === "short") {
      const args = ["-i", reads[0], "-o", "/work/out/" + qcName(reads[0])];
      if (reads[1]) args.push("-I", reads[1], "-O", "/work/out/" + qcName(reads[1]));
      // adapter sequence detection for pairs (pairs are otherwise trimmed by overlap)
      if (reads[1] && values["detect-pe"]) args.push("--detect_adapter_for_pe");
      args.push("-w", String(Math.min(values.threads, 16)), "-j", "/work/out/fastp.json", "-h", "/work/out/fastp.html",
        "-l", String(values["min-len"] || 15));
      if (values["cut-right"]) args.push("--cut_right");
      say("$ fastp " + args.join(" "));
      res = await runTool("fastp", args, null, { files: [], dirs: ["/work/out"] }, files, say, {}, { cwd: "/work" });
      for (const [path, data] of res.changed) {
        if (!path.startsWith("/work/out/")) continue;
        outputs[path.slice(10)] = blobOf(data);
        if (/\.gz$/.test(path)) kept[path.slice(10)] = outputs[path.slice(10)];
      }
    } else if (values["long-filter"] === "chopper") {
      if (reads.length > 1) throw new Error("chopper takes one long-read file; add one file at a time.");
      // one thread: chopper's sequential path, which keeps the reads in input order
      // (the WebAssembly build has no threads; filtering is quick)
      const args = ["-q", String(values["min-q-long"] || 0), "-l", String(values["min-len-long"] || 1000),
        "-t", "1", "-i", longIn];
      say("$ chopper " + args.join(" "));
      res = await filterLong("chopper", args);
    } else {
      const args = ["--min_length", String(values["min-len-long"] || 1000)];
      if (values["keep-percent"]) args.push("--keep_percent", String(values["keep-percent"]));
      if (values["target-bases"]) args.push("--target_bases", String(Math.round(Number(values["target-bases"]) * 1e6)));
      if (reads.length > 1) throw new Error("Filtlong takes one long-read file; add one file at a time.");
      args.push(longIn);
      say("$ filtlong " + args.join(" "));
      res = await filterLong("filtlong", args);
    }

    say(">>> stage summary");
    const after = [];
    for (const p of reads) {
      const name = qcName(p);
      if (kept[name]) after.push(await statsOf(null, new File([kept[name]], name)));
    }
    lastRun = { type, before, after, reads: reads.map((p) => p.split("/").pop()), species, contamPct: values["contam-pct"] };
    outputs["qc.log"] = new Blob([log.join("\n") + "\n"]);
    return { code: res.code, outputs };
  },

  /** An assembly (FASTA): the species check only. */
  async checkAssembly({ assemblies, values, say, log, files }) {
    say(">>> stage inspect");
    say(`Assembly: ${assemblies.map((p) => p.split("/").pop()).join(", ")} (species check only)`);
    if (!values.species) throw new Error("For an assembly, tick the species check.");
    const outputs = {};
    const species = await speciesCheck({ paths: assemblies, abund: false, values, say, outputs, files });
    if (!species) throw new Error("The species check needs its database: install it above.");
    say(">>> stage summary");
    lastRun = { type: "assembly", before: [], after: [], reads: [], species, contamPct: values["contam-pct"] };
    outputs["qc.log"] = new Blob([log.join("\n") + "\n"]);
    return { code: species.code, outputs };
  },

  /** The last run's results, to show them again later (restore). */
  snapshot() { return { lastRun, assemblyOnly }; },
  restore(s) { ({ lastRun, assemblyOnly } = s); },

  async renderResults(root, outputs, ok) {
    const verdict = $("#verdict", root);
    const stats = $("#stats", root);
    const table = $("#qc-table", root);
    const chart = $("#qc-chart", root);
    renderSpecies(root, lastRun?.species, Number(lastRun?.contamPct) || 5);
    const assembly = ok && lastRun?.type === "assembly";
    $("h3", $(".results-head", root)).textContent = assembly ? "Assembly" : "Reads";
    $(".tree-figure", root).hidden = assembly;
    if (assembly) {
      verdict.textContent = "";
      stats.replaceChildren(); table.replaceChildren(); chart.replaceChildren();
      return;
    }
    if (!ok || !lastRun || !lastRun.after.length) {
      verdict.textContent = "QC did not finish. Check the log for details.";
      verdict.className = "verdict partial";
      stats.replaceChildren(); table.replaceChildren(); chart.replaceChildren();
      return;
    }
    const { type, before, after } = lastRun;
    const sum = (xs, k) => xs.reduce((a, s) => a + s[k], 0);
    const rb = sum(before, "reads"), ra = sum(after, "reads"), bb = sum(before, "bases"), ba = sum(after, "bases");
    verdict.className = "verdict";
    verdict.textContent = `Kept ${(100 * ra / rb).toFixed(1)}% of reads and ${(100 * ba / bb).toFixed(1)}% of bases.`;
    const stat = (label, [v, unit]) => `<div><dt>${label}</dt><dd>${v}<small>${unit}</small></dd></div>`;
    stats.innerHTML = [
      stat("Reads kept", [ra.toLocaleString(), ` of ${rb.toLocaleString()}`]),
      stat("Bases kept", formatBp(ba)),
      stat(type === "long" ? "Read N50" : "Mean length", type === "long" ? formatBp(after[0].n50) : [after[0].mean.toFixed(0), "bp"]),
      stat("Mean quality", [after[0].meanQ.toFixed(1), "Q"]),
    ].join("");

    const rows = [
      ["Reads", (s) => s.reads.toLocaleString()],
      ["Bases", (s) => formatBp(s.bases).join(" ")],
      ["Mean length", (s) => s.mean.toFixed(0) + " bp"],
      ["N50", (s) => formatBp(s.n50).join(" ")],
      ["Longest", (s) => formatBp(s.longest).join(" ")],
      ["GC", (s) => (100 * s.gc).toFixed(1) + "%"],
      ["Mean base quality", (s) => "Q" + s.meanQ.toFixed(1)],
    ];
    const cols = [];
    lastRun.reads.forEach((name, i) => {
      cols.push([`${name} before`, before[i]]);
      if (after[i]) cols.push([`after`, after[i]]);
    });
    table.innerHTML = `<thead><tr><th></th>${cols.map(() => '<th class="num"></th>').join("")}</tr></thead>`;
    [...table.tHead.rows[0].cells].slice(1).forEach((th, i) => { th.textContent = cols[i][0]; });
    const tb = table.createTBody();
    for (const [label, f] of rows) {
      const tr = tb.insertRow();
      tr.insertCell().textContent = label;
      for (const [, s] of cols) { const td = tr.insertCell(); td.className = "num"; td.textContent = f(s); }
    }

    const cap = $("#qc-chart-cap", root);
    if (type === "short" && outputs["fastp.json"]) {
      const j = JSON.parse(await outputs["fastp.json"].text());
      const series = [
        ["before", j.read1_before_filtering?.quality_curves?.mean],
        ["after", j.read1_after_filtering?.quality_curves?.mean],
      ].filter(([, v]) => v);
      lineChart(chart, series, { x: "Position in read (R1)", y: "Mean quality", yMin: 0, yMax: 42 });
      cap.textContent = "Mean base quality along read 1, before and after trimming (from fastp's report).";
    } else {
      histogram(chart, [["before", before[0].hist], ["after", after[0].hist]]);
      cap.textContent = "Read lengths before and after filtering (log scale), weighted by bases.";
    }
  },
};

// --- species check ----------------------------------------------------------------------
/**
 * Run fracgather on reads or assemblies; null when the check is off or its database
 * is not installed. Returns { code, rows } (rows: the gather CSV as objects).
 */
async function speciesCheck({ paths, abund, values, say, outputs, files }) {
  say(">>> stage species");
  if (!values.species) { say("Species check: off."); return null; }
  if (!(await datastore.status(GTDB.name))) {
    say("Species check skipped: its database is not installed (see \"Species check database\").");
    return null;
  }
  setDataFiles(await datastore.files(GTDB.name)); // read from the browser's storage
  const args = ["gather", "-t", String(Math.min(values.threads, 16)), "--db", "/db/" + GTDB.file,
    "-o", "/work/out/species.csv"];
  if (!abund) args.push("--no-abund");
  args.push(...paths);
  say("$ fracgather " + args.join(" "));
  const res = await runTool("fracgather", args, null, { files: [], dirs: ["/work/out"] }, files, say, {},
    { cwd: "/work", liveStdout: true });
  if (res.code !== 0) throw new Error("Species check failed (fracgather exit " + res.code + ")");
  const csv = res.changed.find(([p]) => p === "/work/out/species.csv");
  const text = csv ? decoder.decode(csv[1]) : "";
  if (csv) outputs["species.csv"] = new Blob([csv[1]]);
  return { code: 0, rows: parseCsv(text), abund };
}

/** RFC 4180 CSV (quoted fields, doubled quotes) to objects keyed by the header. */
export function parseCsv(text) {
  const rows = [];
  let row = [], field = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') q = false;
      else field += c;
    } else if (c === '"') q = true;
    else if (c === ",") { row.push(field); field = ""; }
    else if (c === "\n") { row.push(field); rows.push(row); row = []; field = ""; }
    else if (c !== "\r") field += c;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  const head = rows.shift() || [];
  return rows.map((r) => Object.fromEntries(head.map((h, i) => [h, r[i] ?? ""])));
}

/**
 * Species from the gather matches: each match's share of the query's k-mers
 * (abundance-weighted for reads), summed per GTDB species and genus. Contamination:
 * another genus with at least `pct`% of the identified k-mers, or another species
 * of the same genus with at least 4x that (GTDB representatives of a genus share
 * many k-mers, so a pure isolate also spreads over its genus' relatives).
 */
export function summarizeSpecies(rows, pct = 5) {
  const rank = (lin, p) => (lin.split(";").find((x) => x.startsWith(p)) || "").slice(3);
  const bySpecies = new Map();
  let identified = 0;
  for (const r of rows) {
    const f = Number(r.f_unique_weighted);
    identified += f;
    const sp = rank(r.lineage, "s__") || r.name;
    const e = bySpecies.get(sp) || { species: sp, genus: rank(r.lineage, "g__"), f: 0, genomes: [] };
    e.f += f;
    e.genomes.push({ name: r.name, ani: Number(r.match_containment_ani), f });
    bySpecies.set(sp, e);
  }
  const species = [...bySpecies.values()].sort((a, b) => b.f - a.f);
  const byGenus = new Map();
  for (const s of species) byGenus.set(s.genus, (byGenus.get(s.genus) || 0) + s.f);
  const top = species[0];
  const share = (f) => (identified ? (100 * f) / identified : 0);
  const flags = [];
  if (top) {
    for (const [g, f] of byGenus) {
      if (g !== top.genus && share(f) >= pct) flags.push({ kind: "genus", what: g, pct: share(f) });
    }
    for (const s of species.slice(1)) {
      if (s.genus === top.genus && share(s.f) >= 4 * pct) flags.push({ kind: "species", what: s.species, pct: share(s.f) });
    }
  }
  return { species, identified, top, flags, share };
}

function renderSpecies(root, result, pct) {
  const box = $("#qc-species", root);
  if (!box) return;
  box.hidden = !result;
  if (!result) return;
  const v = $("#qc-species-verdict", root);
  const t = $("#qc-species-table", root);
  const note = $("#qc-species-note", root);
  const { species, identified, top, flags, share } = summarizeSpecies(result.rows, pct);
  t.replaceChildren();
  if (!top) {
    v.className = "verdict partial";
    v.textContent = "No GTDB species found (nothing shared 50 kb of sequence with a representative genome).";
    note.textContent = "";
    return;
  }
  const pf = (x) => (x >= 10 ? x.toFixed(0) : x.toFixed(1)) + "%";
  if (flags.length) {
    v.className = "verdict partial";
    v.textContent = `${top.species} (${pf(share(top.f))} of the identified k-mers), but possible contamination: ` +
      flags.map((x) => `${x.what} ${pf(x.pct)}`).join(", ") + ".";
  } else {
    v.className = "verdict";
    v.textContent = `${top.species}: ${pf(share(top.f))} of the identified k-mers; no second genus above ${pct}%.`;
  }
  t.innerHTML = '<thead><tr><th>GTDB species</th><th class="num">Share of identified k-mers</th>' +
    `<th class="num">Share of all k-mers</th><th class="hide-sm">Closest genome</th><th class="num hide-sm">ANI</th></tr></thead>`;
  const tb = t.createTBody();
  for (const s of species.slice(0, 12)) {
    const g = s.genomes[0];
    const tr = tb.insertRow();
    const cells = [s.species, pf(share(s.f)), pf(100 * s.f), g.name.replace(/ strain=.*$/, ""), (100 * g.ani).toFixed(1) + "%"];
    cells.forEach((c, i) => {
      const td = tr.insertCell();
      td.textContent = c;
      if (i === 1 || i === 2 || i === 4) td.className = "num";
      if (i >= 3) td.classList.add("hide-sm");
    });
  }
  note.textContent = `Identified: ${pf(100 * identified)} of the ${result.abund ? "k-mers (weighted by abundance)" : "k-mers"}` +
    ` matched GTDB R214 representative genomes. ` +
    (result.abund ? "The rest are mostly sequencing errors in raw reads (or DNA without a GTDB representative). " : "") +
    "A pure isolate also spreads over close relatives of its own genus; a second genus is the stronger sign of contamination.";
}

// --- charts ---------------------------------------------------------------------------
function svgEl(tag, attrs, text) {
  const e = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  if (text != null) e.textContent = text;
  return e;
}

function frame(svg, { x, y, xTicks, yTicks, W = 760, H = 260 }) {
  const L = 52, R = 16, T = 14, B = 42;
  svg.replaceChildren();
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  svg.setAttribute("class", "chart");
  const px = (f) => L + f * (W - L - R);
  const py = (f) => H - B - f * (H - T - B);
  for (const [f, label] of yTicks) {
    svg.append(svgEl("line", { x1: L, x2: W - R, y1: py(f), y2: py(f), class: "grid" }));
    svg.append(svgEl("text", { x: L - 8, y: py(f) + 4, "text-anchor": "end", class: "tick" }, label));
  }
  for (const [f, label] of xTicks) {
    svg.append(svgEl("text", { x: px(f), y: H - B + 18, "text-anchor": "middle", class: "tick" }, label));
  }
  svg.append(svgEl("text", { x: (L + W - R) / 2, y: H - 6, "text-anchor": "middle", class: "axis" }, x));
  svg.append(svgEl("text", { x: 14, y: (T + H - B) / 2, transform: `rotate(-90 14 ${(T + H - B) / 2})`, "text-anchor": "middle", class: "axis" }, y));
  return { px, py, W, H, L, R };
}

function legend(svg, names, W, R) {
  names.forEach((n, i) => {
    const x = W - R - 150 + i * 75;
    svg.append(svgEl("rect", { x, y: 8, width: 14, height: 4, rx: 2, class: `s${i}` }));
    svg.append(svgEl("text", { x: x + 20, y: 14, class: "tick" }, n));
  });
}

function lineChart(svg, series, { x, y, yMin, yMax }) {
  const n = Math.max(...series.map(([, v]) => v.length));
  const step = n > 200 ? 50 : n > 60 ? 25 : 10;
  const xTicks = [];
  for (let i = 0; i <= n; i += step) xTicks.push([n > 1 ? i / (n - 1) : 0, String(i)]);
  const yTicks = [0, 10, 20, 30, 40].map((v) => [(v - yMin) / (yMax - yMin), String(v)]);
  const { px, py, W, R } = frame(svg, { x, y, xTicks, yTicks });
  series.forEach(([, v], k) => {
    const d = v.map((q, i) => `${i ? "L" : "M"}${px(n > 1 ? i / (n - 1) : 0).toFixed(1)},${py((q - yMin) / (yMax - yMin)).toFixed(1)}`).join("");
    svg.append(svgEl("path", { d, class: `line s${k}` }));
  });
  legend(svg, series.map(([name]) => name), W, R);
}

function histogram(svg, series) {
  // log10 bins of read length, height = bases in the bin; series: [name, [[length, count]...]]
  let mn = Infinity, hi = 0;
  for (const [, h] of series) if (h.length) { mn = Math.min(mn, h[0][0]); hi = Math.max(hi, h[h.length - 1][0]); }
  const lo = Math.floor(Math.log10(Math.max(1, mn === Infinity ? 1 : mn)) * 10) / 10;
  const top = Math.ceil(Math.log10(Math.max(10, hi)) * 10) / 10;
  const nb = Math.max(10, Math.round((top - lo) * 20));
  const bins = series.map(([, h]) => {
    const b = new Float64Array(nb);
    for (const [x, c] of h) {
      const k = Math.min(nb - 1, Math.max(0, Math.floor(((Math.log10(Math.max(1, x)) - lo) / (top - lo)) * nb)));
      b[k] += x * c;
    }
    return b;
  });
  const max = Math.max(...bins.map((b) => Math.max(...b)));
  const xTicks = [];
  for (let e = Math.ceil(lo); e <= Math.floor(top); e++) {
    xTicks.push([(e - lo) / (top - lo), e >= 6 ? `${10 ** (e - 6)} Mb` : e >= 3 ? `${10 ** (e - 3)} kb` : `${10 ** e} bp`]);
  }
  const { px, py, W, R } = frame(svg, { x: "Read length", y: "Bases", xTicks, yTicks: [[0, "0"], [1, formatBp(max).join(" ")]] });
  bins.forEach((b, k) => {
    let d = `M${px(0)},${py(0)}`;
    for (let i = 0; i < nb; i++) d += `L${px(i / nb).toFixed(1)},${py(b[i] / max).toFixed(1)}L${px((i + 1) / nb).toFixed(1)},${py(b[i] / max).toFixed(1)}`;
    d += `L${px(1)},${py(0)}Z`;
    svg.append(svgEl("path", { d, class: `area s${k}` }));
  });
  legend(svg, series.map(([name]) => name), W, R);
}
