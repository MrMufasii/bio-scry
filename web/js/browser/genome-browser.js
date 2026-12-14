// Genome browser view: the app's own canvas browser (view/genome-view.js) over local files.
//
// Files stay where they are: a BAM is read by byte range through its index
// (data/bam.js; a missing index is built here in one pass), so a file of a few
// hundred MB is never copied. The reference, annotations and variants of a
// bacterial genome are small and are read whole. Multi-record GenBank (Bakta's
// .gbff) gives the sequence and its features. A GFA opens in the assembly graph
// panel (gfa-graph.js). The tools for the region in view (sequence, primers,
// search, ORFs, restriction sites, GC tracks, BLAST, bookmarks) are browser-tools.js.
//
// createGenomeBrowser() makes one browser (a genome document has its own: views/genome.js);
// genomeBrowser is the free one at #/browser, for files dropped on it.
import { kindOf, findIndex, isGzip, gunzip, genbankToFastaGff } from "./formats.js";
import { drawGraph } from "./gfa-graph.js";
import { register as registerTool, run as runTool } from "../engine/tools.js";
import { browserTools, createBrowserTools } from "./browser-tools.js";
import { GenomeView } from "./view/genome-view.js";
import { readReference, readFeatures, readVariants, readSignal, openAlignments } from "./view/sources.js";
import { revcomp, translate } from "./seqtools.js";
import { menu } from "../ui/overlay.js";
import { toast, pref } from "../ui/dom.js";
import { copyText } from "../ui/table.js";
import { projects } from "../core/store.js";

const $ = (sel, root) => root.querySelector(sel);
const nf = (n) => Number(n).toLocaleString("en-GB");
const locText = (r) => `${r.chr}:${r.start + 1}-${r.end}`;

/**
 * A genome browser of its own. opts.doc: it shows a genome document (views/genome.js), whose
 * sources are given by the app, so the file drop and "Close all" are left out.
 * Returns { el, tools, view, genome, open(files), reset(), destroy(), status(text, error), on(event, fn), menuExtras }.
 * Events: "reference" (a reference was loaded), "loaded" (open() finished).
 */
