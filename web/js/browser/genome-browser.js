// Genome browser view: igv.js (vendored, web/vendor/igv) over local files.
//
// Files stay where they are: igv.js reads File/Blob objects by byte range
// (File.slice), so a BAM of a few hundred MB is never copied. What the page adds:
// a FASTA index built in one streaming pass (formats.js faidx), a BAM/CRAM index
// made with the WebAssembly samtools when one is missing, and multi-record
// GenBank (Bakta's .gbff) turned into FASTA + GFF3. A GFA opens in the assembly
// graph panel (gfa-graph.js). The tools for the region in view (sequence, primers,
// search, ORFs, restriction sites, GC tracks, BLAST, bookmarks) are browser-tools.js.
import { kindOf, findIndex, isGzip, gunzip, faidx, genbankToFastaGff } from "./formats.js";
import { drawGraph } from "./gfa-graph.js";
import { register as registerTool, run as runTool } from "../engine/tools.js";
import { browserTools } from "./browser-tools.js";

const $ = (sel, root) => root.querySelector(sel);
const IGV_URL = new URL("../../vendor/igv/igv.esm.min.js", import.meta.url).href;

const state = {
  el: null, // the view's DOM, kept while other workflows are shown
  browser: null,
  genome: null, // { name, names: [...] }
  loaded: [], // { name, kind, note }
  busy: Promise.resolve(),
};

let igvModule = null;
const igv = () => (igvModule ||= import(IGV_URL).then((m) => m.default || m));

export const genomeBrowser = {
  id: "browser",
  name: "Genome browser",
  sub: "igv.js · assembly graph",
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

  /** The igv.js browser, once a reference is loaded (for scripting: .search("dnaK")). */
  get igv() { return state.browser; },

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
  if (state.browser) (await igv()).removeBrowser(state.browser);
  state.browser = null;
  state.genome = null;
  state.loaded = [];
  browserTools.reset();
  $("#gb-igv", state.el).replaceChildren();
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
    await loadReference(refFile, sorted.fasta[0] ? null : genbanks[0].name, files);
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
  status(state.genome ? `Loaded in ${secs} s. In the browser's search box, type a contig, a position (contig_1:1000-2000) or a gene name.` : "");
}

const maybeGunzip = async (f) => (await isGzip(f) ? gunzip(f) : f);

async function loadReference(file, fromGenbank, all) {
  status(`Indexing ${file.name}…`);
  let fasta = await maybeGunzip(file);
  if (fasta !== file) fasta = fileOf(fasta, file.name.replace(/\.gz$/i, ""));
  const given = findIndex(file, all, ["fai"]);
  let index = given;
  let idx = null;
  if (!index) {
    idx = await faidx(fasta);
    if (idx.fai) index = new File([idx.fai], fasta.name + ".fai");
  }
  const name = fromGenbank || file.name;
  const reference = { id: name, name, fastaURL: fasta };
  if (index) reference.indexURL = index;
  else reference.indexed = false; // uneven line lengths: igv.js reads the whole file (fine for bacteria)

  const lib = await igv();
  $("#gb-stage", state.el).hidden = false;
  $("#gb-empty", state.el).hidden = true;
  if (!state.browser) {
    state.browser = await lib.createBrowser($("#gb-igv", state.el), {
      reference,
      loadDefaultGenomes: false,
      showCircularViewButton: false,
      showSVGButton: true,
      tracks: [],
    });
  } else {
    await state.browser.loadGenome(reference);
  }
  state.genome = { name, names: idx?.names || [] };
  browserTools.setReference(fasta, name);
  state.loaded = state.loaded.filter((f) => f.kind === "gfa");
  const n = idx?.names?.length;
  state.loaded.push({ name, kind: "reference",
    note: `reference${n ? `: ${n} sequence${n === 1 ? "" : "s"}, ${(idx.lengths.reduce((a, b) => a + b, 0) / 1e6).toFixed(2)} Mb` : ""}` +
      (index ? "" : " (not indexable; read whole)") });
}

