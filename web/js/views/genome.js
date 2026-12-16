// A genome document: one genome open in a tab of its own (#/genome/<key>), with a list of
// its features, variants or hits beside the browser, linked both ways.
//
// Keys say whose genome it is:
//   s:<sample id>             a sample: its assembly (with Bakta's sequence names when it is
//                             annotated), annotation, resistance hits and plasmid contigs
//   s:<sample id>:<step key>  a step of a sample whose results are on another sequence
//                             (reads placed on a reference): that step's browse files
//   t:<tool id>               the run on a tool's own page: its browse files
//   t:<tool id>:<file name>   a genome given to a tool on its own page (the resistance and
//                             plasmid screens), with what the run found on it
//   r:<result uid>            a saved result (core/results.js): its browse files
//   r:<result uid>:<file>     a genome a saved result was made from, with what it found on it
// Nothing is copied: the sources are the project's stored step outputs (or the tool run's
// stored files), read again when the document opens. What the document remembers, per
// project, is small: the place in view, the bookmarks, the track order, what was picked and
// which list is shown (pref "genome.<project id>").
// A sample's own genome can be corrected in place (views/genome-curate.js): the corrections are
// kept with the sample as a small list of changes, applied as the genome is read, and "Show
// original" shows the tool outputs as they are.
import { h, fill, icon, toast, pref, dragHandle } from "../ui/dom.js";
import { dataTable } from "../ui/table.js";
import { app } from "../ui/ctx.js";
import * as project from "../core/project.js";
import { projects } from "../core/store.js";
import { browseFiles, hooks } from "../core/runner.js";
import { WORKFLOWS } from "../workflows/index.js";
import { createGenomeBrowser } from "../browser/genome-browser.js";
import { hitPlace, KINDS, genomeNameOf as amrGenomeName } from "../workflows/amr.js";
import { contigAssignments, genomeNameOf as plasmidGenomeName } from "../workflows/plasmids.js";
import { createCurator, statusText } from "./genome-curate.js";
import * as results from "../core/results.js";

const FASTA_RE = /\.(fasta|fna|fa|fas|fsa)(\.gz)?$/i;
const wfById = (id) => WORKFLOWS.find((w) => w.id === id);
const doneOk = (st) => !!(st && st.state === "done" && st.ok && st.outputs);
const stem = (name) => name.replace(/\.gz$/i, "").replace(/\.[^.]+$/, "");
const nf = (n) => Number(n).toLocaleString("en-GB");

// --- keys ----------------------------------------------------------------------------------------

/** What a key names: { kind: "sample", sample, step } or { kind: "tool", wf, input }, or null. */
export function parseKey(key) {
  const [kind, a, ...rest] = String(key || "").split(":");
  const b = rest.join(":"); // (a file name may hold a colon)
  if (kind === "s") {
    const s = project.samples.find((x) => x.id === a);
    return s ? { kind: "sample", sample: s, step: b || null } : null;
  }
  if (kind === "t") {
    const wf = wfById(a);
    return wf ? { kind: "tool", wf, input: b || null } : null;
  }
  if (kind === "r") {
    const rec = results.get(a);
    const wf = rec && wfById(rec.tool === "compare" ? "phylo" : rec.tool);
    return wf ? { kind: "result", rec, uid: a, wf, input: b || null } : null;
  }
  return null;
}
export const genomeKnown = (key) => !!parseKey(key);

/** The tab's title: the sample's name, or what the tool ran on. */
export function genomeTitle(key) {
  const k = parseKey(key);
  if (!k) return "Genome";
  if (k.kind === "sample") {
    if (!k.step) return `${k.sample.name} · Genome`;
    return `${k.sample.name} · ${project.stepDefs(k.sample).find((d) => d.key === k.step)?.label || k.step}`;
  }
  if (k.kind === "result") return k.input ? `${stem(k.input)} · Genome` : `${k.rec.name} · Genome`;
  return k.input ? `${stem(k.input)} · Genome` : `${k.wf.name} · Genome`;
}

