// Compare genomes: whole-genome alignment of 2 to 16 bacterial genomes.
//
// Every pair is aligned with minimap2 2.30 (the WebAssembly build the reference-guided
// assembly uses, vendor/refasm/minimap2), one run after another, each on one thread: a
// pair of bacterial genomes takes seconds, and each thread more held its own alignment
// memory to the end (E. coli Sakai against a 9-contig E. coli draft: 1 thread 480 MB,
// 1.9 s; 2 threads 760 MB, 1.3 s; 4 threads 1.5 GB, 1.0 s). The preset (asm5, asm10 or
// asm20) follows each pair's distance, estimated first from MinHash sketches (lib/wga.js),
// unless the form names one.
// minimap2's PAF is read as a stream; collinear blocks, the contig layout, the numbers and
// the unique regions are worked out from it on the page (lib/wga.js), so the results page
// can change the minimum block length without aligning again (workflows/wga-view.js).
//
// GenBank input: the sequence goes to minimap2 as FASTA, the genes to the drawing.
import { run as runTool } from "../engine/tools.js";
import { FastaScanner, sketchDistance, choosePreset, PafReader, readPafBlob, compare, blocksTsv, uniqueTsv, pairsTsv } from "../lib/wga.js";
import { fromGenbank } from "../lib/seqio.js";

const $ = (sel, root) => root.querySelector(sel);
const FASTA_RE = /\.(fasta|fna|fa|fas|fsa|ffn|seq)(\.gz)?$/i;
const GENBANK_RE = /\.(gb|gbk|gbff|genbank)(\.gz)?$/i;
export const MAX_GENOMES = 16;
const GENE_TYPES = new Set(["CDS", "tRNA", "rRNA", "ncRNA", "tmRNA"]);
export const DEFAULTS = { minLen: 1000, maxGap: 10000, minUnique: 1000 };

export const isGenomeFile = (name) => FASTA_RE.test(name) || GENBANK_RE.test(name);
const stemOf = (name) => name.replace(/\.gz$/i, "").replace(/\.[^.]+$/, "");

async function streamOf(blob) {
  const head = new Uint8Array(await blob.slice(0, 2).arrayBuffer());
  const s = blob.stream();
  return head[0] === 0x1f && head[1] === 0x8b ? s.pipeThrough(new DecompressionStream("gzip")) : s;
}
async function textOf(blob) { return new Response(await streamOf(blob)).text(); }

/** Feed a file through a FastaScanner, as a stream. */
async function scan(blob) {
  const sc = new FastaScanner();
  const reader = (await streamOf(blob)).getReader();
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    sc.push(value);
  }
  return sc.end();
}

/**
 * One genome from its file: { info: { name, file, size, kind, input, contigs, genes }, input: File, sketch }.
 * genes: [contig index, start, end, strand, name] (GenBank only).
 */
export async function readGenome(file) {
  if (GENBANK_RE.test(file.name)) {
    const recs = fromGenbank(await textOf(file)).filter((r) => r.type === "dna" && r.seq.length);
    if (!recs.length) throw new Error(`${file.name}: no DNA sequence in this GenBank file.`);
    const genes = [];
    recs.forEach((r, ci) => {
      for (const f of r.features) if (GENE_TYPES.has(f.type) && f.end > f.start) genes.push([ci, f.start, f.end, f.strand, f.name]);
    });
    const fasta = new File([recs.map((r) => `>${r.name}\n${r.seq}\n`).join("")], stemOf(file.name) + ".from-genbank.fna");
    const sc = await scan(fasta);
    return { info: { name: stemOf(file.name), file: file.name, size: file.size, kind: "genbank", input: fasta.name, contigs: sc.contigs, genes },
      input: fasta, sketch: sc.sketch() };
  }
  const sc = await scan(file);
  if (!sc.contigs.length) throw new Error(`${file.name}: no sequence found (is it FASTA?).`);
  return { info: { name: stemOf(file.name), file: file.name, size: file.size, kind: "fasta", input: file.name, contigs: sc.contigs, genes: null },
    input: file, sketch: sc.sketch() };
}