async function addTrack(file, all, label) {
  const kind = kindOf(file.name);
  const name = label ? `${label} (features)` : file.name;
  status(`Loading ${name}…`);
  let config;
  if (kind === "bam" || kind === "cram") {
    let index = findIndex(file, all, [kind === "bam" ? "bai" : "crai", "tabix"]);
    let note = "";
    if (!index) {
      status(`Indexing ${file.name} (samtools index)…`);
      try {
        index = await samtoolsIndex(file, kind);
        note = ", index made here";
      } catch (e) {
        // A small BAM can still be shown by reading it whole (igv.js keeps every read in memory).
        if (kind !== "bam" || file.size > SMALL_BAM) throw e;
        console.warn(e);
        note = ", read whole (no index)";
      }
    }
    config = { type: "alignment", format: kind, name, url: file,
      // keep memory and drawing in check on deep bacterial coverage
      visibilityWindow: 30000, samplingDepth: 100 };
    if (index) config.indexURL = index;
    else config.indexed = false;
    await state.browser.loadTrack(config);
    state.loaded.push({ name: file.name, kind, note: `alignments${note}` });
    return;
  }
  if (kind === "vcf") {
    const index = findIndex(file, all, ["tabix"]);
    let url = file;
    if (!index && /\.(gz|bgz)$/i.test(file.name)) url = await gunzip(file);
    config = { type: "variant", format: "vcf", name, url, displayMode: "EXPANDED" };
    if (index) config.indexURL = index;
    else config.indexed = false;
  } else if (kind === "gff" || kind === "bed") {
    let url = file;
    if (/\.gz$/i.test(file.name)) url = await gunzip(file);
    const format = kind === "bed" ? "bed" : (/\.gtf/i.test(file.name) ? "gtf" : "gff3");
    config = { type: "annotation", format, name, url, indexed: false, displayMode: "EXPANDED",
      // find genes by name or locus tag from the search box
      searchableFields: ["name", "gene", "locus_tag", "ID", "id", "Name"],
      // Bakta's GFF3 carries the genome after ##FASTA: igv.js stops reading there
      visibilityWindow: -1 };
  } else if (kind === "wig") {
    config = { type: "wig", name, url: file, format: /\.(bw|bigwig)$/i.test(file.name) ? "bigwig" : "wig" };
  } else {
    throw new Error("not a track format");
  }
  await state.browser.loadTrack(config);
  if (kind === "gff" && config.format === "gff3") browserTools.addAnnotation(config.url);
  state.loaded.push({ name: label || file.name, kind, note: { vcf: "variants", gff: "features", bed: "intervals", wig: "signal" }[kind] });
}

const SMALL_BAM = 64 << 20;
let samtoolsReady = false;
/** A .bai/.crai for an alignment file, made with the WebAssembly samtools (tools/snippy). */
async function samtoolsIndex(file, kind) {
  if (!samtoolsReady) { registerTool("samtools", "vendor/snippy/samtools"); samtoolsReady = true; }
  const ext = kind === "bam" ? ".bai" : ".crai";
  const out = "/work/" + file.name + ext;
  const lines = [];
  const res = await runTool("samtools", ["index", "/input/" + file.name, out], null,
    { files: [], dirs: ["/work"] }, [file], (l) => lines.push(l), {}, { cwd: "/work" })
    .catch((e) => { throw new Error(`no index, and samtools index could not run (${e.message}); add the ${ext} file`); });
  const made = res.changed.find(([p]) => p === out);
  if (res.code !== 0 || !made) {
    throw new Error(`samtools index failed${lines.length ? ": " + lines.slice(-2).join(" ") : ""}` +
      (kind === "bam" ? " (is the BAM sorted by position?)" : ""));
  }
  return new File([made[1]], file.name + ext);
}