/** The document a step's results open in, or null (the free browser then shows them). */
export function keyOfStep(step) {
  if (!step) return null;
  if (step.owner) {
    const { sample: s, key } = step.owner;
    if (key.startsWith("qc")) return null;
    if (key === "assemble") {
      // the assembly is the sample's genome unless polishing changed it or it is reads on a reference
      const pol = project.stepDefs(s).some((d) => d.key === "polish") ? project.peekStep(s, "polish") : null;
      return project.methodOf(s) !== "ref-asm" && !doneOk(pol) ? `s:${s.id}` : `s:${s.id}:assemble`;
    }
    return `s:${s.id}`;
  }
  if (step.resultId) return `r:${step.resultId}`;
  return step.toolKey ? `t:${step.toolKey}` : null;
}

/**
 * For results whose rows are places on the genome screened (runner.js root.showInGenome):
 * open(genomeName, region) and open.can(genomeName). Null when there is no genome to show.
 */
export function genomeOpener(step, inputs = []) {
  if (!step) return null;
  let target;
  if (step.owner) {
    const s = step.owner.sample;
    target = () => (project.currentAssembly(s) ? `s:${s.id}` : null);
  } else if (step.toolKey || step.resultId) {
    // (asked when a row is opened: by then a finished run may have become a saved result)
    target = (name) => {
      const list = step.inputs?.length ? step.inputs : inputs;
      const f = list.find((x) => FASTA_RE.test(x.name) && (amrGenomeName(x.name) === name || plasmidGenomeName(x.name) === name));
      return f ? `${step.resultId ? "r:" + step.resultId : "t:" + step.toolKey}:${f.name}` : null;
    };
  } else return null;
  const open = (name, region) => { const key = target(name); if (key) hooks.openGenome(key, region); };
  open.can = (name) => !!target(name);
  return open;
}

// --- what a document remembers ----------------------------------------------------------------------
const storeKey = () => "genome." + projects.current().id;
function remembered(key) { return pref.get(storeKey(), {})[key] || {}; }
function remember(key, patch) {
  const all = pref.get(storeKey(), {});
  all[key] = { ...(all[key] || {}), ...patch, at: Date.now() };
  // the forty documents used last are enough
  const keys = Object.keys(all).filter((k) => k !== "browser").sort((a, b) => (all[b].at || 0) - (all[a].at || 0));
  for (const k of keys.slice(40)) delete all[k];
  pref.set(storeKey(), all);
}

// A place to go to once the document is open (a table row, a hit, a search result).
const pending = new Map();
/**
 * A place for a genome document to go to when it opens (or comes forward): { chr, start, end } (0-based),
 * with exact: pick what is there (name: what to call it; list: which list it belongs to, "amr" or "plasmids").
 */
export function setPending(key, region) { if (region) pending.set(key, region); else pending.delete(key); }

// --- the sources of a document ------------------------------------------------------------------------

