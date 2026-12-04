// Core-genome SNP phylogeny: Snippy for each sample against one reference,
// snippy-core for the core alignment, snp-dists for pairwise SNP distances and
// FastTree for a maximum-likelihood tree. Everything runs in this browser.
import { run as runTool, MAX_HOSTS } from "../engine/tools.js";
import { tools as snippyTools } from "./snippy.js";
import { parseNewick, midpointRoot, ladderize, drawTree } from "../lib/tree.js";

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
  // snippy-core checks these exist; they are used only by --mask auto
  minimap2: { runner: "perl", path: "/opt/snippy/helpers/unavailable" },
  bedtools: { runner: "perl", path: "/opt/snippy/helpers/unavailable" },
};

const decoder = new TextDecoder();

/** How many samples to map at once, each with `threads` threads: as many as
 * there are tool hosts (half the cores, at most 8). Much of a Snippy run is
 * single-threaded, so this beat fewer at once (6 E. coli samples, 15 cores:
 * 2 at once 53 s, 3: 40 s, 4: 39 s, 6: 32 s). */
export function sampleParallelism(threads) {
  const dev = Number(new URLSearchParams(globalThis.location?.search || "").get("parallel"));
  if (dev > 0) return Math.min(dev, MAX_HOSTS); // (timing runs)
  return threads > 0 ? MAX_HOSTS : 1;
}

export const phylo = {
  id: "phylo",
  name: "Core-genome tree",
  sub: "Snippy · snp-dists · FastTree",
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
    { id: "tree", label: "tree (FastTree)" },
  ],
  stageFromLine(line) {
    const m = /^>>> stage (\S+)/.exec(line);
    return m ? m[1] : null;
  },
  outputs: [
    { name: "core.nwk", label: "Tree (Newick)", primary: true },
    { name: "dists.tsv", label: "SNP distance matrix (TSV)" },
    { name: "core.aln", label: "Core SNP alignment (FASTA)" },
    { name: "core.full.aln", label: "Whole-genome alignment (FASTA)" },
    { name: "core.txt", label: "Per-sample alignment summary" },
    { name: "core.tab", label: "Core SNP table" },
    { name: "core.vcf", label: "Core SNPs (VCF)" },
    { name: "samples.tsv", label: "Variants per sample (TSV)" },
    { name: "phylo.log", label: "Full log" },
  ],

  /** The reference picker lists the dropped FASTA files. */
  onFiles(files, root) {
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
          { cwd: "/work", liveStdout: true, parallel: true });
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
        if (/^\/work\/[^/]+$/.test(path)) outputs[path.slice(6)] = new Blob([data]);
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
      stats.replaceChildren(); svg.replaceChildren(); matrix.replaceChildren();
      return;
    }
    const tree = ladderize(midpointRoot(parseNewick(await outputs["core.nwk"].text())));
    drawTree(svg, tree, { highlight: "Reference" });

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

    // distance matrix, shaded by distance (ordered as the tree's tips)
    const order = [];
    (function tips(n) { if (!n.children.length) order.push(n.name); n.children.forEach(tips); })(tree);
    const idx = order.map((n) => names.indexOf(n)).filter((i) => i >= 0);
    matrix.replaceChildren();
    const head = matrix.createTHead().insertRow();
    head.append(document.createElement("th"));
    for (const i of idx) {
      const th = document.createElement("th");
      th.textContent = names[i];
      th.className = "num rot";
      head.append(th);
    }
    const body = matrix.createTBody();
    for (const i of idx) {
      const tr = body.insertRow();
      const th = document.createElement("th");
      th.textContent = names[i];
      tr.append(th);
      for (const j of idx) {
        const td = tr.insertCell();
        td.textContent = d[i][j];
        td.className = "num";
        if (i !== j) td.style.setProperty("--heat", (1 - d[i][j] / (max || 1)).toFixed(3));
      }
    }
  },
};