export function createGenomeBrowser({ doc = false, tools = null } = {}) {
  const S = {
    el: null,
    browser: null,
    genome: null, // { name, names: [...] }
    loaded: [], // { name, kind, note }
    busy: Promise.resolve(),
    tools: tools || createBrowserTools(),
    handlers: new Map(),
  };
  const emit = (ev, ...a) => { for (const fn of S.handlers.get(ev) || []) { try { fn(...a); } catch (e) { console.warn(e); } } };

  const frag = document.getElementById("tpl-browser").content.cloneNode(true);
  S.el = document.createElement("div");
  S.el.className = "browser-view" + (doc ? " gb-doc" : "");
  S.el.append(frag);

  const inst = {
    get el() { return S.el; },
    get view() { return S.browser; },
    get genome() { return S.genome; },
    get loaded() { return S.loaded; },
    tools: S.tools,
    /** Extra menu items for a right-click: (what) => items (see showMenu). */
    menuExtras: null,
    on(ev, fn) { if (!S.handlers.has(ev)) S.handlers.set(ev, []); S.handlers.get(ev).push(fn); },
    /** Load files into the browser (from the file picker or another workflow's results). */
    open(files) {
      S.busy = S.busy.then(() => load(Array.from(files))).catch((e) => status(String(e.message || e), true)).then(() => emit("loaded"));
      return S.busy;
    },
    reset() { S.busy = S.busy.then(reset); return S.busy; },
    destroy() {
      S.browser?.destroy();
      S.browser = null;
      S.tools.dispose?.();
      S.el.remove();
    },
    status: (text, error) => status(text, error),
    /** Put a stretch (and the feature on it, if any) in the sequence library and open it in the sequence editor. */
    openInEditor: (r, item = null) => toSeqEditor(r, item),
    /** The bases of a feature or range as read on its strand. */
    basesOf: (r, item = null) => basesOf(r, item),
  };

  setup(S.el);

  function setup(root) {
    const input = $("#gb-files", root);
    const drop = $("#gb-drop", root);
    input.addEventListener("change", () => { inst.open(input.files); input.value = ""; });
    for (const ev of ["dragenter", "dragover"]) drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add("over"); });
    for (const ev of ["dragleave", "drop"]) drop.addEventListener(ev, () => drop.classList.remove("over"));
    drop.addEventListener("drop", (e) => { e.preventDefault(); inst.open(e.dataTransfer.files); });
    $("#gb-clear", root).addEventListener("click", () => { inst.reset(); });
    S.tools.setup(root, () => S.browser, { register: registerTool, run: runTool });
  }

  async function reset() {
    S.browser?.destroy();
    S.browser = null;
    S.genome = null;
    S.loaded = [];
    S.tools.reset();
    $("#gb-view", S.el).replaceChildren();
    $("#gb-graph-panel", S.el).hidden = true;
    $("#gb-stage", S.el).hidden = true;
    $("#gb-empty", S.el).hidden = false;
    showLoaded();
    status("");
    emit("reset");
  }

  function status(text, error = false) {
    const s = $("#gb-status", S.el);
    s.textContent = text;
    s.classList.toggle("err", error);
  }

  function showLoaded() {
    const list = $("#gb-loaded", S.el);
    list.hidden = !S.loaded.length;
    list.replaceChildren(...S.loaded.map((f) => {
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
        S.loaded.push({ name: f.name, kind: "?", note: "not a format the browser reads", error: true });
      }
    }

    for (const g of sorted.gfa) {
      status(`Laying out ${g.name}…`);
      const text = await (await maybeGunzip(g)).text();
      await new Promise((r) => setTimeout(r, 30)); // let the status show before the layout runs
      $("#gb-graph-panel", S.el).hidden = false;
      $("#gb-stage", S.el).hidden = false;
      $("#gb-empty", S.el).hidden = true;
      const info = drawGraph($("#gb-graph", S.el), text, $("#gb-graph-info", S.el));
      $("#gb-graph-title", S.el).textContent = g.name;
      S.loaded.push({ name: g.name, kind: "gfa", note: `graph: ${info.segments} segments, ${info.links} links` });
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
    const refFile = sorted.fasta[0] || (!S.genome || sorted.genbank.length ? genbanks[0]?.fasta : null);
    if (refFile) {
      await loadReference(refFile, sorted.fasta[0] ? null : genbanks[0].name);
      for (const extra of sorted.fasta.slice(1)) {
        S.loaded.push({ name: extra.name, kind: "fasta", note: "not loaded: one reference at a time", error: true });
      }
    }
    genbankTracks = genbanks.map((g) => ({ file: g.gff, label: g.name }));

    if (!S.genome && (sorted.tracks.length || genbankTracks.length)) {
      throw new Error("Open a reference first: a FASTA (or GenBank) file of the genome the reads and features belong to.");
    }

    for (const t of genbankTracks) await addTrack(t.file, files, t.label);
    for (const f of sorted.tracks) {
      try {
        await addTrack(f, files);
      } catch (e) {
        S.loaded.push({ name: f.name, kind: kindOf(f.name), note: String(e.message || e), error: true });
        console.warn(e);
      }
    }
    showLoaded();
    const secs = ((performance.now() - t0) / 1000).toFixed(1);
    status(S.genome ? `Loaded in ${secs} s.` : "");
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
    $("#gb-stage", S.el).hidden = false;
    $("#gb-empty", S.el).hidden = true;
    if (!S.browser) {
      S.browser = new GenomeView($("#gb-view", S.el));
      S.browser.on("menu", (what) => showMenu(what));
    }
    S.browser.setReference(ref);
    S.genome = { name, names: ref.contigs.map((c) => c.name) };
    S.tools.setReference(fasta, name);
    S.loaded = S.loaded.filter((f) => f.kind === "gfa");
    const n = ref.contigs.length;
    S.loaded.push({ name, kind: "reference",
      note: `reference: ${n} sequence${n === 1 ? "" : "s"}, ${(ref.contigs.reduce((a, c) => a + c.length, 0) / 1e6).toFixed(2)} Mb` });
    emit("reference", S.genome);
  }

  async function addTrack(file, all, label) {
    const kind = kindOf(file.name);
    const name = label ? `${label} (features)` : file.name;
    const view = S.browser;
    const known = new Set(S.genome.names);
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
      S.loaded.push({ name: file.name, kind, note: `alignments${index ? "" : ", index made here"}${elsewhere(source.refs.map((r) => r.name))}` });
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
      S.loaded.push({ name: file.name, kind, note: count(vcf.records.length, "variant") + elsewhere(vcf.records.map((r) => r.chr)) });
      return;
    }
    if (kind === "gff" || kind === "bed") {
      if (kind === "bed" && /\.(bedgraph|bdg)(\.gz)?$/i.test(file.name)) {
        const points = await readSignal(file);
        view.addTrack({ type: "signal", name, features: points });
        S.loaded.push({ name: file.name, kind, note: "signal" + elsewhere(points.map((p) => p.chr)) });
        return;
      }
      const plain = /\.gz$/i.test(file.name) ? await gunzip(file) : file;
      const features = await readFeatures(plain, kind);
      view.addTrack({ type: "features", name, features });
      if (kind === "gff") S.tools.addAnnotation(plain);
      S.loaded.push({ name: label || file.name, kind, note: count(features.length, kind === "bed" ? "interval" : "feature") + elsewhere(features.map((f) => f.chr)) });
      return;
    }
    if (kind === "wig") {
      if (/\.(bw|bigwig)$/i.test(file.name)) throw new Error("bigWig is not read here: use a .wig or .bedgraph file");
      const points = await readSignal(file);
      view.addTrack({ type: "signal", name, features: points });
      S.loaded.push({ name: file.name, kind, note: "signal" + elsewhere(points.map((p) => p.chr)) });
      return;
    }
    throw new Error("not a track format");
  }

  // --- the right-click menu -------------------------------------------------------------------

  /** The bases of a feature or range as read on its strand (the blocks of a spliced feature joined). */
  async function basesOf(r, item) {
    const blocks = item?.blocks?.length > 1 ? item.blocks.map(([s, e]) => ({ start: s, end: e })).sort((a, b) => a.start - b.start) : [r];
    let dna = "";
    for (const b of blocks) dna += await S.tools.sequence({ chr: r.chr, start: b.start, end: b.end });
    return r.strand === "-" ? revcomp(dna) : dna;
  }
  // The text is handed to the clipboard while the click still counts as the user's (Safari
  // refuses a write after an await): as a promise where the browser takes one, else when it is ready.
  const tryCopy = (fn, what) => async () => {
    const text = Promise.resolve().then(fn);
    const said = () => toast(`Copied ${typeof what === "function" ? what() : what}`);
    try {
      if (globalThis.ClipboardItem && navigator.clipboard?.write) {
        await navigator.clipboard.write([new ClipboardItem({ "text/plain": text.then((t) => new Blob([t], { type: "text/plain" })) })]);
        return said();
      }
    } catch (e) {
      if (!(await text.then(() => true, () => false))) return toast(String(e.message || e));
    }
    try {
      if (await copyText(await text)) said();
      else toast("Could not copy: the browser did not allow it.");
    } catch (e) { toast(String(e.message || e)); }
  };
  const nameOf = (item, r) => String(item?.gene || item?.name || item?.locusTag || r?.name || "").trim();

  async function toSeqEditor(r, item) {
    const library = await import("../core/library.js");
    const dna = await S.tools.sequence(r);
    const label = nameOf(item, r) || locText(r);
    // the feature itself comes along, on the strand it is on
    const features = item ? [{ name: label, type: item.type || "misc_feature", start: 0, end: dna.length, strand: r.strand === "-" ? -1 : 1, color: null,
      q: Object.fromEntries(Object.entries({ product: item.product, locus_tag: item.locusTag, gene: item.gene }).filter(([, v]) => v)) }] : [];
    const row = await library.addSequence({ name: library.nextName(label), type: "dna", seq: dna, circular: false, features },
      { origin: `${locText(r)} of ${S.genome?.name || "a genome"}` });
    location.hash = `#/seq/${row.id}`;
  }

  function showMenu(what) {
    const view = S.browser;
    if (!view) return;
    const at = { x: what.x, y: what.y };
    const extra = inst.menuExtras ? inst.menuExtras(what) || [] : [];
    const bookmark = (r, name) => () => S.tools.addMark(r, name).then((m) => toast(`Bookmarked ${locText(m)}${m.name ? ` as "${m.name}"` : ""}`));
    const zoom = (r) => () => { const pad = Math.max(20, (r.end - r.start) * 0.15); view.goTo({ chr: r.chr, start: r.start - pad, end: r.end + pad }); };
    if (what.item && what.region) {
      const r = what.region, item = what.item;
      const isCds = item.type === "CDS";
      menu(at, [
        { label: "Zoom to", run: zoom(r) },
        ...extra,
        "-",
        { label: "Copy location", title: locText(r), run: tryCopy(async () => locText(r), locText(r)) },
        { label: "Copy sequence", run: tryCopy(() => basesOf(r, item), () => `${nf(r.end - r.start)} bases`) },
        isCds && { label: "Copy protein translation", run: tryCopy(async () => translate(await basesOf(r, item)).replace(/\*$/, ""), "the protein") },
        "-",
        { label: "Open in sequence editor", title: "Add this stretch to the sequence library and open it", run: () => toSeqEditor(r, item).catch((e) => toast(String(e.message || e))) },
        isCds && { label: "Open as a protein document", title: "Mass, pI, hydropathy, peptides and motifs of the translation",
          run: () => Promise.all([basesOf(r, item), import("../views/protein.js")])
            .then(([dna, m]) => m.openProteinFromCds({ name: nameOf(item, r) || locText(r), dna, origin: `translated from ${locText(r)}` }))
            .catch((e) => toast(String(e.message || e))) },
        { label: "Add bookmark", run: bookmark(r, nameOf(item, r)) },
      ]);
      return;
    }
    if (what.sel) {
      const r = what.sel;
      menu(at, [
        { label: "Zoom to selection", run: zoom(r) },
        ...extra,
        "-",
        { label: "Copy sequence", run: tryCopy(() => S.tools.sequence(r), `${nf(r.end - r.start)} bases`) },
        { label: "Copy reverse complement", run: tryCopy(async () => revcomp(await S.tools.sequence(r)), `${nf(r.end - r.start)} bases, reverse complement`) },
        { label: "Copy location", title: locText(r), run: tryCopy(async () => locText(r), locText(r)) },
        "-",
        { label: "Open in sequence editor", title: "Add this stretch to the sequence library and open it", run: () => toSeqEditor(r, null).catch((e) => toast(String(e.message || e))) },
        { label: "Add bookmark", run: bookmark(r, "") },
      ]);
      return;
    }
    const here = { chr: what.chr, start: what.bp, end: what.bp + 1 };
    menu(at, [
      { label: `Add bookmark here (${nf(what.bp + 1)})`, run: bookmark(here, "") },
      { label: "Fit", key: "0", run: () => view.fit() },
      ...extra,
    ]);
  }

  return inst;
}

