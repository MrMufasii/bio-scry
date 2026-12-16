// One sequence: its map (a circle for a plasmid, a line for anything else), its
// letters with the features on them, and the tools that change it.
//
// The record is kept in core/library.js; editing works on a copy with an undo
// history (lib/seqedit.js) and saves back when something changes.
import { h, fill, icon, bp, download, toast, pref, plural } from "../ui/dom.js";
import { menu, dialog, confirm, ask } from "../ui/overlay.js";
import { app } from "../ui/ctx.js";
import * as library from "../core/library.js";
import { toGenbank, toFasta } from "../lib/seqio.js";
import { insertAt, deleteRange, replaceRange, reverseComplement, setOrigin, slice, history, featureLength, sliceLen } from "../lib/seqedit.js";
import { ENZYMES, enzymeByName, findSites, digest, summarize } from "../browser/enzymes.js";
import { translate, revcomp, composition, findMotif, checkDnaPattern, findOrfs } from "../browser/seqtools.js";
import { proteinStats, hydropathy, AA_NAME, AMINO_ACIDS } from "../lib/protein.js";
import { findGuides, offTargets, guideOligos, NUCLEASES } from "../lib/crispr.js";
import { CODON_TABLES, adaptiveness, cai, optimise, rareCodons, usageFrom } from "../lib/codon.js";
import { svgToString, svgToPng, inLightTheme } from "../lib/svgexport.js";
import { primerPane } from "./primers.js";
import { gelDialog } from "./gel.js";
import { lineageLines } from "../lib/clonedesign.js";

const FEATURE_TYPES = ["CDS", "gene", "promoter", "terminator", "RBS", "rep_origin", "primer_bind", "misc_feature",
  "regulatory", "protein_bind", "tRNA", "rRNA", "ncRNA", "mobile_element", "repeat_region", "oriT", "LTR", "source"];
// one colour per kind of feature, from the app's own palette
const FEATURE_COLOR = {
  CDS: "#4a7ebb", gene: "#4a7ebb", promoter: "#2f9e6e", terminator: "#c0504d", RBS: "#8064a2",
  rep_origin: "#d9541f", primer_bind: "#7b8591", tRNA: "#2f9e6e", rRNA: "#2f9e6e", ncRNA: "#2f9e6e",
  oriT: "#d9541f", mobile_element: "#9a5b00", repeat_region: "#9a5b00", regulatory: "#8064a2",
  protein_bind: "#8064a2", LTR: "#9a5b00", misc_feature: "#6b7280",
};
export const colorOfFeature = (f) => f.color || FEATURE_COLOR[f.type] || FEATURE_COLOR.misc_feature;
const COMMON_ENZYMES = ["EcoRI", "BamHI", "HindIII", "XhoI", "NotI", "XbaI", "SalI", "PstI", "KpnI", "SacI", "SpeI", "NcoI", "NdeI", "BglII", "SmaI", "EcoRV", "BsaI", "BsmBI", "BbsI"];

const fmtPos = (n) => n.toLocaleString();

