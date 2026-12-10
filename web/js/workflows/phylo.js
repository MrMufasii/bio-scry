// Core-genome SNP phylogeny: Snippy for each sample against one reference,
// snippy-core for the core alignment, snp-dists for pairwise SNP distances and
// FastTree or IQ-TREE 2 for a maximum-likelihood tree. Everything runs in this
// browser.
import { run as runTool, MAX_HOSTS } from "../engine/tools.js";
import { blobOf } from "../lib/bytes.js";
import { tools as snippyTools } from "./snippy.js";
import { parseNewick } from "../lib/tree.js";
import { treeView } from "../ui/treeview.js";

const $ = (sel, root) => root.querySelector(sel);
const FASTA_RE = /\.(fasta|fna|fa|fas|fsa|ffn|gbk|gb|gbff)(\.gz)?$/i;
const FASTQ_RE = /\.(fastq|fq)(\.gz)?$/i;
const READ_SUFFIX = /([._-](R?[12]))(_001)?$/i;

/** Sample name of a file: its name without extension (and without _R1/_2 for reads). */
function stem(path) {
  const base = path.split("/").pop().replace(/\.gz$/i, "").replace(/\.[^.]+$/, "");
  return FASTQ_RE.test(path) ? base.replace(READ_SUFFIX, "") : base;
}
/** Folder-safe sample name (it becomes a sequence name in the alignment). */
const safe = (s) => s.replace(/[^A-Za-z0-9_.-]+/g, "_");

/** Samples from the dropped files, given the reference's path. */
export function groupSamples(paths, refPath) {
  const samples = new Map();
  for (const p of paths) {
    if (p === refPath) continue;
    const name = safe(stem(p));
    if (FASTA_RE.test(p)) samples.set(name, { name, ctgs: p });
    else if (FASTQ_RE.test(p)) {
      const s = samples.get(name) || { name, reads: [] };
      (s.reads ||= []).push(p);
      samples.set(name, s);
    }
  }
  for (const s of samples.values()) s.reads?.sort();
  return [...samples.values()].sort((a, b) => a.name.localeCompare(b.name));
}

const tools = {
  ...snippyTools,
  "snippy-core": { runner: "perl", path: "/opt/snippy/bin/snippy-core" },
  "snp-sites": "vendor/phylo/snp-sites",
  "snp-dists": "vendor/phylo/snp-dists",
  FastTree: "vendor/phylo/FastTree",
  iqtree2: "vendor/phylo/iqtree2",
  // snippy-core checks these exist; they are used only by --mask auto
  minimap2: { runner: "perl", path: "/opt/snippy/helpers/unavailable" },
  bedtools: { runner: "perl", path: "/opt/snippy/helpers/unavailable" },
};

const decoder = new TextDecoder();
const text = (v) => (typeof v === "string" ? v : decoder.decode(v || new Uint8Array()));

/** Sequences and distinct columns (site patterns) of a FASTA alignment. */
export function alignmentShape(fasta) {
  const seqs = fasta.split(">").slice(1).map((r) => r.slice(r.indexOf("\n") + 1).replace(/\s+/g, ""));
  const sites = seqs[0]?.length || 0;
  const patterns = new Set();
  for (let i = 0; i < sites; i++) {
    let col = "";
    for (const q of seqs) col += q[i];
    patterns.add(col);
  }
  return { sequences: seqs.length, sites, patterns: patterns.size };
}

/**
 * IQ-TREE's arguments for the core SNP alignment (seed fixed, so a run can be
 * repeated). `constSites` is snp-sites -C's "A,C,G,T" counts of the constant
 * sites of the whole-genome alignment, or null.
 * - SNP-only alignment: the constant sites are given back with -fconst (branch
 *   lengths then are per genome site); without the counts, or when asked,
 *   the +ASC ascertainment correction; or nothing.
 * - Threads: IQ-TREE shares site patterns among its threads; below about 100
 *   patterns a thread they cost time (it warns so itself). One thread also gives
 *   the same numbers on every run.
 * - Ultrafast bootstrap needs four sequences.
 */
