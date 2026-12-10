// Compare variants: the variant calls of several samples against one reference, in one
// table of variant by sample, with filters (effect, thresholds, gene, region, which
// samples have it), counts per sample and per gene, SNP distances on the core sites, and
// a SNP alignment of those sites.
//
// Where the calls come from: each finished run of the variants tool (kept here as it
// finishes: its VCF, Snippy's aligned FASTA, which says where no read covered the
// reference, and the reference once), and VCF files dropped on the page. They are kept in
// this project's storage under "vcmp:" keys; the list is the blob "vcmp:index". The
// files are read line by line and only the calls are kept, so large VCFs stay cheap.
import { h, fill, icon, toast, pref, download, plural } from "../ui/dom.js";
import { dataTable, copyText, locusText } from "../ui/table.js";
import { figure, alongGenome, bars } from "../ui/charts.js";
import { hooks, onChange } from "../core/runner.js";
import * as store from "../core/store.js";
import * as project from "../core/project.js";
import { isGzip, gunzip } from "../browser/formats.js";
import * as vc from "../lib/variant-compare.js";

const VCF_RE = /\.vcf(\.b?gz)?$/i;
const FASTA_RE = /\.(fasta|fna|fa|fas|fsa)(\.gz)?$/i;
const GFF_RE = /\.gff3?(\.gz)?$/i;
const FASTQ_RE = /\.(fastq|fq)(\.gz)?$/i;
const READ_SUFFIX = /([._-](R?[12]))(_001)?$/i;
const PREFIX = "vcmp:";
const MODES = [
  ["any", "Any sample has it"],
  ["all", "Present in all"],
  ["ab", "In set A, not in set B"],
  ["unique", "Unique to one sample"],
  ["differs", "Differs between samples"],
];
const stemOf = (name) => name.replace(/\.(gz|bgz)$/i, "").replace(/\.[^.]+$/, "");

// --- what is kept -----------------------------------------------------------------------------
// index: { sets: [entry], refs: { refKey: { fa, gff, name } }, removed: [sig] }
// entry: { id, name, kind: "run" | "file", sig, vcf (blob key), column, contigs, refKey, aln (blob key) | null, n }
let index = { sets: [], refs: {}, removed: [] };
let saving = Promise.resolve();
const listeners = new Set();
const changed = () => { for (const fn of listeners) fn(); };
const saveIndex = () => (saving = saving.then(() => store.putBlob(PREFIX + "index", new Blob([JSON.stringify(index)], { type: "application/json" })).catch((err) => console.warn("variant list not saved", err))));
const loaded = (async () => {
  try {
    const b = await store.getBlob(PREFIX + "index");
    if (b) index = { sets: [], refs: {}, removed: [], ...JSON.parse(await b.text()) };
  } catch (err) { console.warn("variant list not read", err); }
})();
const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

/** Calls `fn` with each line of a file (gzipped or not), reading it in parts. */
async function eachLine(blob, fn) {
  if (await isGzip(blob)) blob = await gunzip(blob, "file");
  const dec = new TextDecoder();
  const STEP = 4 << 20;
  let rest = "";
  for (let i = 0; i < blob.size; i += STEP) {
    const lines = (rest + dec.decode(await blob.slice(i, i + STEP).arrayBuffer(), { stream: true })).split("\n");
    rest = lines.pop();
    for (const l of lines) fn(l);
  }
  rest += dec.decode();
  if (rest) fn(rest);
}
async function readVcf(blob) {
  const r = vc.vcfReader();
  await eachLine(blob, (l) => r.line(l));
  return r.result();
}
/** The sequences of a FASTA file and their lengths. */
async function fastaContigs(blob) {
  const out = [];
  let cur = null;
  await eachLine(blob, (l) => {
    if (l[0] === ">") out.push((cur = { name: l.slice(1).trim().split(/\s/)[0], length: 0 }));
    else if (cur) cur.length += l.replace(/\s+/g, "").length;
  });
  return out;
}
/** A short, stable key for a reference. */
function hashKey(s) {
  let a = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { a ^= s.charCodeAt(i); a = Math.imul(a, 0x01000193); }
  return (a >>> 0).toString(36) + s.length.toString(36);
}
const uniqueName = (name) => {
  let n = name || "sample", k = 2;
  while (index.sets.some((s) => s.name === n)) n = `${name} (${k++})`;
  return n;
};

/** Keep a reference (FASTA and genes) for these sequences, once. */
async function keepReference(refKey, fa, gff, name) {
  if (!fa || index.refs[refKey]?.fa) return;
  const k = PREFIX + "ref:" + hashKey(refKey);
  await store.putBlob(k + ":fa", fa);
  if (gff) await store.putBlob(k + ":gff", gff);
  index.refs[refKey] = { fa: k + ":fa", gff: gff ? k + ":gff" : null, name: name || "reference.fa" };
}

