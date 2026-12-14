// The genome browser's tool panel: sequence, primers, search, ORFs, restriction
// sites, GC tracks, BLAST, bookmarks and track management for the region the user
// is looking at (or a typed region or gene) of the loaded reference.
//
// The sequence work is in plain modules (seqtools.js, enzymes.js, primers.js);
// scans of a whole genome run in a worker (seq-worker.js); Primer3 and BLAST+ are
// the WebAssembly builds, run through engine/tools.js. This file is the DOM side:
// it reads the forms of tpl-browser, shows tables, and adds tracks to the genome view.
import {
  parseFasta, formatFasta, formatRegion, parseRegion, revcomp, translate, sixFrames, proteinMass, composition,
  checkDnaPattern, proteinPatternToRegExp, parseGff3, searchFeatures, featureLabel, cleanSequence, looksLikeProtein,
  toTsv, toBed,
} from "./seqtools.js";
import { ENZYMES, enzymeByName, digest } from "./enzymes.js";
import {
  designWindow, designInput, checkInput, parseBoulder, primerPairs, explain, cleanPrimer, primerFacts,
  pairsToTsv, pairsToBed, pairsToFeatures, productsToTsv, productsToFeatures,
} from "./primers.js";

// One tool panel per genome browser: each open genome has its own reference, worker and bookmarks.
let panels = 0;
export function createBrowserTools() {

// The WebAssembly tool runner (engine/tools.js register and run), handed in by
// genome-browser.js so that this module can be exercised without it.
let registerTool = null;
let runTool = null;

const T = {
  root: null,
  getBrowser: () => null,
  ref: null, // { file, name }
  contigsP: null, // Promise<[{ name, seq }]>
  contigs: null,
  features: [],
  worker: null,
  inline: null, // scanner on the page, if the worker cannot start
  calls: new Map(),
  seq: 0,
  marks: [],
  blastDb: null, // Promise<[path, bytes][]>
  hooked: new WeakSet(),
  selectedName: "",
  tab: null,
};

const MAX_REFERENCE = 200e6; // bytes of FASTA the tools read into memory
const TRACK_LIMIT = 50000; // features drawn in one track
const ROW_LIMIT = 300; // rows shown in a table (downloads have all)
const COLORS = { primers: "#c2410c", pcr: "#9a3412", motif: "#7c3aed", found: "#0369a1", orfs: "#0f766e", enzymes: "#be123c",
  blast: "#1d4ed8", marks: "#a16207", gc: "#475569", skew: "#0e7490", cum: "#6d28d9" };

// --- small DOM helpers ---------------------------------------------------------------------

const $ = (sel, root = T.root) => root.querySelector(sel);

function h(spec, props, ...kids) {
  const [tag, ...cls] = spec.split(".");
  const el = document.createElement(tag || "div");
  if (cls.length) el.className = cls.join(" ");
  for (const [k, v] of Object.entries(props || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === "onclick") el.addEventListener("click", v);
    else if (k === "text") el.textContent = v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const kid of kids.flat(Infinity)) if (kid !== null && kid !== undefined && kid !== false) el.append(kid);
  return el;
}

const nf = (n) => Number(n).toLocaleString("en-US");
const fx = (v, d = 1) => (v === null || v === undefined || Number.isNaN(v) ? "" : Number(v).toFixed(d));
const safeName = (s) => String(s).replace(/[^A-Za-z0-9_.-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 80) || "region";

function status(text, error = false) {
  if (!T.root) return;
  const s = $("#gbt-status");
  s.textContent = text || "";
  s.classList.toggle("err", !!error);
}

/** Run a tool action: a status line while it works, the error in plain words if it fails. */
async function act(label, fn) {
  status(label + "…");
  // let the status paint before any work on the page
  await new Promise((r) => setTimeout(r, 0));
  T.trackError = "";
  try {
    const note = await fn();
    if (T.trackError) status(T.trackError, true);
    else status(typeof note === "string" ? note : "");
  } catch (e) {
    console.warn(e);
    status(String(e?.message || e), true);
  }
}

function saveText(name, text, type = "text/plain") {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = h("a", { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
  } catch (_) {
    const ta = h("textarea", { "aria-hidden": "true" });
    ta.value = text;
    ta.style.cssText = "position:fixed;left:-9999px;top:0";
    document.body.append(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    if (!ok) throw new Error("The browser did not allow copying. Use the download instead.");
  }
}

/** Download links: [{ name, label, make: () => string }] (the text is made on the click). */
function downloads(items) {
  return h("div.downloads", null, items.filter(Boolean).map((it) => {
    const a = h("a", { href: "#", download: it.name }, it.label + " ", h("small", { text: it.name.replace(/^.*(\.[^.]+)$/, "$1") }));
    a.addEventListener("click", (e) => {
      e.preventDefault();
      try { saveText(it.name, it.make()); } catch (err) { status(String(err.message || err), true); }
    });
    return a;
  }));
}

/**
 * A results table. columns: [{ label, num? }]; rows: arrays of strings or nodes.
 * Shows the first ROW_LIMIT rows and says so.
 */
// Rows past the limit are never drawn: callers with long lists build the first
// ROW_LIMIT only and add rest(total) so that the table can still say how many there are.
const rest = (total) => (total > ROW_LIMIT ? new Array(total - ROW_LIMIT).fill(null) : []);
const firstRows = (list, row) => list.slice(0, ROW_LIMIT).map(row).concat(rest(list.length));
function table(columns, rows, note, limit = ROW_LIMIT) {
  const shown = rows.slice(0, limit);
  const t = h("table.contigs.gbt-table", null,
    h("thead", null, h("tr", null, columns.map((c) => h("th" + (c.num ? ".num" : ""), { text: c.label })))),
    h("tbody", null, shown.map((r) => h("tr", null, r.map((cell, i) => {
      const td = h("td" + (columns[i]?.num ? ".num" : "") + (columns[i]?.mono ? ".mono" : ""));
      td.append(cell instanceof Node ? cell : String(cell ?? ""));
      return td;
    })))));
  const wrap = h("div.table-wrap.gbt-table-wrap", null, t);
  const more = rows.length > shown.length
    ? h("p.hint", { text: `Showing the first ${nf(shown.length)} of ${nf(rows.length)}. The downloads have all of them.` }) : null;
  return [wrap, more, note ? h("p.hint", { text: note }) : null];
}

const out = (id, ...kids) => { $(id).replaceChildren(...kids.flat(Infinity).filter(Boolean)); };
const verdict = (text, warn = false) => h("p.verdict.gbt-verdict" + (warn ? ".partial" : ""), { text });

// --- reference, annotations, the scan worker -----------------------------------------------

function loadContigs() {
  if (!T.ref) return Promise.reject(new Error("Open a reference first."));
  if (!T.contigsP) {
    const ref = T.ref;
    // the sequences are held in memory as text: fine for bacteria, not for a 3 Gb genome
    if (ref.file.size > MAX_REFERENCE) return Promise.reject(new Error(`The tools work on references of up to ${MAX_REFERENCE / 1e6} Mb; this one is ${(ref.file.size / 1e6).toFixed(0)} Mb. The browser itself still shows it.`));
    T.contigsP = ref.file.text().then((text) => {
      const contigs = parseFasta(text);
      if (!contigs.length) throw new Error("The reference has no sequences.");
      if (T.ref === ref) T.contigs = contigs;
      return contigs;
    });
    T.contigsP.catch(() => {});
  }
  return T.contigsP;
}

const contigOf = (contigs, chr) => {
  const c = contigs.find((x) => x.name === chr);
  if (!c) throw new Error(`No sequence named ${chr} in the reference.`);
  return c;
};

function startWorker() {
  if (T.worker || T.inline) return;
  try {
    const w = new Worker(new URL("./seq-worker.js", import.meta.url), { type: "module" });
    w.onmessage = (e) => {
      const call = T.calls.get(e.data.id);
      if (!call) return;
      T.calls.delete(e.data.id);
      if (e.data.error) call.reject(new Error(e.data.error));
      else call.resolve(e.data.result);
    };
    w.onerror = (e) => {
      // the worker could not start (or died): finish the work on the page instead
      console.warn("genome browser scan worker failed", e.message || e);
      const pending = [...T.calls.values()];
      T.calls.clear();
      T.worker = null;
      w.terminate();
      useInline().then(() => { for (const c of pending) c.reject(new Error("The search was interrupted. Please run it again.")); });
    };
    T.worker = w;
  } catch (e) {
    console.warn(e);
  }
}

async function useInline() {
  if (!T.inline) {
    const { createScanner } = await import("./scan.js");
    T.inline = createScanner();
    T.genomeSent = null;
  }
}

/** Run a scan (see scan.js) on the loaded reference, off the page's thread. */
async function scan(op, args) {
  const contigs = await loadContigs();
  startWorker();
  if (!T.worker) await useInline();
  const post = (o, a) => {
    if (T.worker) {
      return new Promise((resolve, reject) => {
        const id = ++T.seq;
        T.calls.set(id, { resolve, reject });
        T.worker.postMessage({ id, op: o, args: a });
      });
    }
    return new Promise((resolve, reject) => {
      setTimeout(() => { try { resolve(T.inline.run(o, a)); } catch (e) { reject(e); } }, 0);
    });
  };
  if (T.genomeSent !== contigs) {
    T.genomeSent = contigs;
    await post("setGenome", { contigs: contigs.map((c) => ({ name: c.name, seq: c.seq })) });
  }
  return post(op, args);
}

// --- the region the tools work on ----------------------------------------------------------

/** What the browser shows: { chr, start, end } (0-based), or null before a reference is drawn. */
function currentView() {
  const loc = T.getBrowser()?.locus?.();
  return loc && loc.end > loc.start ? loc : null;
}

/**
 * The region to work on: what is typed in the Region box (a region, a position
 * or a gene), or what the browser shows when the box is empty.
 * @returns {Promise<{ chr, start, end, strand?, feature?, label }>}
 */
async function getTarget() {
  const contigs = await loadContigs();
  const meta = contigs.map((c) => ({ name: c.name, length: c.seq.length }));
  let text = $("#gbt-region").value.trim();
  const view = currentView();
  if (!text) {
    if (view) {
      const c = meta.find((m) => m.name === view.chr);
      if (c) return { chr: view.chr, start: Math.min(view.start, c.length - 1), end: Math.min(view.end, c.length), label: "" };
    }
    if (meta.length === 1) return { chr: meta[0].name, start: 0, end: meta[0].length, label: "" };
    throw new Error("The browser shows all sequences at once. Zoom in to one, or type a region or a gene name in the Region box.");
  }
  let strand;
  const sm = /\s*\(([+-])\)\s*$/.exec(text);
  if (sm) { strand = sm[1]; text = text.slice(0, sm.index).trim(); }
  const r = parseRegion(text, meta, view?.chr);
  if (r) return { ...r, strand, label: T.selectedName };
  const q = text.toLowerCase();
  const exact = T.features.filter((f) => [f.gene, f.name, f.locusTag, f.id].some((s) => s && s.toLowerCase() === q));
  const f = exact.find((x) => x.type === "CDS") || exact[0] || searchFeatures(T.features, text, 1)[0];
  if (f && meta.some((m) => m.name === f.chr)) {
    return { chr: f.chr, start: f.start, end: f.end, strand: f.strand === "-" ? "-" : "+", feature: f, label: featureLabel(f) };
  }
  throw new Error(T.features.length
    ? `"${text}" is not a sequence name, a position or a gene in the loaded annotation. Regions are written like ${meta[0].name}:1,000-2,000.`
    : `"${text}" is not a sequence name or a position. Regions are written like ${meta[0].name}:1,000-2,000. (Load a GFF3 or GenBank annotation to use gene names.)`);
}

const describe = (t) => {
  const bits = [formatRegion(t), `${nf(t.end - t.start)} bp`];
  if (t.strand) bits.push(t.strand === "-" ? "reverse strand" : "forward strand");
  if (t.label) bits.push(t.label);
  if (t.feature?.product) bits.push(t.feature.product);
  return bits.join(" · ");
};

let resolveTimer = 0;
function updateResolved() {
  clearTimeout(resolveTimer);
  resolveTimer = setTimeout(async () => {
    if (!T.root || !T.ref) return;
    const el = T.resolved || $("#gbt-resolved");
    try {
      const t = await getTarget();
      el.textContent = ($("#gbt-region").value.trim() ? "" : "View: ") + describe(t);
      el.classList.remove("err");
    } catch (e) {
      el.textContent = $("#gbt-region").value.trim() ? "Not found" : "All sequences";
      el.classList.toggle("err", !!$("#gbt-region").value.trim());
    }
  }, 120);
}

/** Show a region in the browser, with a margin either side. */
async function goTo(r, select = true) {
  const b = T.getBrowser();
  if (!b) return;
  const len = r.end - r.start;
  const pad = Math.max(30, Math.round(len * 0.15));
  let end = r.end + pad;
  const c = T.contigs?.find((x) => x.name === r.chr);
  if (c) end = Math.min(c.seq.length, end);
  if (select) {
    T.selectedName = r.name || "";
    $("#gbt-region").value = formatRegion(r) + (r.strand === "+" || r.strand === "-" ? ` (${r.strand})` : "");
  }
  try {
    b.goTo({ chr: r.chr, start: Math.max(0, r.start - pad), end });
    if (select) b.select({ chr: r.chr, start: r.start, end: r.end });
  } catch (e) {
    console.warn(e);
  }
  updateResolved();
}

/** A link that shows a region in the browser and makes it the region the tools work on. */
function loc(r, text) {
  return h("button.link.gbt-loc", { type: "button", title: "Show in the browser", onclick: () => goTo(r) }, text || formatRegion(r));
}

// --- tracks --------------------------------------------------------------------------------

async function setTrack(name, config) {
  const b = T.getBrowser();
  if (!b) return;
  try { b.removeTrackByName?.(name); } catch (e) { console.warn(e); }
  if (config) {
    try {
      b.addTrack({ name, ...config });
    } catch (e) {
      console.warn(e);
      T.trackError = `The results are listed, but the track could not be drawn (${e.message || e}).`;
    }
  }
  if (T.tab === "tracks") renderTracks();
}

/** Features { chr, start, end, name, strand, blocks? } as a feature track of the genome view. */
function featureTrack(name, features, color) {
  const list = features.slice(0, TRACK_LIMIT).map((f) => {
    const o = { chr: f.chr, start: f.start, end: f.end, name: f.name || "", strand: f.strand === "-" ? "-" : f.strand === "+" ? "+" : "." };
    if (f.blocks) o.exons = [...f.blocks].sort((x, y) => x.start - y.start).map((x) => ({ start: x.start, end: x.end }));
    return o;
  }).sort((a, b) => (a.chr < b.chr ? -1 : a.chr > b.chr ? 1 : a.start - b.start));
  return setTrack(name, { type: "annotation", features: list, displayMode: "EXPANDED", color, visibilityWindow: -1, searchable: list.length <= 2000 });
}

function trackNote(n) {
  return n > TRACK_LIMIT ? ` The track shows the first ${nf(TRACK_LIMIT)}.` : "";
}

// --- sequence ------------------------------------------------------------------------------

async function currentSequence() {
  const contigs = await loadContigs();
  const t = await getTarget();
  let dna = contigOf(contigs, t.chr).seq.slice(t.start, t.end);
  const sel = $("#gbt-seq-strand").value;
  const strand = sel === "auto" ? (t.strand === "-" ? "-" : "+") : sel;
  if (strand === "-") dna = revcomp(dna);
  const title = `${t.label ? t.label + " " : ""}${formatRegion(t, false)}${strand === "-" ? " (reverse complement)" : ""}`;
  return { t, dna, strand, title, file: safeName(t.label || formatRegion(t, false)) };
}

/** The translations asked for: [{ name, protein }]. */
function translations(dna, title) {
  const mode = $("#gbt-seq-frame").value;
  if (mode === "none") return [];
  if (mode === "six") return sixFrames(dna).map((f) => ({ name: `${title} frame ${f.frame > 0 ? "+" : ""}${f.frame}`, protein: f.protein }));
  if (mode === "cds") return [{ name: `${title} translation`, protein: translate(dna, { cds: true }).replace(/\*$/, ""), cds: true }];
  return [{ name: `${title} frame +${mode}`, protein: translate(dna.slice(Number(mode) - 1)) }];
}

const SHOW_BASES = 6000;
function layoutDna(dna) {
  const lines = [];
  const n = Math.min(dna.length, SHOW_BASES);
  const w = String(n).length;
  for (let i = 0; i < n; i += 60) {
    const groups = [];
    for (let j = i; j < Math.min(n, i + 60); j += 10) groups.push(dna.slice(j, Math.min(n, j + 10)));
    lines.push(String(i + 1).padStart(w) + "  " + groups.join(" "));
  }
  return lines.join("\n");
}
function layoutProtein(p) {
  const lines = [];
  const n = Math.min(p.length, SHOW_BASES);
  const w = String(n).length;
  for (let i = 0; i < n; i += 60) lines.push(String(i + 1).padStart(w) + "  " + p.slice(i, i + 60));
  return lines.join("\n");
}

async function showSequence() {
  const { t, dna, strand, title } = await currentSequence();
  const c = composition(dna);
  const stat = (k, v, unit) => h("div", null, h("dt", { text: k }), h("dd", null, v, unit ? h("small", { text: unit }) : null));
  const stats = h("dl.stats.gbt-stats", null,
    stat("Length", nf(c.length), "bp"), stat("GC content", fx(100 * c.gc, 1), "%"),
    stat("A", nf(c.A)), stat("C", nf(c.C)), stat("G", nf(c.G)), stat("T", nf(c.T)),
    c.other ? stat("Other (N…)", nf(c.other)) : null, stat("GC skew", fx(c.skew, 3)));
  const kids = [h("p.gbt-title", { text: describe({ ...t, strand: strand }) }), stats];
  kids.push(h("pre.gbt-seq", { text: layoutDna(dna) }));
  if (dna.length > SHOW_BASES) kids.push(h("p.hint", { text: `The first ${nf(SHOW_BASES)} of ${nf(dna.length)} bases are shown. Copy and Download give all of them.` }));
  for (const tr of translations(dna, title)) {
    const stops = (tr.protein.match(/\*/g) || []).length;
    let head = `${tr.name}: ${nf(tr.protein.length)} amino acids`;
    if (tr.cds) {
      head += `, about ${fx(proteinMass(tr.protein) / 1000, 1)} kDa`;
      if (stops) head += `. ${stops} stop codon${stops === 1 ? "" : "s"} inside: this is not one open reading frame as selected (check the strand and the ends)`;
      else if (dna.length % 3) head += `. The region is not a whole number of codons (${dna.length} bp)`;
    }
    kids.push(h("p.gbt-title", { text: head }), h("pre.gbt-seq", { text: layoutProtein(tr.protein) }));
  }
  out("#gbt-seq-out", kids);
}

// --- primers -------------------------------------------------------------------------------

let primer3Ready = false;
async function primer3(input) {
  if (!primer3Ready) { registerTool("primer3_core", "vendor/primer3/primer3_core"); primer3Ready = true; }
  const lines = [];
  let res;
  try {
    res = await runTool("primer3_core", [], new TextEncoder().encode(input), { files: [], dirs: [] }, [], (l) => lines.push(l), {}, {});
  } catch (e) {
    throw new Error(`Primer3 could not start (${e.message || e}).`);
  }
  const text = new TextDecoder().decode(res.stdout);
  const recs = parseBoulder(text);
  if (!recs.length) throw new Error("Primer3 gave no answer" + (lines.length ? ": " + lines.slice(-2).join(" ") : "."));
  return recs[0];
}

const val = (id) => Number($(id).value);
function designOptions() {
  const o = {
    mode: $("#gbt-p-mode").value,
    productMin: val("#gbt-p-prod-min"), productMax: val("#gbt-p-prod-max"),
    sizeMin: val("#gbt-p-len-min"), sizeOpt: val("#gbt-p-len-opt"), sizeMax: val("#gbt-p-len-max"),
    tmMin: val("#gbt-p-tm-min"), tmOpt: val("#gbt-p-tm-opt"), tmMax: val("#gbt-p-tm-max"), tmMaxDiff: val("#gbt-p-tm-diff"),
    gcMin: val("#gbt-p-gc-min"), gcMax: val("#gbt-p-gc-max"),
    numReturn: val("#gbt-p-num"), gcClamp: val("#gbt-p-clamp"), maxPolyX: val("#gbt-p-polyx"),
    saltMono: val("#gbt-p-mono"), saltDiv: val("#gbt-p-div"), dntp: val("#gbt-p-dntp"), dnaConc: val("#gbt-p-dna"),
    probe: $("#gbt-p-probe").checked,
  };
  for (const [k, v] of Object.entries(o)) if (typeof v === "number" && !Number.isFinite(v)) throw new Error("One of the primer settings is empty or not a number.");
  if (o.productMin > o.productMax) throw new Error("The smallest product size is larger than the largest.");
  if (!(o.sizeMin <= o.sizeOpt && o.sizeOpt <= o.sizeMax)) throw new Error("Primer lengths must go from shortest to best to longest.");
  if (o.sizeMax > 36) throw new Error("Primer3 picks primers of at most 36 bases.");
  if (!(o.tmMin <= o.tmOpt && o.tmOpt <= o.tmMax)) throw new Error("Melting temperatures must go from lowest to best to highest.");
  if (o.gcMin > o.gcMax) throw new Error("The lowest GC % is higher than the highest.");
  return o;
}

let lastPairs = [];
async function designPrimers() {
  const contigs = await loadContigs();
  const t = await getTarget();
  const c = contigOf(contigs, t.chr);
  const opts = designOptions();
  // automatic: around a region or gene that was typed or clicked; inside whatever the view shows
  if (opts.mode === "auto") opts.mode = $("#gbt-region").value.trim() ? "flank" : "inside";
  const w = designWindow(t, c.seq.length, opts);
  const template = c.seq.slice(w.tplStart, w.tplEnd).replace(/[^ACGT]/g, "N");
  const rec = await primer3(designInput(template, { ...opts, id: safeName(t.label || formatRegion(t, false)), target: w.target }));
  const pairs = primerPairs(rec, { chr: t.chr, tplStart: w.tplStart });
  lastPairs = pairs;
  const why = explain(rec);
  if (!pairs.length) {
    out("#gbt-primers-out", verdict("Primer3 found no primer pair that meets these settings.", true),
      h("p.hint", { text: "Try a wider product size range, a wider Tm or GC range, or longer primers. Primer3's count of what was rejected:" }),
      h("pre.gbt-seq", { text: why.join("\n") }));
    await setTrack("Primers", null);
    return "";
  }
  const cols = [{ label: "Pair" }, { label: "" }, { label: "Sequence (5′ to 3′)", mono: true }, { label: "Position" }, { label: "Length", num: true },
    { label: "Tm °C", num: true }, { label: "GC %", num: true }, { label: "Self any", num: true }, { label: "Self 3′", num: true },
    { label: "Hairpin", num: true }, { label: "Penalty", num: true }, { label: "Product" }, { label: "Pair 3′ / any", num: true }, { label: "Pair penalty", num: true }, { label: "" }];
  const rows = [];
  for (const p of pairs) {
    const side = (tag, o, first) => [first ? String(p.rank) : "", tag, o.seq,
      loc({ chr: p.chr, start: o.start, end: o.end, strand: o.strand, name: `pair ${p.rank} ${tag}` }, `${nf(o.start + 1)}-${nf(o.end)}`),
      o.len, fx(o.tm), fx(o.gc), fx(o.selfAny), fx(o.selfEnd), fx(o.hairpin), fx(o.penalty, 2),
      first ? loc({ chr: p.chr, start: p.start, end: p.end, name: `pair ${p.rank} product` }, `${nf(p.productSize)} bp`) : "",
      first ? `${fx(p.complEnd)} / ${fx(p.complAny)}` : "", first ? fx(p.penalty, 2) : "",
      first ? h("button.link", { type: "button", title: "Search the whole reference for other places this pair could bind", onclick: () => checkPair(p.left.seq, p.right.seq) }, "Check on genome") : ""];
    rows.push(side("F", p.left, true), side("R", p.right, false));
    if (p.internal) rows.push(side("Probe", p.internal, false));
  }
  const base = "primers_" + safeName(t.label || formatRegion(t, false));
  out("#gbt-primers-out",
    verdict(`${pairs.length} primer pair${pairs.length === 1 ? "" : "s"} ${opts.mode === "inside" ? "inside" : "around"} ${describe(t)}`),
    table(cols, rows, "Self any, Self 3′, Hairpin and Pair are melting temperatures (°C) of the most stable unwanted structure; lower is better, 0 means none. Penalty is Primer3's distance from the ideal primer; the pairs are listed best first."),
    downloads([
      { name: base + ".tsv", label: "Primer table", make: () => pairsToTsv(pairs) },
      { name: base + ".bed", label: "Primers as BED", make: () => pairsToBed(pairs, "primers " + formatRegion(t, false)) },
      { name: base + ".fasta", label: "Primer sequences", make: () => pairs.map((p) => formatFasta(`pair${p.rank}_F`, p.left.seq) + formatFasta(`pair${p.rank}_R`, p.right.seq) + (p.internal ? formatFasta(`pair${p.rank}_probe`, p.internal.seq) : "")).join("") },
    ]),
    h("details.gbt-details", null, h("summary", { text: "What Primer3 considered" }), h("pre.gbt-seq", { text: why.join("\n") })));
  await featureTrack("Primers", pairsToFeatures(pairs), COLORS.primers);
  return "";
}

function checkPair(fwd, rev) {
  showSub("check");
  $("#gbt-c-fwd").value = fwd;
  $("#gbt-c-rev").value = rev;
  act("Searching the reference for binding sites", checkPrimers);
}

async function checkPrimers() {
  const primers = [];
  const f = $("#gbt-c-fwd").value.trim();
  const r = $("#gbt-c-rev").value.trim();
  if (!f && !r) throw new Error("Type one or two primer sequences (5′ to 3′).");
  if (f) primers.push({ name: "forward", seq: cleanPrimer(f, "forward primer") });
  if (r) primers.push({ name: "reverse", seq: cleanPrimer(r, "reverse primer") });
  const opts = { mismatches: Math.max(0, Math.min(6, val("#gbt-c-mm") || 0)), exact3: Math.max(0, val("#gbt-c-3p") || 0), maxSize: Math.max(50, val("#gbt-c-max") || 5000), minSize: 30 };
  const contigs = await loadContigs();
  // the chemistry, from Primer3 (not for primers with ambiguity codes)
  let rec = null;
  let chemNote = "";
  if (primers.every((p) => /^[ACGT]+$/.test(p.seq) && p.seq.length <= 36)) {
    try { rec = await primer3(checkInput(f ? primers[0].seq : "", r ? primers[primers.length - 1].seq : "")); } catch (e) { chemNote = String(e.message || e); }
  } else {
    chemNote = "Melting temperatures are not given for primers with ambiguity codes or longer than 36 bases.";
  }
  const res = await scan("pcr", { primers, ...opts });
  const kids = [];
  const n = res.products.length;
  kids.push(verdict(n === 0 ? "No product: the primers do not face each other within the size limit anywhere in the reference."
    : n === 1 ? `One product of ${nf(res.products[0].size)} bp.` : `${n} possible products.`, n !== 1));
  const pcol = [{ label: "Primer" }, { label: "Sequence (5′ to 3′)", mono: true }, { label: "Length", num: true }, { label: "GC %", num: true },
    { label: "Tm °C", num: true }, { label: "Self any", num: true }, { label: "Self 3′", num: true }, { label: "Hairpin", num: true },
    { label: "Exact sites", num: true }, { label: "Sites with mismatches", num: true }];
  kids.push(table(pcol, primers.map((p) => {
    const side = p.name === "forward" ? "LEFT" : "RIGHT";
    const g = (k) => (rec && rec[`PRIMER_${side}_0_${k}`] !== undefined ? fx(Number(rec[`PRIMER_${side}_0_${k}`])) : "");
    const sites = res.sites.filter((s) => s.primer === p.name);
    const facts = primerFacts(p.seq);
    return [p.name, p.seq, facts.length, fx(facts.gc), g("TM"), g("SELF_ANY_TH"), g("SELF_END_TH"), g("HAIRPIN_TH"),
      sites.filter((s) => s.mismatches === 0).length, sites.filter((s) => s.mismatches > 0).length];
  })));
  const notes = [];
  if (rec?.PRIMER_PAIR_0_COMPL_ANY_TH !== undefined) notes.push(`Primer-dimer check (Primer3): ${fx(Number(rec.PRIMER_PAIR_0_COMPL_ANY_TH))} °C anywhere, ${fx(Number(rec.PRIMER_PAIR_0_COMPL_END_TH))} °C at the 3′ ends.`);
  if (rec?.PRIMER_WARNING) notes.push("Primer3 warning: " + rec.PRIMER_WARNING);
  if (rec?.PRIMER_ERROR) notes.push("Primer3: " + rec.PRIMER_ERROR);
  if (chemNote) notes.push(chemNote);
  if (res.truncated.length) notes.push(`The ${res.truncated.join(" and ")} primer binds in more than 20,000 places; not all are listed. Allow fewer mismatches.`);
  for (const t of notes) kids.push(h("p.hint", { text: t }));
  if (n) {
    kids.push(h("h4.gbt-h", { text: "Products" }), table(
      [{ label: "Product" }, { label: "Size (bp)", num: true }, { label: "Forward-strand primer" }, { label: "Mismatches", num: true }, { label: "Reverse-strand primer" }, { label: "Mismatches", num: true }],
      firstRows(res.products, (p, i) => [loc({ chr: p.chr, start: p.start, end: p.end, name: `product ${i + 1}` }), nf(p.size), p.forward, p.forwardMismatches, p.reverse, p.reverseMismatches])));
  }
  if (res.sites.length) {
    kids.push(h("h4.gbt-h", { text: "Binding sites" }), table(
      [{ label: "Primer" }, { label: "Site" }, { label: "Strand" }, { label: "Mismatches", num: true }, { label: "Template (5′ to 3′ as the primer reads it)", mono: true }],
      firstRows(res.sites, (s) => {
        const tpl = contigOf(contigs, s.chr).seq.slice(s.start, s.end);
        return [s.primer, loc({ chr: s.chr, start: s.start, end: s.end, strand: s.strand, name: s.primer + " primer site" }), s.strand, s.mismatches, s.strand === "-" ? revcomp(tpl) : tpl];
      })));
  }
  kids.push(downloads([
    n ? { name: "pcr_products.tsv", label: "Products", make: () => productsToTsv(res.products) } : null,
    n ? { name: "pcr_products.bed", label: "Products as BED", make: () => toBed(productsToFeatures(res.products), "PCR products") } : null,
    n ? { name: "pcr_products.fasta", label: "Product sequences", make: () => res.products.map((p, i) => formatFasta(`product${i + 1} ${p.chr}:${p.start + 1}-${p.end} ${p.size}bp`, contigOf(contigs, p.chr).seq.slice(p.start, p.end))).join("") } : null,
    res.sites.length ? { name: "primer_sites.tsv", label: "Binding sites", make: () => toTsv(["primer", "sequence", "start", "end", "strand", "mismatches"], res.sites.map((s) => [s.primer, s.chr, s.start + 1, s.end, s.strand, s.mismatches])) } : null,
  ]));
  out("#gbt-primers-out", kids);
  await featureTrack("PCR products", productsToFeatures(res.products), COLORS.pcr);
  await featureTrack("Primer binding sites", res.sites.map((s) => ({ chr: s.chr, start: s.start, end: s.end, strand: s.strand, name: `${s.primer}${s.mismatches ? ` (${s.mismatches} mm)` : ""}` })), COLORS.primers);
  return "";
}

function showSub(which) {
  for (const b of T.root.querySelectorAll("#gbt-primer-mode button")) b.setAttribute("aria-pressed", String(b.dataset.sub === which));
  $("#gbt-design").hidden = which !== "design";
  $("#gbt-check").hidden = which !== "check";
}

// --- find ----------------------------------------------------------------------------------

function findKindChanged() {
  const kind = $("#gbt-f-kind").value;
  $("#gbt-f-mm-field").hidden = kind !== "dna";
  $("#gbt-f-scope-field").hidden = kind === "feature";
  $("#gbt-f-label").textContent = { feature: "Name or words", dna: "Motif", protein: "Motif" }[kind];
  $("#gbt-f-query").placeholder = { feature: "dnaK, recombinase, b0014", dna: "TTGACA or GATNNNNATC", protein: "GXGXXG or C-x(2,4)-C-x(3)-[LIVM]" }[kind];
  $("#gbt-f-query").classList.toggle("mono", kind !== "feature");
}

async function find() {
  const kind = $("#gbt-f-kind").value;
  const query = $("#gbt-f-query").value.trim();
  const contigs = await loadContigs();
  if (kind === "feature") {
    if (!T.features.length) throw new Error("No annotation is loaded. Add a GFF3 or GenBank file to search genes by name; DNA and protein motifs need none.");
    if (!query) throw new Error("Type a gene name, a locus tag or words from the product.");
    const hits = searchFeatures(T.features, query, 5000);
    if (!hits.length) { out("#gbt-find-out", verdict(`No feature matches "${query}".`, true)); await setTrack("Found features", null); return ""; }
    out("#gbt-find-out", verdict(`${nf(hits.length)} feature${hits.length === 1 ? "" : "s"} match "${query}"`),
      table([{ label: "Name" }, { label: "Type" }, { label: "Position" }, { label: "Strand" }, { label: "Length", num: true }, { label: "Product" }],
        firstRows(hits, (f) => [featureLabel(f), f.type, loc({ chr: f.chr, start: f.start, end: f.end, strand: f.strand, name: featureLabel(f) }), f.strand, nf(f.end - f.start), f.product])),
      downloads([
        { name: "features_found.tsv", label: "Table", make: () => toTsv(["name", "type", "sequence", "start", "end", "strand", "locus_tag", "product"], hits.map((f) => [featureLabel(f), f.type, f.chr, f.start + 1, f.end, f.strand, f.locusTag, f.product])) },
        { name: "features_found.bed", label: "BED", make: () => toBed(hits.map((f) => ({ ...f, name: featureLabel(f) })), "found: " + query) },
      ]));
    await featureTrack("Found features", hits.map((f) => ({ ...f, name: featureLabel(f) })), COLORS.found);
    if (hits.length === 1) await goTo({ ...hits[0], name: featureLabel(hits[0]) });
    return "";
  }
  let scope = null;
  let scopeText = "the whole reference";
  if ($("#gbt-f-scope").value === "region") {
    const t = await getTarget();
    scope = { chr: t.chr, start: t.start, end: t.end };
    scopeText = formatRegion(t);
  }
  if (kind === "dna") {
    const pattern = checkDnaPattern(query);
    const mismatches = Math.max(0, Math.min(8, val("#gbt-f-mm") || 0));
    if (mismatches >= pattern.length) throw new Error("That many mismatches would match everywhere. Allow fewer than the motif is long.");
    const res = await scan("motif", { pattern, mismatches, scope });
    const hits = res.hits;
    if (!hits.length) { out("#gbt-find-out", verdict(`${pattern} was not found in ${scopeText}.`, true)); await setTrack("Motif", null); return ""; }
    const seqOf = (x) => { const s = contigOf(contigs, x.chr).seq.slice(x.start, x.end); return x.strand === "-" ? revcomp(s) : s; };
    out("#gbt-find-out",
      verdict(`${nf(hits.length)}${res.truncated ? " or more" : ""} match${hits.length === 1 ? "" : "es"} of ${pattern} in ${scopeText}`, res.truncated),
      table([{ label: "Position" }, { label: "Strand" }, { label: "Mismatches", num: true }, { label: "Sequence found", mono: true }],
        hits.slice(0, ROW_LIMIT).map((x) => [loc({ ...x, name: pattern }), x.strand, x.mismatches, seqOf(x)]).concat(rest(hits.length)),
        (res.truncated ? "The search stopped at 100,000 matches. " : "") + trackNote(hits.length)),
      downloads([
        { name: `motif_${safeName(pattern)}.tsv`, label: "Table", make: () => toTsv(["sequence", "start", "end", "strand", "mismatches", "found"], hits.map((x) => [x.chr, x.start + 1, x.end, x.strand, x.mismatches, seqOf(x)])) },
        { name: `motif_${safeName(pattern)}.bed`, label: "BED", make: () => toBed(hits.map((x) => ({ ...x, name: pattern, score: 1000 - 100 * x.mismatches })), "motif " + pattern) },
      ]));
    await featureTrack("Motif", hits.map((x) => ({ ...x, name: pattern + (x.mismatches ? ` (${x.mismatches} mm)` : "") })), COLORS.motif);
    return "";
  }
  proteinPatternToRegExp(query); // a plain message now rather than from the worker
  const res = await scan("protein", { pattern: query, scope });
  const hits = res.hits;
  if (!hits.length) { out("#gbt-find-out", verdict(`The protein motif was not found in any reading frame of ${scopeText}.`, true)); await setTrack("Protein motif", null); return ""; }
  out("#gbt-find-out",
    verdict(`${nf(hits.length)}${res.truncated ? " or more" : ""} match${hits.length === 1 ? "" : "es"} of the protein motif in ${scopeText}`, res.truncated),
    table([{ label: "Position" }, { label: "Strand" }, { label: "Frame", num: true }, { label: "Residues found", mono: true }],
      hits.slice(0, ROW_LIMIT).map((x) => [loc({ ...x, name: x.match }), x.strand, (x.frame > 0 ? "+" : "") + x.frame, x.match]).concat(rest(hits.length)),
      "Matches are in the six-frame translation (table 11); they need not lie in an annotated gene." + trackNote(hits.length)),
    downloads([
      { name: "protein_motif.tsv", label: "Table", make: () => toTsv(["sequence", "start", "end", "strand", "frame", "residues"], hits.map((x) => [x.chr, x.start + 1, x.end, x.strand, x.frame, x.match])) },
      { name: "protein_motif.bed", label: "BED", make: () => toBed(hits.map((x) => ({ ...x, name: x.match })), "protein motif " + query) },
    ]));
  await featureTrack("Protein motif", hits.map((x) => ({ ...x, name: x.match })), COLORS.motif);
  return "";
}

// --- ORFs ----------------------------------------------------------------------------------

async function findOrfsNow() {
  const contigs = await loadContigs();
  const starts = [["#gbt-o-atg", "ATG"], ["#gbt-o-gtg", "GTG"], ["#gbt-o-ttg", "TTG"]].filter(([id]) => $(id).checked).map(([, c]) => c);
  if (!starts.length) throw new Error("Tick at least one start codon.");
  const minAa = Math.max(1, val("#gbt-o-min") || 100);
  let scope = null;
  let scopeText = "the whole reference";
  if ($("#gbt-o-scope").value === "region") {
    const t = await getTarget();
    scope = { chr: t.chr, start: t.start, end: t.end };
    scopeText = formatRegion(t);
  }
  const res = await scan("orfs", { minLength: 3 * (minAa + 1), starts, partial: $("#gbt-o-partial").checked, scope });
  const orfs = res.orfs;
  if (!orfs.length) { out("#gbt-orfs-out", verdict(`No ORF of ${minAa} amino acids or more in ${scopeText}.`, true)); await setTrack("ORFs", null); return ""; }
  const name = (o) => `ORF ${o.frame > 0 ? "+" : ""}${o.frame} ${o.aa} aa${o.partial ? " (partial)" : ""}`;
  const protein = (o) => {
    const dna = contigOf(contigs, o.chr).seq.slice(o.start, o.end);
    return translate(o.strand === "-" ? revcomp(dna) : dna, { cds: !!o.startCodon }).replace(/\*$/, "");
  };
  out("#gbt-orfs-out",
    verdict(`${nf(orfs.length)} ORF${orfs.length === 1 ? "" : "s"} of ${minAa} amino acids or more in ${scopeText}`),
    table([{ label: "Position" }, { label: "Strand" }, { label: "Frame", num: true }, { label: "Length (bp)", num: true }, { label: "Amino acids", num: true }, { label: "Start codon" }, { label: "" }],
      orfs.slice(0, ROW_LIMIT).map((o) => [loc({ ...o, name: name(o) }), o.strand, (o.frame > 0 ? "+" : "") + o.frame, nf(o.length), nf(o.aa), o.startCodon || "none (runs off the end)",
        h("button.link", { type: "button", onclick: () => act("Copying", async () => { await copyText(protein(o)); return "Protein copied."; }) }, "Copy protein")])
        .concat(rest(orfs.length)),
      "Click a position to show the ORF and make it the region the other tools work on." + trackNote(orfs.length)),
    downloads([
      { name: "orfs.tsv", label: "Table", make: () => toTsv(["sequence", "start", "end", "strand", "frame", "length_bp", "amino_acids", "start_codon", "partial"], orfs.map((o) => [o.chr, o.start + 1, o.end, o.strand, o.frame, o.length, o.aa, o.startCodon, o.partial ? "yes" : "no"])) },
      { name: "orfs.bed", label: "BED", make: () => toBed(orfs.map((o) => ({ ...o, name: name(o) })), "ORFs") },
      { name: "orfs.faa", label: "Proteins", make: () => orfs.map((o) => formatFasta(`${o.chr}_${o.start + 1}_${o.end}_${o.strand === "-" ? "rev" : "fwd"} ${o.aa} aa`, protein(o))).join("") },
    ]));
  await featureTrack("ORFs", orfs.map((o) => ({ ...o, name: name(o) })), COLORS.orfs);
  return "";
}

// --- restriction sites ---------------------------------------------------------------------

function enzymeChoice() {
  const set = $("#gbt-e-set").value;
  if (set === "all") return ENZYMES;
  if (set === "six") return ENZYMES.filter((e) => e.site.replace(/N/g, "").length >= 6);
  if (set === "iis") return ENZYMES.filter((e) => !e.palindromic);
  const names = $("#gbt-e-names").value.split(/[\s,;]+/).filter(Boolean);
  if (!names.length) throw new Error("Type the enzyme names, for example EcoRI, BamHI.");
  const unknown = names.filter((n) => !enzymeByName(n));
  if (unknown.length) throw new Error(`Not in the enzyme table: ${unknown.join(", ")}. "Show the enzyme table" lists the ${ENZYMES.length} enzymes known here.`);
  return [...new Set(names.map((n) => enzymeByName(n)))];
}

function showEnzymeTable() {
  out("#gbt-enz-out",
    table([{ label: "Enzyme" }, { label: "Site and cut", mono: true }, { label: "Site length", num: true }, { label: "Ends" }],
      ENZYMES.map((e) => [e.name, e.notation, e.length, e.end === "blunt" ? "blunt" : `${e.end} overhang, ${e.overhang} nt`]),
      "^ marks the cut; SITE(a/b) cuts a bases after the site on the strand shown and b bases after it on the other. Recognition sites and cuts as in REBASE (rebase.neb.com).", ENZYMES.length),
    downloads([{ name: "enzymes.tsv", label: "Enzyme table", make: () => toTsv(["enzyme", "site", "length", "cut", "cut_other_strand", "ends", "overhang_nt"], ENZYMES.map((e) => [e.name, e.notation, e.length, e.cut, e.cutBottom, e.end, e.overhang])) }]));
}

async function mapSites() {
  const enzymes = enzymeChoice();
  const t = await getTarget();
  const whole = $("#gbt-e-scope").value === "contig";
  const circular = whole && $("#gbt-e-circular").checked;
  const scope = whole ? { chr: t.chr } : { chr: t.chr, start: t.start, end: t.end };
  const res = await scan("sites", { enzymes: enzymes.map((e) => e.name), scope, circular });
  const show = $("#gbt-e-show").value;
  const keep = (n) => (show === "cut" ? n > 0 : show === "few" ? n >= 1 && n <= 5 : n === Number(show));
  const rows = res.enzymes.filter((e) => keep(e.cuts.length)).map((e) => ({ ...e, def: enzymeByName(e.name) }));
  rows.sort((a, b) => a.cuts.length - b.cuts.length || a.name.localeCompare(b.name));
  const where = whole ? `${res.chr} (${nf(res.length)} bp, ${circular ? "circular" : "linear"})` : `${formatRegion({ chr: res.chr, start: res.start, end: res.end })} (${nf(res.length)} bp)`;
  if (!rows.length) {
    out("#gbt-enz-out", verdict(`None of the ${enzymes.length} enzymes ${show === "0" ? "leaves it uncut" : "fits that choice"} in ${where}.`, true));
    await setTrack("Restriction sites", null);
    return "";
  }
  const frags = (e) => digest(res.length, Array.from(e.cuts, (c) => c - res.start), circular).map((f) => f.size).sort((a, b) => b - a);
  const cols = [{ label: "Enzyme" }, { label: "Site", mono: true }, { label: "Ends" }, { label: "Cuts", num: true }, { label: "Cut after position" }, { label: "Fragments (bp)" }];
  const body = rows.map((e) => {
    const cell = h("span.gbt-cuts");
    const n = e.cuts.length;
    for (let i = 0; i < Math.min(n, 8); i++) {
      cell.append(loc({ chr: res.chr, start: e.starts[i], end: e.starts[i] + e.def.length, strand: e.strands[i] ? "-" : "+", name: e.name }, nf(e.cuts[i])), " ");
    }
    if (n > 8) cell.append(`… ${nf(n - 8)} more`);
    const f = n ? frags(e) : [];
    return [e.name, e.def.notation, e.def.end === "blunt" ? "blunt" : `${e.def.end}, ${e.def.overhang} nt`, nf(n), cell,
      n ? f.slice(0, 10).map(nf).join(", ") + (f.length > 10 ? `, … (${f.length} fragments)` : "") : ""];
  });
  const sitesList = () => {
    const all = [];
    for (const e of rows) for (let i = 0; i < e.cuts.length; i++) all.push({ chr: res.chr, start: e.starts[i], end: e.starts[i] + e.def.length, strand: e.strands[i] ? "-" : "+", name: e.name, cut: e.cuts[i] });
    return all.sort((a, b) => a.start - b.start);
  };
  const total = rows.reduce((n, e) => n + e.cuts.length, 0);
  out("#gbt-enz-out",
    verdict(`${rows.length} of ${enzymes.length} enzymes ${show === "0" ? "do not cut" : "listed for"} ${where}`),
    table(cols, body, "A position is the last base before the cut on the forward strand. Fragment sizes are from forward-strand cuts, largest first." + (total ? trackNote(total) : "")),
    downloads([
      { name: "restriction_enzymes.tsv", label: "Enzymes", make: () => toTsv(["enzyme", "site", "ends", "cuts", "cut_positions", "fragments_bp"], rows.map((e) => [e.name, e.def.notation, e.def.end, e.cuts.length, Array.from(e.cuts).join(","), e.cuts.length ? frags(e).join(",") : ""])) },
      total ? { name: "restriction_sites.tsv", label: "Sites", make: () => toTsv(["enzyme", "sequence", "site_start", "site_end", "strand", "cut_after"], sitesList().map((s) => [s.name, s.chr, s.start + 1, s.end, s.strand, s.cut])) } : null,
      total ? { name: "restriction_sites.bed", label: "Sites as BED", make: () => toBed(sitesList(), "restriction sites") } : null,
    ]));
  await (total ? featureTrack("Restriction sites", sitesList(), COLORS.enzymes) : setTrack("Restriction sites", null));
  return "";
}

// --- GC tracks -----------------------------------------------------------------------------

async function gcTracks() {
  const window = Math.max(10, val("#gbt-g-window") || 1000);
  const step = Math.max(1, Math.min(window, val("#gbt-g-step") || window));
  const want = { gc: $("#gbt-g-gc").checked, skew: $("#gbt-g-skew").checked, cum: $("#gbt-g-cum").checked };
  if (!want.gc && !want.skew && !want.cum) throw new Error("Tick at least one track.");
  const contigs = await loadContigs();
  const bases = contigs.reduce((n, c) => n + c.seq.length, 0);
  if (bases / step > 400000) throw new Error(`A step of ${step} bp would make ${nf(Math.round(bases / step))} points. Use a larger step.`);
  const res = await scan("gc", { window, step });
  const feats = { gc: [], skew: [], cum: [] };
  for (const t of res.tracks) {
    for (let i = 0; i < t.starts.length; i++) {
      const base = { chr: t.chr, start: t.starts[i], end: t.ends[i] };
      if (want.gc) feats.gc.push({ ...base, value: 100 * t.gc[i] });
      if (want.skew) feats.skew.push({ ...base, value: t.skew[i] });
      if (want.cum) feats.cum.push({ ...base, value: t.cumSkew[i] });
    }
  }
  const label = `${nf(window)} bp windows`;
  const names = { gc: `GC content % (${label})`, skew: `GC skew (${label})`, cum: `Cumulative GC skew (${label})` };
  // one of each kind at a time: drop tracks made with other window sizes
  const b = T.getBrowser();
  for (const t of [...(b?.tracks || [])]) {
    if (/^(GC content %|GC skew|Cumulative GC skew) \(/.test(t.name || "")) { try { b.removeTrack(t); } catch (e) { console.warn(e); } }
  }
  if (want.gc) await setTrack(names.gc, { type: "wig", features: feats.gc, color: COLORS.gc, height: 60, autoscale: true });
  if (want.skew) await setTrack(names.skew, { type: "wig", features: feats.skew, color: COLORS.skew, altColor: COLORS.enzymes, height: 60, autoscale: true });
  if (want.cum) await setTrack(names.cum, { type: "wig", features: feats.cum, color: COLORS.cum, height: 60, autoscale: true, graphType: "line" });
  const total = res.tracks.reduce((n, t) => n + t.length, 0);
  const meanGc = res.tracks.reduce((n, t) => n + t.meanGc * t.length, 0) / (total || 1);
  const big = [...res.tracks].sort((a, b2) => b2.length - a.length).slice(0, 8);
  const bedgraph = (key, scale = 1) => () => res.tracks.map((t) => Array.from(t.starts, (s, i) => `${t.chr}\t${s}\t${t.ends[i]}\t${(t[key][i] * scale).toFixed(4)}`).join("\n")).join("\n") + "\n";
  out("#gbt-gc-out",
    verdict(`Tracks added. Mean GC content ${fx(100 * meanGc, 2)} %.`),
    want.cum || want.skew ? table([{ label: "Sequence" }, { label: "Length (bp)", num: true }, { label: "GC %", num: true }, { label: "Cumulative skew lowest at" }, { label: "highest at" }],
      big.map((t) => [t.chr, nf(t.length), fx(100 * t.meanGc, 2),
        loc({ chr: t.chr, start: Math.max(0, t.minAt - 2500), end: Math.min(t.length, t.minAt + 2500), name: "cumulative GC skew minimum" }, nf(t.minAt + 1)),
        loc({ chr: t.chr, start: Math.max(0, t.maxAt - 2500), end: Math.min(t.length, t.maxAt + 2500), name: "cumulative GC skew maximum" }, nf(t.maxAt + 1))]),
      "On a complete, circular chromosome the lowest point lies near the replication origin and the highest near the terminus. On draft contigs or plasmids these positions mean little.") : null,
    downloads([
      want.gc ? { name: "gc_content.bedgraph", label: "GC content", make: bedgraph("gc", 100) } : null,
      want.skew ? { name: "gc_skew.bedgraph", label: "GC skew", make: bedgraph("skew") } : null,
      want.cum ? { name: "gc_skew_cumulative.bedgraph", label: "Cumulative skew", make: bedgraph("cumSkew") } : null,
    ]));
  return "";
}

// --- BLAST ---------------------------------------------------------------------------------

let blastReady = false;
function blastDatabase() {
  if (!blastReady) {
    registerTool("gb-makeblastdb", "vendor/blast/makeblastdb");
    registerTool("gb-blastn", "vendor/blast/blastn");
    registerTool("gb-tblastn", "vendor/blast/tblastn");
    blastReady = true;
  }
  if (!T.blastDb) {
    const ref = T.ref;
    T.blastDb = (async () => {
      const contigs = await loadContigs();
      // our own copy of the sequences, named as the browser names them
      const fasta = new TextEncoder().encode(contigs.map((c) => formatFasta(c.name, c.seq, 80)).join(""));
      const lines = [];
      const res = await runTool("gb-makeblastdb", ["-in", "/work/ref.fna", "-dbtype", "nucl", "-out", "/work/db/ref"], null,
        { files: [["/work/ref.fna", fasta]], dirs: ["/work", "/work/db"] }, [], (l) => lines.push(l), {}, { cwd: "/work" });
      const files = res.changed.filter(([p, d]) => p.startsWith("/work/db/") && d);
      if (res.code !== 0 || !files.length) throw new Error("makeblastdb could not index the reference" + (lines.length ? ": " + lines.slice(-2).join(" ") : "."));
      return files.map(([p, d]) => [p, d]);
    })();
    T.blastDb.catch(() => { if (T.ref === ref) T.blastDb = null; });
  }
  return T.blastDb;
}

/** What was pasted, as FASTA records [{ name, seq }]. */
function parseQuery(text) {
  const t = String(text || "").trim();
  if (!t) throw new Error("Paste a DNA or protein sequence to look for.");
  const recs = t.startsWith(">") ? parseFasta(t).map((r) => ({ name: r.name || "query", seq: r.seq.replace(/[^A-Za-z*]/g, "") })) : [{ name: "query", seq: cleanSequence(t) }];
  const good = recs.filter((r) => r.seq.length);
  if (!good.length) throw new Error("There are no sequence letters in what was pasted.");
  for (const r of good) if (/[^A-Za-z*]/.test(r.seq)) throw new Error("The sequence has characters that are not letters.");
  const seen = new Map();
  for (const r of good) { const k = seen.get(r.name) || 0; seen.set(r.name, k + 1); if (k) r.name += "_" + (k + 1); }
  return good;
}

async function blast() {
  const queries = parseQuery($("#gbt-b-query").value);
  let prog = $("#gbt-b-prog").value;
  const protein = looksLikeProtein(queries.map((q) => q.seq).join(""));
  if (prog === "auto") prog = protein ? "tblastn" : "blastn";
  if (prog === "blastn" && protein) throw new Error("This looks like a protein. Choose the protein search (tblastn), or let the search decide.");
  let evalue = $("#gbt-b-evalue").value.trim() || "1e-5";
  if (!(Number(evalue) > 0)) throw new Error("The E-value cutoff must be a positive number such as 1e-5 or 10.");
  const shortest = Math.min(...queries.map((q) => q.seq.length));
  if (shortest < (prog === "blastn" ? 12 : 6)) throw new Error("A query this short cannot be found by BLAST. For short DNA use Find, a DNA motif.");
  status("Indexing the reference for BLAST (once)…");
  const db = await blastDatabase();
  status(`Running ${prog}…`);
  const args = ["-query", "/work/query.fa", "-db", "/work/db/ref", "-evalue", evalue, "-max_target_seqs", "500",
    "-num_threads", String(Math.max(1, Math.min(4, navigator.hardwareConcurrency || 2))),
    "-outfmt", "6 qseqid sseqid pident length mismatch gapopen qstart qend sstart send evalue bitscore qlen"];
  if (prog === "blastn") {
    // short queries (primers, probes) need the short-word task and a looser cutoff
    if (shortest < 50) { args.push("-task", "blastn-short"); if (evalue === "1e-5") { evalue = "10"; args[5] = "10"; } } else args.push("-task", "blastn");
  } else {
    args.push("-db_gencode", "11");
  }
  const lines = [];
  const qfa = new TextEncoder().encode(queries.map((q) => formatFasta(q.name, q.seq.replace(/\*/g, ""), 80)).join(""));
  const res = await runTool("gb-" + prog, args, null, { files: [["/work/query.fa", qfa], ...db], dirs: ["/work", "/work/db"] }, [],
    (l) => lines.push(l), {}, { cwd: "/work" });
  if (res.code !== 0) throw new Error(`${prog} failed` + (lines.length ? ": " + lines.slice(-2).join(" ") : "."));
  const hits = new TextDecoder().decode(res.stdout).split("\n").filter(Boolean).map((l) => {
    const c = l.split("\t");
    const s = Number(c[8]);
    const e = Number(c[9]);
    return { query: c[0], chr: c[1], identity: Number(c[2]), length: Number(c[3]), mismatches: Number(c[4]), gaps: Number(c[5]),
      qstart: Number(c[6]), qend: Number(c[7]), start: Math.min(s, e) - 1, end: Math.max(s, e), strand: s <= e ? "+" : "-",
      evalue: c[10], bitscore: Number(c[11]), qlen: Number(c[12]) };
  });
  const what = `${queries.length === 1 ? "the query" : queries.length + " queries"} (${prog}${evalue !== $("#gbt-b-evalue").value.trim() ? ", E-value cutoff " + evalue + " for a short query" : ""})`;
  if (!hits.length) { out("#gbt-blast-out", verdict(`No hit for ${what}.`, true)); await setTrack("BLAST hits", null); return ""; }
  const cover = (x) => 100 * (x.qend - x.qstart + 1) / (x.qlen || 1);
  out("#gbt-blast-out",
    verdict(`${nf(hits.length)} hit${hits.length === 1 ? "" : "s"} for ${what}`),
    table([{ label: "Query" }, { label: "Position" }, { label: "Strand" }, { label: "Identity %", num: true }, { label: "Query covered %", num: true },
      { label: "Length", num: true }, { label: "Mismatches", num: true }, { label: "Gaps", num: true }, { label: "Query range", num: true }, { label: "E-value", num: true }, { label: "Bit score", num: true }],
      firstRows(hits, (x) => [x.query, loc({ ...x, name: x.query }), x.strand, fx(x.identity, 1), fx(cover(x), 0), nf(x.length), x.mismatches, x.gaps, `${x.qstart}-${x.qend} of ${x.qlen}`, x.evalue, fx(x.bitscore, 1)]),
      prog === "tblastn" ? "Lengths and ranges of a protein search are in amino acids; positions are on the DNA." : ""),
    downloads([
      { name: "blast_hits.tsv", label: "Hits", make: () => toTsv(["query", "sequence", "start", "end", "strand", "identity", "query_cover", "length", "mismatches", "gaps", "qstart", "qend", "qlen", "evalue", "bitscore"],
        hits.map((x) => [x.query, x.chr, x.start + 1, x.end, x.strand, x.identity, fx(cover(x), 1), x.length, x.mismatches, x.gaps, x.qstart, x.qend, x.qlen, x.evalue, x.bitscore])) },
      { name: "blast_hits.bed", label: "Hits as BED", make: () => toBed(hits.map((x) => ({ ...x, name: x.query, score: 10 * x.identity })), "BLAST hits") },
    ]));
  await featureTrack("BLAST hits", hits.map((x) => ({ ...x, name: `${x.query} ${fx(x.identity, 0)}%` })), COLORS.blast);
  return "";
}

// --- bookmarks and tracks ------------------------------------------------------------------

async function addBookmark(name) {
  const t = await getTarget();
  const mark = { chr: t.chr, start: t.start, end: t.end, strand: t.strand || ".", name: (name || t.label || "").trim() || `region ${T.marks.length + 1}` };
  T.marks.push(mark);
  marksChanged();
  await syncMarksTrack();
  return `Bookmarked ${formatRegion(mark)} as "${mark.name}".`;
}

/** The bookmarks changed: show them, and tell whoever keeps them (a genome document remembers them). */
function marksChanged() {
  renderMarks();
  try { T.onMarks?.(T.marks); } catch (e) { console.warn(e); }
}

const syncMarksTrack = () => (T.marks.length ? featureTrack("Bookmarks", T.marks, COLORS.marks) : setTrack("Bookmarks", null));

function renderMarks() {
  if (!T.marks.length) { out("#gbt-marks-out", h("p.hint", { text: "No bookmarks yet. The Bookmark button above remembers the region shown (or typed) at any time." })); return; }
  out("#gbt-marks-out",
    table([{ label: "Name" }, { label: "Position" }, { label: "Length (bp)", num: true }, { label: "" }],
      T.marks.map((m, i) => [m.name, loc(m), nf(m.end - m.start),
        h("button.link", { type: "button", onclick: () => { T.marks.splice(i, 1); marksChanged(); syncMarksTrack(); } }, "Remove")])),
    downloads([{ name: "bookmarks.bed", label: "Bookmarks", make: () => toBed(T.marks, "bookmarks") }]));
}

function renderTracks() {
  const b = T.getBrowser();
  const tracks = b?.tracks || [];
  if (!tracks.length) { out("#gbt-tracks-out", h("p.hint", { text: "No tracks yet. Drop BAM, VCF, GFF3 or BED files above, or use a tool: its results are added as a track." })); return; }
  const kind = { annotation: "features", wig: "signal", alignment: "alignments", variant: "variants" };
  out("#gbt-tracks-out", table([{ label: "Track name" }, { label: "Kind" }, { label: "" }], tracks.map((t) => {
    const input = h("input.gbt-track-name", { type: "text", "aria-label": "Track name" });
    input.value = t.name || "";
    input.addEventListener("change", () => { try { t.name = input.value.trim() || t.name; } catch (e) { console.warn(e); } });
    return [input, kind[t.type] || t.type || "",
      h("button.link", { type: "button", onclick: () => { try { b.removeTrack(t); } catch (e) { console.warn(e); } renderTracks(); } }, "Remove")];
  }), "Drag a track's name in the browser to reorder it; the ⋯ beside the name has its options."));
  // the name cell holds an input, not text
  for (const td of T.root.querySelectorAll("#gbt-tracks-out td:first-child")) td.classList.add("gbt-name-cell");
}

// --- wiring --------------------------------------------------------------------------------

function showTab(name) {
  T.tab = T.tab === name ? null : name;
  for (const b of T.root.querySelectorAll("#gbt-tabs button")) b.setAttribute("aria-selected", String(b.dataset.tab === T.tab));
  for (const p of T.root.querySelectorAll(".gbt-pane")) p.hidden = p.dataset.pane !== T.tab;
  status("");
  if (T.tab === "marks") renderMarks();
  if (T.tab === "tracks") renderTracks();
}

const onSubmit = (id, label, fn) => $(id).addEventListener("submit", (e) => { e.preventDefault(); act(label, fn); });
const onClick = (id, label, fn) => $(id).addEventListener("click", () => act(label, fn));

const api = {
  /**
   * Wire the tool panel of a freshly built browser view.
   * getBrowser: () => the genome view (view/genome-view.js) or null; engine: { register, run } of engine/tools.js.
   */
  setup(root, getBrowser, engine) {
    T.root = root;
    T.getBrowser = getBrowser;
    // several browsers can be open at once (one per genome): the ids other elements point to are made unique
    // (the first keeps the ids of the template)
    const tag = ++panels > 1 ? "-" + panels : "";
    T.genes = $("#gbt-genes");
    T.resolved = $("#gbt-resolved");
    if (tag) {
      T.genes.setAttribute("id", "gbt-genes" + tag);
      $("#gbt-region").setAttribute("list", "gbt-genes" + tag);
      T.resolved.setAttribute("id", "gbt-resolved" + tag);
      $("#gbt-region").setAttribute("aria-describedby", "gbt-resolved" + tag);
    }
    registerTool = engine.register;
    runTool = engine.run;
    for (const b of root.querySelectorAll("#gbt-tabs button")) {
      b.setAttribute("aria-selected", "false");
      b.addEventListener("click", () => showTab(b.dataset.tab));
    }
    const region = $("#gbt-region");
    region.addEventListener("input", () => { T.selectedName = ""; updateResolved(); });
    region.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); $("#gbt-go").click(); } });
    onClick("#gbt-go", "Going", async () => { const t = await getTarget(); if ($("#gbt-region").value.trim()) await goTo(t, false); });
    $("#gbt-use-view").addEventListener("click", () => { region.value = ""; T.selectedName = ""; updateResolved(); status(""); });
    onClick("#gbt-bookmark", "Adding a bookmark", () => addBookmark(""));
    onClick("#gbt-fig", "Saving the picture", async () => {
      // this panel's own browser: with several genomes open, T points at the last one wired
      const b = getBrowser();
      if (!b?.figure) throw new Error("Nothing to save yet.");
      const [{ saveFigure }, { inLightTheme }] = await Promise.all([import("../ui/figure.js"), import("../lib/svgexport.js")]);
      const first = inLightTheme(() => b.figure());
      const loc = b.locus?.();
      // in a genome document the document's name is the title; the plain browser has none
      const title = root?.closest(".view")?.querySelector(".doc-head h1")?.textContent?.trim() || "";
      saveFigure({ key: "genome", name: [title, loc ? `${loc.chr}_${loc.start + 1}-${loc.end}` : ""].filter(Boolean).join("-") || "genome", title,
        defaults: { legend: "below", column: "double", widthMm: 178, labelSize: "match" },
        render: () => b.figure().svg, scale: { perPx: first.perPx, unit: "bp", left: first.left }, legend: first.legend });
    });
    onClick("#gbt-svg", "Saving the picture", async () => { const b = T.getBrowser(); if (!b?.saveSvg) throw new Error("Nothing to save yet."); b.saveSvg("genome-browser.svg"); });
    onClick("#gbt-png", "Saving the picture", async () => { const b = T.getBrowser(); if (!b?.savePng) throw new Error("Nothing to save yet."); await b.savePng("genome-browser.png"); });

    onClick("#gbt-seq-show", "Reading the sequence", showSequence);
    onClick("#gbt-seq-copy", "Copying", async () => { const s = await currentSequence(); await copyText(s.dna); return `Copied ${nf(s.dna.length)} bases (${s.title}).`; });
    onClick("#gbt-seq-fasta", "Saving", async () => { const s = await currentSequence(); saveText(s.file + ".fasta", formatFasta(s.title, s.dna)); });
    const proteinsNow = async () => {
      const s = await currentSequence();
      if ($("#gbt-seq-frame").value === "none") $("#gbt-seq-frame").value = "cds";
      return { s, list: translations(s.dna, s.title) };
    };
    onClick("#gbt-seq-copy-aa", "Translating", async () => { const { list } = await proteinsNow(); await copyText(list.length === 1 ? list[0].protein : list.map((p) => formatFasta(p.name, p.protein)).join("")); return list.length === 1 ? `Copied ${nf(list[0].protein.length)} amino acids.` : "Copied the six translations as FASTA."; });
    onClick("#gbt-seq-faa", "Translating", async () => { const { s, list } = await proteinsNow(); saveText(s.file + ".faa", list.map((p) => formatFasta(p.name, p.protein)).join("")); });

    for (const b of root.querySelectorAll("#gbt-primer-mode button")) b.addEventListener("click", () => { showSub(b.dataset.sub); });
    onSubmit("#gbt-design", "Designing primers with Primer3", designPrimers);
    onSubmit("#gbt-check", "Searching the reference for binding sites", checkPrimers);

    $("#gbt-f-kind").addEventListener("change", findKindChanged);
    findKindChanged();
    onSubmit("#gbt-find", "Searching", find);
    onSubmit("#gbt-orfs", "Looking for ORFs", findOrfsNow);

    $("#gbt-e-set").addEventListener("change", () => { $("#gbt-e-names-field").hidden = $("#gbt-e-set").value !== "named"; });
    $("#gbt-e-list").addEventListener("click", showEnzymeTable);
    onSubmit("#gbt-enz", "Mapping restriction sites", mapSites);
    onSubmit("#gbt-gc", "Counting bases", gcTracks);
    onSubmit("#gbt-blast", "Running BLAST", blast);
    onClick("#gbt-b-region", "Reading the sequence", async () => { const s = await currentSequence(); if (s.dna.length > 200000) throw new Error("The region is longer than 200,000 bp: too long to paste as a query."); $("#gbt-b-query").value = formatFasta(s.title.replace(/\s+/g, "_"), s.dna); });
    onSubmit("#gbt-marks", "Adding a bookmark", async () => { const note = await addBookmark($("#gbt-m-name").value); $("#gbt-m-name").value = ""; return note; });
  },

  /** A reference was loaded: `file` is its FASTA (uncompressed). Results of the last one are dropped. */
  setReference(file, name) {
    if (!T.root) return;
    T.ref = { file, name };
    T.contigsP = null;
    T.contigs = null;
    T.genomeSent = null;
    T.features = [];
    T.blastDb = null;
    T.marks = [];
    T.selectedName = "";
    lastPairs = [];
    $("#gbt-region").value = "";
    T.genes.replaceChildren();
    for (const o of T.root.querySelectorAll(".gbt-out")) o.replaceChildren();
    $("#gb-tools").hidden = false;
    status("");
    const b = T.getBrowser();
    if (b && !T.hooked.has(b)) {
      T.hooked.add(b);
      try {
        b.on("locus", () => updateResolved());
        b.on("tracks", () => { if (T.tab === "tracks") renderTracks(); });
        // a click on a feature, or a range dragged on the ruler, becomes the region the tools work on
        b.on("select", (r) => {
          if (!r) return;
          T.selectedName = String(r.name || "");
          $("#gbt-region").value = formatRegion({ chr: r.chr, start: r.start, end: r.end }) + (r.strand === "+" || r.strand === "-" ? ` (${r.strand})` : "");
          updateResolved();
        });
      } catch (e) { console.warn(e); }
    }
    loadContigs().then(updateResolved, () => {});
  },

  /** An annotation was loaded as a track: keep its features for gene names and feature search. */
  async addAnnotation(file) {
    if (!T.root || !T.ref) return;
    try {
      const ref = T.ref;
      const feats = parseGff3(await file.text());
      if (T.ref !== ref) return;
      T.features = T.features.concat(feats);
      const names = new Set();
      for (const f of T.features) {
        const n = f.gene || f.locusTag;
        if (n) names.add(n);
        if (names.size >= 8000) break;
      }
      T.genes.replaceChildren(...[...names].map((n) => h("option", { value: n })));
      $("#gbt-region").placeholder = "the view, a region, or a gene";
    } catch (e) {
      console.warn("annotation not read for the tools", e);
    }
  },

  reset() {
    if (!T.root) return;
    T.ref = null;
    T.contigsP = null;
    T.contigs = null;
    T.features = [];
    T.blastDb = null;
    T.marks = [];
    $("#gb-tools").hidden = true;
    for (const o of T.root.querySelectorAll(".gbt-out")) o.replaceChildren();
  },

  // for scripting from the console
  /** The region the tools would work on now. */
  target: () => getTarget(),
  /** Run a scan (scan.js: motif, protein, orfs, sites, gc, pcr) on the loaded reference. */
  scan,
  /** The primer pairs of the last design. */
  get primerPairs() { return lastPairs; },
  get bookmarks() { return T.marks; },
  goTo,

  /** Bookmarks kept from before (a genome document opened again): shown, drawn, and not reported back. */
  setMarks(list) {
    T.marks = (list || []).map((m) => ({ chr: m.chr, start: m.start, end: m.end, strand: m.strand || ".", name: m.name || "" }));
    renderMarks();
    return syncMarksTrack();
  },
  /** fn(marks) after every change to the bookmarks. */
  set onMarks(fn) { T.onMarks = fn; },
  /** Bookmark a region ({ chr, start, end }, 0-based) under a name. */
  async addMark(r, name = "") {
    const mark = { chr: r.chr, start: r.start, end: r.end, strand: r.strand === "+" || r.strand === "-" ? r.strand : ".", name: String(name).trim() || `region ${T.marks.length + 1}` };
    T.marks.push(mark);
    marksChanged();
    await syncMarksTrack();
    return mark;
  },
  /** The bases of [start, end) of a sequence of the reference, forward strand. */
  async sequence(r) {
    const contigs = await loadContigs();
    return contigOf(contigs, r.chr).seq.slice(Math.max(0, r.start), r.end);
  },
  /** Let go of the worker and the sequences (the genome was closed). */
  dispose() {
    T.worker?.terminate();
    T.worker = null;
    T.inline = null;
    T.calls.clear();
    T.ref = null;
    T.contigsP = null;
    T.contigs = null;
    T.genomeSent = null;
    T.features = [];
    T.blastDb = null;
  },
};
  return api;
}

/** The tool panel of the shared genome browser (and of the tests). */
export const browserTools = createBrowserTools();