// --- the free browser (#/browser) --------------------------------------------------------------
// Files dropped here are not copied into the project: after a reload they have to be added
// again. What it showed is remembered (per project): the files' names, the place in view and
// the bookmarks, which come back when the same reference is added again.
const FREE = { inst: null, saveTimer: 0 };
const freeKey = () => "genome." + projects.current().id;
function freeSaved() { return pref.get(freeKey(), {})["browser"] || null; }
function freeSave(patch) {
  const all = pref.get(freeKey(), {});
  all.browser = { ...(all.browser || {}), ...patch, at: Date.now() };
  pref.set(freeKey(), all);
}

function freeInstance() {
  if (FREE.inst) return FREE.inst;
  const inst = FREE.inst = createGenomeBrowser({ tools: browserTools });
  let files = [];
  let hooked = null;
  inst.on("reference", (g) => {
    const saved = freeSaved();
    const same = saved && saved.ref === g.name;
    // the bookmarks of this reference come back with it; another reference starts afresh
    if (same && saved.marks?.length) inst.tools.setMarks(saved.marks);
    if (same && saved.locus) inst.view.goTo(saved.locus, { animate: false });
    if (!same) freeSave({ ref: g.name, marks: [], locus: null, files: [] });
    if (hooked === inst.view) return;
    hooked = inst.view;
    inst.view.on("locus", (l) => {
      clearTimeout(FREE.saveTimer);
      FREE.saveTimer = setTimeout(() => { if (inst.genome && l) freeSave({ ref: inst.genome.name, locus: l }); }, 400);
    });
  });
  inst.tools.onMarks = (marks) => { if (inst.genome) freeSave({ ref: inst.genome.name, marks: marks.map((m) => ({ ...m })) }); };
  inst.on("loaded", () => { if (inst.genome) freeSave({ files: [...new Set(files)].slice(-12) }); });
  const open = inst.open;
  inst.open = (list) => {
    const arr = Array.from(list);
    if (arr.some((f) => ["fasta", "genbank"].includes(kindOf(f.name)))) files = [];
    files.push(...arr.map((f) => f.name));
    return open(arr);
  };
  inst.on("reset", () => { files = []; freeSave({ files: [] }); showPrompt(); });
  showPrompt();
  return inst;
}

