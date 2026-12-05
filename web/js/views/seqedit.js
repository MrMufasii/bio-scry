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
    if (mod && e.key.toLowerCase() === "c") return; // the browser's own copy, from the selection below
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
  const SIDE = { features: "Features", enzymes: "Enzymes", find: "Find", about: "About" };
  function renderSideTabs() {
    fill(sideTabs, Object.entries(SIDE).map(([k, label]) => h("button", { type: "button", role: "tab", "aria-selected": String(pane === k),
      onclick: () => { pane = k; pref.set("seq.pane", k); renderSide(); } }, label)));
  }

  function renderSide() {
    if (!rec) return;
    renderSideTabs();
    if (pane === "features") return renderFeaturePane();
    if (pane === "enzymes") return renderEnzymePane();
    if (pane === "find") return renderFindPane();
    return renderAboutPane();
  }

  function renderFeaturePane() {
    const list = [...(rec.features || [])].sort((a, b) => a.start - b.start);
    fill(sidePane,
      h("div.se-pane-head",
        h("span.label", plural(list.length, "feature")),
        h("button.btn.mini", { type: "button", disabled: !selLength(), onclick: addFeature }, "Add from the selection")),
      list.length ? h("div.se-feat-list", list.map((f) => h("div.se-feat-row" + (sel.start === f.start && sel.end === f.end ? ".on" : ""), {
        onclick: () => selectFeature(f),
        oncontextmenu: (e) => { e.preventDefault(); menu({ x: e.clientX, y: e.clientY }, featureMenu(f)); } },
      h("span.se-swatch", { style: `background:${colorOfFeature(f)}` }),
      h("div.se-feat-text", h("div.se-feat-name", f.name, f.strand === -1 ? h("small", " ←") : f.strand === 1 ? h("small", " →") : null),
        h("div.se-feat-meta", `${f.type} · ${fmtPos(f.start + 1)}–${fmtPos(f.end)} · ${bp(featureLength(f, rec.seq.length))}`)),
      h("button.icon-btn.mini", { type: "button", "aria-label": `Edit ${f.name}`, onclick: (e) => { e.stopPropagation(); editFeature(f); } }, icon("gear")))))
        : h("p.muted", "No features yet. Select part of the sequence and add one, or import a GenBank file that has them."));
  }
  const featureMenu = (f) => [
    { label: "Select it", run: () => selectFeature(f) },
    { label: "Edit…", run: () => editFeature(f) },
    { label: "Save it to the library…", run: () => { select(f.start, f.end, { strand: f.strand === -1 ? -1 : 1 }); saveSelection(f.name); } },
    f.type === "CDS" && { label: "Copy the protein", run: () => {
      const n = featureLength(f, rec.seq.length);
      const s = sliceLen(rec, f.start, n).seq;
      navigator.clipboard?.writeText(translate(f.strand === -1 ? revcomp(s) : s, { table: 11, cds: true, toStop: true }));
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
        h("button.btn.mini", { type: "button", disabled: !sites.length, onclick: () => app.go("#/cloning") }, "Cloning")),
      search, list,
      cutList.length ? h("div.se-cuts-table",
        h("table.mini-table", h("thead", h("tr", h("th", "Enzyme"), h("th.num", "Cuts"), h("th", "At"))),
          h("tbody", cutList.map((r) => h("tr", h("td", r.enzyme.name), h("td.num", String(r.count)),
            h("td.mono", r.cuts.slice(0, 6).map(fmtPos).join(", ") + (r.cuts.length > 6 ? "…" : ""))))))) : null,
      frags.length > 1 ? h("div.se-frags", h("span.label", `${plural(frags.length, "fragment")} if cut with all of them`),
        h("p.mono.se-frag-sizes", frags.map((f) => bp(f.size)).join(" · "))) : null);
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
        { label: "Use in cloning", run: () => { app.cloningPick = [row.id]; app.go("#/cloning"); } },
        { label: "Align with another sequence", run: () => { app.alignPick = [row.id]; app.go("#/align"); } },
        { label: "Save the selection as a primer…", disabled: !selLength() || selLength() > 120, run: () => saveSelection(`${rec.name} primer`) },
      ]) }, "Edit"),
      h("button.btn", { type: "button", onclick: (e) => menu(e.currentTarget, [
        { label: "GenBank (.gb)", run: () => download(`${safeName()}.gb`, toGenbank(rec)) },
        { label: "FASTA (.fasta)", run: () => download(`${safeName()}.fasta`, toFasta(rec)) },
        selLength() && { label: "The selection as FASTA", run: () => download(`${safeName()}-selection.fasta`, `>${rec.name} ${sel.start + 1}-${sel.end}\n${selectedSeq()}\n`) },
        rec.type !== "protein" && { label: "The translation of the selection", disabled: !selLength(), run: () => download(`${safeName()}-protein.fasta`, `>${rec.name} translated\n${translate(selectedSeq(), { table: 11 })}\n`) },
      ]) }, "Save as"),
      h("button.btn.primary", { type: "button", onclick: () => app.go("#/library") }, "Library"));
  }
  const safeName = () => (rec?.name || "sequence").replace(/[^\w.() -]+/g, "_");

  function renderStatus() {
    const n = selLength();
    const a = Math.min(sel.start, sel.end);
    const text = n
      ? `${fmtPos(a + 1)}–${fmtPos(a + n)} · ${rec.type === "protein" ? `${fmtPos(n)} residues` : `${bp(n)}${n >= 3 ? ` · ${Math.floor(n / 3)} codons` : ""}`}${rec.type !== "protein" ? ` · GC ${(composition(selectedSeq()).gc * 100).toFixed(1)}%` : ""}${sel.strand === -1 ? " · reverse strand" : ""}`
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