export function seqEditView(main, route) {
  const row = library.sequences.find((s) => s.id === route.id);
  if (!row) {
    fill(main, h("div.blank", h("p.muted", "That sequence is not in this project any more."),
      h("button.btn", { type: "button", onclick: () => app.go("#/library") }, "Back to the library")));
    return {};
  }
  let rec = null;              // the record being edited, with its letters
  let hist = null;             // undo and redo
  let sel = { start: 0, end: 0, strand: 1 }; // the selection (0-based, half-open)
  let enzymes = pref.get("seq.enzymes", ["EcoRI", "BamHI", "HindIII", "XhoI"]).map(enzymeByName).filter(Boolean);
  let sites = [];
  let showComplement = pref.get("seq.complement", true);
  let showTranslation = pref.get("seq.translation", false);
  let wrap = pref.get("seq.wrap", 60);
  let pane = pref.get("seq.pane", "features");
  let dirty = false;
  let saving = null;

  const title = h("input.sample-name", { "aria-label": "Sequence name", spellcheck: false,
    onchange: () => { library.updateSequence(row.id, { name: title.value.trim() || row.name }); },
    onkeydown: (e) => { if (e.key === "Enter") e.target.blur(); } });
  const chips = h("span.tags");
  const actions = h("div.toolbar");
  const mapHost = h("div.se-map");
  const seqHost = h("div.se-seq", { tabIndex: 0, role: "textbox", "aria-multiline": "true", "aria-label": "Sequence" });
  const seqLayer = h("div.se-layer");
  const ruler = h("div.se-status");
  const side = h("aside.se-side");
  const sideTabs = h("div.se-side-tabs", { role: "tablist" });
  const sidePane = h("div.se-side-pane");
  seqHost.append(seqLayer);
  side.append(sideTabs, sidePane);
  fill(main,
    h("div.doc-head", h("div.sample-title", title, chips), actions),
    h("div.se-body", h("div.se-main", mapHost, h("div.se-seq-wrap", seqHost, ruler)), side));

  // --- loading and saving ----------------------------------------------------------------
  library.fullSequence(row).then((full) => {
    rec = full;
    hist = history(full);
    renderAll();
    // opened at a place: a hit from Find, or a feature someone clicked elsewhere
    const jump = app.seqGoto;
    if (jump && jump.id === row.id) {
      app.seqGoto = null;
      select(jump.start, Math.min(jump.end, full.seq.length), { strand: jump.strand === -1 ? -1 : 1 });
      scrollTo(jump.start);
    }
  });
  function apply(next, label) {
    if (!next || next === rec) return;
    hist.push(next, label);   // the record before this change goes on the undo stack
    rec = hist.now;
    dirty = true;
    save();
    renderAll();
  }
  function save() {
    clearTimeout(saving);
    saving = setTimeout(async () => {
      await library.updateSequence(row.id, { seq: rec.seq, features: rec.features, circular: rec.circular, type: rec.type, description: rec.description });
      dirty = false;
      renderChips();
    }, 250);
  }
  function undo() {
    const label = hist.undo();
    if (label === null) return toast("Nothing to undo");
    rec = hist.now;
    clampSelection();
    dirty = true;
    save();
    renderAll();
    toast(`Undid ${label || "the last change"}`);
  }
  function redo() {
    const label = hist.redo();
    if (label === null) return toast("Nothing to redo");
    rec = hist.now;
    clampSelection();
    dirty = true;
    save();
    renderAll();
  }
  const clampSelection = () => { sel = { ...sel, start: Math.min(sel.start, rec.seq.length), end: Math.min(sel.end, rec.seq.length) }; };

  // --- selection -------------------------------------------------------------------------
  const selLength = () => (sel.end > sel.start ? sel.end - sel.start : sel.end < sel.start ? rec.seq.length - sel.start + sel.end : 0);
  const selectedSeq = () => {
    if (!selLength()) return "";
    const text = sel.end > sel.start ? rec.seq.slice(sel.start, sel.end) : rec.seq.slice(sel.start) + rec.seq.slice(0, sel.end);
    return sel.strand === -1 ? revcomp(text) : text;
  };
  function select(start, end, { strand = 1 } = {}) {
    sel = { start: Math.max(0, Math.min(rec.seq.length, start)), end: Math.max(0, Math.min(rec.seq.length, end)), strand };
    renderMap();
    renderRows();
    renderStatus();
    renderSide();
  }

  // --- the map ---------------------------------------------------------------------------
  const SVG = "http://www.w3.org/2000/svg";
  const svgEl = (name, attrs = {}, ...kids) => {
    const el = document.createElementNS(SVG, name);
    for (const [k, v] of Object.entries(attrs)) if (v != null) el.setAttribute(k, v);
    el.append(...kids.flat().filter(Boolean));
    return el;
  };
  /** Ticks at a round interval: about six of them. */
  function tickStep(len) {
    const rough = len / 6;
    const pow = 10 ** Math.floor(Math.log10(rough));
    for (const m of [1, 2, 5, 10]) if (pow * m >= rough) return pow * m;
    return pow * 10;
  }

  function renderMap() {
    if (!rec) return;
    const len = rec.seq.length;
    if (!len) return fill(mapHost, h("p.muted", "The sequence is empty."));
    mapHost.hidden = false;
    fill(mapHost, rec.circular ? circularMap(len) : linearMap(len));
  }

  function featureArrow(f, { r, thickness, len }) {
    // a feature as an arc with a point at its 3' end
    const n = featureLength(f, len);
    const a0 = (f.start / len) * 2 * Math.PI;
    const a1 = ((f.start + n) / len) * 2 * Math.PI;
    const head = Math.min((a1 - a0) * 0.35, (thickness * 1.6) / r);
    const out = r + thickness / 2;
    const ins = r - thickness / 2;
    const at = (ang, rad) => `${(Math.sin(ang) * rad).toFixed(2)} ${(-Math.cos(ang) * rad).toFixed(2)}`;
    const big = a1 - a0 > Math.PI ? 1 : 0;
    const fwd = f.strand !== -1;
    const tipA = fwd ? a1 : a0;
    const bodyEnd = fwd ? a1 - head : a0 + head;
    const sweepStart = fwd ? a0 : a1;
    const d = [
      `M ${at(sweepStart, out)}`,
      `A ${out} ${out} 0 ${big} ${fwd ? 1 : 0} ${at(bodyEnd, out)}`,
      `L ${at(tipA, r)}`,
      `L ${at(bodyEnd, ins)}`,
      `A ${ins} ${ins} 0 ${big} ${fwd ? 0 : 1} ${at(sweepStart, ins)}`,
      "Z",
    ].join(" ");
    return { d, mid: (a0 + a1) / 2, n };
  }

  function circularMap(len) {
    const size = 520;
    const c = size / 2;
    const base = 150;
    const svg = svgEl("svg", { viewBox: `0 0 ${size} ${size}`, class: "se-circle", role: "img", "aria-label": `Map of ${rec.name}` });
    const g = svgEl("g", { transform: `translate(${c} ${c})` });
    // the backbone
    g.append(svgEl("circle", { r: base, class: "se-backbone", fill: "none" }));
    // ticks
    const step = tickStep(len);
    for (let p = 0; p < len; p += step) {
      const ang = (p / len) * 2 * Math.PI;
      const x = Math.sin(ang);
      const y = -Math.cos(ang);
      g.append(svgEl("line", { x1: x * (base - 6), y1: y * (base - 6), x2: x * (base + 6), y2: y * (base + 6), class: "se-tick" }));
      g.append(svgEl("text", { x: x * (base - 16), y: y * (base - 16), class: "se-tick-label", "text-anchor": "middle", "dominant-baseline": "middle" }, fmtPos(p || 1)));
    }
    // features, stacked so overlapping ones stay readable
    const lanes = layout(rec.features || [], len);
    for (const { f, lane } of lanes) {
      const r = base + 16 + lane * 17;
      const { d, mid } = featureArrow(f, { r, thickness: 13, len });
      const path = svgEl("path", { d, class: "se-feat", fill: colorOfFeature(f), "fill-opacity": sel.start === f.start ? 1 : 0.82,
        stroke: colorOfFeature(f), "stroke-width": 0.5 });
      path.append(svgEl("title", {}, `${f.name} · ${f.type} · ${fmtPos(f.start + 1)}–${fmtPos(f.end)}${f.strand === -1 ? " (reverse)" : ""}`));
      path.addEventListener("click", () => selectFeature(f));
      g.append(path);
      // the name on the outside, turned to follow the circle
      const rr = r + 14;
      const x = Math.sin(mid) * rr;
      const y = -Math.cos(mid) * rr;
      const left = Math.sin(mid) < 0;
      const text = svgEl("text", { x, y, class: "se-feat-label", "text-anchor": left ? "end" : "start", "dominant-baseline": "middle",
        transform: `rotate(${((mid * 180) / Math.PI + (left ? 180 : 0)).toFixed(1)} ${x.toFixed(2)} ${y.toFixed(2)})` }, f.name);
      text.addEventListener("click", () => selectFeature(f));
      g.append(text);
    }
    // enzyme sites
    for (const s of sites) {
      const ang = (s.cut / len) * 2 * Math.PI;
      const x = Math.sin(ang);
      const y = -Math.cos(ang);
      g.append(svgEl("line", { x1: x * (base - 20), y1: y * (base - 20), x2: x * (base - 10), y2: y * (base - 10), class: "se-cut" }));
      const label = svgEl("text", { x: x * (base - 30), y: y * (base - 30), class: "se-cut-label", "text-anchor": "middle", "dominant-baseline": "middle" }, s.enzyme);
      label.addEventListener("click", () => select(s.start, s.end));
      g.append(label);
    }
    // the selection as a band on the backbone
    if (selLength()) {
      const { d } = featureArrow({ start: sel.start, end: sel.end, strand: 0 }, { r: base, thickness: 9, len });
      g.append(svgEl("path", { d, class: "se-sel-arc" }));
    }
    g.append(svgEl("text", { y: -8, class: "se-map-name", "text-anchor": "middle" }, rec.name),
      svgEl("text", { y: 14, class: "se-map-sub", "text-anchor": "middle" }, `${fmtPos(len)} bp`),
      selLength() ? svgEl("text", { y: 34, class: "se-map-sel", "text-anchor": "middle" }, `${fmtPos(selLength())} bp selected`) : null);
    svg.append(g);
    return svg;
  }

  function linearMap(len) {
    const width = 900;
    const left = 28;
    const right = width - 28;
    const span = right - left;
    const lanes = layout(rec.features || [], len);
    const depth = Math.max(1, ...lanes.map((l) => l.lane + 1));
    const height = 54 + depth * 20;
    const x = (p) => left + (p / len) * span;
    const svg = svgEl("svg", { viewBox: `0 0 ${width} ${height}`, class: "se-linear", role: "img", "aria-label": `Map of ${rec.name}` });
    svg.append(svgEl("line", { x1: left, y1: 30, x2: right, y2: 30, class: "se-backbone-line" }));
    const step = tickStep(len);
    for (let p = 0; p <= len; p += step) {
      svg.append(svgEl("line", { x1: x(p), y1: 24, x2: x(p), y2: 36, class: "se-tick" }),
        svgEl("text", { x: x(p), y: 16, class: "se-tick-label", "text-anchor": "middle" }, fmtPos(p || 1)));
    }
    if (selLength()) {
      svg.append(svgEl("rect", { x: x(Math.min(sel.start, sel.end)), y: 22, width: Math.max(1, (selLength() / len) * span), height: 16, class: "se-sel-rect" }));
    }
    for (const { f, lane } of lanes) {
      const n = featureLength(f, len);
      const w = Math.max(3, (n / len) * span);
      const y = 44 + lane * 20;
      const point = Math.min(7, w / 2);
      const x0 = x(f.start);
      const d = f.strand === -1
        ? `M ${x0 + w} ${y} L ${x0 + point} ${y} L ${x0} ${y + 6} L ${x0 + point} ${y + 12} L ${x0 + w} ${y + 12} Z`
        : `M ${x0} ${y} L ${x0 + w - point} ${y} L ${x0 + w} ${y + 6} L ${x0 + w - point} ${y + 12} L ${x0} ${y + 12} Z`;
      const path = svgEl("path", { d, fill: colorOfFeature(f), class: "se-feat" });
      path.append(svgEl("title", {}, `${f.name} · ${f.type} · ${fmtPos(f.start + 1)}–${fmtPos(f.end)}`));
      path.addEventListener("click", () => selectFeature(f));
      svg.append(path);
      if (w > 40) {
        const t = svgEl("text", { x: x0 + w / 2, y: y + 9, class: "se-feat-label-in", "text-anchor": "middle" }, f.name);
        t.addEventListener("click", () => selectFeature(f));
        svg.append(t);
      }
    }
    for (const s of sites) {
      svg.append(svgEl("line", { x1: x(s.cut), y1: 8, x2: x(s.cut), y2: 24, class: "se-cut" }));
    }
    return svg;
  }

  /** Features in lanes so overlapping ones do not sit on top of each other. */
  function layout(features, len) {
    const sorted = [...features].sort((a, b) => a.start - b.start || featureLength(b, len) - featureLength(a, len));
    const ends = [];
    return sorted.map((f) => {
      const n = featureLength(f, len);
      const from = f.start;
      const to = f.start + n;
      let lane = 0;
      while (ends[lane] != null && ends[lane] > from) lane++;
      ends[lane] = to;
      return { f, lane };
    });
  }

  function selectFeature(f) {
    select(f.start, f.end, { strand: f.strand === -1 ? -1 : 1 });
    pane = "features";
    renderSide();
    scrollTo(f.start);
  }

  // --- the letters -----------------------------------------------------------------------
  let rowHeight = 0;
  let charWidth = 0;
  // Every row holds the same parts, empty or not, so one height fits them all
  // and the rows can be placed without measuring each.
  function rowParts() {
    return [h("span.se-num", "1"), h("div.se-cuts"), h("pre.se-bases", "ACGT".repeat(15)),
      showComplement ? h("pre.se-bases.se-comp", "ACGT".repeat(15)) : null,
      showTranslation ? h("pre.se-bases.se-aa", "M".repeat(20)) : null, h("div.se-bars")];
  }
  function measure() {
    const probe = h("div.se-row", { style: "position:static" }, rowParts());
    seqLayer.append(probe);
    charWidth = probe.querySelector(".se-bases").getBoundingClientRect().width / 60 || 8.2;
    rowHeight = Math.round(probe.getBoundingClientRect().height) + 8;
    probe.remove();
  }
  function renderRows() {
    if (!rec) return;
    const len = rec.seq.length;
    const perRow = wrap;
    const rows = Math.max(1, Math.ceil(len / perRow));
    if (!rowHeight) measure();
    seqLayer.style.height = rows * rowHeight + "px";
    const top = seqHost.scrollTop;
    const first = Math.max(0, Math.floor(top / rowHeight) - 2);
    const last = Math.min(rows - 1, Math.ceil((top + seqHost.clientHeight) / rowHeight) + 2);
    const byRowFeatures = rec.features || [];
    const out = [];
    for (let r = first; r <= last; r++) {
      const from = r * perRow;
      const to = Math.min(len, from + perRow);
      const bases = rec.seq.slice(from, to);
      const cuts = sites.filter((s) => s.cut >= from && s.cut < to);
      // the enzyme cuts above the row, then the bases with the selection marked
      const kids = [h("span.se-num", fmtPos(from + 1)),
        h("div.se-cuts", cuts.map((s) => h("span.se-cut-mark", { style: `left:${(s.cut - from) * charWidth}px`, title: `${s.enzyme} cuts at ${fmtPos(s.cut)}`,
          onclick: () => select(s.start, s.end) }, h("span.se-cut-name", s.enzyme))))];
      kids.push(h("pre.se-bases", { html: markSelection(bases, from, to) }));
      if (showComplement) kids.push(h("pre.se-bases.se-comp", revcomp(bases).split("").reverse().join("")));
      if (showTranslation) kids.push(h("pre.se-bases.se-aa", { html: translationRow(from, to) }));
      // features under the row
      const bars = [];
      for (const f of byRowFeatures) {
        const n = featureLength(f, len);
        for (const s of f.start + n > len ? [f.start, f.start - len] : [f.start]) {
          const a = Math.max(from, s);
          const b = Math.min(to, s + n);
          if (b <= a) continue;
          bars.push(h("span.se-bar", { style: `left:${(a - from) * charWidth}px;width:${(b - a) * charWidth}px;background:${colorOfFeature(f)}`,
            title: `${f.name} · ${f.type}`, onclick: () => selectFeature(f) }, b - a > 6 ? h("span.se-bar-name", f.name) : null));
        }
      }
      kids.push(h("div.se-bars", bars));
      out.push(h("div.se-row", { style: `top:${r * rowHeight}px`, "data-from": from }, kids));
    }
    fill(seqLayer, out);
  }
  function markSelection(bases, from, to) {
    const esc = (s) => s.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));
    const a = Math.min(sel.start, sel.end);
    const b = Math.max(sel.start, sel.end);
    const wraps = sel.end < sel.start;
    if (!selLength()) return esc(bases);
    const inSel = (i) => (wraps ? i >= sel.start || i < sel.end : i >= a && i < b);
    let html = "";
    let open = false;
    for (let i = from; i < to; i++) {
      const on = inSel(i);
      if (on && !open) { html += '<span class="se-selected">'; open = true; }
      if (!on && open) { html += "</span>"; open = false; }
      html += esc(bases[i - from]);
    }
    if (open) html += "</span>";
    return html;
  }
  /** The reading frames of the CDS features that cross this row, under the bases. */
  function translationRow(from, to) {
    const out = new Array(to - from).fill(" ");
    for (const f of rec.features || []) {
      if (f.type !== "CDS" && f.type !== "gene") continue;
      const n = featureLength(f, rec.seq.length);
      const fseq = sliceLen(rec, f.start, n).seq;
      const aa = translate(f.strand === -1 ? revcomp(fseq) : fseq, { table: 11 });
      for (let k = 0; k < aa.length; k++) {
        // the residue sits over the middle base of its codon
        const offset = f.strand === -1 ? n - k * 3 - 2 : k * 3 + 1;
        const at = f.start + offset;
        const p = (at >= rec.seq.length ? at - rec.seq.length : at) - from;
        if (p >= 0 && p < out.length) out[p] = aa[k];
      }
    }
    return out.join("").replace(/[&<>]/g, "");
  }
  function scrollTo(position) {
    const r = Math.floor(position / wrap);
    seqHost.scrollTop = Math.max(0, r * rowHeight - seqHost.clientHeight / 3);
    renderRows();
  }

  // pointer selection over the letters
  let dragFrom = null;
  const posFromEvent = (e) => {
    const rowEl = e.target.closest?.(".se-row");
    if (!rowEl) return null;
    const from = Number(rowEl.dataset.from);
    const pre = rowEl.querySelector(".se-bases");
    const x = e.clientX - pre.getBoundingClientRect().left;
    return Math.max(0, Math.min(rec.seq.length, from + Math.round(x / charWidth)));
  };
  seqHost.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    const at = posFromEvent(e);
    if (at == null) return;
    dragFrom = at;
    select(at, at);
    seqHost.focus();
  });
  seqHost.addEventListener("pointermove", (e) => {
    if (dragFrom == null) return;
    const at = posFromEvent(e);
    if (at != null && at !== sel.end) select(Math.min(dragFrom, at), Math.max(dragFrom, at));
  });
  addEventListener("pointerup", () => { dragFrom = null; });
  seqHost.addEventListener("scroll", () => renderRows(), { passive: true });
  // a taller window or side shows more rows (and a hidden tab has none until it is shown)
  if (globalThis.ResizeObserver) {
    let lastH = 0;
    new ResizeObserver(() => { const hh = seqHost.clientHeight; if (hh && hh !== lastH) { lastH = hh; renderRows(); } }).observe(seqHost);
  }
  seqHost.addEventListener("dblclick", (e) => {
    const at = posFromEvent(e);
    if (at == null) return;
    const f = (rec.features || []).find((x) => at >= x.start && at < x.start + featureLength(x, rec.seq.length));
    if (f) selectFeature(f);
  });

  // typing changes the sequence
  seqHost.addEventListener("keydown", (e) => {
    if (!rec) return;
    const mod = e.metaKey || e.ctrlKey;
    if (mod && e.key.toLowerCase() === "z") { e.preventDefault(); e.shiftKey ? redo() : undo(); return; }
    if (mod && e.key.toLowerCase() === "y") { e.preventDefault(); redo(); return; }
    if (mod && e.key.toLowerCase() === "a") { e.preventDefault(); select(0, rec.seq.length); return; }
    // Firefox only fires "copy" when the page itself has a text selection, and the bases
    // picked here are kept in script, not in the DOM: copy here and stop the default, so
    // the engines that would fire "copy" (WebKit, Chrome) do not copy a second time.
    if (mod && e.key.toLowerCase() === "c" && !e.shiftKey && !e.altKey) {
      const text = selectedSeq();
      if (!text) return;
      e.preventDefault();
      navigator.clipboard?.writeText(text).catch(() => toast("The browser did not allow copying."));
      return;
    }
    if (mod) return;
    const letters = rec.type === "protein" ? /^[A-Za-z*]$/ : /^[ACGTURYSWKMBDHVNacgturyswkmbdhvn]$/;
    if (letters.test(e.key)) {
      e.preventDefault();
      const at = Math.min(sel.start, sel.end);
      const next = selLength() ? replaceRange(rec, at, at + selLength(), e.key.toUpperCase()) : insertAt(rec, at, e.key.toUpperCase());
      apply(next, selLength() ? "typing over the selection" : "typing");
      select(at + 1, at + 1);
    } else if (e.key === "Backspace" || e.key === "Delete") {
      e.preventDefault();
      if (selLength()) {
        const at = Math.min(sel.start, sel.end);
        apply(deleteRange(rec, at, at + selLength()), `deleting ${plural(selLength(), "base")}`);
        select(at, at);
      } else {
        const at = e.key === "Backspace" ? sel.start - 1 : sel.start;
        if (at < 0 || at >= rec.seq.length) return;
        apply(deleteRange(rec, at, at + 1), "deleting a base");
        select(at, at);
      }
    } else if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
      e.preventDefault();
      const d = e.key === "ArrowRight" ? 1 : -1;
      const at = Math.max(0, Math.min(rec.seq.length, (e.key === "ArrowRight" ? Math.max(sel.start, sel.end) : Math.min(sel.start, sel.end)) + d));
      if (e.shiftKey) select(sel.start, at);
      else select(at, at);
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const at = Math.max(0, Math.min(rec.seq.length, sel.end + (e.key === "ArrowDown" ? wrap : -wrap)));
      if (e.shiftKey) select(sel.start, at);
      else select(at, at);
      scrollTo(at);
    } else if (e.key === "Home") { e.preventDefault(); select(0, 0); scrollTo(0); }
    else if (e.key === "End") { e.preventDefault(); select(rec.seq.length, rec.seq.length); scrollTo(rec.seq.length); }
  });
  seqHost.addEventListener("paste", (e) => {
    const text = e.clipboardData?.getData("text") || "";
    const letters = text.replace(/[\s\d>]/g, "").toUpperCase().replace(rec.type === "protein" ? /[^A-Z*]/g : /[^ACGTURYSWKMBDHVN]/g, "");
    if (!letters) return;
    e.preventDefault();
    const at = Math.min(sel.start, sel.end);
    const next = selLength() ? replaceRange(rec, at, at + selLength(), letters) : insertAt(rec, at, letters);
    apply(next, `pasting ${plural(letters.length, "base")}`);
    select(at, at + letters.length);
  });
  seqHost.addEventListener("copy", (e) => {
    const text = selectedSeq();
    if (!text) return;
    e.clipboardData.setData("text/plain", text);
    e.preventDefault();
  });
  seqHost.addEventListener("contextmenu", (e) => {
    if (!rec) return;
    e.preventDefault();
    const n = selLength();
    menu({ x: e.clientX, y: e.clientY }, [
      { label: "Select all", run: () => select(0, rec.seq.length) },
      n && { label: `Copy ${plural(n, "base")}`, run: () => navigator.clipboard?.writeText(selectedSeq()) },
      n && { label: "Copy the other strand", run: () => navigator.clipboard?.writeText(revcomp(selectedSeq())) },
      n && rec.type !== "protein" && { label: "Copy the translation", run: () => navigator.clipboard?.writeText(translate(selectedSeq(), { table: 11 })) },
      "-",
      n && { label: "Make a feature here…", run: addFeature },
      n && { label: "Save the selection to the library…", run: saveSelection },
      n && { label: `Delete ${plural(n, "base")}`, danger: true, run: () => { const at = Math.min(sel.start, sel.end); apply(deleteRange(rec, at, at + n), `deleting ${plural(n, "base")}`); select(at, at); } },
      "-",
      rec.circular && { label: "Start the sequence here", run: () => { apply(setOrigin(rec, sel.start), "moving the origin"); select(0, 0); } },
      { label: "Reverse complement the whole sequence", run: () => { apply(reverseComplement(rec), "reverse complementing"); select(0, 0); } },
    ]);
  });

  // --- the side panel --------------------------------------------------------------------
  const sidePanes = () => (rec?.type === "protein"
    ? { features: "Features", protein: "Protein", find: "Find", about: "About" }
    : { features: "Features", enzymes: "Enzymes", primers: "Primers", guides: "Guides", protein: "Protein", find: "Find", about: "About" });
  function renderSideTabs() {
    fill(sideTabs, Object.entries(sidePanes()).map(([k, label]) => h("button", { type: "button", role: "tab", "aria-selected": String(pane === k),
      onclick: () => { pane = k; pref.set("seq.pane", k); renderSide(); } }, label)));
  }

  function renderSide() {
    if (!rec) return;
    if (!sidePanes()[pane]) pane = "features";
    renderSideTabs();
    if (pane === "features") return renderFeaturePane();
    if (pane === "enzymes") return renderEnzymePane();
    if (pane === "primers") return renderPrimerPane();
    if (pane === "guides") return renderGuidePane();
    if (pane === "protein") return renderProteinPane();
    if (pane === "find") return renderFindPane();
    return renderAboutPane();
  }

  function renderFeaturePane() {
    const list = [...(rec.features || [])].sort((a, b) => a.start - b.start);
    fill(sidePane,
      h("div.se-pane-head",
        h("span.label", plural(list.length, "feature")),
        h("span.se-pane-actions",
          rec.type !== "protein" ? h("button.btn.mini", { type: "button", onclick: annotateDialog }, "Annotate") : null,
          h("button.btn.mini", { type: "button", disabled: !selLength(), onclick: addFeature }, "Add from the selection"))),
      list.length ? h("div.se-feat-list", list.map((f) => h("div.se-feat-row" + (sel.start === f.start && sel.end === f.end ? ".on" : ""), {
        onclick: () => selectFeature(f),
        oncontextmenu: (e) => { e.preventDefault(); menu({ x: e.clientX, y: e.clientY }, featureMenu(f)); } },
      h("span.se-swatch", { style: `background:${colorOfFeature(f)}` }),
      h("div.se-feat-text", h("div.se-feat-name", f.name, f.strand === -1 ? h("small", " ←") : f.strand === 1 ? h("small", " →") : null),
        h("div.se-feat-meta", `${f.type} · ${fmtPos(f.start + 1)}–${fmtPos(f.end)} · ${bp(featureLength(f, rec.seq.length))}`)),
      h("button.icon-btn.mini", { type: "button", "aria-label": `Edit ${f.name}`, onclick: (e) => { e.stopPropagation(); editFeature(f); } }, icon("gear")))))
        : h("p.muted", "No features yet. Select part of the sequence and add one, or import a GenBank file that has them."));
  }
  /**
   * Site-directed mutagenesis of one residue of a CDS.
   *
   * The protein is shown as it is now; pick a residue and what it should become, and the
   * sequence, the new codon and the pair of primers that make the change all follow. The
   * sequence is not touched until the change is applied.
   */
  async function mutateDialog(f) {
    const m = await import("../lib/mutagenesis.js");
    const cds = { start: f.start, end: f.end, strand: f.strand === -1 ? -1 : 1 };
    let codons = [];
    try { codons = m.codonsOf(rec, cds); } catch { codons = []; }
    const residues = codons.filter((c) => c.aa !== "*");
    if (residues.length < 2) return toast(`${f.name} is too short to mutate.`);
    const usage = usageTable();
    let index = 0;
    let want = "";
    const picker = h("select", { onchange: (e) => { index = Number(e.target.value); want = ""; draw(); } },
      residues.map((c) => h("option", { value: String(c.index) }, `${c.aa}${c.index + 1}  (${c.codon})`)));
    const toAa = h("select", { onchange: (e) => { want = e.target.value; draw(); } });
    const result = h("div.se-mut-out");
    let change = null;

    function draw() {
      const here = residues.find((c) => c.index === index);
      fill(toAa, [h("option", { value: "", selected: !want }, "choose…"),
        ...m.AMINO_ACIDS.filter((a) => a !== here.aa).map((a) => h("option", { value: a, selected: a === want },
          a === "*" ? "stop" : `${a} — ${AA_NAME[a] || a}`))]);
      if (!want) { change = null; return fill(result, h("p.muted.se-note", "Choose what it should become.")); }
      try {
        change = m.substitute(rec, cds, index, want, { usage });
        const primers = m.mutagenesisPrimers(change);
        change.primers = primers;
        fill(result,
          h("p.se-mut-head", `${m.describe(change)} · ${change.was} → ${change.codon}`,
            h("small", ` · ${plural(change.changed.length, "base")} changed at ${fmtPos(change.start + 1)}`)),
          h("div.se-mut-primers",
            h("div.se-mut-primer", h("span.label", "Forward"), h("code", primers.forward)),
            h("div.se-mut-primer", h("span.label", "Reverse"), h("code", primers.reverse)),
            h("p.muted.se-note", `${primers.length} bases · ${primers.gc.toFixed(0)}% GC · Tm ${primers.tm.toFixed(1)} °C `
              + "(the QuikChange formula, not a nearest-neighbour one)")),
          primers.warnings.length ? h("div.se-mut-warn", primers.warnings.map((w) => h("p.se-note", w))) : null);
      } catch (err) {
        change = null;
        fill(result, h("p.clone-problem", String(err.message || err)));
      }
    }
    draw();

    dialog({ title: `Change a residue of ${f.name}`, wide: true, cls: "se-mut-dialog", body: h("div.se-mut",
      h("p.muted.se-note", `${plural(residues.length, "residue")}, read ${cds.strand === -1 ? "on the reverse strand" : "forwards"}`
        + `${rec.circular && f.start >= f.end ? ", across the origin" : ""}.`),
      h("div.se-mut-pick", h("label.field", h("span.label", "Residue"), picker),
        h("label.field", h("span.label", "Becomes"), toAa)),
      result), buttons: [
      { label: "Cancel" },
      { label: "Save the primers", run: async () => {
        if (!change) return toast("Choose what the residue should become first.");
        const stem = await ask({ title: "Save the primers", label: "Name them after",
          value: library.nextName(`${rec.name} ${m.describe(change)}`), action: "Save" });
        if (!stem) return false;
        for (const [tag, text] of [["F", change.primers.forward], ["R", change.primers.reverse]]) {
          await library.addSequence({ name: `${stem} ${tag}`, type: "dna", seq: text, circular: false, features: [] },
            { folder: row.folder, origin: `mutagenesis primer for ${rec.name} ${m.describe(change)}` });
        }
        toast(`Saved ${stem} F and ${stem} R`);
        return false;
      } },
      { label: "Make the change", primary: true, run: () => {
        if (!change) return toast("Choose what the residue should become first.");
        apply({ ...rec, seq: change.seq }, m.describe(change));
        select(change.start, change.start + 3);
        toast(`${m.describe(change)} made. The primers are in the dialog's Save button if you still want them.`);
      } }] });
  }

  /**
   * Any change at all: put something in, take something out, or swap one piece for
   * another, with the two primers that make it in a plasmid. The primers point away
   * from each other and amplify the whole circle, which is closed again afterwards, so
   * an insertion or a deletion of any size is as easy as a single base.
   *
   * Nothing is written until it is accepted.
   */
  async function editDialog() {
    const m = await import("../lib/mutagenesis.js");
    const from = Math.min(sel.start, sel.end);
    const to = from + selLength();
    const input = h("input", { type: "text", spellcheck: false, placeholder: "the bases to put there, or nothing to delete",
      value: "" });
    const result = h("div.se-mut-out");
    let change = null;
    let design = null;

    function draw() {
      const text = input.value.toUpperCase().replace(/[^ACGTRYSWKMBDHVN]/g, "");
      try {
        change = m.edit(rec, from, to, text);
        design = m.backToBackPrimers(rec, from, to, text);
      } catch (err) {
        change = null;
        design = null;
        return fill(result, h("p.clone-problem", String(err.message || err)));
      }
      fill(result,
        h("p.se-mut-head", m.describeEdit(change),
          h("small", ` · ${fmtPos(rec.seq.length)} bases become ${fmtPos(change.seq.length)}`)),
        h("div.se-mut-primers",
          h("div.se-mut-primer", h("span.label", "Forward"), h("code", design.forward)),
          h("div.se-mut-primer", h("span.label", "Reverse"), h("code", design.reverse)),
          h("p.muted.se-note", `${design.forward.length} and ${design.reverse.length} bases · annealing parts melt at `
            + `${design.forwardTm.toFixed(1)} and ${design.reverseTm.toFixed(1)} °C `
            + "(nearest-neighbour, the parameters Primer3 is run with here)")),
        h("p.hint", "Amplify the whole plasmid with these two, treat the product with kinase and ligase (DpnI first to "
          + "get rid of the template), and transform."),
        design.warnings.length ? h("div.se-mut-warn", design.warnings.map((w) => h("p.se-note", w))) : null);
    }
    input.addEventListener("input", draw);
    draw();

    dialog({ title: selLength() ? `Change bases ${fmtPos(from + 1)}–${fmtPos(to)}` : `Insert at ${fmtPos(from + 1)}`,
      wide: true, cls: "se-mut-dialog", body: h("div.se-mut",
        h("p.muted.se-note", selLength()
          ? `${plural(selLength(), "base")} selected. Leave the box empty to delete them.`
          : "Nothing is selected, so whatever is typed is inserted here."),
        h("label.field", h("span.label", "Replace with"), input),
        result), buttons: [
        { label: "Cancel" },
        { label: "Save the primers", run: async () => {
          if (!design) return toast("That change cannot be made here.");
          const stem = await ask({ title: "Save the primers", label: "Name them after",
            value: library.nextName(`${rec.name} ${m.describeEdit(change)}`), action: "Save" });
          if (!stem) return false;
          await library.addSequences([["F", design.forward], ["R", design.reverse]].map(([tag, text]) => ({
            name: `${stem} ${tag}`, type: "oligo", seq: text, circular: false, features: [],
            description: `back-to-back primer for ${rec.name}: ${m.describeEdit(change)}` })),
          { folder: row.folder || "Primers", origin: `mutagenesis primer for ${rec.name}`, label: "add mutagenesis primers" });
          toast(`Saved ${stem} F and ${stem} R`);
          return false;
        } },
        { label: "Make the change", primary: true, run: () => {
          if (!change) return toast("That change cannot be made here.");
          // replaceRange moves the features with the letters; the module above only
          // describes the change and designs the primers for it
          apply(replaceRange(rec, from, to, change.replacement), m.describeEdit(change));
          select(change.start, change.end);
          toast(`${m.describeEdit(change)}. The primers are behind the dialog's Save button if you still want them.`);
        } }] });
  }

  /** The codon usage table the codon tools are set to, for picking a codon. */
  function usageTable() {
    const id = pref.get("seq.codonTable", "ecoli");
    const t = CODON_TABLES[id] || Object.values(CODON_TABLES)[0];
    return t ? adaptiveness(t) : null;
  }

  /**
   * Annotate the sequence: fixed elements, tags in the translation, and features of the
   * other sequences in the library. Nothing is written until it is accepted, and every
   * row says where its name came from, because a name without a provenance is a guess.
   */
  async function annotateDialog() {
    const note = toast("Looking…", null, 120000);
    let found = [];
    try {
      const { annotate } = await import("../lib/annotate.js");
      const others = [];
      for (const other of library.sequences) {
        if (other.id === row.id || other.type === "protein" || !(other.features || []).length) continue;
        others.push(await library.fullSequence(other));
      }
      found = annotate(rec, { library: others });
      // one that is already on the map is not news
      found = found.filter((f) => !(rec.features || []).some((x) => Math.min(x.end, f.end) - Math.max(x.start, f.start) > 0.8 * Math.min(x.end - x.start, f.length)));
    } finally { note.remove(); }
    if (!found.length) return toast("Nothing recognised that is not on the map already.");
    const picked = new Set(found);
    const body = h("div.se-annot",
      h("p.muted.se-note", `${plural(found.length, "feature")} recognised. Each one says where its name came from; `
        + "a name taken from another sequence in the library is only as good as that sequence's own annotation."),
      h("div.se-annot-list", found.map((f) => h("label.se-annot-row",
        h("input", { type: "checkbox", checked: true, onchange: (e) => { e.target.checked ? picked.add(f) : picked.delete(f); } }),
        h("span.se-swatch", { style: `background:${f.colour || colorOfFeature(f)}` }),
        h("div.se-feat-text",
          h("div.se-feat-name", f.name, f.strand === -1 ? h("small", " ←") : h("small", " →")),
          h("div.se-feat-meta", `${f.type} · ${fmtPos(f.start + 1)}–${fmtPos(Math.min(f.end, rec.seq.length))} · ${bp(f.length)} · `
            + `${f.from}${f.identity < 1 ? ` · ${(f.identity * 100).toFixed(1)}% identical` : ""}`)),
        f.note ? h("div.se-annot-note", f.note) : null))));
    dialog({ title: "Annotate", wide: true, body, buttons: [
      { label: "Cancel" },
      { label: "Add them", primary: true, run: () => {
        const add = [...picked].map((f) => ({ name: f.name, type: f.type, start: f.start % rec.seq.length,
          end: f.end > rec.seq.length ? f.end - rec.seq.length : f.end, strand: f.strand,
          color: f.colour || undefined, q: { note: `${f.note ? f.note + "; " : ""}found from ${f.from}` } }));
        if (!add.length) return toast("Nothing was ticked.");
        apply({ ...rec, features: [...(rec.features || []), ...add] }, `annotating (${plural(add.length, "feature")})`);
        toast(`${plural(add.length, "feature")} added.`);
      } }] });
  }

  const featureMenu = (f) => [
    { label: "Select it", run: () => selectFeature(f) },
    { label: "Edit…", run: () => editFeature(f) },
    { label: "Save it to the library…", run: () => { select(f.start, f.end, { strand: f.strand === -1 ? -1 : 1 }); saveSelection(f.name); } },
    f.type === "CDS" && rec.type !== "protein" && { label: "Change a residue…", run: () => mutateDialog(f) },
    f.type === "CDS" && { label: "Copy the protein", run: () => {
      const n = featureLength(f, rec.seq.length);
      const s = sliceLen(rec, f.start, n).seq;
      navigator.clipboard?.writeText(translate(f.strand === -1 ? revcomp(s) : s, { table: 11, cds: true, toStop: true }));
    } },
    f.type === "CDS" && { label: "Open as a protein document", run: () => {
      const s = sliceLen(rec, f.start, featureLength(f, rec.seq.length)).seq;
      const dna = f.strand === -1 ? revcomp(s) : s;
      import("./protein.js").then((m) => (rec.type === "protein"
        ? m.openProtein({ name: f.name, seq: s, origin: `from ${rec.name}` })
        : m.openProteinFromCds({ name: f.name, dna, origin: `translated from ${f.name} in ${rec.name}` })));
    } },
    "-",
    { label: "Delete the feature", danger: true, run: () => apply({ ...rec, features: rec.features.filter((x) => x !== f) }, `deleting ${f.name}`) },
  ];

  function featureDialog(f, { title: dlgTitle, action }) {
    const name = h("input", { type: "text", value: f.name || "", spellcheck: false });
    const type = h("select", FEATURE_TYPES.map((t) => h("option", { value: t, selected: t === (f.type || "misc_feature") }, t)));
    const from = h("input", { type: "number", min: 1, max: rec.seq.length, value: String(f.start + 1) });
    const to = h("input", { type: "number", min: 1, max: rec.seq.length, value: String(f.end) });
    const strand = h("select", [["1", "Forward →"], ["-1", "Reverse ←"], ["0", "Both or neither"]].map(([v, l]) => h("option", { value: v, selected: String(f.strand ?? 1) === v }, l)));
    const color = h("input", { type: "color", value: colorOfFeature(f) });
    const note = h("input", { type: "text", value: f.q?.note || "", spellcheck: false });
    dialog({ title: dlgTitle, body: h("div.form-grid",
      h("label.field", h("span.label", "Name"), name),
      h("label.field", h("span.label", "Type"), type),
      h("label.field", h("span.label", "From"), from),
      h("label.field", h("span.label", "To"), to),
      h("label.field", h("span.label", "Strand"), strand),
      h("label.field", h("span.label", "Colour"), color),
      h("label.field.wide", h("span.label", "Note"), note)),
    buttons: [{ label: "Cancel" }, { label: action, primary: true, run: () => {
      const a = Math.max(0, Number(from.value) - 1);
      const b = Math.max(1, Number(to.value));
      if (!(b > a) && !rec.circular) { toast("The end must come after the start."); return false; }
      const next = { ...f, name: name.value.trim() || type.value, type: type.value, start: a, end: b, strand: Number(strand.value),
        color: color.value, q: { ...(f.q || {}), ...(note.value.trim() ? { note: note.value.trim() } : {}) } };
      const features = rec.features.includes(f) ? rec.features.map((x) => (x === f ? next : x)) : [...(rec.features || []), next];
      apply({ ...rec, features }, `${action.toLowerCase()} ${next.name}`);
      select(next.start, next.end, { strand: next.strand === -1 ? -1 : 1 });
    } }] });
  }
  function addFeature() {
    const a = Math.min(sel.start, sel.end);
    featureDialog({ name: "", type: "misc_feature", start: a, end: a + selLength(), strand: sel.strand, q: {} }, { title: "New feature", action: "Add" });
  }
  const editFeature = (f) => featureDialog(f, { title: `Edit ${f.name}`, action: "Save" });

  async function saveSelection(name = "") {
    const n = selLength();
    if (!n) return;
    const piece = sel.end >= sel.start ? slice(rec, sel.start, sel.end) : slice({ ...rec, circular: true }, sel.start, sel.end);
    const text = await ask({ title: "Save the selection", label: "Name", value: library.nextName(name || `${rec.name} ${fmtPos(sel.start + 1)}–${fmtPos(sel.end)}`), action: "Save" });
    if (!text) return;
    const out = sel.strand === -1 ? reverseComplement(piece) : piece;
    const saved = await library.addSequence({ ...out, name: text }, { folder: row.folder, origin: `from ${rec.name}` });
    toast(`Saved ${plural(n, "base")} as ${saved.name}`, { label: "Open it", run: () => app.go(`#/seq/${saved.id}`) });
  }

  function renderEnzymePane() {
    const picked = new Set(enzymes.map((e) => e.name));
    const search = h("input", { type: "search", placeholder: "Find an enzyme", "aria-label": "Find an enzyme" });
    const list = h("div.se-enz-list");
    const renderList = () => {
      const q = search.value.trim().toLowerCase();
      const show = q ? ENZYMES.filter((e) => e.name.toLowerCase().includes(q) || e.site.includes(q.toUpperCase())) : ENZYMES.filter((e) => COMMON_ENZYMES.includes(e.name) || picked.has(e.name));
      fill(list, show.slice(0, 60).map((e) => {
        const n = rec ? findSites(rec.seq, [e], { circular: rec.circular }).length : 0;
        return h("label.se-enz" + (n ? "" : ".none"),
          h("input", { type: "checkbox", checked: picked.has(e.name), onchange: (ev) => {
            if (ev.target.checked) enzymes = [...enzymes, e];
            else enzymes = enzymes.filter((x) => x.name !== e.name);
            pref.set("seq.enzymes", enzymes.map((x) => x.name));
            computeSites();
            renderMap();
            renderRows();
            renderSide();
          } }),
          h("span.se-enz-name", e.name),
          h("span.se-enz-site.mono", e.notation),
          h("span.se-enz-count", n ? `${n}×` : "none"));
      }));
    };
    search.oninput = renderList;
    const cutList = summarize(sites, enzymes).filter((r) => r.count).sort((a, b) => a.enzyme.name.localeCompare(b.enzyme.name));
    const frags = sites.length ? digest(rec.seq.length, sites.map((s) => s.cut), rec.circular) : [];
    fill(sidePane,
      h("div.se-pane-head", h("span.label", "Restriction enzymes"),
        h("span.se-pane-actions",
          h("button.btn.mini", { type: "button", disabled: !enzymes.length, onclick: runGel }, "Gel"),
          h("button.btn.mini", { type: "button", disabled: !sites.length, onclick: () => app.go("#/cloning") }, "Cloning"))),
      search, list,
      cutList.length ? h("div.se-cuts-table",
        h("table.mini-table", h("thead", h("tr", h("th", "Enzyme"), h("th.num", "Cuts"), h("th", "At"))),
          h("tbody", cutList.map((r) => h("tr", h("td", r.enzyme.name), h("td.num", String(r.count)),
            h("td.mono", r.cuts.slice(0, 6).map(fmtPos).join(", ") + (r.cuts.length > 6 ? "…" : ""))))))) : null,
      frags.length > 1 ? h("div.se-frags", h("span.label", `${plural(frags.length, "fragment")} if cut with all of them`),
        h("p.mono.se-frag-sizes", frags.map((f) => bp(f.size)).join(" · "))) : null);
  }

  /** A gel of this sequence: uncut, each enzyme on its own, then all of them together. */
  function runGel() {
    const len = rec.seq.length;
    const cutters = summarize(sites, enzymes).filter((r) => r.count);
    const asFragments = (list, label) => digest(len, list, rec.circular)
      .map((f) => ({ size: f.size, start: f.start, end: f.end, label }));
    const lanes = [
      { name: "Uncut", note: rec.circular ? "An uncut plasmid is supercoiled and runs faster than its length suggests" : "The whole sequence",
        fragments: [{ size: len, start: 0, end: len, label: rec.name }] },
      ...cutters.map((r) => ({ name: r.enzyme.name, note: `${plural(r.count, "cut")}`,
        fragments: asFragments(r.cuts, r.enzyme.name) })),
    ];
    if (cutters.length > 1) {
      lanes.push({ name: cutters.map((r) => r.enzyme.name).join(" + "), note: "All of them together",
        fragments: asFragments(sites.map((s) => s.cut), "all") });
    }
    gelDialog({
      lanes,
      title: `${rec.name} on a gel`,
      base: safeName(),
      sizes: lanes.flatMap((l) => l.fragments.map((f) => f.size)),
      onBand: (band) => {
        const f = band.fragments[0];
        if (f && f.end !== f.start) { select(f.start, f.end); scrollTo(f.start); }
      },
    });
  }

  function renderFindPane() {
    const what = h("input", { type: "text", placeholder: rec.type === "protein" ? "A residue pattern" : "Bases, or IUPAC codes", spellcheck: false });
    const mismatches = h("input", { type: "number", min: 0, max: 5, value: "0" });
    const out = h("div.se-find-out");
    const run = () => {
      try {
        const pattern = rec.type === "protein" ? what.value.trim().toUpperCase() : checkDnaPattern(what.value);
        if (!pattern) return fill(out, "");
        const hits = rec.type === "protein"
          ? [...rec.seq.matchAll(new RegExp(pattern.replace(/X/g, "."), "g"))].map((m) => ({ start: m.index, end: m.index + m[0].length, strand: "+", mismatches: 0 }))
          : findMotif(rec.seq, pattern, { mismatches: Number(mismatches.value) || 0, max: 2000 });
        fill(out, hits.length
          ? [h("p.muted", `${plural(hits.length, "match")}`),
            h("div.se-hit-list", hits.slice(0, 300).map((x) => h("button.se-hit", { type: "button", onclick: () => { select(x.start, x.end, { strand: x.strand === "-" ? -1 : 1 }); scrollTo(x.start); } },
              h("span.mono", fmtPos(x.start + 1)), h("span", x.strand === "-" ? "reverse" : "forward"), x.mismatches ? h("small", `${x.mismatches} off`) : null)))]
          : h("p.muted", "No match."));
      } catch (err) { fill(out, h("p.warn", String(err.message || err))); }
    };
    what.addEventListener("keydown", (e) => { if (e.key === "Enter") run(); });
    const orfs = () => {
      const found = findOrfs(rec.seq, { minLength: 300 });
      fill(out, found.length ? [h("p.muted", `${plural(found.length, "open reading frame")} of 100 codons or more`),
        h("div.se-hit-list", found.slice(0, 200).map((o) => h("button.se-hit", { type: "button", onclick: () => { select(o.start, o.end, { strand: o.strand === "-" ? -1 : 1 }); scrollTo(o.start); } },
          h("span.mono", `${fmtPos(o.start + 1)}–${fmtPos(o.end)}`), h("span", o.strand === "-" ? "reverse" : "forward"), h("small", `${Math.round((o.end - o.start) / 3)} aa`))))]
      : h("p.muted", "No open reading frame of that size."));
    };
    fill(sidePane,
      h("div.se-pane-head", h("span.label", "Find")),
      h("div.se-find-row", what, h("button.btn", { type: "button", onclick: run }, "Find")),
      rec.type !== "protein" ? h("label.field.se-mm", h("span.label", "Allow mismatches"), mismatches) : null,
      rec.type !== "protein" ? h("button.btn.quiet", { type: "button", onclick: orfs }, "List open reading frames") : null,
      out);
  }

  // --- the primer pane -------------------------------------------------------------------
  // The pane keeps its own results, so it is made once and asked to redraw.
  let primers = null;
  function renderPrimerPane() {
    primers ||= primerPane({
      rec: () => rec,
      // a selection across the origin starts where it starts, not at the smaller number
      selection: () => ({ start: sel.end < sel.start ? sel.start : Math.min(sel.start, sel.end),
        end: Math.max(sel.start, sel.end), length: selLength() }),
      selectedSeq,
      select: (a, b, o) => select(a, b, o),
      scrollTo,
      apply,
      folder: () => row.folder,
    });
    fill(sidePane, primers.el);
    primers.render();
  }

  // --- the protein pane ------------------------------------------------------------------
  let proteinPick = "selection";
  let hydroWindow = pref.get("seq.hydroWindow", 9);
  const num = (x, d = 1) => (x == null || !isFinite(x) ? "—" : x.toLocaleString(undefined, { minimumFractionDigits: d, maximumFractionDigits: d }));
  const codingFeatures = () => (rec.features || []).filter((f) => f.type === "CDS" || f.type === "gene");
  const featureSeq = (f) => {
    const s = sliceLen(rec, f.start, featureLength(f, rec.seq.length)).seq;
    return f.strand === -1 ? revcomp(s) : s;
  };

  /** What the protein pane is looking at: the record itself, a coding feature, or the selection. */
  function proteinSource() {
    if (rec.type === "protein") return { seq: rec.seq, label: "the whole sequence", residues: true };
    const f = codingFeatures().find((x) => `${x.start}:${x.end}` === proteinPick);
    if (f) return { seq: translate(featureSeq(f), { table: 11, cds: true, toStop: true }), label: f.name, feature: f };
    if (selLength() >= 3) return { seq: translate(selectedSeq(), { table: 11 }), label: "the selection" };
    return null;
  }

  function renderProteinPane() {
    const cds = rec.type === "protein" ? [] : codingFeatures();
    const picker = rec.type === "protein" ? null : h("select", { "aria-label": "What to measure",
      onchange: (e) => { proteinPick = e.target.value; renderProteinPane(); } },
    h("option", { value: "selection", selected: proteinPick === "selection" }, selLength() >= 3 ? `The selection (${Math.floor(selLength() / 3)} codons)` : "The selection"),
    cds.slice(0, 400).map((f) => h("option", { value: `${f.start}:${f.end}`, selected: proteinPick === `${f.start}:${f.end}` },
      `${f.name} (${Math.round(featureLength(f, rec.seq.length) / 3)} aa)`)));
    const src = proteinSource();
    if (!src || !src.seq) {
      return fill(sidePane, h("div.se-pane-head", h("span.label", "Protein")), picker,
        h("p.muted", cds.length ? "Pick a coding feature, or select at least one codon in the sequence."
          : "Select at least one codon in the sequence, or add a CDS feature to measure its protein."));
    }
    const s = proteinStats(src.seq);
    const stopAt = src.seq.indexOf("*");
    const e = s.extinction;
    const abs = s.absorbance;
    fill(sidePane,
      h("div.se-pane-head", h("span.label", "Protein"),
        rec.type === "protein" ? null : h("button.btn.mini", { type: "button", onclick: () => saveProtein(src) }, "Save to the library"),
        h("button.btn.mini", { type: "button", title: "Tracks, peptides, motifs and a structure file",
          onclick: () => import("./protein.js").then((m) => (rec.type === "protein" && rec.id
            ? app.go(`#/protein/${rec.id}`)
            : m.openProtein({ name: src.feature ? src.label : `${rec.name}${rec.type === "protein" ? "" : " selection"}`, seq: src.seq, origin: `from ${rec.name}` }))) },
        "Open in full")),
      picker,
      stopAt >= 0 && stopAt < src.seq.length - 1
        ? h("p.warn.se-note", `There is a stop codon at residue ${fmtPos(stopAt + 1)}; everything after it is left out.`) : null,
      h("dl.se-about",
        h("dt", "Residues"), h("dd", fmtPos(s.length) + (s.other ? ` (${s.other} unknown)` : "")),
        h("dt", "Mass"), h("dd", `${num(s.mass / 1000, 2)} kDa`, h("small.muted", ` · ${num(s.mass, 1)} Da average, ${num(s.monoisotopic, 2)} monoisotopic`)),
        h("dt", "Isoelectric point"), h("dd", num(s.pI, 2), h("small.muted", " · EMBOSS pK values")),
        h("dt", "Charge at pH 7"), h("dd", `${s.chargeAt7 > 0 ? "+" : ""}${num(s.chargeAt7, 1)}`,
          h("small.muted", ` · ${s.negative} acidic, ${s.positive} basic`)),
        h("dt", "ε at 280 nm"), h("dd", e.hasAromatics
          ? [`${fmtPos(e.reduced)} M⁻¹cm⁻¹`, h("small.muted", e.cystines > e.reduced ? ` · ${fmtPos(e.cystines)} with cystines` : "")]
          : h("span.muted", "no Trp or Tyr: it cannot be measured at 280 nm")),
        e.hasAromatics ? [h("dt", "A₂₈₀ at 1 mg/ml"), h("dd", num(abs.reduced, 3))] : null,
        h("dt", "GRAVY"), h("dd", `${num(s.gravy, 3)} `, h("small.muted", s.gravy > 0 ? "hydrophobic overall" : "hydrophilic overall")),
        h("dt", "Aliphatic index"), h("dd", num(s.aliphatic, 1))),
      h("div.se-pane-head", h("span.label", "Hydropathy"),
        h("select", { "aria-label": "Window", onchange: (ev) => { hydroWindow = Number(ev.target.value); pref.set("seq.hydroWindow", hydroWindow); renderProteinPane(); } },
          [7, 9, 11, 19, 21].map((n) => h("option", { value: String(n), selected: hydroWindow === n }, `${n} residues`)))),
      hydroPlot(src.seq, hydroWindow) || h("p.muted", "The protein is shorter than the window."),
      h("p.muted.se-note", "Kyte & Doolittle; above the line is hydrophobic. A window of 19 marks membrane-spanning stretches, 9 marks surface ones."),
      h("div.se-pane-head", h("span.label", "Composition")),
      h("div.se-aa-grid", [...AMINO_ACIDS].map((aa) => {
        const n = s.counts[aa] || 0;
        return h("div.se-aa" + (n ? "" : ".none"), { title: `${AA_NAME[aa]}: ${n} of ${s.length}` },
          h("b.mono", aa), h("span", String(n)), h("small", s.length ? `${((100 * n) / s.length).toFixed(1)}%` : ""));
      })));
  }

  function hydroPlot(seq, win) {
    const pts = hydropathy(seq, win);
    if (pts.length < 2) return null;
    const W = 320;
    const H = 96;
    const pad = 5;
    const max = 4.6;
    const x = (i) => pad + (i / (pts.length - 1)) * (W - pad * 2);
    const y = (v) => H / 2 - (Math.max(-max, Math.min(max, v)) / max) * (H / 2 - pad);
    const d = pts.map((p, i) => `${i ? "L" : "M"} ${x(i).toFixed(1)} ${y(p.value).toFixed(1)}`).join(" ");
    const svg = svgEl("svg", { viewBox: `0 0 ${W} ${H}`, class: "se-plot", role: "img",
      "aria-label": `Hydropathy over a window of ${win} residues` });
    svg.append(
      svgEl("line", { x1: pad, y1: H / 2, x2: W - pad, y2: H / 2, class: "se-plot-axis" }),
      svgEl("line", { x1: pad, y1: y(1.6), x2: W - pad, y2: y(1.6), class: "se-plot-mark" }),
      svgEl("path", { d, class: "se-plot-line", fill: "none" }));
    const top = pts.reduce((a, b) => (b.value > a.value ? b : a));
    svg.append(svgEl("title", {}, `Most hydrophobic at residue ${fmtPos(top.at)} (${top.value.toFixed(2)})`));
    return svg;
  }

  async function saveProtein(src) {
    const name = await ask({ title: "Save the protein", label: "Name",
      value: library.nextName(src.feature ? `${src.feature.name} protein` : `${rec.name} protein`), action: "Save" });
    if (!name) return;
    const seq = src.seq.replace(/\*.*$/s, "");
    const saved = await library.addSequence({ name, type: "protein", seq, circular: false, features: [] },
      { folder: row.folder, origin: `translated from ${rec.name}` });
    toast(`Saved ${fmtPos(seq.length)} residues as ${saved.name}`, { label: "Open it", run: () => app.go(`#/seq/${saved.id}`) });
  }

  // --- the guide pane --------------------------------------------------------------------
  let guideNuclease = pref.get("seq.nuclease", "spcas9");
  let guideWhere = pref.get("seq.guideWhere", "selection");
  let guideOnlyClean = pref.get("seq.guideClean", false);

  function renderGuidePane() {
    const n = NUCLEASES[guideNuclease];
    const a = Math.min(sel.start, sel.end);
    const inSelection = guideWhere === "selection" && selLength() >= n.guide + n.pam.length;
    const region = inSelection ? [a, a + selLength()] : null;
    let guides = [];
    try {
      guides = findGuides(rec.seq, { nuclease: guideNuclease, circular: rec.circular, region });
    } catch (err) { /* an empty list says it well enough */ }
    const shown = guideOnlyClean ? guides.filter((g) => !g.warnings.length) : guides;
    fill(sidePane,
      h("div.se-pane-head", h("span.label", "CRISPR guides")),
      h("div.form-grid.se-guide-opts",
        h("label.field", h("span.label", "Nuclease"),
          h("select", { onchange: (e) => { guideNuclease = e.target.value; pref.set("seq.nuclease", guideNuclease); renderGuidePane(); } },
            Object.values(NUCLEASES).map((x) => h("option", { value: x.id, selected: x.id === guideNuclease }, `${x.name} · ${x.pam}`)))),
        h("label.field", h("span.label", "Look in"),
          h("select", { onchange: (e) => { guideWhere = e.target.value; pref.set("seq.guideWhere", guideWhere); renderGuidePane(); } },
            h("option", { value: "selection", selected: guideWhere === "selection" }, "The selection"),
            h("option", { value: "all", selected: guideWhere === "all" }, "The whole sequence")))),
      h("p.muted.se-note", n.note),
      guideWhere === "selection" && !inSelection
        ? h("p.muted", `Select at least ${n.guide + n.pam.length} bases, or look in the whole sequence.`)
        : [
          h("div.se-pane-head", h("span.label", plural(shown.length, "guide") + (guides.length > shown.length ? ` of ${guides.length}` : "")),
            h("label.se-check", h("input", { type: "checkbox", checked: guideOnlyClean,
              onchange: (e) => { guideOnlyClean = e.target.checked; pref.set("seq.guideClean", guideOnlyClean); renderGuidePane(); } }),
            h("span", "Only the clean ones"))),
          shown.length ? h("div.se-guide-list", shown.slice(0, 400).map(guideRow)) : h("p.muted", "No guide with that PAM here."),
          shown.length > 400 ? h("p.muted", `Showing the first 400 of ${fmtPos(shown.length)}.`) : null,
        ],
      h("p.muted.se-note", "These are every protospacer next to a PAM, with the checks people make by eye. "
        + "This is not an efficiency prediction: there is no scoring model behind it."));
  }

  function guideRow(g) {
    const dots = Math.round(g.fit * 3);
    const el = h("div.se-guide" + (sel.start === g.start && sel.end === g.end ? ".on" : ""),
      { onclick: () => { select(g.start, Math.min(g.end, rec.seq.length), { strand: g.strand }); scrollTo(g.start); },
        oncontextmenu: (e) => { e.preventDefault(); menu({ x: e.clientX, y: e.clientY }, guideMenu(g)); },
        title: g.warnings.length ? g.warnings.join("\n") : "Nothing against it" },
      h("div.se-guide-seq", h("span.mono.se-guide-spacer", g.spacer), h("span.mono.se-guide-pam", g.pam)),
      h("div.se-guide-meta",
        h("span.mono", fmtPos(g.start + 1)),
        h("span", g.strand === -1 ? "←" : "→"),
        h("span", `GC ${Math.round(g.gc * 100)}%`),
        h("span", { title: "Cuts before this base" }, `cuts ${fmtPos(g.cutAt + 1)}`),
        h("span.se-fit" + (g.warnings.length ? ".warn" : ""), "●".repeat(Math.max(1, dots)) + "○".repeat(3 - Math.max(1, dots))),
        g.warnings.length ? h("span.se-guide-warn", { "aria-label": "Something against it" }, "!") : null),
      h("button.icon-btn.mini", { type: "button", "aria-label": "What to do with this guide",
        onclick: (e) => { e.stopPropagation(); menu(e.currentTarget, guideMenu(g)); } }, icon("gear")));
    return el;
  }

  const guideMenu = (g) => {
    const o = guideOligos(g.spacer);
    return [
      { label: "Copy the spacer", run: () => { navigator.clipboard?.writeText(g.spacer); toast("Spacer copied"); } },
      { label: "Copy the cloning oligos", run: () => {
        navigator.clipboard?.writeText(`${o.top}\n${o.bottom}\n`);
        toast("Two oligos copied", { label: "What are they?", run: () => dialog({ title: "Cloning oligos",
          body: h("div", h("p", o.note), h("p.mono.se-oligo", `top    ${o.top}`), h("p.mono.se-oligo", `bottom ${o.bottom}`)),
          buttons: [{ label: "Close", primary: true }] }) });
      } },
      { label: "Add it as a feature", run: () => {
        const name = `${NUCLEASES[guideNuclease].name} guide ${fmtPos(g.start + 1)}`;
        apply({ ...rec, features: [...(rec.features || []), { name, type: "misc_feature", start: g.start,
          end: Math.min(g.end, rec.seq.length), strand: g.strand, color: "#8064a2",
          q: { note: `spacer ${g.spacer}, PAM ${g.pam}, cuts before ${g.cutAt + 1}` } }] }, `adding ${name}`);
      } },
      "-",
      { label: "Where else could it cut?…", run: () => offTargetDialog(g) },
    ];
  };

  async function offTargetDialog(g) {
    const body = h("div", h("p.muted", "Searching the library…"));
    const dlg = dialog({ title: `Where else ${g.spacer} could cut`, body, buttons: [{ label: "Close", primary: true }] });
    const rows = library.sequences.filter((s) => s.type !== "protein");
    const targets = [];
    let bases = 0;
    for (const r of rows) {
      const full = await library.fullSequence(r);
      targets.push({ name: r.name, seq: full.seq, circular: full.circular });
      bases += full.seq.length;
    }
    const hits = offTargets(g.spacer, targets, { nuclease: guideNuclease });
    const others = hits.filter((x) => x.mismatches > 0 || x.spacer !== g.spacer);
    const exact = hits.filter((x) => x.mismatches === 0).length;
    fill(body,
      h("p", `Searched ${plural(targets.length, "sequence")} in the library, ${bp(bases)} in all, `
        + `for places where this guide differs in at most three bases.`),
      h("p.muted", exact === 1 ? "One exact match: the place the guide came from."
        : exact ? `${exact} exact matches — the guide is not unique among these sequences.` : "No exact match at all."),
      hits.length ? h("table.mini-table",
        h("thead", h("tr", h("th", "Sequence"), h("th.num", "At"), h("th", "Strand"), h("th", "Protospacer"), h("th.num", "Off"), h("th.num", "In the seed"))),
        h("tbody", hits.slice(0, 200).map((x) => h("tr" + (x.mismatches ? "" : ".se-exact"),
          h("td", x.name), h("td.num.mono", fmtPos(x.start + 1)), h("td", x.strand === -1 ? "←" : "→"),
          h("td.mono", [...x.spacer].map((b, i) => h(x.at.includes(i) ? "b.se-mm" : "span", b))),
          h("td.num", String(x.mismatches)), h("td.num", String(x.seed))))))
        : h("p.muted", "Nowhere, not even where the guide came from — that should not happen."),
      h("p.muted.se-note", "Mismatch counting against the sequences in this project only, not a genome-wide search. "
        + "Mismatches in the twelve bases next to the PAM (the seed) matter most."),
      others.length ? null : h("p.muted", "No other site within three mismatches."));
    return dlg;
  }

  // --- codon optimisation ----------------------------------------------------------------
  function optimiseDialog() {
    const whole = !selLength();
    const a = Math.min(sel.start, sel.end);
    const source = whole ? rec.seq : selectedSeq();
    if (source.length < 30 || source.length % 3) {
      return toast(`${whole ? "The sequence" : "The selection"} is ${fmtPos(source.length)} bases: a coding sequence has to be a multiple of three.`);
    }
    const own = codingFeatures().filter((f) => featureLength(f, rec.seq.length) >= 60 && featureLength(f, rec.seq.length) % 3 === 0);
    const tables = { ...CODON_TABLES };
    const host = h("select", Object.entries(tables).map(([k, t]) => h("option", { value: k }, t.label)),
      own.length >= 20 ? h("option", { value: "own" }, `This sequence's own ${own.length} coding features`) : null);
    const avoid = h("input", { type: "text", spellcheck: false, value: enzymes.map((x) => x.site).join(" "),
      placeholder: "GAATTC GGATCC" });
    const maxRun = h("input", { type: "number", min: 3, max: 12, value: "5" });
    const gcMax = h("input", { type: "number", min: 40, max: 90, value: "72" });
    const out = h("div.se-opt-out");
    let result = null;
    const run = () => {
      try {
        const usage = host.value === "own" ? usageFrom(own.map(featureSeq)) : tables[host.value];
        const w = adaptiveness(usage);
        result = optimise(source, w, {
          avoid: avoid.value.split(/[^A-Za-z]+/).filter((x) => x.length >= 4),
          maxRun: Number(maxRun.value) || 5,
          gcMax: Math.min(0.95, Math.max(0.4, Number(gcMax.value) / 100)),
        });
        const rareBefore = rareCodons(source, w).length;
        const rareAfter = rareCodons(result.seq, w).length;
        fill(out,
          h("table.mini-table",
            h("thead", h("tr", h("th", ""), h("th.num", "Now"), h("th.num", "After"))),
            h("tbody",
              h("tr", h("td", "CAI"), h("td.num", num(result.caiBefore, 3)), h("td.num", num(result.caiAfter, 3))),
              h("tr", h("td", "GC"), h("td.num", `${num(result.gcBefore * 100, 1)}%`), h("td.num", `${num(result.gcAfter * 100, 1)}%`)),
              h("tr", h("td", "Rare codons"), h("td.num", fmtPos(rareBefore)), h("td.num", fmtPos(rareAfter))))),
          h("p", `${plural(result.changed, "codon")} changed of ${fmtPos(result.changed + result.kept)}; the protein is the same.`),
          result.notes.length
            ? h("p.warn.se-note", `${plural(result.notes.length, "codon")} could not be written inside the rules: `
              + result.notes.slice(0, 3).map((x) => (x.at == null ? x.why : `${fmtPos(x.at + 1)} (${x.why})`)).join("; ") + ".")
            : h("p.muted.se-note", "Every rule was met."),
          h("p.muted.se-note", `CAI is the codon adaptation index (Sharp & Li 1987) against ${host.value === "own" ? "this sequence's own genes" : tables[host.value].label}. `
            + "A higher one means the codons are the ones the host uses most; it is not a promise of more protein."));
      } catch (err) {
        result = null;
        fill(out, h("p.warn", String(err.message || err)));
      }
    };
    for (const el of [host, avoid, maxRun, gcMax]) el.addEventListener("change", run);
    run();
    dialog({ title: whole ? "Optimise the codons of the whole sequence" : `Optimise the codons of ${fmtPos(source.length / 3)} codons`,
      body: h("div.se-opt",
        h("div.form-grid",
          h("label.field.wide", h("span.label", "Host"), host),
          h("label.field.wide", h("span.label", "Keep these sequences out"), avoid),
          h("label.field", h("span.label", "Longest run of one base"), maxRun),
          h("label.field", h("span.label", "Most GC over 50 bases (%)"), gcMax)),
        out),
      buttons: [
        { label: "Cancel" },
        { label: "Save as a new sequence", run: () => {
          if (!result) return false;
          saveOptimised(result);
        } },
        { label: whole ? "Replace the sequence" : "Replace the selection", primary: true, run: () => {
          if (!result) return false;
          if (whole) apply({ ...rec, seq: result.seq }, "optimising the codons");
          else {
            const text = sel.strand === -1 ? revcomp(result.seq) : result.seq;
            apply(replaceRange(rec, a, a + selLength(), text), "optimising the codons");
          }
        } }] });
  }

  async function saveOptimised(result) {
    const name = await ask({ title: "Save the optimised sequence", label: "Name",
      value: library.nextName(`${rec.name} optimised`), action: "Save" });
    if (!name) return;
    const saved = await library.addSequence({ name, type: "dna", seq: result.seq, circular: false, features: [] },
      { folder: row.folder, origin: `codon-optimised from ${rec.name}` });
    toast(`Saved ${bp(result.seq.length)} as ${saved.name}`, { label: "Open it", run: () => app.go(`#/seq/${saved.id}`) });
  }

  // --- the map as a figure ---------------------------------------------------------------
  async function mapFigure() {
    const svg = mapHost.querySelector("svg");
    if (!svg) return toast("There is no map to save.");
    const { saveFigure } = await import("../ui/figure.js");
    const vb = (svg.getAttribute("viewBox") || "").split(/[\s,]+/).map(Number);
    const drawnW = vb[2] || svg.getBoundingClientRect().width || 600;
    saveFigure({
      key: "map",
      name: `${safeName()}-map`,
      title: rec.name || "",
      render: () => mapHost.querySelector("svg"),
      // a linear map runs left to right, so a scale bar means something there
      scale: rec.circular ? null : { perPx: rec.seq.length / drawnW, unit: "bp" },
    });
  }
  async function exportMap(kind) {
    const svg = mapHost.querySelector("svg");
    if (!svg) return toast("There is no map to save.");
    if (kind === "svg") return download(`${safeName()}-map.svg`, inLightTheme(() => svgToString(svg)));
    try {
      const png = await svgToPng(svg, { scale: 3 });
      if (!png) throw new Error("The browser gave back no image.");
      download(`${safeName()}-map.png`, png);
    } catch (err) { toast(`The map could not be turned into a PNG: ${err.message || err}`); }
  }

  /**
   * Where a construct came from: what went into it, by which method, and when. Written
   * by the cloning bench when the product is added to the library, so a plasmid can still
   * say what it is made of years later.
   */
  function constructionBlock(entry) {
    const lines = lineageLines(entry);
    if (!lines.length) return null;
    return h("div.se-lineage",
      h("span.label", "Made from"),
      h("pre.mono.clone-lineage", lines.join("\n")),
      entry.primers?.length
        ? h("p.hint", `${plural(entry.primers.length, "primer")}: ${entry.primers.map((p) => p.name || p.seq).join(", ")}.`)
        : null,
      h("p.hint", `Recorded ${new Date(entry.made).toLocaleDateString()}${entry.note ? ` · ${entry.note}` : ""}.`));
  }

  function renderAboutPane() {
    const c = rec.type === "protein" ? null : composition(rec.seq);
    const desc = h("textarea", { rows: 3, spellcheck: true, value: rec.description || "" });
    desc.addEventListener("change", () => { rec = { ...rec, description: desc.value.trim() }; dirty = true; save(); });
    const folderInput = h("input", { type: "text", value: row.folder || "", spellcheck: false, placeholder: "none" });
    folderInput.addEventListener("change", () => library.updateSequence(row.id, { folder: folderInput.value.trim() }));
    fill(sidePane,
      h("div.se-pane-head", h("span.label", "About this sequence")),
      h("dl.se-about",
        h("dt", "Length"), h("dd", rec.type === "protein" ? `${fmtPos(rec.seq.length)} residues` : bp(rec.seq.length)),
        h("dt", "Form"), h("dd", rec.type === "protein" ? "Protein" : rec.circular ? "Circular" : "Linear"),
        c ? [h("dt", "GC"), h("dd", `${(c.gc * 100).toFixed(1)}%`)] : null,
        c && c.other ? [h("dt", "Not A, C, G or T"), h("dd", fmtPos(c.other))] : null,
        h("dt", "Features"), h("dd", String((rec.features || []).length)),
        row.origin ? [h("dt", "From"), h("dd", row.origin)] : null,
        h("dt", "Changed"), h("dd", new Date(row.modified).toLocaleString())),
      row.construction ? constructionBlock(row.construction) : null,
      h("label.field", h("span.label", "Description"), desc),
      h("label.field", h("span.label", "Folder"), folderInput));
  }

  // --- the top bar -----------------------------------------------------------------------
  function renderChips() {
    fill(chips,
      h("span.tag", rec?.type === "protein" ? "Protein" : rec?.circular ? "Circular" : "Linear"),
      h("span.tag", rec ? (rec.type === "protein" ? `${fmtPos(rec.seq.length)} aa` : bp(rec.seq.length)) : ""),
      selLength() ? h("span.tag.group", `${fmtPos(selLength())} selected`) : null,
      dirty ? h("span.tag", "Saving…") : null);
  }
  function renderActions() {
    fill(actions,
      h("button.btn", { type: "button", disabled: !hist?.canUndo, title: "Undo", onclick: undo }, "Undo"),
      h("button.btn", { type: "button", disabled: !hist?.canRedo, title: "Redo", onclick: redo }, "Redo"),
      h("button.btn", { type: "button", onclick: (e) => menu(e.currentTarget, [
        { label: "Linear", checked: !rec.circular, run: () => apply({ ...rec, circular: false }, "making it linear") },
        { label: "Circular", checked: !!rec.circular, run: () => apply({ ...rec, circular: true }, "closing the circle") },
        "-",
        { label: "Show the other strand", checked: showComplement, run: () => { showComplement = !showComplement; pref.set("seq.complement", showComplement); rowHeight = 0; renderRows(); } },
        { label: "Show the translation of coding features", checked: showTranslation, run: () => { showTranslation = !showTranslation; pref.set("seq.translation", showTranslation); rowHeight = 0; renderRows(); } },
        "-",
        ...[30, 60, 90, 120].map((n) => ({ label: `${n} bases a line`, checked: wrap === n, run: () => { wrap = n; pref.set("seq.wrap", n); renderRows(); } })),
      ]) }, "View"),
      h("button.btn", { type: "button", onclick: (e) => menu(e.currentTarget, [
        { label: "Reverse complement", run: () => { apply(reverseComplement(rec), "reverse complementing"); select(0, 0); } },
        { label: "Start the sequence at the selection", disabled: !rec.circular || !sel.start, run: () => { apply(setOrigin(rec, sel.start), "moving the origin"); select(0, 0); } },
        { label: "Keep only the selection", disabled: !selLength(), run: () => {
          const a = Math.min(sel.start, sel.end);
          apply({ ...slice(rec, a, a + selLength()), name: rec.name, description: rec.description }, "keeping the selection");
          select(0, 0);
        } },
        "-",
        rec.type !== "protein" && { label: selLength() ? "Optimise the codons of the selection…" : "Optimise the codons…", run: optimiseDialog },
        rec.type !== "protein" && { label: selLength() ? "Design primers around the selection" : "Design primers", run: () => { pane = "primers"; pref.set("seq.pane", "primers"); renderSide(); } },
        rec.type !== "protein" && { label: "Find CRISPR guides", run: () => { pane = "guides"; pref.set("seq.pane", "guides"); renderSide(); } },
        rec.type !== "protein" && { label: selLength() ? "Change the selection…" : "Insert, delete or replace…", run: editDialog },
        { label: "Measure the protein", run: () => { pane = "protein"; pref.set("seq.pane", "protein"); renderSide(); } },
        "-",
        { label: "Use in cloning", run: () => { app.cloningPick = [row.id]; app.go("#/cloning"); } },
        { label: "Align with another sequence", run: () => { app.alignPick = [row.id]; app.go("#/align"); } },
        { label: selLength() ? "Find the selection elsewhere" : "Find this sequence elsewhere",
          run: () => { app.findQuery = { text: selLength() ? selectedSeq() : rec.seq, name: selLength() ? `${rec.name} ${sel.start + 1}–${sel.end}` : rec.name };
            app.findRunNow = true; app.go("#/find"); } },
        { label: "Save the selection as a primer…", disabled: !selLength() || selLength() > 120, run: () => saveSelection(`${rec.name} primer`) },
      ]) }, "Edit"),
      h("button.btn", { type: "button", onclick: (e) => menu(e.currentTarget, [
        { label: "GenBank (.gb)", run: () => download(`${safeName()}.gb`, toGenbank(rec)) },
        { label: "FASTA (.fasta)", run: () => download(`${safeName()}.fasta`, toFasta(rec)) },
        selLength() && { label: "The selection as FASTA", run: () => download(`${safeName()}-selection.fasta`, `>${rec.name} ${sel.start + 1}-${sel.end}\n${selectedSeq()}\n`) },
        rec.type !== "protein" && { label: "The translation of the selection", disabled: !selLength(), run: () => download(`${safeName()}-protein.fasta`, `>${rec.name} translated\n${translate(selectedSeq(), { table: 11 })}\n`) },
        "-",
        { label: "Save figure…", run: mapFigure },
        { label: "The map as an SVG (for a figure)", run: () => exportMap("svg") },
        { label: "The map as a PNG (300 dpi)", run: () => exportMap("png") },
      ]) }, "Save as"),
      h("button.btn.primary", { type: "button", onclick: () => app.go("#/library") }, "Library"));
  }
  const safeName = () => (rec?.name || "sequence").replace(/[^\w.() -]+/g, "_");

  function renderStatus() {
    const n = selLength();
    const a = Math.min(sel.start, sel.end);
    const text = n
      ? `${fmtPos(a + 1)}–${fmtPos(a + n)} · ${rec.type === "protein" ? `${fmtPos(n)} residues` : `${bp(n)}${n >= 3 ? ` · ${plural(Math.floor(n / 3), "codon")}` : ""}`}${rec.type !== "protein" ? ` · GC ${(composition(selectedSeq()).gc * 100).toFixed(1)}%` : ""}${sel.strand === -1 ? " · reverse strand" : ""}`
      : `Position ${fmtPos(sel.start + 1)} of ${fmtPos(rec.seq.length)}`;
    fill(ruler, h("span", text), n && rec.type !== "protein" ? h("span.mono.se-status-seq", (selectedSeq().length > 48 ? selectedSeq().slice(0, 45) + "…" : selectedSeq())) : null);
  }

  function computeSites() {
    sites = rec && enzymes.length && rec.type !== "protein" ? findSites(rec.seq, enzymes, { circular: rec.circular }) : [];
  }

  function renderAll() {
    if (!rec) return;
    title.value = rec.name;
    computeSites();
    renderChips();
    renderActions();
    renderMap();
    renderRows();
    renderStatus();
    renderSide();
  }

  const off = library.subscribe(() => {
    const again = library.sequences.find((s) => s.id === row.id);
    if (!again) return app.go("#/library");
    if (rec && again.name !== rec.name) { rec = { ...rec, name: again.name }; title.value = again.name; }
  });

  return { update: () => { if (rec) { renderChips(); renderActions(); } }, closed: off,
    primaryLabel: () => "Add a feature", primary: () => (selLength() ? addFeature() : toast("Select part of the sequence first.")) };
}