/** { files, sig, wait, asm, hits: { amr, plasmids } }: what to load (wait: why there is nothing yet). */
function sourcesOf(key) {
  const k = parseKey(key);
  if (!k) return { wait: "This genome is no longer in the project." };
  if (k.kind === "sample" && !k.step) {
    const s = k.sample;
    const asm = project.currentAssembly(s);
    if (!asm) return { wait: `${s.name} has no assembly yet. Run its assembly, or add one, to see its genome here.`, sig: [null] };
    const ann = project.peekStep(s, "annotate");
    const amrStep = project.peekStep(s, "amr");
    const plStep = project.peekStep(s, "plasmids");
    let ref = asm, gff = null, curable = null;
    if (doneOk(ann)) {
      const names = Object.keys(ann.outputs);
      const g = names.find((n) => n.endsWith(".gff3"));
      const fna = names.find((n) => n.endsWith(".fna"));
      if (g) gff = new File([ann.outputs[g]], g);
      // the annotation names the sequences as Bakta does: its own copy of them is the reference
      if (g && fna) ref = new File([ann.outputs[fna]], fna);
      if (g && fna) curable = { ref, gff };
    }
    return {
      files: [ref, gff].filter(Boolean), asm, curable, sample: s,
      sig: [asm, doneOk(ann) ? ann.outputs : null, doneOk(amrStep) ? amrStep.snap : null, doneOk(plStep) ? plStep.outputs : null],
      hits: { amr: doneOk(amrStep) ? amrStep.snap?.rows || [] : null, plasmids: doneOk(plStep) ? plStep.outputs : null, genome: null },
      parts: ["Assembly", gff && "annotation", doneOk(amrStep) && "resistance and virulence", doneOk(plStep) && "plasmids"].filter(Boolean),
    };
  }
  // (a saved result's step is made when it is first asked for, and read from storage)
  const runStep = () => (k.kind === "result" ? app.resultStep(k.uid).step : app.toolStep(k.wf.id));
  if (k.kind === "sample" || !k.input) {
    const step = k.kind === "sample" ? project.peekStep(k.sample, k.step) : runStep();
    const label = k.kind === "sample" ? genomeTitle(key) : k.kind === "result" ? k.rec.name : k.wf.name;
    if (!step || !doneOk(step)) return { wait: k.kind === "result" && step ? `Opening ${label}…` : `No results of ${label} to show yet.`, sig: [step?.outputs || null] };
    const files = browseFiles(step.wf, step.outputs, step.inputs || []);
    if (!files.length) return { wait: `${label} has nothing to show in a genome browser.`, sig: [step.outputs] };
    return { files, sig: [step.outputs, ...(step.inputs || [])], parts: files.map((f) => f.name) };
  }
  // a genome given to a tool on its own page, or that a saved result was made from
  const step = runStep();
  if (!step) return { wait: "This result is no longer in the project.", sig: [null] };
  const f = (step.inputs || []).find((x) => x.name === k.input) || step.files.find((x) => x.name === k.input);
  if (!f) {
    return { wait: k.kind === "result" ? (doneOk(step) ? `${k.input} is not kept in this browser any more.` : `Opening ${k.rec.name}…`)
      : `${k.input} is not open any more. Add it again on the ${k.wf.name} page to see it here.`, sig: [step.outputs || null] };
  }
  const ran = doneOk(step) && (step.inputs || []).includes(f);
  return {
    files: [f], sig: [f, ran ? step.snap : null, ran ? step.outputs : null],
    hits: { amr: ran && k.wf.id === "amr" ? step.snap?.rows || [] : null, plasmids: ran && k.wf.id === "plasmids" ? step.outputs : null,
      genome: k.wf.id === "amr" ? amrGenomeName(f.name) : plasmidGenomeName(f.name) },
    parts: [f.name, ran && k.wf.name],
  };
}
const sameSig = (a, b) => !!a && !!b && a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * Names of the assembly's sequences -> the reference's, when the reference names them otherwise
 * (Bakta renames contigs unless asked not to). Matched by length and first bases; read once.
 */
async function aliasesOf(asm, view) {
  const map = new Map();
  if (!asm || !view?.ref) return map;
  const known = new Set(view.contigs.map((c) => c.name));
  const byKey = new Map();
  for (const c of view.contigs) byKey.set(`${c.length}:${(await view.ref.seq(c.name, 0, 40)).toUpperCase()}`, c.name);
  const text = /\.gz$/i.test(asm.name) ? "" : await asm.text();
  let at = 0;
  while ((at = text.indexOf(">", at)) >= 0) {
    const eol = text.indexOf("\n", at);
    const name = text.slice(at + 1, eol < 0 ? text.length : eol).trim().split(/\s+/)[0];
    const next = text.indexOf("\n>", eol);
    const seq = eol < 0 ? "" : text.slice(eol + 1, next < 0 ? text.length : next).replace(/\s+/g, "");
    if (!known.has(name)) {
      const to = byKey.get(`${seq.length}:${seq.slice(0, 40).toUpperCase()}`);
      if (to) map.set(name, to);
    }
    at = next < 0 ? text.length : next + 1;
  }
  return map;
}