const bpText = (n) => (n >= 1e6 ? (n / 1e6).toFixed(2) + " Mb" : n >= 1e3 ? (n / 1e3).toFixed(1) + " kb" : n + " bp");
const safe = (s) => s.replace(/[^A-Za-z0-9._-]+/g, "_");

/** Results files: genomes.json (what the results page reads) and one PAF per pair. */
async function compareGenomes({ files, values, say, env }) {
  const usable = files.filter((f) => isGenomeFile(f.name));
  if (usable.length < 2) throw new Error("Add at least two genomes (FASTA or GenBank).");
  if (usable.length > MAX_GENOMES) throw new Error(`Add at most ${MAX_GENOMES} genomes.`);

  say("=== step: read");
  const genomes = [];
  const used = new Set();
  for (const f of usable) {
    const g = await readGenome(f);
    let name = g.info.name, n = 2;
    while (used.has(name)) name = `${g.info.name}_${n++}`;
    used.add(name);
    g.info.name = name;
    const total = g.info.contigs.reduce((s, c) => s + c.length, 0);
    say(`${name}: ${g.info.contigs.length} sequence${g.info.contigs.length === 1 ? "" : "s"}, ${bpText(total)}` +
      (g.info.genes ? `, ${g.info.genes.length} genes` : ""));
    genomes.push(g);
  }

  say("=== step: distance");
  const pick = values["wga-preset"] || "auto";
  const pairs = [];
  for (let i = 0; i < genomes.length; i++) {
    for (let j = i + 1; j < genomes.length; j++) {
      const distance = sketchDistance(genomes[i].sketch, genomes[j].sketch);
      const preset = pick === "auto" ? choosePreset(distance) : pick;
      pairs.push({ a: i, b: j, distance, preset });
      say(`${genomes[i].info.name} and ${genomes[j].info.name}: about ${(100 * (1 - distance)).toFixed(1)}% identical; preset ${preset}`);
    }
  }

  say("=== step: align");
  const outputs = {};
  const raw = [];
  for (const [n, p] of pairs.entries()) {
    const A = genomes[p.a], B = genomes[p.b];
    const args = ["-x", p.preset, "-c", "--secondary=no", "-t", "1", "/input/" + A.input.name, "/input/" + B.input.name];
    say(`[${n + 1}/${pairs.length}] $ minimap2 ${args.join(" ")}`);
    const t0 = performance.now();
    const res = await runTool("minimap2", args, null, { files: [], dirs: ["/work"] }, [A.input, B.input], say, env, { cwd: "/work" });
    if (res.code !== 0) throw new Error(`minimap2 stopped with code ${res.code} on ${A.info.name} and ${B.info.name}.`);
    p.seconds = Math.round((performance.now() - t0) / 100) / 10;
    const hits = [];
    const reader = new PafReader((h) => hits.push(h));
    for (let o = 0; o < res.stdout.length; o += 1 << 20) reader.push(res.stdout.subarray(o, o + (1 << 20)));
    reader.end();
    p.paf = `${safe(A.info.name)}_vs_${safe(B.info.name)}.paf`;
    outputs[p.paf] = new Blob([res.stdout]);
    raw.push({ a: p.a, b: p.b, hits, preset: p.preset, distance: p.distance });
    say(`${hits.length} alignments in ${p.seconds} s`);
  }

  say("=== step: tables");
  const infos = genomes.map((g) => g.info);
  const model = compare(infos, raw, DEFAULTS);
  outputs["genomes.json"] = new Blob([JSON.stringify({ version: 1, genomes: infos, pairs, settings: DEFAULTS })], { type: "application/json" });
  outputs["blocks.tsv"] = new Blob([blocksTsv(infos, model.pairs)]);
  outputs["pairs.tsv"] = new Blob([pairsTsv(infos, model.pairs)]);
  outputs["unique-regions.tsv"] = new Blob([uniqueTsv(infos, model.unique)]);
  say(`${model.totals.blocks} collinear blocks, ${model.totals.inversions} inverted, ${model.totals.breakpoints} rearrangement breakpoints; ` +
    `${model.unique.length} unique regions`);
  return outputs;
}

