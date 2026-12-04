// Genome browser view: the app's own canvas browser (view/genome-view.js) over local files.
//
// Files stay where they are: a BAM is read by byte range through its index
// (data/bam.js; a missing index is built here in one pass), so a file of a few
// hundred MB is never copied. The reference, annotations and variants of a
// bacterial genome are small and are read whole. Multi-record GenBank (Bakta's
// .gbff) gives the sequence and its features. A GFA opens in the assembly graph
// panel (gfa-graph.js). The tools for the region in view (sequence, primers,
// search, ORFs, restriction sites, GC tracks, BLAST, bookmarks) are browser-tools.js.
import { kindOf, findIndex, isGzip, gunzip, genbankToFastaGff } from "./formats.js";
import { drawGraph } from "./gfa-graph.js";
import { register as registerTool, run as runTool } from "../engine/tools.js";
import { browserTools } from "./browser-tools.js";
import { GenomeView } from "./view/genome-view.js";
import { readReference, readFeatures, readVariants, readSignal, openAlignments } from "./view/sources.js";

const $ = (sel, root) => root.querySelector(sel);

const state = {
  el: null, // the view's DOM, kept while other workflows are shown
  browser: null,
  genome: null, // { name, names: [...] }
  loaded: [], // { name, kind, note }
  busy: Promise.resolve(),
};

export const genomeBrowser = {
  id: "browser",
  name: "Genome browser",
  sub: "reads · variants · genes · assembly graph",
  template: "tpl-browser",

  /** Show the view in `main` (built once, then re-attached as it was). */
  mount(main) {
    if (!state.el) {
      const frag = document.getElementById(this.template).content.cloneNode(true);
      state.el = document.createElement("div");
      state.el.className = "browser-view";
      state.el.append(frag);
      setup(state.el);
    }
    main.replaceChildren(state.el);
  },

  /** The genome view, once a reference is loaded (for scripting: .search("dnaK"), .goTo(region)). */
  get view() { return state.browser; },

  /** The tool panel (browser-tools.js): .target(), .scan(op, args), .goTo(region), .bookmarks. */
  tools: browserTools,

  /** Load files into the browser (from the file picker or another workflow's results). */
  open(files) {
    state.busy = state.busy.then(() => load(Array.from(files))).catch((e) => status(String(e.message || e), true));
    return state.busy;
  },
};

function setup(root) {
  const input = $("#gb-files", root);
  const drop = $("#gb-drop", root);
  input.addEventListener("change", () => { genomeBrowser.open(input.files); input.value = ""; });
  for (const ev of ["dragenter", "dragover"]) drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add("over"); });
  for (const ev of ["dragleave", "drop"]) drop.addEventListener(ev, () => drop.classList.remove("over"));
  drop.addEventListener("drop", (e) => { e.preventDefault(); genomeBrowser.open(e.dataTransfer.files); });
  $("#gb-clear", root).addEventListener("click", () => {
    state.busy = state.busy.then(reset);
  });
  browserTools.setup(root, () => state.browser, { register: registerTool, run: runTool });
}

async function reset() {
  state.browser?.destroy();
  state.browser = null;
  state.genome = null;
  state.loaded = [];
  browserTools.reset();
  $("#gb-view", state.el).replaceChildren();
  $("#gb-graph-panel", state.el).hidden = true;
  $("#gb-stage", state.el).hidden = true;
  $("#gb-empty", state.el).hidden = false;
  showLoaded();
  status("");
}

function status(text, error = false) {
  if (!state.el) return;
  const s = $("#gb-status", state.el);
  s.textContent = text;
  s.classList.toggle("err", error);
}

function showLoaded() {
  const list = $("#gb-loaded", state.el);
  list.hidden = !state.loaded.length;
  list.replaceChildren(...state.loaded.map((f) => {
    const s = document.createElement("span");
    s.innerHTML = "<b></b> <small></small>";
    s.querySelector("b").textContent = f.name;
    s.querySelector("small").textContent = f.note || f.kind;
    if (f.error) s.className = "err";
    return s;
  }));
}