// --- lists ----------------------------------------------------------------------------------------------
const listable = (t) => t && (t.kind === "features" || t.kind === "variants");
function rowsOf(t) {
  const out = [];
  if (t.kind === "variants") for (const a of t.byChr.values()) out.push(...a);
  else for (const d of t.byChr.values()) for (const f of d.all) if (!f._tail) out.push(f);
  return out;
}
const labelOf = (f) => f.gene || f.name || f.locusTag || f.id || "";
function regionOf(t, r) {
  if (t.kind === "variants") return { chr: r.chr, start: r.pos, end: r.end ?? r.pos + (r.ref?.length || 1), name: `${r.ref}>${(r.alts || []).join(",")}` };
  return { chr: r.chr, start: r.start, end: r.end, strand: r.strand, name: labelOf(r) };
}
const num = (key, label, value) => ({ key, label, num: true, value, text: (r) => (value(r) == null || value(r) === "" ? "" : nf(value(r))) });
function columnsOf(t) {
  if (t.list === "amr") {
    return [{ key: "gene", label: "Gene", cls: "gene", value: (f) => f.name },
      { key: "kind", label: "Type", value: (f) => f.type },
      { key: "cls", label: "Class", value: (f) => f.hit.cls || "" },
      { key: "identity", label: "% Identity", num: true, value: (f) => (f.hit.identity === "" || f.hit.identity == null ? "" : Number(f.hit.identity)) },
      { key: "coverage", label: "% Coverage", num: true, value: (f) => (f.hit.coverage === "" || f.hit.coverage == null ? "" : Number(f.hit.coverage)) },
      { key: "chr", label: "Contig" }, num("start", "Start", (f) => f.start + 1), num("end", "End", (f) => f.end), { key: "strand", label: "Strand" },
      { key: "db", label: "Database", value: (f) => f.hit.db }, { key: "product", label: "Product", cls: "product" }];
  }
  if (t.list === "plasmids") {
    return [{ key: "chr", label: "Contig" }, { key: "name", label: "Assigned to" }, num("size", "Size", (f) => f.end - f.start),
      { key: "circ", label: "Circular", value: (f) => f.row.circularity_status || "" },
      { key: "rep", label: "Replicon", value: (f) => (f.row["rep_type(s)"] || "").replace(/^-$/, "") },
      { key: "relaxase", label: "Relaxase", value: (f) => (f.row["relaxase_type(s)"] || "").replace(/^-$/, "") }];
  }
  if (t.kind === "variants") {
    return [{ key: "chr", label: "Contig" }, num("pos", "Position", (r) => r.pos + 1), { key: "ref", label: "Ref", cls: "seq" },
      { key: "alts", label: "Alt", cls: "seq", value: (r) => (r.alts || []).join(",") }, { key: "type", label: "Type" },
      num("qual", "Quality", (r) => (Number.isFinite(r.qual) ? Math.round(r.qual) : null))];
  }
  // (Bakta names a gene of unknown function by its product: the product column says it already)
  return [{ key: "name", label: "Gene", cls: "gene", value: (f) => f.gene || (f.locusTag ? "" : f.name || f.id || "") },
    { key: "locusTag", label: "Locus tag", value: (f) => f.locusTag || "" },
    { key: "type", label: "Type" }, { key: "chr", label: "Contig" },
    num("start", "Start", (f) => f.start + 1), num("end", "End", (f) => f.end), { key: "strand", label: "Strand" },
    num("len", "Length", (f) => f.end - f.start), { key: "product", label: "Product", cls: "product" }];
}

// --- the view ---------------------------------------------------------------------------------------------