// --- results of the variants tool, kept as they finish -------------------------------------------
const liveRuns = new Map(); // entry sig -> the tool's step (for the BAM, while the run is still the tool's last one)
function runSig(step) {
  const out = step.outputs || {};
  const vcf = out["snps.annotated.vcf"] || out["snps.vcf"];
  return vcf ? `run:${vcf.size}:${out["snps.tab"]?.size || 0}:${(step.inputs || []).map((f) => f.name + "/" + f.size).join(",")}` : null;
}
function runName(step) {
  const inputs = step.inputs || [];
  const s = project.samples.find((x) => [...x.short, ...x.long].some((f) => inputs.some((i) => i === f || (i.name === f.name && i.size === f.size))));
  if (s) return s.name;
  const reads = inputs.find((f) => FASTQ_RE.test(f.name));
  if (reads) return stemOf(stemOf(reads.name)).replace(READ_SUFFIX, "");
  return stemOf(step.root?.dataset?.source || "") || "Variant run";
}
async function captureRun(step) {
  const sig = runSig(step);
  if (!sig) return;
  await loaded;
  const known = index.sets.find((s) => s.sig === sig);
  if (known) { liveRuns.set(sig, step); return; }
  if (index.removed.includes(sig)) return;
  const out = step.outputs;
  const vcfBlob = out["snps.annotated.vcf"] || out["snps.vcf"];
  const parsed = await readVcf(vcfBlob);
  const set = parsed.sets[0];
  const id = newId();
  await store.putBlob(PREFIX + id + ":vcf", vcfBlob);
  const aln = out["snps.aligned.fa"] || null;
  if (aln) await store.putBlob(PREFIX + id + ":aln", aln);
  const refKey = vc.referenceKey(parsed.contigs);
  const inputs = step.inputs || [];
  const fa = out["reference.fa"] || inputs.find((f) => FASTA_RE.test(f.name));
  const gff = out["reference.gff3"] || inputs.find((f) => GFF_RE.test(f.name));
  await keepReference(refKey, fa, gff, fa?.name);
  const entry = { id, name: uniqueName(runName(step)), kind: "run", sig, vcf: PREFIX + id + ":vcf", column: 0, contigs: parsed.contigs, refKey,
    aln: aln ? PREFIX + id + ":aln" : null, n: set.calls.size };
  index.sets.push(entry);
  parsedCache.set(entry.vcf, parsed);
  liveRuns.set(sig, step);
  await saveIndex();
  changed();
}
onChange((step) => {
  if (step?.wf?.id !== "variants" || step.owner || step.state !== "done" || !step.ok || !step.outputs) return;
  captureRun(step).catch((err) => console.warn("variant run not kept for comparison", err));
});

// --- files dropped on the page ------------------------------------------------------------------
async function addFiles(files) {
  await loaded;
  const vcfs = files.filter((f) => VCF_RE.test(f.name));
  const fastas = files.filter((f) => FASTA_RE.test(f.name));
  const gff = files.find((f) => GFF_RE.test(f.name)) || null;
  const other = files.filter((f) => !vcfs.includes(f) && !fastas.includes(f) && f !== gff);
  let added = 0;
  const bad = [];
  for (const f of vcfs) {
    const sig = `file:${f.name}:${f.size}:${f.lastModified}`;
    if (index.sets.some((s) => s.sig?.startsWith(sig))) continue;
    let parsed;
    try { parsed = await readVcf(f); } catch (err) { bad.push(`${f.name} (${err.message || err})`); continue; }
    if (!parsed.records && !parsed.contigs.length) { bad.push(`${f.name} (no variants or header found)`); continue; }
    const id = newId();
    const key = PREFIX + id + ":vcf";
    await store.putBlob(key, f);
    parsedCache.set(key, parsed);
    const refKey = vc.referenceKey(parsed.contigs);
    const generic = /^(snps|snps\.annotated|variants|calls|sample\d*|unknown|)$/i;
    for (const set of parsed.sets) {
      const stem = stemOf(stemOf(f.name));
      const name = parsed.sets.length > 1 ? set.name || `${stem} ${set.column + 1}` : !generic.test(stem) ? stem : set.name || stem;
      index.sets.push({ id: parsed.sets.length > 1 ? `${id}.${set.column}` : id, name: uniqueName(name), kind: "file", sig: `${sig}:${set.column}`,
        vcf: key, column: set.column, contigs: parsed.contigs, refKey, aln: null, n: set.calls.size });
      added++;
    }
  }
  // a reference: kept for the call sets it matches (to show them in the genome browser)
  let refs = 0;
  for (const f of fastas) {
    const contigs = await fastaContigs(f);
    for (const k of new Set(index.sets.filter((s) => vc.sameReference(s.contigs, contigs)).map((s) => s.refKey))) {
      if (index.refs[k]?.fa) continue;
      await keepReference(k, f, gff, f.name);
      refs++;
    }
    if (!index.sets.some((s) => vc.sameReference(s.contigs, contigs))) bad.push(`${f.name} (no variant file here was called against it)`);
  }
  if (added || refs) await saveIndex();
  changed();
  const msg = [added ? `Added ${plural(added, "sample")}` : "", refs ? `kept the reference for the genome browser` : ""].filter(Boolean).join(", ");
  if (msg) toast(msg[0].toUpperCase() + msg.slice(1) + ".");
  if (bad.length) toast(`Not used: ${bad.join("; ")}`);
  if (other.length) toast(`Only VCF files (and a reference FASTA) can be added here: ${other.map((f) => f.name).join(", ")}`);
  return added;
}