export function iqtreeArgs(values, shape, constSites) {
  const notes = [];
  let model = values["iq-model"] === "MFP" ? "MFP" : "GTR+G";
  let asc = values["iq-asc"] || "fconst";
  if (asc === "fconst" && !constSites) {
    asc = "asc";
    notes.push("No constant-site counts: using the +ASC correction instead of -fconst.");
  }
  if (asc === "asc") model += "+ASC";
  const dev = Number(new URLSearchParams(globalThis.location?.search || "").get("iqthreads"));
  const threads = dev > 0 ? dev // (test runs)
    : Math.max(1, Math.min(values.threads || 1, Math.floor(shape.patterns / 100)));
  const args = ["-s", "/work/core.aln", "--prefix", "/work/iqtree", "-m", model, "-seed", "1", "-T", String(threads)];
  if (asc === "fconst") args.push("-fconst", constSites);
  if (values["iq-boot"]) {
    if (shape.sequences >= 4) args.push("-B", "1000");
    else notes.push("Ultrafast bootstrap needs four or more sequences: left out.");
  }
  return { args, notes };
}

/** The project sample a tip of the tree is (tips are named after the files), or null. */
async function sampleLookup() {
  let project;
  try { project = await import("../core/project.js"); } catch { return () => null; }
  return (name) => {
    for (const s of project.samples || []) {
      if (safe(s.name) === name) return s;
      const files = [project.currentAssembly?.(s), ...(s.short || []), ...(s.long || [])].filter((f) => f?.name);
      if (files.some((f) => safe(stem(f.name)) === name)) return s;
    }
    return null;
  };
}

function showTreeOptions(root) {
  const box = $("#iq-options", root);
  if (box) box.hidden = $("#tree-method", root).value !== "iqtree";
}

/** How many samples to map at once, each with `threads` threads: two. Native
 * snippy-multi maps them one after another; a sample here takes longer than a
 * native one (Perl in WebAssembly), and one at a time the run is slower than
 * native. But each sample at once adds its whole memory: 6 E. coli samples on
 * 15 cores took 2.2 GB and 50 s one at a time, 4.1 GB and 28 s two at a time,
 * 8.5 GB and 18 s all at once, where native takes 38 s. Two is the fewest
 * that is not slower than native. */
const SAMPLES_AT_ONCE = 2;
export function sampleParallelism(threads) {
  const dev = Number(new URLSearchParams(globalThis.location?.search || "").get("parallel"));
  if (dev > 0) return Math.min(dev, MAX_HOSTS); // (timing runs)
  return threads > 0 ? Math.min(SAMPLES_AT_ONCE, MAX_HOSTS) : 1;
}

