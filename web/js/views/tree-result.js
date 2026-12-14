// A saved core-genome tree, read the way an outbreak question is asked: the tree with each
// isolate's resistance classes lined up against its tip, the closest group of isolates in
// plain words, and how many SNPs apart each pair is. Shown at the top of the result's page
// (views/results.js); the tool's own results stay there in "Details".
//
// What it reads, from the result's outputs only: core.nwk (the tree), dists.tsv (snp-dists'
// matrix) or, failing that, core.aln (the core SNP alignment, counted here), and the
// project's samples' resistance facts (s.facts.amr.classes). Nothing is made up: a panel
// whose data is not there is left out.
import { h, fill, icon, pref, plural, clock } from "../ui/dom.js";
import { app } from "../ui/ctx.js";
import * as project from "../core/project.js";
import * as results from "../core/results.js";
import { parseNewick, leaves } from "../lib/tree.js";
import { treeView } from "../ui/treeview.js";
import { classColour, classLabel, sortClasses } from "../ui/genomeglyph.js";
import * as tc from "../lib/tree-compare.js";

const NS = "http://www.w3.org/2000/svg";
function svgEl(tag, attrs, ...kids) {
  const e = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) if (v != null) e.setAttribute(k, v);
  for (const k of kids) e.append(k);
  return e;
}
const tipTitle = (text) => svgEl("title", {}, text);

/** A result this page is for: a core-genome tree with its tree file kept. */
export const isTreeResult = (rec) => !!rec && (rec.tool === "compare" || rec.tool === "phylo") && (rec.outputs || []).includes("core.nwk");

// What is read from a result's files, kept per file (the same Blob is not read twice).
const readCache = new WeakMap();
function once(blob, key, fn) {
  let m = readCache.get(blob);
  if (!m) readCache.set(blob, (m = new Map()));
  if (!m.has(key)) m.set(key, fn().catch((err) => { m.delete(key); throw err; }));
  return m.get(key);
}
/** The sites of the core SNP alignment: the length of its first sequence (read up to the second). */
function alignmentSites(blob) {
  return once(blob, "sites", async () => {
    const dec = new TextDecoder();
    const STEP = 1 << 20;
    let text = "";
    for (let i = 0; i < blob.size; i += STEP) {
      text += dec.decode(await blob.slice(i, i + STEP).arrayBuffer(), { stream: true });
      const next = text.indexOf("\n>");
      if (next >= 0) return tc.firstLength(text.slice(0, next + 1));
    }
    return tc.firstLength(text);
  });
}
// counting from the alignment is for small ones only (snp-dists' matrix is normally there)
const MAX_ALN_BYTES = 48 << 20, MAX_ALN_WORK = 4e8;
/** Pairwise distances: { names, d, from: "dists" | "aln" }, or null. */
async function distancesOf(outputs) {
  const tsv = outputs["dists.tsv"];
  if (tsv) {
    const m = await once(tsv, "dists", async () => tc.parseDistances(await tsv.text()));
    if (m) return { ...m, from: "dists" };
  }
  const aln = outputs["core.aln"];
  if (aln && aln.size <= MAX_ALN_BYTES) {
    const m = await once(aln, "dists", async () => tc.alignmentDistances(await aln.text(), MAX_ALN_WORK));
    if (m) return { ...m, from: "aln" };
  }
  return null;
}

const PITCH = 22;            // one class column
const CHAR_W = 6.4;          // a class name's letters at 11.5px
const SLANT_DEG = 50, SLANT = SLANT_DEG * Math.PI / 180;

/**
 * The page's top: { root, headline(), saveFigure(), update(), destroy() } for the saved result
 * `uid`. `ready` is the result step's promise (its files read); `step` holds the outputs;
 * onHead() is called when the header's line has changed.
 */