export function genomeView(main, route) {
  const key = route.id;
  const inst = createGenomeBrowser({ doc: true });
  const title = h("h1", genomeTitle(key));
  const sub = h("p.step-sub");
  const listBtn = h("button.btn.quiet", { type: "button", "aria-pressed": "true", title: "Show or hide the list under the browser", onclick: () => setPane(!paneOpen) }, icon("panel"), "List");
  const k0 = parseKey(key);
  // corrections (a sample's own genome with its annotation): the corrected files, and the original
  let showOriginal = !!remembered(key).original;
  const fixBtn = h("button.btn.quiet", { type: "button", hidden: true, title: "Save or use the corrected genome, and change its sequences", onclick: (e) => cur?.fileMenu(e.currentTarget) }, "Corrections");
  const origBtn = h("button.btn.quiet", { type: "button", hidden: true, "aria-pressed": String(showOriginal), title: "Show the annotation and sequences as the tools made them, without the corrections",
    onclick: () => {
      showOriginal = !showOriginal;
      origBtn.setAttribute("aria-pressed", String(showOriginal));
      remember(key, { original: showOriginal });
      loading = (loading || Promise.resolve()).then(load).catch((e) => console.warn(e));
    } }, "Show original");
  const head = h("div.doc-head.gd-head", h("div", title, sub), h("div.gd-actions",
    k0?.kind === "sample" ? h("button.btn.quiet", { type: "button", onclick: () => app.openSample(k0.sample) }, "Open sample") : null,
    k0?.kind === "tool" ? h("button.btn.quiet", { type: "button", onclick: () => app.go(`#/tool/${k0.wf.id}`) }, `Open ${k0.wf.name}`) : null,
    fixBtn, origBtn, listBtn));
  const top = h("div.gd-top", head, inst.el);
  const split = h("div.split.split-h.gd-split", { role: "separator", "aria-orientation": "horizontal", title: "Drag to resize the list" });
  const listSel = h("select.gd-list", { "aria-label": "Which list", onchange: () => showList(tracksNow().find((t) => t.id === listSel.value), true) });
  const tableHost = h("div.gd-table");
  const bannerHost = h("div.gd-banner-host");
  const inspHost = h("div.gd-insp-host", { hidden: true });
  const pane = h("div.gd-pane", bannerHost, h("div.gd-panes", tableHost, inspHost));
  let editedOnly = false;
  const onlyBox = h("input", { type: "checkbox", onchange: () => { editedOnly = onlyBox.checked; table?.refresh(); } });
  const onlyLabel = h("label.gd-only", { title: "Only the features that were edited, added, removed or reviewed" }, onlyBox, "Edited only");
  fill(main, top, split, pane);

  // the list's height and whether it is shown (the same for every genome)
  let paneH = pref.get("genome.paneH", 260);
  let paneOpen = pref.get("genome.paneOpen", true);
  const applyPane = () => {
    pane.style.setProperty("--gd-pane", paneH + "px");
    pane.hidden = split.hidden = !paneOpen;
    listBtn.setAttribute("aria-pressed", String(paneOpen));
  };
  function setPane(open) { paneOpen = open; pref.set("genome.paneOpen", open); applyPane(); }
  applyPane();
  dragHandle(split, () => paneH, (h0, dx, dy) => {
    paneH = Math.round(Math.max(110, Math.min(main.clientHeight - 160, h0 - dy)));
    applyPane();
  }, () => pref.set("genome.paneH", paneH));

  let src = null;        // what is loaded
  let alias = new Map(); // the assembly's names -> the reference's
  let table = null, listTrack = null, ready = false, hooked = null, loading = null;
  let saveTimer = 0;
  let cur = null;        // the corrections (views/genome-curate.js), when this genome can be corrected
  const tracksNow = () => (inst.view ? inst.view.tracks.filter(listable) : []);
  const mapChr = (chr) => (inst.genome && !inst.genome.names.includes(chr) && alias.get(chr)) || chr;
  /** A place on the sequences as the tools made them -> as shown (corrections turn, rotate and rename). */
  const mapPlace = (chr, start, end, strand) => (cur ? cur.place(mapChr(chr), start, end, strand) : { chr: mapChr(chr), start, end, strand });
  const host = {
    listChanged() {
      fillListChoice();
      if (cur && listTrack === cur.track && table) {
        table.setRows(rowsOf(listTrack));
        const item = cur.picked && rowsOf(listTrack).find((r) => r._key === cur.picked);
        if (item) table.reveal(item);
      }
      showCounts();
    },
    pick(k) {
      const t = cur?.track;
      const item = t && rowsOf(t).find((r) => r._key === k);
      if (!item) return;
      if (t !== listTrack) showList(t);
      table?.reveal(item);
    },
    showInspector() { setPane(true); },
  };
  function showCounts() {
    const n = cur?.counts;
    const base = src?.parts?.length ? src.parts.join(" · ") : "";
    sub.textContent = base + (showOriginal && src?.curable ? " · original, without corrections" : n?.total ? ` · ${n.total === 1 ? "1 correction" : `${n.total} corrections`}` : "");
  }

  // --- loading ------------------------------------------------------------------------------------
  async function load() {
    const next = sourcesOf(key);
    title.textContent = genomeTitle(key);
    if (next.wait) {
      src = next;
      ready = false;
      if (inst.genome) await inst.reset();
      inst.status(next.wait);
      sub.textContent = "";
      fill(tableHost, h("p.hint", next.wait));
      return;
    }
    src = next;
    ready = false;
    if (inst.genome) await inst.reset();
    fixBtn.hidden = origBtn.hidden = !next.curable;
    cur = null;
    if (next.curable && !showOriginal) {
      cur = createCurator({ inst, sample: next.sample, ref: next.curable.ref, gff: next.curable.gff, host });
      await cur.load();
    } else await inst.open(next.files);
    fixBtn.hidden = !cur;
    inspHost.hidden = !cur;
    fill(inspHost, cur ? cur.inspector : null);
    fill(bannerHost, cur ? cur.banner : showOriginal && next.curable ? h("div.gd-banner", h("span", "The original, as the tools made it. Corrections are hidden, not lost."),
      h("button.btn.mini", { type: "button", onclick: () => origBtn.click() }, "Show corrected")) : null);
    showCounts();
    if (!inst.view || !inst.genome) { fill(tableHost, h("p.hint", "The genome could not be opened.")); return; }
    alias = next.asm && next.files[0] !== next.asm ? await aliasesOf(next.asm, inst.view).catch(() => new Map()) : new Map();
    await addHits(next.hits);
    hook();
    restore();
    ready = true;
    applyPending();
  }

  /** Resistance hits and plasmid contigs of this genome, as tracks of their own. */
  async function addHits(hits) {
    if (!hits) return;
    const view = inst.view;
    if (hits.amr?.length) {
      const features = [];
      for (const r of hits.amr) {
        if (hits.genome && r.genome !== hits.genome) continue;
        const p0 = hitPlace(r);
        if (!p0) continue;
        const p = mapPlace(p0.chr, p0.start, p0.end, p0.strand);
        features.push({ chr: p.chr, start: p.start, end: p.end, strand: p.strand, name: r.gene, type: KINDS[r.kind] || r.kind,
          product: r.product, hit: r,
          attributes: { class: r.cls, subclass: r.subclass, identity: r.identity && `${r.identity} %`, coverage: r.coverage && `${r.coverage} %`, database: r.db, method: r.method } });
      }
      if (features.length) {
        const t = view.addTrack({ type: "features", name: "Resistance & virulence", features, color: "#be123c" });
        t.list = "amr";
      }
    }
    if (hits.plasmids) {
      try {
        const rows = (await contigAssignments(hits.plasmids)).filter((x) => !hits.genome || x.genome === hits.genome);
        const len = new Map(view.contigs.map((c) => [c.name, c.length]));
        const features = rows.filter((x) => x.row.molecule_type === "plasmid").map(({ row }) => {
          const chr = mapPlace(String(row.contig_id || "").split(" ")[0], 0, 1).chr;
          return { chr, start: 0, end: len.get(chr) || Number(row.size) || 1, strand: ".", name: `plasmid ${row.primary_cluster_id}`, type: "plasmid", row,
            attributes: { replicon: row["rep_type(s)"], relaxase: row["relaxase_type(s)"], circular: row.circularity_status } };
        });
        if (features.length) {
          const t = view.addTrack({ type: "features", name: "Plasmid contigs", features, color: "#7c3aed" });
          t.list = "plasmids";
        }
      } catch (e) { console.warn("plasmid contigs not shown", e); }
    }
  }

  function hook() {
    const view = inst.view;
    if (hooked === view) return;
    hooked = view;
    view.on("locus", (l) => {
      if (!ready || !l) return;
      clearTimeout(saveTimer);
      saveTimer = setTimeout(() => remember(key, { locus: l }), 400);
    });
    view.on("tracks", () => {
      if (!ready) return;
      if (cur?.track && !view.tracks.includes(cur.track)) { toast("The annotation track was removed: open the genome again to edit it."); }
      remember(key, { order: view.tracks.map((t) => t.name) });
      fillListChoice();
      if (listTrack && !view.tracks.includes(listTrack)) showList(tracksNow()[0] || null);
    });
    view.on("pick", (p) => {
      if (!ready) return;
      if (!p) { remember(key, { pick: null }); return; }
      remember(key, { pick: p.region ? { track: p.track.name, chr: p.region.chr, start: p.region.start, end: p.region.end } : null });
      if (!listable(p.track)) return;
      if (p.track !== listTrack) showList(p.track, true);
      table?.reveal(p.item._tail ? rowsOf(p.track).find((r) => r._key === p.item._key) : p.item);
    });
    inst.tools.onMarks = (marks) => { if (ready) remember(key, { marks: marks.map((m) => ({ chr: m.chr, start: m.start, end: m.end, strand: m.strand, name: m.name })) }); };
    inst.menuExtras = (what) => [...(what.item && listable(what.track) ? [{ label: "Show in list", run: () => {
      setPane(true);
      if (what.track !== listTrack) showList(what.track, true);
      table?.reveal(what.item._tail ? rowsOf(what.track).find((r) => r._key === what.item._key) : what.item);
    } }] : []), ...(cur ? cur.menuItems(what) : [])];
  }

  /** Back to where it was: bookmarks, track order, the list, what was picked, the place in view. */
  function restore() {
    const st = remembered(key);
    const view = inst.view;
    if (st.marks?.length) inst.tools.setMarks(st.marks);
    if (st.order?.length) view.order(st.order);
    fillListChoice();
    const lists = tracksNow();
    // the list shown last time, else the genes, else whatever there is
    showList(lists.find((t) => t.name === st.list) || lists.find((t) => t.name !== "Bookmarks") || lists[0] || null);
    if (st.locus && view.contigs.some((c) => c.name === st.locus.chr)) view.goTo(st.locus, { animate: false });
    if (st.pick) {
      const t = view.tracks.find((x) => x.name === st.pick.track);
      const item = t && listable(t) ? rowsOf(t).find((r) => { const g = regionOf(t, r); return g.chr === st.pick.chr && g.start === st.pick.start && g.end === st.pick.end; }) : null;
      if (item) {
        view.selectItem(t, item, regionOf(t, item));
        if (t !== listTrack) showList(t);
        table?.reveal(item);
      } else if (st.pick.chr) view.select({ chr: st.pick.chr, start: st.pick.start, end: st.pick.end });
    }
  }

  function applyPending() {
    const r = pending.get(key);
    if (!r || !ready || !inst.view) return;
    pending.delete(key);
    const view = inst.view;
    const region = { ...r, ...mapPlace(r.chr, r.start, r.end, r.strand) };
    if (!view.contigs.some((c) => c.name === region.chr)) { toast(`${r.chr} is not a sequence of this genome.`); return; }
    if (!r.exact) { view.goTo(region, { animate: false }); return; }
    // a hit or a contig: picked, as if it had been clicked
    inst.tools.goTo(region);
    // the list the place came from first (a resistance gene is also a gene of the annotation)
    for (const t of tracksNow().sort((a, b) => (b.list === r.list) - (a.list === r.list))) {
      const item = rowsOf(t).find((x) => { const g = regionOf(t, x); return g.chr === region.chr && g.start === region.start && g.end === region.end; });
      if (!item) continue;
      view.selectItem(t, item, regionOf(t, item));
      if (t !== listTrack) showList(t);
      table?.reveal(item);
      break;
    }
  }

  // --- the list ---------------------------------------------------------------------------------------
  function fillListChoice() {
    const lists = tracksNow();
    listSel.replaceChildren(...lists.map((t) => h("option", { value: t.id }, `${t.name} (${nf(t.count)})`)));
    if (listTrack) listSel.value = listTrack.id;
    listSel.hidden = lists.length < 2;
  }

  function showList(t, byUser = false) {
    listTrack = t || null;
    if (!t) {
      table = null;
      fill(tableHost, h("p.hint", "Nothing to list: this genome has no annotation, variants or hits yet."));
      return;
    }
    if (byUser) remember(key, { list: t.name });
    listSel.value = t.id;
    const kind = t.list || (t.kind === "variants" ? "variants" : "features");
    const rows = rowsOf(t);
    const fixing = !!cur && t === cur.track;
    if (!fixing) { editedOnly = false; onlyBox.checked = false; }
    table = dataTable(tableHost, {
      id: "genome-" + kind, label: t.name, rows, filter: kind === "variants" ? "Filter variants" : "Filter by name, product, locus…",
      columns: fixing ? [{ key: "cur", label: "Status", width: 84, value: statusText, cellCls: (f) => (f.cur || f.reviewed ? "gd-st gd-" + (f.cur || "reviewed") : "") }, ...columnsOf(t)] : columnsOf(t),
      tools: fixing ? [listSel, onlyLabel] : [listSel],
      where: fixing ? (r) => !editedOnly || !!r.cur || r.reviewed : null,
      rowCls: fixing ? (r) => (r.cur === "deleted" ? "gd-row-gone" : "") : null,
      menu: fixing ? (list, r) => cur.rowMenu(list, r) : null,
      locus: (r) => { const g = regionOf(t, r); return { chr: g.chr, start: g.start + 1, end: g.end }; },
      select: (list) => { if (list.length === 1) { focus(t, list[0]); if (fixing) cur.pick(list[0]._key); } },
      activate: (r) => { focus(t, r); if (fixing) cur.pick(r._key); },
      activateLabel: "Show in browser",
      save: `${(inst.genome?.name || "genome").replace(/\.[^.]+$/, "")}-${kind}.tsv`,
      empty: "Nothing in this list.", none: "No row matches the filter.",
    });
  }

  /** A row picked in the list: the browser goes there and marks it. */
  function focus(t, r) {
    const view = inst.view;
    if (!view || !view.tracks.includes(t)) return;
    const g = regionOf(t, r);
    inst.tools.goTo(g);
    view.selectItem(t, r, g);
    remember(key, { pick: { track: t.name, chr: g.chr, start: g.start, end: g.end } });
  }

  loading = load().catch((e) => { console.warn(e); inst.status(String(e.message || e), true); });

  return {
    navigate() { loading?.then(applyPending); },
    shown() { loading?.then(applyPending); },
    /** The project changed: a step that finished (or ran again) changes what the genome shows. */
    update() {
      title.textContent = genomeTitle(key);
      const next = sourcesOf(key);
      if (sameSig(next.sig, src?.sig) || (next.wait && src?.wait === next.wait)) {
        // a correction (or its Undo): the features are applied again; a sequence change reads them again
        if (cur && ready && cur.sync() === "reload") loading = (loading || Promise.resolve()).then(load).catch((e) => console.warn(e));
        return;
      }
      loading = (loading || Promise.resolve()).then(load).catch((e) => console.warn(e));
    },
    closed() { clearTimeout(saveTimer); inst.destroy(); },
  };
}