/** The saved run back: { genomes, pairs: [{ a, b, preset, distance, hits }] }. */
export async function loadRun(outputs) {
  const meta = JSON.parse(await outputs["genomes.json"].text());
  const pairs = [];
  for (const p of meta.pairs) {
    const blob = outputs[p.paf];
    pairs.push({ ...p, hits: blob ? await readPafBlob(blob) : [], missing: !blob });
  }
  return { genomes: meta.genomes, pairs };
}

export const wga = {
  id: "wga",
  name: "Compare genomes",
  sub: "minimap2 · whole-genome alignment",
  template: "tpl-wga",
  busyLabel: "Aligning…",
  againLabel: "Run again",
  addHint: "Add two or more genomes to start",
  tools: { minimap2: "vendor/refasm/minimap2" },
  example: null,
  stages: [
    { id: "read", label: "read genomes" },
    { id: "distance", label: "estimate distances" },
    { id: "align", label: "align each pair" },
    { id: "tables", label: "blocks and numbers" },
  ],
  stageFromLine(line) {
    const m = /^=== step: (\w+)/.exec(line);
    return m ? m[1] : null;
  },
  outputs: [
    { name: "blocks.tsv", label: "Collinear blocks (TSV)", primary: true },
    { name: "unique-regions.tsv", label: "Unique regions (TSV)" },
    { name: "pairs.tsv", label: "Numbers per pair (TSV)" },
    { name: "genomes.json", label: "Genomes and settings (JSON)" },
    { name: "compare.log", label: "Full log" },
  ],
  listOutputs(outputs) {
    const pafs = Object.keys(outputs).filter((k) => k.endsWith(".paf")).sort()
      .map((name) => ({ name, label: `Alignments, ${name.replace(/\.paf$/, "").replace("_vs_", " and ")} (PAF)` }));
    return [...this.outputs.slice(0, 3), ...pafs, ...this.outputs.slice(3)];
  },

  onFiles(files, root) {
    root.wgaFiles = files;
    const note = $("#wga-detected", root);
    if (!note) return;
    const ok = files.filter((f) => isGenomeFile(f.name));
    const other = files.length - ok.length;
    const pairs = (ok.length * (ok.length - 1)) / 2;
    note.textContent = !files.length ? ""
      : ok.length < 2 ? "Add at least two genomes."
        : ok.length > MAX_GENOMES ? `${ok.length} genomes: at most ${MAX_GENOMES} can be compared at once.`
          : `${ok.length} genomes: ${pairs} pair${pairs === 1 ? "" : "s"} to align.` +
            (other ? ` ${other} file${other === 1 ? " is" : "s are"} not a genome and will be left out.` : "");
  },

  buildEnv() { return { TMPDIR: "/tmp", HOME: "/work" }; },

  async runOnPage({ files, values, onLine, env }) {
    const log = [];
    const say = (line) => { log.push(line); onLine(line); };
    const outputs = await compareGenomes({ files, values, say, env });
    outputs["compare.log"] = new Blob([log.join("\n") + "\n"]);
    return { code: 0, outputs };
  },

  async renderResults(root, outputs, ok) {
    const verdict = $("#verdict", root);
    const host = $("#wga-view", root);
    host.replaceChildren();
    if (!ok || !outputs["genomes.json"]) {
      verdict.textContent = "No comparison was made. Check the log for details.";
      verdict.className = "verdict partial";
      return;
    }
    const data = await loadRun(outputs);
    const { mountView } = await import("./wga-view.js");
    mountView(root, host, data);
  },
};