const fileOf = (blob, name) => (blob instanceof File && blob.name === name ? blob : new File([blob], name));

async function load(files) {
  const t0 = performance.now();
  const sorted = { fasta: [], genbank: [], gfa: [], tracks: [] };
  for (const f of files) {
    const k = kindOf(f.name);
    if (k === "fasta") sorted.fasta.push(f);
    else if (k === "genbank") sorted.genbank.push(f);
    else if (k === "gfa") sorted.gfa.push(f);
    else if (["bam", "cram", "vcf", "gff", "bed", "wig"].includes(k)) sorted.tracks.push(f);
    else if (!["bai", "crai", "tabix", "fai"].includes(k)) {
      state.loaded.push({ name: f.name, kind: "?", note: "not a format the browser reads", error: true });
    }
  }

  for (const g of sorted.gfa) {
    status(`Laying out ${g.name}…`);
    const text = await (await maybeGunzip(g)).text();
    await new Promise((r) => setTimeout(r, 30)); // let the status show before the layout runs
    $("#gb-graph-panel", state.el).hidden = false;
    $("#gb-stage", state.el).hidden = false;
    $("#gb-empty", state.el).hidden = true;
    const info = drawGraph($("#gb-graph", state.el), text, $("#gb-graph-info", state.el));
    $("#gb-graph-title", state.el).textContent = g.name;
    state.loaded.push({ name: g.name, kind: "gfa", note: `graph: ${info.segments} segments, ${info.links} links` });
  }

  // A reference: the first FASTA, else a GenBank file (its sequence + features).
  let genbankTracks = [];
  const genbanks = [];
  for (const g of sorted.genbank) {
    status(`Reading ${g.name}…`);
    const conv = genbankToFastaGff(await (await maybeGunzip(g)).text());
    const stem = g.name.replace(/\.(gz)$/i, "").replace(/\.[^.]+$/, "");
    genbanks.push({ name: g.name, fasta: new File([conv.fasta], stem + ".fna"), gff: new File([conv.gff], stem + ".gff3") });
  }
  const refFile = sorted.fasta[0] || (!state.genome || sorted.genbank.length ? genbanks[0]?.fasta : null);
  if (refFile) {
    await loadReference(refFile, sorted.fasta[0] ? null : genbanks[0].name);
    for (const extra of sorted.fasta.slice(1)) {
      state.loaded.push({ name: extra.name, kind: "fasta", note: "not loaded: one reference at a time", error: true });
    }
  }
  genbankTracks = genbanks.map((g) => ({ file: g.gff, label: g.name }));

  if (!state.genome && (sorted.tracks.length || genbankTracks.length)) {
    throw new Error("Open a reference first: a FASTA (or GenBank) file of the genome the reads and features belong to.");
  }

  for (const t of genbankTracks) await addTrack(t.file, files, t.label);
  for (const f of sorted.tracks) {
    try {
      await addTrack(f, files);
    } catch (e) {
      state.loaded.push({ name: f.name, kind: kindOf(f.name), note: String(e.message || e), error: true });
      console.warn(e);
    }
  }
  showLoaded();
  const secs = ((performance.now() - t0) / 1000).toFixed(1);
  status(state.genome ? `Loaded in ${secs} s.` : "");
}

const maybeGunzip = async (f) => (await isGzip(f) ? gunzip(f) : f);