export function treeOverview(uid, { step, ready, onHead = () => {} }) {
  const rec = () => results.get(uid);
  const treePanel = h("section.tc-panel.tc-tree", { "aria-label": "Tree and resistance classes" });
  const findingPanel = h("section.tc-panel.tc-finding", { hidden: true, "aria-live": "polite" });
  const matrixPanel = h("section.tc-panel.tc-matrix", { hidden: true });
  const side = h("div.tc-side", findingPanel, matrixPanel);
  const root = h("div.tc-overview", treePanel, side);
  fill(treePanel, h("p.muted", "Reading the tree…"));

  let view = null;
  let tips = [];
  let order = [];
  let match = new Map();       // tip -> { sampleId, how }
  let dist = null;             // { names, d, from }
  let sites = null;            // core SNP sites
  let classes = [];            // the drug classes shown, in legend order
  let state = new Map();       // tip -> { screened, has: Set } | null (not a sample)
  let drawnSig = "";
  let headline = "";
  const saved = Number(pref.get("tree.closeSnps", 5));
  let threshold = Number.isFinite(saved) && saved >= 0 ? Math.round(saved) : 5;
  const legend = h("div.tc-legend");
  const notes = h("p.tc-notes");

  // --- resistance per tip ---------------------------------------------------------------------
  const sampleOf = (id) => (id ? project.samples.find((s) => String(s.id) === String(id)) : null) || null;
  const amrSig = () => tips.map((t) => {
    const s = sampleOf(match.get(t)?.sampleId);
    return s ? `${s.id}:${s.name}:${s.facts?.amr ? s.facts.amr.classes.join(",") : "-"}` : "";
  }).join("|") + "#" + project.samples.length;
  function readStates() {
    match = tc.matchTips(tips, rec() || {}, project.samples);
    state = new Map();
    const all = [];
    for (const t of tips) {
      const s = sampleOf(match.get(t)?.sampleId);
      if (!s) { state.set(t, null); continue; }
      const amr = s.facts?.amr;
      state.set(t, { sample: s, screened: !!amr, has: new Set(amr?.classes || []) });
      if (amr) all.push(...amr.classes);
    }
    classes = sortClasses(all);
    const longest = Math.max(0, ...classes.map((c) => classLabel(c).length));
    annotate.width = classes.length ? 14 + classes.length * PITCH + Math.ceil(longest * CHAR_W * Math.cos(SLANT)) : 0;
    annotate.top = classes.length ? 14 + Math.ceil(longest * CHAR_W * Math.sin(SLANT)) : 0;
  }
  const cellState = (t, c) => {
    const st = state.get(t);
    if (!st || !st.screened) return "none";
    return st.has.has(c) ? "on" : "off";
  };
  const annotate = {
    width: 0, top: 0,
    head({ x, top }) {
      if (!classes.length) return null;
      return classes.map((c, j) => {
        const cx = x + 14 + j * PITCH + PITCH / 2 - 3;
        return svgEl("text", { class: "tc-cls", transform: `translate(${cx.toFixed(1)} ${top - 8}) rotate(${-SLANT_DEG})` }, classLabel(c));
      });
    },
    tip({ name, names, y, row, x, labelEnd }) {
      if (!classes.length) return null;
      const out = [];
      if (labelEnd < x + 6) out.push(svgEl("line", { class: "tc-leader", x1: labelEnd.toFixed(1), y1: y, x2: x + 8, y2: y }));
      const s = Math.max(5, Math.min(15, row - 7));
      classes.forEach((c, j) => {
        let kind, what;
        if (name != null) {
          kind = cellState(name, c);
          what = kind === "on" ? "carries resistance" : kind === "off" ? "no resistance genes found" : state.get(name) ? "not screened yet" : "not one of this project's samples";
          what = `${name}: ${classLabel(c)}, ${what}`;
        } else {
          // a collapsed clade: filled if every screened tip carries it, half if some do
          const ks = names.map((t) => cellState(t, c)).filter((k) => k !== "none");
          const on = ks.filter((k) => k === "on").length;
          kind = !ks.length ? "none" : on === ks.length ? "on" : on ? "part" : "off";
          what = `${classLabel(c)}: ${on} of ${plural(ks.length, "screened tip")} carry it`;
        }
        const cx = x + 14 + j * PITCH + (PITCH - s) / 2;
        out.push(svgEl("rect", { class: "tc-cell " + kind, x: cx.toFixed(1), y: (y - s / 2).toFixed(1), width: s, height: s, rx: 2.5,
          fill: kind === "on" || kind === "part" ? classColour(c) : null }, tipTitle(what)));
      });
      return out;
    },
  };

  function renderLegend() {
    const unmatched = tips.filter((t) => !state.get(t));
    const byName = tips.filter((t) => match.get(t)?.how === "name");
    const ambiguous = tips.filter((t) => match.get(t)?.how === "ambiguous");
    const unscreened = tips.filter((t) => state.get(t) && !state.get(t).screened);
    const screened = tips.filter((t) => state.get(t)?.screened);
    const listOf = (l) => (l.length <= 4 ? l.join(", ") : `${l.slice(0, 3).join(", ")} and ${l.length - 3} more`);
    fill(legend, classes.length ? [
      h("span.tc-key", h("i.tc-sw.on", { style: `background:${classColour(classes[0])}` }), "carries the class (in its colour)"),
      h("span.tc-key", h("i.tc-sw.off"), "screened, none found"),
      h("span.tc-key", h("i.tc-sw.none"), "not screened"),
    ] : null);
    const bits = [];
    if (!screened.length) bits.push(tips.some((t) => state.get(t)) ? "No isolate in this tree has a resistance result yet, so no resistance columns are shown." : "");
    else if (!classes.length) bits.push(`No resistance genes were found in the ${plural(screened.length, "screened isolate")}.`);
    if (unscreened.length && screened.length) bits.push(`Not screened yet: ${listOf(unscreened)}.`);
    if (unmatched.length) bits.push(`${unmatched.length === 1 ? "Not a sample" : "Not samples"} of this project: ${listOf(unmatched)}.`);
    if (ambiguous.length) bits.push(`Two samples' files have the same name, so ${listOf(ambiguous)} could not be matched.`);
    if (byName.length) bits.push(`Matched to a sample by name only: ${listOf(byName)}.`);
    fill(notes, bits.filter(Boolean).join(" "));
    notes.hidden = !notes.textContent;
  }

  // --- the finding and the matrix --------------------------------------------------------------
  /** The isolates: every tip, but the reference only when it is one of the project's samples. */
  const isolates = () => tips.filter((t) => t !== tc.REFERENCE_TIP || state.get(t));
  function renderSide() {
    const iso = isolates();
    const names = dist ? (order.length ? order : tips).filter((t) => iso.includes(t) && dist.names.includes(t)) : [];
    if (!dist || names.length < 2) { findingPanel.hidden = matrixPanel.hidden = true; return; }
    const ix = new Map(dist.names.map((n, i) => [n, i]));
    const D = (a, b) => dist.d[ix.get(a)][ix.get(b)];
    const found = tc.closeGroup(dist, threshold, names);
    const snps = (n) => `${n} ${n === 1 ? "SNP" : "SNPs"}`;
    findingPanel.hidden = false;
    if (found.group) {
      const group = names.filter((n) => found.group.includes(n));
      fill(findingPanel,
        h("p.tc-big", `${found.exact ? "" : "At least "}${group.length} isolates`),
        h("p.tc-say", `within ${snps(threshold)} of each other. That is consistent with recent transmission, but is not proof of it.`),
        h("p.tc-who", group.join(", ")),
        view ? h("button.link", { type: "button", onclick: () => view.select(group) }, "Select them in the tree") : null);
    } else {
      fill(findingPanel,
        h("p.tc-big", "None this close"),
        h("p.tc-say", `No two isolates are within ${snps(threshold)} of each other.` +
          (found.closest ? ` The closest are ${found.closest.a} and ${found.closest.b}, ${snps(found.closest.d)} apart.` : "")));
    }

    const short = tc.shortLabels(names);
    const sr = (text) => h("span.tc-sr", text);
    const label = (i) => [h("span", { "aria-hidden": "true" }, short[i]), short[i] !== names[i] ? sr(names[i]) : null];
    const input = h("input.tc-thr", { type: "number", min: 0, max: 1000, step: 1, value: threshold, "aria-label": "Close: at most this many SNPs apart",
      onchange: (e) => {
        const v = Math.round(Number(e.target.value));
        if (!Number.isFinite(v) || v < 0) { e.target.value = threshold; return; }
        threshold = v;
        pref.set("tree.closeSnps", v);
        renderSide();
      } });
    fill(matrixPanel,
      h("div.tc-mhead", h("h2.tc-h", "SNPs apart"),
        h("label.tc-thr-label", "Close at", input, "or fewer")),
      h("div.tc-mwrap", { tabIndex: 0, role: "region", "aria-label": "SNP distances between the isolates" },
        h("table.tc-mx",
          h("caption.tc-sr", `SNPs between each pair of isolates. Pairs ${snps(threshold)} or fewer apart are marked close.`),
          h("thead", h("tr", h("td.tc-corner"), names.map((n, i) => h("th", { scope: "col", title: n }, label(i))))),
          h("tbody", names.map((a, i) => h("tr",
            h("th", { scope: "row", title: a }, label(i)),
            names.map((b) => {
              if (a === b) return h("td.self", sr("same isolate"));
              const v = D(a, b);
              const close = v <= threshold;
              return h("td", { class: close ? "close" : null, title: `${a} and ${b}: ${snps(v)}` }, String(v), close ? sr(" (close)") : null);
            })))))),
      h("p.tc-src", dist.from === "aln" ? "Counted from the core SNP alignment (gaps and N left out)." : "From snp-dists, on the core SNP alignment."));
    matrixPanel.hidden = false;
  }

  // --- the header's line -----------------------------------------------------------------------
  function makeHeadline() {
    const r = rec();
    if (!r) return "";
    const iso = isolates();
    const refTip = match.get(tc.REFERENCE_TIP);
    const refSample = sampleOf(refTip?.sampleId);
    const refFile = r.values?.["ref-pick"];
    const ref = refSample ? refSample.name : refFile ? refFile.replace(/\.gz$/i, "").replace(/\.[^.]+$/, "") : null;
    const bits = [`${plural(iso.length, "isolate")}${ref ? ` against ${ref}` : ""}`];
    if (sites != null) bits.push(`${sites.toLocaleString()} core SNP ${sites === 1 ? "site" : "sites"}`);
    if (r.when) bits.push(`made ${results.shortDate(r.when)}${r.seconds ? `, took ${clock(r.seconds)}` : ""}`);
    return bits.join(" · ");
  }

  // --- start ------------------------------------------------------------------------------------
  let gone = false;
  (async () => {
    const why = await ready.catch((err) => String(err?.message || err));
    if (gone) return;
    const outputs = step?.outputs || (rec() ? await results.outputsOf(rec()) : {});
    if (gone) return;
    if (!outputs["core.nwk"]) { fill(treePanel, h("p.muted", why || "The tree's file is not in this browser's storage.")); return; }
    const tree = await once(outputs["core.nwk"], "tree", async () => parseNewick(await outputs["core.nwk"].text()));
    if (gone) return;
    tips = leaves(tree).map((t) => t.name);
    readStates();
    drawnSig = amrSig();
    const tools = h("div.fig-tools");
    const host = h("div.tc-host");
    fill(treePanel, h("div.tree-figure.tc-figure", tools, host), legend, notes);
    view = treeView(host, tree, {
      tools,
      highlight: state.get(tc.REFERENCE_TIP) ? null : tc.REFERENCE_TIP,
      fileName: (rec()?.name || "tree").replace(/[^\w.() -]+/g, "_"),
      sampleFor: (t) => { const s = state.get(t)?.sample; return s ? { id: s.id, name: s.name } : null; },
      onOrder: (o) => { order = o; if (dist) renderSide(); },
      annotate,
    });
    renderLegend();
    headline = makeHeadline();
    onHead();
    const [d, n] = await Promise.all([
      distancesOf(outputs).catch((err) => { console.warn("tree distances not read:", err); return null; }),
      outputs["core.aln"] ? alignmentSites(outputs["core.aln"]).catch(() => null) : null,
    ]);
    if (gone) return;
    dist = d;
    sites = n || null;
    headline = makeHeadline();
    onHead();
    renderSide();
  })().catch((err) => { console.warn("tree result:", err); fill(treePanel, h("p.muted", `The tree could not be shown: ${err.message || err}`)); });

  return {
    root,
    headline: () => headline,
    saveFigure: () => view?.saveFigure(),
    /** Called about once a second: draws again only when a sample's resistance or name changed. */
    update() {
      if (!view) return;
      const sig = amrSig();
      if (sig === drawnSig) return;
      drawnSig = sig;
      readStates();
      view.redraw();
      renderLegend();
      headline = makeHeadline();
      onHead();
      renderSide();
    },
    destroy() { gone = true; view?.destroy(); },
  };
}

/** The header's buttons for a tree result: save the figure, and run again with more isolates. */
export function treeActions(rec, overview) {
  return [
    h("button.btn", { type: "button", title: "Save the tree with its resistance columns as a figure", onclick: () => overview.saveFigure() }, "Save figure"),
    h("button.btn.primary", { type: "button", title: "Open the tree with the same files and settings, to add isolates and build it again",
      onclick: () => app.runAgain(rec) }, icon("plus"), "Add isolates and run again"),
  ];
}