async function removeEntry(e) {
  index.sets = index.sets.filter((s) => s !== e);
  if (e.sig?.startsWith("run:")) index.removed.push(e.sig);
  if (!index.sets.some((s) => s.vcf === e.vcf)) { parsedCache.delete(e.vcf); await store.dropBlob(e.vcf).catch(() => {}); }
  if (e.aln) await store.dropBlob(e.aln).catch(() => {});
  if (!index.sets.some((s) => s.refKey === e.refKey) && index.refs[e.refKey]) {
    const r = index.refs[e.refKey];
    delete index.refs[e.refKey];
    await store.dropBlob(r.fa).catch(() => {});
    if (r.gff) await store.dropBlob(r.gff).catch(() => {});
  }
  filesCache.delete(e.id);
  coverCache.delete(e.id);
  await saveIndex();
  changed();
}

// --- reading the call sets ------------------------------------------------------------------------
const parsedCache = new Map(); // vcf blob key -> reader result
const coverCache = new Map();  // entry id -> { sig, set }
async function callSet(e) {
  let r = parsedCache.get(e.vcf);
  if (!r) {
    const b = await store.getBlob(e.vcf);
    if (!b) throw new Error(`The variant file of ${e.name} is no longer stored. Remove it and add it again.`);
    r = await readVcf(b);
    parsedCache.set(e.vcf, r);
  }
  const set = r.sets[e.column] || r.sets[0];
  return { ...set, name: e.name };
}
/** Places among `want` that Snippy's aligned FASTA of this sample shows as not covered. */
async function noCoverOf(e, want, sig) {
  if (!e.aln) return null;
  const c = coverCache.get(e.id);
  if (c?.sig === sig) return c.set;
  const b = await store.getBlob(e.aln);
  if (!b) return null;
  const r = vc.coverReader(want);
  await eachLine(b, (l) => r.line(l));
  const set = r.result();
  coverCache.set(e.id, { sig, set });
  return set;
}

// --- the genome browser ---------------------------------------------------------------------------
const filesCache = new Map(); // entry id -> File[] (the same list again, so the browser does not load them twice)
async function filesFor(e) {
  const live = liveRuns.get(e.sig);
  if (live && runSig(live) === e.sig) {
    const out = live.outputs, inputs = live.inputs || [];
    const files = [];
    for (const spec of live.wf.browse || []) {
      if (spec.name && out[spec.name]) files.push(new File([out[spec.name]], spec.name));
      else if (spec.input) { const f = inputs.find((x) => spec.input.test(x.name)); if (f) files.push(f); }
    }
    if (files.length) return files;
  }
  if (filesCache.has(e.id)) return filesCache.get(e.id);
  const ref = index.refs[e.refKey];
  if (!ref) return null;
  const fa = await store.getBlob(ref.fa);
  if (!fa) return null;
  const files = [new File([fa], ref.name || "reference.fa")];
  if (ref.gff) { const g = await store.getBlob(ref.gff); if (g) files.push(new File([g], "reference.gff3")); }
  const v = await store.getBlob(e.vcf);
  if (v) files.push(new File([v], `${e.name.replace(/[^\w.-]+/g, "_")}.vcf${(await isGzip(v)) ? ".gz" : ""}`));
  filesCache.set(e.id, files);
  return files;
}
async function openGenome(e, row) {
  const files = await filesFor(e);
  if (!files) return toast(`The reference of ${e.name} is not stored here. Drop its FASTA file on this page to see variants in the genome browser.`);
  const len = Math.max(1, row.ref.length);
  hooks.openBrowser(files, { chr: row.chrom, start: Math.max(0, row.pos - 1 - 60), end: row.pos - 1 + len + 60 });
}