export const phylo = {
  id: "phylo",
  name: "Core-genome tree",
  sub: "Snippy · snp-dists · FastTree or IQ-TREE 2",
  template: "tpl-phylo",
  busyLabel: "Building the tree…",
  againLabel: "Build the tree again",
  addHint: "Add a reference and at least two samples",
  tools,
  example: null,
  stages: [
    { id: "samples", label: "map each sample" },
    { id: "core", label: "core alignment" },
    { id: "dists", label: "SNP distances" },
    { id: "tree", label: "tree" },
  ],
  stageFromLine(line) {
    const m = /^>>> stage (\S+)/.exec(line);
    return m ? m[1] : null;
  },
  outputs: [
    { name: "core.nwk", label: "Tree (Newick)", primary: true },
    { name: "core.contree", label: "Bootstrap consensus tree (Newick)" },
    { name: "core.iqtree", label: "IQ-TREE report" },
    { name: "core.iqtree.log", label: "IQ-TREE log" },
    { name: "dists.tsv", label: "SNP distance matrix (TSV)" },
    { name: "core.aln", label: "Core SNP alignment (FASTA)" },
    { name: "core.full.aln", label: "Whole-genome alignment (FASTA)" },
    { name: "core.txt", label: "Per-sample alignment summary" },
    { name: "core.tab", label: "Core SNP table" },
    { name: "core.vcf", label: "Core SNPs (VCF)" },
    { name: "samples.tsv", label: "Variants per sample (TSV)" },
    { name: "phylo.log", label: "Full log" },
  ],

  setup(root) {
    $("#tree-method", root).addEventListener("change", () => showTreeOptions(root));
    showTreeOptions(root);
  },

  /** The reference picker lists the dropped FASTA files. */
  onFiles(files, root) {
    showTreeOptions(root); // (settings may have been put back without a change event)
    const pick = $("#ref-pick", root);
    const fastas = files.map((f) => f.name).filter((n) => FASTA_RE.test(n));
    const prev = pick.value;
    pick.replaceChildren(...fastas.map((n) => new Option(n, n)));
    const guess = fastas.find((n) => n === prev) || fastas.find((n) => /ref/i.test(n)) || fastas[0];
    if (guess) pick.value = guess;
    pick.disabled = !fastas.length;
  },

  buildEnv() {
    return { PERL5LIB: "/opt/bioperl/lib", TMPDIR: "/tmp", HOME: "/work" };
  },

  async runOnPage({ files, inputPaths, values, onLine, env }) {
    const refPath = values["ref-pick"] ? "/input/" + values["ref-pick"] : null;
    if (!refPath) throw new Error("Add the reference genome (FASTA or GenBank) and pick it above.");
    const samples = groupSamples(inputPaths, refPath);
    if (samples.length < 2) throw new Error("Add at least two samples (assemblies as FASTA, or reads as FASTQ).");
    const log = [];
    const say = (line) => { log.push(line); onLine(line); };
    const outputs = {};
    const coreFiles = [];
    const perSample = [["sample", "input", "variants", "snps", "other"]];

    say(">>> stage samples");
    // Samples are independent: several run at once, each in its own tool host
    // (opts.parallel), each with the same --cpus as when run one by one (Snippy's
    // freebayes chunks depend on it, so outputs stay the same). Much of a Snippy
    // run is single-threaded (shredding, bwa index, the masked alignment).
    const width = Math.min(samples.length, sampleParallelism(values.threads));
    const results = new Array(samples.length);
    let next = 0;
    let failed = false;
    await Promise.all(Array.from({ length: width }, async () => {
      while (next < samples.length && !failed) {
        const k = next++;
        const s = samples[k];
        const lines = [];
        const sayS = (line) => { lines.push(line); onLine(line); };
        sayS(`$ snippy: sample ${k + 1} of ${samples.length}: ${s.name}`);
        const dir = "/work/" + s.name;
        // --force: the folder exists already (created for collecting its outputs)
        const args = ["--cpus", String(values.threads), "--force", "--outdir", dir, "--prefix", "snps", "--ref", refPath];
        if (s.ctgs) args.push("--ctgs", s.ctgs);
        else if (s.reads.length >= 2) args.push("--R1", s.reads[0], "--R2", s.reads[1]);
        else args.push("--se", s.reads[0]);
        if (values.mincov) args.push("--mincov", String(values.mincov));
        const res = await runTool("snippy", args, null, { files: [], dirs: [dir] }, files, sayS, env,
          { cwd: "/work", liveStdout: true, parallel: true,
            // (all snippy-core reads; the rest of the folder - shredded reads, BAM,
            // index: ~250 MB a sample - stays behind, as on disk natively)
            outputs: ["snps.aligned.fa", "snps.vcf", "snps.tab"].map((n) => dir + "/" + n) });
        results[k] = { res, lines };
        if (res.code !== 0) failed = true;
      }
    }));
    // in sample order, as when run one by one
    for (let k = 0; k < samples.length; k++) {
      if (!results[k]) continue;
      const { res, lines } = results[k];
      log.push(...lines);
      const s = samples[k];
      const dir = "/work/" + s.name;
      if (res.code !== 0) {
        say(`Snippy failed for ${s.name} (exit ${res.code}).`);
        outputs["phylo.log"] = new Blob([log.join("\n") + "\n"]);
        return { code: res.code, outputs };
      }
      let tab = "";
      for (const [path, data] of res.changed) {
        if (path === dir + "/snps.aligned.fa" || path === dir + "/snps.vcf") coreFiles.push([path, data]);
        if (path === dir + "/snps.tab") tab = decoder.decode(data);
      }
      const rows = tab.split("\n").filter(Boolean).slice(1).map((l) => l.split("\t"));
      const snps = rows.filter((r) => r[2] === "snp").length;
      perSample.push([s.name, (s.ctgs || s.reads.join(",")).split("/").pop(), rows.length, snps, rows.length - snps]);
    }
    outputs["samples.tsv"] = new Blob([perSample.map((r) => r.join("\t")).join("\n") + "\n"]);

    say(">>> stage core");
    const dirs = samples.map((s) => "/work/" + s.name);
    const core = await runTool("snippy-core", ["--ref", refPath, "--prefix", "core", ...dirs], null,
      { files: coreFiles, dirs: ["/work"] }, files, say, env, { cwd: "/work", liveStdout: true });
    const keep = (res) => {
      for (const [path, data] of res.changed) {
        if (/^\/work\/[^/]+$/.test(path)) outputs[path.slice(6)] = blobOf(data);
      }
    };
    keep(core);
    if (core.code !== 0 || !outputs["core.aln"]) {
      outputs["phylo.log"] = new Blob([log.join("\n") + "\n"]);
      return { code: core.code || 1, outputs };
    }
    const aln = new Uint8Array(await outputs["core.aln"].arrayBuffer());
    const alnBundle = { files: [["/work/core.aln", aln]], dirs: ["/work"] };

    say(">>> stage dists");
    const dists = await runTool("snp-dists", ["/work/core.aln"], null, alnBundle, [], say, {}, { cwd: "/work" });
    if (dists.code !== 0) {
      outputs["phylo.log"] = new Blob([log.join("\n") + "\n"]);
      return { code: dists.code, outputs };
    }
    outputs["dists.tsv"] = new Blob([dists.stdout]);

    say(">>> stage tree");
    if (values["tree-method"] === "iqtree") {
      // the constant sites of the whole-genome alignment, for -fconst
      let constSites = null;
      if ((values["iq-asc"] || "fconst") === "fconst" && outputs["core.full.aln"]) {
        const full = new Uint8Array(await outputs["core.full.aln"].arrayBuffer());
        say("$ snp-sites -C core.full.aln");
        const cs = await runTool("snp-sites", ["-C", "/work/core.full.aln"], null,
          { files: [["/work/core.full.aln", full]], dirs: ["/work"] }, [], say, {}, { cwd: "/work" });
        const counts = text(cs.stdout).trim();
        if (cs.code === 0 && /^\d+,\d+,\d+,\d+$/.test(counts)) constSites = counts;
        say(constSites ? `Constant sites (A,C,G,T): ${constSites}` : "snp-sites -C gave no counts.");
      }
      const { args, notes } = iqtreeArgs(values, alignmentShape(decoder.decode(aln)), constSites);
      notes.forEach(say);
      say("$ iqtree2 " + args.join(" ").replaceAll("/work/", ""));
      const iq = await runTool("iqtree2", args, null, alnBundle, [], say, {}, { cwd: "/work", liveStdout: true });
      const made = new Map(iq.changed || []);
      const take = (file, as) => { const data = made.get("/work/" + file); if (data) outputs[as] = blobOf(data); };
      take("iqtree.iqtree", "core.iqtree");
      take("iqtree.log", "core.iqtree.log");
      if (iq.code === 0) {
        take("iqtree.treefile", "core.nwk"); // (with bootstrap: the ML tree, support values as inner labels)
        take("iqtree.contree", "core.contree");
      }
      outputs["phylo.log"] = new Blob([log.join("\n") + "\n"]);
      return { code: iq.code, outputs };
    }
    say(`$ FastTree -nt -gtr core.aln`);
    const ft = await runTool("FastTree", ["-nt", "-gtr", "/work/core.aln"], null, alnBundle, [], say,
      { OMP_NUM_THREADS: String(values.threads) }, { cwd: "/work" });
    if (ft.code === 0) outputs["core.nwk"] = new Blob([ft.stdout]);
    outputs["phylo.log"] = new Blob([log.join("\n") + "\n"]);
    return { code: ft.code, outputs };
  },

  async renderResults(root, outputs, ok) {
    const verdict = $("#verdict", root);
    const stats = $("#stats", root);
    const svg = $("#tree", root);
    const matrix = $("#dist-table", root);
    if (!ok || !outputs["core.nwk"]) {
      const log = outputs["phylo.log"] ? await outputs["phylo.log"].text() : "";
      verdict.textContent = /No SNPs were detected/.test(log)
        ? "No tree: the genomes have no variable position that all of them cover. This happens when one genome matches only a small part of the reference, or when the genomes are identical. Leave out the genome with the least aligned sequence (see the per-sample summary) and run again."
        : "No tree was produced. Check the log for details.";
      verdict.className = "verdict partial";
      stats.replaceChildren(); svg?.replaceChildren(); matrix.replaceChildren();
      root._treeView?.destroy();
      root._treeView = null;
      $(".tv-host", root)?.replaceChildren();
      $(".fig-tools", root)?.replaceChildren();
      return;
    }
    const tree = parseNewick(await outputs["core.nwk"].text());
    showTreeOptions(root);
    const caption = $("#tree-caption", root);
    // the caption says how the tree is rooted now: the midpoint, or where the user put the root
    let captionOf = () => "";
    const rootWords = (side) => {
      if (!side) return "rooted at its midpoint";
      const named = side.length <= 3 ? side.join(side.length === 2 ? " and " : ", ") : `${side.slice(0, 2).join(", ")} and ${side.length - 2} more`;
      return `rooted by hand, on the branch that separates ${named} from the other tips`;
    };
    const setCaption = (side) => { if (caption) caption.textContent = captionOf(rootWords(side)); };
    if (caption) {
      const report = outputs["core.iqtree"] ? await outputs["core.iqtree"].text() : null;
      if (report) {
        const model = /^Model of substitution: (\S+)/m.exec(report)?.[1];
        const boot = /^Type of analysis:.*bootstrap/m.test(report) || !!outputs["core.contree"];
        const runLog = outputs["core.iqtree.log"] ? await outputs["core.iqtree.log"].text() : "";
        captionOf = (rooted) => `Maximum-likelihood tree of the core SNPs (IQ-TREE 2${model ? ", " + model : ""}), ${rooted}.` +
          (boot ? " Numbers on branches are ultrafast bootstrap support values (%, of 1000 replicates)." : "") +
          (/^Command:.* -fconst /m.test(runLog) ? " Branch lengths are substitutions per site of the whole genome (constant sites added)." : "");
      } else {
        captionOf = (rooted) => `Maximum-likelihood tree of the core SNPs, ${rooted}. Numbers on branches are FastTree's local support values (shown from 0.70).`;
      }
      setCaption(null);
    }

    const rows = (await outputs["dists.tsv"].text()).split("\n").filter(Boolean).map((l) => l.split("\t"));
    const names = rows.shift().slice(1);
    const d = rows.map((r) => r.slice(1).map(Number));
    const coreSites = (await outputs["core.aln"].text()).split("\n")[1]?.length || 0;
    const sampleIdx = names.map((n, i) => i).filter((i) => names[i] !== "Reference");
    let min = Infinity, max = 0, closest = null;
    for (const i of sampleIdx) for (const j of sampleIdx) {
      if (j <= i) continue;
      if (d[i][j] < min) { min = d[i][j]; closest = [names[i], names[j]]; }
      max = Math.max(max, d[i][j]);
    }
    verdict.className = "verdict";
    verdict.textContent = `${sampleIdx.length} samples; ${coreSites.toLocaleString()} core SNP sites. ` +
      (closest ? `Closest pair: ${closest[0]} and ${closest[1]} (${min} SNPs).` : "");
    const stat = (label, v) => `<div><dt>${label}</dt><dd>${v}</dd></div>`;
    stats.innerHTML = [
      stat("Samples", sampleIdx.length),
      stat("Core SNP sites", coreSites.toLocaleString()),
      stat("Closest pair", `${min}<small> SNPs</small>`),
      stat("Most distant", `${max}<small> SNPs</small>`),
    ].join("");

    // the tree to work in, and beside it the distance matrix in the order of its tips;
    // a selection in one shows in the other
    let view = null;
    let selected = new Set();
    const paintMatrix = () => {
      for (const cell of matrix.querySelectorAll("[data-name]")) cell.classList.toggle("sel", selected.has(cell.dataset.name));
      for (const td of matrix.querySelectorAll("td[data-pair]")) {
        const [a, b] = td.dataset.pair.split("\t");
        td.classList.toggle("sel", selected.has(a) && selected.has(b));
      }
    };
    const pick = (names, e) => {
      const add = e.ctrlKey || e.metaKey || e.shiftKey;
      const next = add ? new Set(selected) : new Set();
      const all = names.every((n) => selected.has(n));
      for (const n of names) (add && all ? next.delete(n) : next.add(n));
      selected = next;
      view?.select(selected);
      paintMatrix();
    };
    const drawMatrix = (order) => {
      const idx = order.map((n) => names.indexOf(n)).filter((i) => i >= 0);
      matrix.replaceChildren();
      const head = matrix.createTHead().insertRow();
      head.append(document.createElement("th"));
      for (const i of idx) {
        const th = document.createElement("th");
        th.textContent = names[i];
        th.className = "num rot";
        th.dataset.name = names[i];
        th.title = "Select in the tree";
        th.onclick = (e) => pick([names[i]], e);
        head.append(th);
      }
      const body = matrix.createTBody();
      for (const i of idx) {
        const tr = body.insertRow();
        const th = document.createElement("th");
        th.textContent = names[i];
        th.dataset.name = names[i];
        th.title = "Select in the tree";
        th.onclick = (e) => pick([names[i]], e);
        tr.append(th);
        for (const j of idx) {
          const td = tr.insertCell();
          td.textContent = d[i][j];
          td.className = "num";
          if (i !== j) {
            td.style.setProperty("--heat", (1 - d[i][j] / (max || 1)).toFixed(3));
            td.dataset.pair = names[i] + "\t" + names[j];
            td.onclick = (e) => pick([names[i], names[j]], e);
          }
        }
      }
      matrix.classList.add("dist-linked");
      paintMatrix();
    };

    const figure = $(".tree-figure", root);
    root._treeView?.destroy();
    let host = $(".tv-host", root);
    if (!host) {
      host = document.createElement("div");
      host.className = "tv-host";
      if (svg) svg.replaceWith(host); else $(".fig-tools", figure).after(host);
    }
    host.replaceChildren();
    const sampleFor = await sampleLookup();
    view = root._treeView = treeView(host, tree, {
      tools: $(".fig-tools", figure),
      highlight: "Reference",
      fileName: "tree",
      sampleFor: (name) => { const s = sampleFor(name); return s ? { id: s.id, name: s.name } : null; },
      onSelect: (names) => { selected = names; paintMatrix(); },
      onOrder: drawMatrix,
      onRoot: setCaption,
    });
  },
};