async function loadReference(file, fromGenbank) {
  status(`Reading ${file.name}…`);
  let fasta = await maybeGunzip(file);
  if (fasta !== file) fasta = fileOf(fasta, file.name.replace(/\.gz$/i, ""));
  const ref = await readReference(fasta);
  if (!ref.contigs.length) throw new Error(`${file.name} has no sequences in it.`);
  const name = fromGenbank || file.name;
  ref.name = name;
  $("#gb-stage", state.el).hidden = false;
  $("#gb-empty", state.el).hidden = true;
  if (!state.browser) state.browser = new GenomeView($("#gb-view", state.el));
  state.browser.setReference(ref);
  state.genome = { name, names: ref.contigs.map((c) => c.name) };
  browserTools.setReference(fasta, name);
  state.loaded = state.loaded.filter((f) => f.kind === "gfa");
  const n = ref.contigs.length;
  state.loaded.push({ name, kind: "reference",
    note: `reference: ${n} sequence${n === 1 ? "" : "s"}, ${(ref.contigs.reduce((a, c) => a + c.length, 0) / 1e6).toFixed(2)} Mb` });
}

async function addTrack(file, all, label) {
  const kind = kindOf(file.name);
  const name = label ? `${label} (features)` : file.name;
  const view = state.browser;
  const known = new Set(state.genome.names);
  const count = (n, word) => `${n.toLocaleString("en-GB")} ${word}${n === 1 ? "" : "s"}`;
  const elsewhere = (chrs) => {
    const off = [...new Set(chrs)].filter((c) => !known.has(c));
    return off.length ? `; ${off.length === 1 ? `"${off[0]}" is` : `${off.length} sequence names are`} not in the reference` : "";
  };
  status(`Loading ${name}…`);
  if (kind === "cram") throw new Error("CRAM is not read here: convert it to BAM (samtools view -b)");
  if (kind === "bam") {
    const index = findIndex(file, all, ["bai"]);
    const source = await openAlignments(file, index, (frac) => status(`Indexing ${file.name}… ${Math.round(frac * 100)} %`));
    view.addTrack({ type: "alignments", name, source });
    state.loaded.push({ name: file.name, kind, note: `alignments${index ? "" : ", index made here"}${elsewhere(source.refs.map((r) => r.name))}` });
    return;
  }
  if (kind === "vcf") {
    if (/\.bcf(\.gz)?$/i.test(file.name)) throw new Error("BCF is not read here: convert it to VCF (bcftools view)");
    const vcf = await readVariants(file);
    view.addTrack({ type: "variants", name, records: vcf.records });
    // show the sequence that has variants, not an empty first one
    const first = vcf.records[0];
    const len = first && view.contigs.find((c) => c.name === first.chr)?.length;
    if (len && !vcf.records.some((r) => r.chr === view.chr)) view.goTo({ chr: first.chr, start: 0, end: len }, { animate: false });
    state.loaded.push({ name: file.name, kind, note: count(vcf.records.length, "variant") + elsewhere(vcf.records.map((r) => r.chr)) });
    return;
  }
  if (kind === "gff" || kind === "bed") {
    if (kind === "bed" && /\.(bedgraph|bdg)(\.gz)?$/i.test(file.name)) {
      const points = await readSignal(file);
      view.addTrack({ type: "signal", name, features: points });
      state.loaded.push({ name: file.name, kind, note: "signal" + elsewhere(points.map((p) => p.chr)) });
      return;
    }
    const plain = /\.gz$/i.test(file.name) ? await gunzip(file) : file;
    const features = await readFeatures(plain, kind);
    view.addTrack({ type: "features", name, features });
    if (kind === "gff") browserTools.addAnnotation(plain);
    state.loaded.push({ name: label || file.name, kind, note: count(features.length, kind === "bed" ? "interval" : "feature") + elsewhere(features.map((f) => f.chr)) });
    return;
  }
  if (kind === "wig") {
    if (/\.(bw|bigwig)$/i.test(file.name)) throw new Error("bigWig is not read here: use a .wig or .bedgraph file");
    const points = await readSignal(file);
    view.addTrack({ type: "signal", name, features: points });
    state.loaded.push({ name: file.name, kind, note: "signal" + elsewhere(points.map((p) => p.chr)) });
    return;
  }
  throw new Error("not a track format");
}