// --- the page -------------------------------------------------------------------------------------
export function variantsCompareView(main) {
  const prefKey = "vcmp." + project.projects.current().id;
  const st = { on: [], A: [], B: [], tab: "matrix", f: { classes: null, minQual: null, minDepth: null, minAF: null, text: "", region: "", mode: "any" }, ...pref.get(prefKey, {}) };
  st.f = { classes: null, minQual: null, minDepth: null, minAF: null, text: "", region: "", mode: "any", ...(st.f || {}) };
  const remember = () => pref.set(prefKey, st);

  const fileInput = h("input", { type: "file", multiple: true, accept: ".vcf,.gz,.bgz,.fasta,.fa,.fna,.fas,.gff,.gff3", hidden: true,
    onchange: () => { const f = [...fileInput.files]; fileInput.value = ""; if (f.length) addFiles(f); } });
  const sub = h("p.step-sub", "Line up the variants of several samples called against the same reference.");
  const side = h("aside.vc-side", { "aria-label": "Samples" });
  const filters = h("div.vc-filters");
  const seg = h("div.seg", { role: "group", "aria-label": "View" });
  const exports = h("div.vc-exports");
  const status = h("p.vc-status", { "aria-live": "polite" });
  const matrixPane = h("div.vc-matrix");
  const sumPane = h("div.vc-summaries");
  const body = h("div.vc-body");
  const mainCol = h("div.vc-main", filters, h("div.vc-bar", seg, h("span.dt-space"), exports), status, body);
  fill(main,
    h("div.doc-head", h("div", h("h1", "Compare variants"), sub),
      h("div.vc-head-actions", fileInput, h("button.btn", { type: "button", onclick: () => fileInput.click() }, icon("plus"), "Add VCF files…"))),
    h("div.vc-layout", side, mainCol));

  // dropping files anywhere on the page
  main.addEventListener("dragover", (e) => { if ([...(e.dataTransfer?.types || [])].includes("Files")) { e.preventDefault(); main.classList.add("vc-over"); } });
  main.addEventListener("dragleave", (e) => { if (e.target === main || !main.contains(e.relatedTarget)) main.classList.remove("vc-over"); });
  main.addEventListener("drop", (e) => {
    const files = [...(e.dataTransfer?.files || [])];
    main.classList.remove("vc-over");
    if (!files.length || files.some((f) => /\.bioscry|\.zip$/i.test(f.name))) return; // (a saved project: the app opens it)
    e.preventDefault();
    addFiles(files);
  });

  // ---- the samples, by reference ----
  const entries = () => index.sets;
  const onEntries = () => st.on.map((id) => index.sets.find((s) => s.id === id)).filter(Boolean);
  function groups() {
    const out = [];
    for (const e of index.sets) {
      let g = out.find((x) => vc.sameReference(x.contigs, e.contigs) && vc.sameReference(e.contigs, x.contigs));
      if (!g) out.push((g = { contigs: e.contigs, list: [] }));
      g.list.push(e);
    }
    return out;
  }
  function tick(e, on) {
    if (on) {
      const first = onEntries()[0];
      if (first && !vc.sameReference(first.contigs, e.contigs) && !vc.sameReference(e.contigs, first.contigs)) {
        toast(`${e.name} was called against another reference (${vc.describeReference(e.contigs)}) than ${first.name} (${vc.describeReference(first.contigs)}). Only samples called against the same reference can be compared.`);
        return false;
      }
      if (!st.on.includes(e.id)) st.on.push(e.id);
    } else {
      st.on = st.on.filter((x) => x !== e.id);
      st.A = st.A.filter((x) => x !== e.id);
      st.B = st.B.filter((x) => x !== e.id);
    }
    remember();
    return true;
  }
  function setAB(e, which) {
    const other = which === "A" ? "B" : "A";
    const has = st[which].includes(e.id);
    st[which] = has ? st[which].filter((x) => x !== e.id) : [...st[which], e.id];
    st[other] = st[other].filter((x) => x !== e.id);
    if (!has && !st.on.includes(e.id) && !tick(e, true)) { st[which] = st[which].filter((x) => x !== e.id); return; }
    if (!has && st.f.mode !== "ab") { st.f.mode = "ab"; }
    remember();
    renderSide();
    renderFilters();
    recompute();
  }
  function renderSide() {
    const gs = groups();
    if (!gs.length) {
      return fill(side, h("div.vc-empty",
        h("h3", "No variant results yet"),
        h("p", "Run the variants tool for each sample against the same reference: every finished run is added here. Or drop VCF files on this page (one per sample, or one file with several samples)."),
        h("button.btn", { type: "button", onclick: () => fileInput.click() }, "Add VCF files…")));
    }
    fill(side,
      h("div.vc-side-head", h("span.label", "Samples"), h("span.muted", "Tick two or more. A and B mark sets for \"In set A, not in set B\".")),
      gs.map((g) => h("section.vc-group",
        h("div.vc-group-head", { title: vc.describeReference(g.contigs) },
          h("span", "Against " + vc.describeReference(g.contigs)),
          h("button.link", { type: "button", onclick: () => {
            const all = g.list.every((e) => st.on.includes(e.id));
            if (all) for (const e of g.list) tick(e, false);
            else { st.on = []; st.A = []; st.B = []; for (const e of g.list) tick(e, true); }
            renderSide(); recompute();
          } }, g.list.every((e) => st.on.includes(e.id)) ? "Untick all" : "Tick all")),
        g.list.map((e) => h("div.vc-sample",
          h("label.check", h("input", { type: "checkbox", checked: st.on.includes(e.id),
            onchange: (ev) => { if (!tick(e, ev.target.checked)) ev.target.checked = false; renderSide(); recompute(); } }),
          h("span.vc-name", { title: `${e.name}: ${plural(e.n, "variant")}${e.kind === "run" ? ", from the variants tool" : ", from a VCF file"}${e.aln ? "" : ". Places without a call are taken as the reference (no coverage file)"}` }, e.name),
          h("small", e.n.toLocaleString())),
          h("button.vc-ab", { type: "button", "aria-pressed": String(st.A.includes(e.id)), title: "In set A", onclick: () => setAB(e, "A") }, "A"),
          h("button.vc-ab", { type: "button", "aria-pressed": String(st.B.includes(e.id)), title: "In set B", onclick: () => setAB(e, "B") }, "B"),
          h("button.vc-x", { type: "button", title: `Remove ${e.name} from this list`, "aria-label": `Remove ${e.name}`,
            onclick: () => { tick(e, false); removeEntry(e); } }, icon("x")))))),
      h("p.muted.vc-note", "Where a run of the variants tool kept its coverage file (snps.aligned.fa), places no read covered show as no call. Otherwise, and for VCF files, a place without a call is taken as the reference."));
  }

  // ---- filters ----
  let timer = 0;
  const later = () => { clearTimeout(timer); timer = setTimeout(() => { remember(); refresh(); }, 180); };
  const numIn = (key, label, attrs, scale = 1) => h("label.vc-field", h("span", label),
    h("input", { type: "number", min: 0, ...attrs, value: st.f[key] == null ? "" : String(st.f[key] * scale),
      oninput: (ev) => { const v = ev.target.value.trim(); st.f[key] = v === "" || Number.isNaN(Number(v)) ? null : Number(v) / scale; later(); } }));
  function renderFilters() {
    const on = st.f.classes ? new Set(st.f.classes) : null;
    const pop = h("details.vc-pop",
      h("summary.btn", on ? `Effects: ${on.size} of ${vc.EFFECT_CLASSES.length}` : "Effects: all"),
      h("div.vc-pop-body",
        vc.EFFECT_CLASSES.map(([id, label]) => h("label.check", h("input", { type: "checkbox", checked: !on || on.has(id), onchange: (ev) => {
          const now = new Set(st.f.classes || vc.EFFECT_CLASSES.map((c) => c[0]));
          if (ev.target.checked) now.add(id); else now.delete(id);
          st.f.classes = now.size === vc.EFFECT_CLASSES.length ? null : [...now];
          pop.querySelector("summary").textContent = st.f.classes ? `Effects: ${st.f.classes.length} of ${vc.EFFECT_CLASSES.length}` : "Effects: all";
          later();
        } }), label)),
        h("div.vc-pop-foot",
          h("button.link", { type: "button", onclick: () => { st.f.classes = null; renderFilters(); later(); } }, "All"),
          h("button.link", { type: "button", onclick: () => { st.f.classes = ["nonsense", "frameshift", "startstop", "missense", "inframe"]; renderFilters(); later(); } }, "Only protein changes"))));
    const mode = h("select", { "aria-label": "Which variants", onchange: (ev) => { st.f.mode = ev.target.value; later(); } },
      MODES.map(([id, label]) => h("option", { value: id, selected: st.f.mode === id }, label)));
    fill(filters,
      h("label.vc-field", h("span", "Show"), mode),
      pop,
      numIn("minQual", "Min quality", { step: 10, placeholder: "any", style: "width:74px" }),
      numIn("minDepth", "Min depth", { step: 1, placeholder: "any", style: "width:64px" }),
      numIn("minAF", "Min allele %", { step: 5, max: 100, placeholder: "any", style: "width:64px" }, 100),
      h("label.vc-field", h("span", "Gene or change"), h("input", { type: "search", value: st.f.text, placeholder: "e.g. gyrA", style: "width:120px", spellcheck: false,
        oninput: (ev) => { st.f.text = ev.target.value; later(); } })),
      h("label.vc-field", h("span", "Region"), h("input", { type: "search", value: st.f.region, placeholder: "chr:1000-5000", style: "width:150px", spellcheck: false,
        title: "A sequence, a sequence with a range (chr:1,000-5,000), or a range on any sequence (1000-5000)",
        oninput: (ev) => { st.f.region = ev.target.value; later(); } })),
      h("button.btn.quiet.mini", { type: "button", onclick: () => {
        st.f = { classes: null, minQual: null, minDepth: null, minAF: null, text: "", region: "", mode: "any" };
        remember(); renderFilters(); refresh();
      } }, "Clear filters"));
  }

  // ---- the comparison ----
  let M = null;      // the matrix
  let list = [];     // entries in matrix order
  let table = null;
  let token = 0;
  const filterNow = () => {
    const idx = (ids) => ids.map((id) => list.findIndex((e) => e.id === id)).filter((i) => i >= 0);
    return { ...st.f, region: vc.parseRegion(st.f.region), A: idx(st.A), B: idx(st.B) };
  };
  let pass = () => true;
  async function recompute() {
    const mine = ++token;
    list = onEntries();
    M = null;
    if (list.length < 1) {
      fill(status, "");
      fill(body, h("div.blank", h("h3", entries().length ? "Tick the samples to compare" : "Nothing to compare yet"),
        h("p", entries().length ? "Tick two or more samples called against the same reference, on the left."
          : "Run the variants tool for two or more samples against the same reference, or drop their VCF files here.")));
      fill(exports);
      return;
    }
    fill(status, `Reading ${plural(list.length, "sample")}…`);
    let sets;
    try {
      sets = [];
      for (const e of list) sets.push(await callSet(e));
      if (mine !== token) return;
      // places no read covered (Snippy's aligned FASTA), at the variant places of any sample
      if (list.some((e) => e.aln)) {
        const want = new Map();
        for (const s of sets) for (const k of s.calls.keys()) {
          const site = s.sites.get(k);
          let a = want.get(site.chrom);
          if (!a) want.set(site.chrom, (a = new Set()));
          a.add(site.pos);
        }
        const sorted = new Map([...want].map(([c, a]) => [c, [...a].sort((x, y) => x - y)]));
        const sig = list.map((e) => e.id).sort().join(",");
        for (let i = 0; i < list.length; i++) {
          const nc = await noCoverOf(list[i], sorted, sig);
          if (mine !== token) return;
          if (nc) sets[i] = { ...sets[i], noCover: nc };
        }
      }
    } catch (err) {
      if (mine !== token) return;
      fill(status, String(err.message || err));
      return;
    }
    M = vc.buildMatrix(sets);
    if (mine !== token) return;
    curF = filterNow();
    pass = vc.rowFilter(curF);
    states = new WeakMap();
    drawTable();
    showTab();
    refresh();
  }

  // each row's sample states under the current thresholds, worked out when first needed
  let states = new WeakMap();
  const stateOf = (r) => { let s = states.get(r); if (!s) states.set(r, (s = vc.rowStates(r, curF))); return s; };
  function drawTable() {
    const n = M.names.length;
    const sampleCols = M.names.map((name, i) => ({
      key: "s" + i + ":" + name, label: name, cls: "vc-cell", width: 120,
      value: (r) => { const c = r.cells[i]; return stateOf(r)[i] === -1 && c ? "below thresholds" : vc.cellText(c, r.alt); },
      sort: (r) => { const s = stateOf(r)[i]; const c = r.cells[i]; return s === 1 ? 2 + (c.af ?? 1) : s; },
      cellCls: (r) => { const s = stateOf(r)[i]; return s === 1 ? "vc-has" : s === 0 ? "vc-ref" : "vc-none"; },
      title: (r) => { const c = r.cells[i]; return c && typeof c === "object" ? [`${name}: ${r.ref} > ${r.alt}`, c.gt && `genotype ${c.gt}`, c.dp != null && `depth ${c.dp}`, c.af != null && `allele fraction ${Math.round(c.af * 100)}%`, c.q != null && `quality ${Math.round(c.q)}`].filter(Boolean).join(", ") : ""; },
    }));
    const cols = [
      { key: "chrom", label: "Sequence", value: (r) => r.chrom, width: 130 },
      { key: "pos", label: "Position", num: true, value: (r) => r.pos, text: (r) => r.pos.toLocaleString(), width: 96 },
      { key: "ref", label: "Ref", cls: "seq", value: (r) => r.ref, text: (r) => (r.ref.length > 12 ? r.ref.length + " bp" : r.ref), width: 64 },
      { key: "alt", label: "Alt", cls: "seq", value: (r) => r.alt, text: (r) => (r.alt.length > 12 ? r.alt.length + " bp" : r.alt), width: 64 },
      { key: "kind", label: "Type", value: (r) => r.kind, width: 70 },
      { key: "gene", label: "Gene", cls: "gene", value: (r) => r.gene, width: 100 },
      { key: "cls", label: "Effect", value: (r) => vc.classLabel(r.cls), sort: (r) => vc.EFFECT_CLASSES.findIndex((c) => c[0] === r.cls),
        title: (r) => r.terms.join(", "), cellCls: (r) => "vc-eff-" + r.cls, width: 130 },
      { key: "change", label: "Change", cls: "change", value: (r) => r.change, width: 120 },
      { key: "n", label: "In", num: true, value: (r) => stateOf(r).filter((x) => x === 1).length, text: (r) => `${stateOf(r).filter((x) => x === 1).length} of ${n}`,
        title: () => "Samples that have this variant", width: 70 },
      ...sampleCols,
    ];
    const host = h("div");
    fill(matrixPane, host);
    table = dataTable(host, {
      id: "vcmp", columns: cols, rows: M.rows, label: "Variants by sample", filter: false,
      where: (r) => pass(r),
      locus: (r) => ({ chr: r.chrom, start: r.pos, end: r.pos + Math.max(1, r.ref.length) - 1 }),
      activate: (r) => { const i = pickSample(r); if (i >= 0) openGenome(list[i], r); },
      activateLabel: "Show in genome browser",
      menu: (rows, r) => {
        const st1 = stateOf(r);
        const items = list.map((e, i) => (st1[i] === 1 ? { label: `Show in genome browser: ${e.name}`, run: () => openGenome(e, r) } : null)).filter(Boolean).slice(0, 12);
        const rest = list.map((e, i) => (st1[i] !== 1 ? { label: `Show in genome browser: ${e.name}`, run: () => openGenome(e, r) } : null)).filter(Boolean).slice(0, Math.max(0, 12 - items.length));
        return [...items, ...rest, "-", { label: rows.length > 1 ? `Copy ${rows.length} locations` : "Copy location with alleles",
          run: () => { const t = rows.map((x) => `${locusText({ chr: x.chrom, start: x.pos, end: x.pos + Math.max(1, x.ref.length) - 1 })} ${x.ref}>${x.alt}`).join("\n"); copyText(t).then((ok) => ok && toast(rows.length > 1 ? `Copied ${rows.length} locations` : `Copied ${t}`)); } }];
      },
      save: false,
      empty: "No variants in these samples.", none: "No variant matches the filters.",
    });
  }
  /** The sample a row opens in: the first one ticked that has it, else the first. */
  const pickSample = (r) => { const i = stateOf(r).indexOf(1); return i >= 0 ? i : list.length ? 0 : -1; };
  let curF = {};

  function refresh() {
    if (!M) return;
    curF = filterNow();
    const fn = vc.rowFilter(curF);
    pass = fn;
    states = new WeakMap(); // (the cell states depend on the thresholds)
    table?.refresh();
    const rows = M.rows.filter(fn);
    const core = vc.coreSites(M, rows, curF);
    const noCov = list.filter((e) => !e.aln).length;
    const missingNote = noCov ? ` ${noCov === list.length ? "No sample here has" : `${plural(noCov, "sample")} ${noCov === 1 ? "has" : "have"}`} a coverage file: there a place without a call counts as the reference.` : "";
    fill(status, `${plural(rows.length, "variant")} shown of ${M.rows.length.toLocaleString()} in ${plural(list.length, "sample")}. ` +
      `${plural(core.sites.length, "core SNP site")}${core.dropped ? ` (${core.dropped.toLocaleString()} more left out: no call in at least one sample)` : ""}.` + missingNote);
    fill(exports,
      h("button.btn.mini", { type: "button", title: "The variants shown, with each sample's call, depth and allele fraction", onclick: () => download("variant-matrix.tsv", vc.matrixTsv(M, rows, curF)) }, icon("download"), "Matrix (TSV)"),
      h("button.btn.mini", { type: "button", title: "SNP differences between each pair of samples, on the core sites", onclick: () => download("snp-distances.tsv", vc.distancesTsv(M.names, vc.snpDistances(core, M.names.length))) }, icon("download"), "SNP distances (TSV)"),
      h("button.btn.mini", { type: "button", disabled: !core.sites.length, title: "The core SNP sites of the variants shown, one sequence per sample (and the reference): input for a tree program",
        onclick: () => download("core-snps.fasta", vc.coreFasta(M.names, core, { withReference: true })) }, icon("download"), "SNP alignment (FASTA)"));
    if (st.tab === "summaries") drawSummaries(rows, core);
  }

  // ---- summaries ----
  function drawSummaries(rows, core) {
    const n = M.names.length;
    const counts = vc.countsBySample(M, rows, curF);
    const max = Math.max(1, ...counts.map((c) => c.total));
    const present = vc.EFFECT_CLASSES.filter(([id]) => counts.some((c) => c.by[id]));
    const stacked = h("div.vc-stack",
      counts.map((c) => h("div.vc-stack-row",
        h("span.vc-stack-label", { title: c.name }, c.name),
        h("span.vc-stack-track", present.map(([id, label]) => (c.by[id] ? h("i.vc-eff-bg-" + id, { style: `width:${((100 * c.by[id]) / max).toFixed(2)}%`, title: `${c.name}: ${c.by[id].toLocaleString()} ${label.toLowerCase()}` }) : null))),
        h("span.vc-stack-value", c.total.toLocaleString()))),
      h("div.vc-key", present.map(([id, label]) => h("span", h("i.vc-eff-bg-" + id), label))));
    // distances
    const d = vc.snpDistances(core, n);
    let dmax = 1;
    for (const r of d) for (const x of r) dmax = Math.max(dmax, x);
    const dist = n > 1 ? h("div.vc-dist-wrap", h("table.vc-dist",
      h("thead", h("tr", h("th"), M.names.map((nm) => h("th", { title: nm }, h("span", nm))))),
      h("tbody", M.names.map((nm, i) => h("tr", h("th", { title: nm }, nm), d[i].map((x, j) => h("td", {
        style: i === j ? null : `--vc-heat:${Math.round((100 * x) / dmax)}%`, class: i === j ? "self" : null, title: `${nm} and ${M.names[j]}: ${x.toLocaleString()} SNP${x === 1 ? "" : "s"}` }, i === j ? "" : x.toLocaleString()))))))) : h("p.muted", "Tick two or more samples.");
    // genes
    const genes = vc.countsByGene(rows, curF).slice(0, 25);
    // along the genome
    const lens = new Map(M.contigs.map((c) => [c.name, c.length]));
    for (const r of rows) if (!lens.get(r.chrom) || lens.get(r.chrom) < r.pos) lens.set(r.chrom, Math.max(lens.get(r.chrom) || 0, r.pos));
    const seqs = [...lens].map(([name, length]) => ({ name, length }));
    fill(sumPane, h("div.result-charts",
      figure("Variants per sample, by effect", stacked, "Each bar counts the variants shown that the sample has (calls below the thresholds left out).", "wide"),
      figure("SNP distances", dist, `Differences between each pair of samples over ${plural(core.sites.length, "core SNP site")}: single-base substitutions among the variants shown where every ticked sample has a call. ` +
        `A place where any sample has no call (not covered, or below the thresholds) is left out for all${core.dropped ? ` (${core.dropped.toLocaleString()} here)` : ""}; insertions and deletions are not counted.`, "wide"),
      figure("Genes with the most variants", genes.length ? bars(genes.map((g) => ({ label: g.gene, mono: true, value: g.n, note: `in ${plural(g.samples, "sample")}` }))) : h("p.muted", "No variant shown falls in a gene (the VCFs need gene effects: call against a GenBank file or FASTA with GFF3)."),
        genes.length ? "Variants shown in each gene, and in how many samples." : ""),
      figure("Variants along the reference", rows.length ? alongGenome(seqs, rows.map((r) => ({ seq: r.chrom, pos: r.pos, cls: vc.changesProtein(r.cls) ? "hi" : "" })), { yLabel: "Variants", label: "Variants along the reference" }) : h("p.muted", "No variants shown."),
        "Each bar is a stretch of the reference; the accent part is variants that change a protein. A tall cluster often marks a recombined or misaligned region.", "wide")));
  }

  function showTab() {
    fill(seg, [["matrix", "Matrix"], ["summaries", "Summaries"]].map(([id, label]) => h("button", { type: "button", "aria-pressed": String(st.tab === id),
      onclick: () => { st.tab = id; remember(); showTab(); if (id === "summaries") refresh(); } }, label)));
    const pane = st.tab === "summaries" ? sumPane : matrixPane;
    if (pane.parentNode !== body || body.children.length !== 1) fill(body, pane);
  }

  // ---- keep up with new results ----
  const onNew = () => {
    st.on = st.on.filter((id) => index.sets.some((s) => s.id === id));
    // new samples against the reference already being compared are ticked
    const first = onEntries()[0];
    for (const e of index.sets) {
      if (seen.has(e.id)) continue;
      seen.add(e.id);
      if (!first || vc.sameReference(first.contigs, e.contigs)) { if (!st.on.includes(e.id)) st.on.push(e.id); }
    }
    remember();
    renderSide();
    recompute();
  };
  const seen = new Set();
  listeners.add(onNew);
  renderFilters();
  showTab();
  loaded.then(() => {
    for (const e of index.sets) seen.add(e.id);
    st.on = st.on.filter((id) => index.sets.some((s) => s.id === id));
    if (!st.on.length) { const g = groups()[0]; if (g) for (const e of g.list) st.on.push(e.id); }
    renderSide();
    recompute();
  });
  return {
    update() { if (main.isConnected) renderSide(); },
    closed() { listeners.delete(onNew); },
  };
}