/** One line on the empty browser: what it showed last time, to be added again. */
function showPrompt() {
  const inst = FREE.inst;
  const empty = $("#gb-empty", inst.el);
  const saved = freeSaved();
  if (inst.genome || !saved?.ref) return;
  const n = saved.marks?.length || 0;
  const names = saved.files?.length ? saved.files : [saved.ref];
  empty.replaceChildren(`Last time: ${saved.ref}${n ? ` with ${n === 1 ? "1 bookmark" : `${n} bookmarks`}` : ""}. Files are not kept here: add ${names.join(", ")} again to carry on where you left off. `);
  const forget = document.createElement("button");
  forget.type = "button";
  forget.className = "link";
  forget.textContent = "Forget";
  forget.addEventListener("click", () => {
    const all = pref.get(freeKey(), {});
    delete all.browser;
    pref.set(freeKey(), all);
    empty.textContent = "";
  });
  if (n || saved.files?.length) empty.append(forget);
}

export const genomeBrowser = {
  id: "browser",
  name: "Genome browser",
  sub: "reads · variants · genes · assembly graph",
  template: "tpl-browser",

  /** Show the view in `main` (built once, then re-attached as it was). */
  mount(main) {
    const inst = freeInstance();
    if (inst.el.parentNode !== main) main.replaceChildren(inst.el);
  },

  /** The genome view, once a reference is loaded (for scripting: .search("dnaK"), .goTo(region)). */
  get view() { return FREE.inst?.view || null; },

  /** The tool panel (browser-tools.js): .target(), .scan(op, args), .goTo(region), .bookmarks. */
  tools: browserTools,

  /** Load files into the browser (from the file picker or another workflow's results). */
  open(files) { return freeInstance().open(files); },
};
