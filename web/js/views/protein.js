// The Protein document: everything about one protein chain in one place, the way a
// protein workbench shows it. Tracks run along the sequence in one zoomable view, so
// a range picked anywhere (a track, a peptide, a motif, the structure) is the same
// range everywhere; the tables under them are the same selection in rows.
//
// What the numbers are: see lib/protein.js (mass, pI, extinction, GRAVY, aliphatic
// index) and lib/protein-analysis.js (hydropathy and the other scales, Chou-Fasman
// propensities, FoldIndex disorder, the membrane and signal rules, antigenicity and
// surface indices, protease digests, PROSITE-style patterns, the helical wheel).
// Every method names its paper there.
//
// Not here: structure prediction. Folding a chain to useful accuracy needs a large
// model and far more memory than a browser on an ordinary computer has, so the
// Structure tab reads a file you already have instead.
import { h, fill, icon, download, toast, pref, plural } from "../ui/dom.js";
import { menu, ask, dialog } from "../ui/overlay.js";
import { dataTable } from "../ui/table.js";
import { app } from "../ui/ctx.js";
import * as library from "../core/library.js";
import { translate } from "../browser/seqtools.js";
import { readSequenceFile } from "../lib/seqio.js";
import { svgToString, svgToPng, inLightTheme } from "../lib/svgexport.js";
import { proteinStats, cleanProtein, KD, AA_NAME } from "../lib/protein.js";
import { SCALES, profile, eminiProfile, antigenicIndex, foldIndex, membraneSegments, signalPeptide,
  digest, PROTEASES, MOTIFS, findPattern, prositeToRegex, helicalWheel, mz,
  instabilityIndex, pIBjellqvist, chargeBjellqvist } from "../lib/protein-analysis.js";
import { readStructure, looksLikeStructure, mainChain } from "../lib/structure.js";
import { structureViewer, STYLES, COLOURINGS, viewerLegend, PICK } from "./protein-3d.js";

const NS = "http://www.w3.org/2000/svg";
const svgEl = (tag, attrs = {}, text) => {
  const e = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) if (v != null) e.setAttribute(k, v);
  if (text != null) e.textContent = text;
  return e;
};

// Documents opened from somewhere else (a paste, a translation, a dropped file) wait
// here until the route for them is shown. A library sequence needs no entry: its key
// is its id.
const pending = new Map();
let counter = 0;

/**
 * Open a protein in its own document, from anywhere in the app. `seq` is the residues;
 * `name` is what to call it. Returns the hash it opened.
 * Other views call this instead of this file being edited into them.
 */
export function openProtein({ name = "Protein", seq = "", origin = "", structure = null } = {}) {
  const key = "p" + (++counter).toString(36);
  pending.set(key, { name, seq: cleanProtein(seq), origin, structure });
  const hash = "#/protein/" + key;
  app.go ? app.go(hash) : (location.hash = hash);
  return hash;
}

/** Open the protein a coding sequence makes. `dna` is the coding strand, 5' to 3'. */
export function openProteinFromCds({ name = "Protein", dna = "", table = 11, origin = "" } = {}) {
  const aa = translate(String(dna).toUpperCase(), { table, cds: true, toStop: true });
  return openProtein({ name, seq: aa, origin: origin || "translated from a coding sequence" });
}

/** Is this route key something we can open? (app.js asks before making a tab.) */
export function proteinKnown(key) {
  return !key || pending.has(key) || library.sequences.some((s) => s.id === key);
}
/** The tab's title. */
export function proteinTitle(key) {
  if (pending.has(key)) return pending.get(key).name;
  const row = library.sequences.find((s) => s.id === key);
  return row ? row.name : "Protein";
}

const TRACKS = [
  { id: "hydro", label: "Hydropathy", h: 60 },
  { id: "struct", label: "Structure propensity", h: 60 },
  { id: "disorder", label: "Disorder", h: 48 },
  { id: "antigen", label: "Antigenic index", h: 48 },
  { id: "kolaskar", label: "Antigenicity (Kolaskar)", h: 44 },
  { id: "emini", label: "Surface (Emini)", h: 44 },
  { id: "motifs", label: "Motifs", h: 26 },
  { id: "peptides", label: "Peptides", h: 26 },
];

export function proteinView(main, route) {
  // --- what is open --------------------------------------------------------------------
  let name = "Protein";
  let seq = "";
  let origin = "";
  let row = null;                       // the library record, when it came from there
  let structure = null;                 // a read PDB/mmCIF file
  let viewer = null;
  let sel = null;                       // { from, to } 1-based inclusive
  let scale = pref.get("protein.scale", 6);       // pixels a residue
  const shown = new Set(pref.get("protein.tracks", TRACKS.map((t) => t.id)));
  let hydroScale = pref.get("protein.hydroScale", "kd");
  let hydroWindow = pref.get("protein.hydroWindow", 9);
  let disorderWindow = pref.get("protein.disorderWindow", 51);
  let protease = pref.get("protein.protease", "trypsin");
  let missed = pref.get("protein.missed", 0);
  let minPeptide = pref.get("protein.minPeptide", 1);
  let motifPicks = new Set(pref.get("protein.motifs", ["nglyc"]));
  let userPattern = pref.get("protein.pattern", "");
  let tab = pref.get("protein.tab", "summary");
  let wheelFrom = 1;

  let stats = null;
  let peptides = [];
  let motifHits = [];
  let membrane = [];
  let signal = null;
  let pepTable = null;
  let motifTable = null;

  // --- the frame -----------------------------------------------------------------------
  const sub = h("p.step-sub");
  const actions = h("div.toolbar");
  const tracksHost = h("div.pr-tracks", { tabIndex: 0, "aria-label": "Analysis tracks" });
  const trackBar = h("div.pr-trackbar");
  const panelTabs = h("div.seg.pr-tabs", { role: "tablist" });
  const panel = h("div.pr-panel");
  const head = h("div.doc-head", h("div", h("h1.pr-title", "Protein"), sub), actions);
  const body = h("div.pr-body", h("section.pr-top", trackBar, tracksHost), h("section.pr-bottom", panelTabs, panel));
  fill(main, head, body);

  // ctrl- or cmd-wheel zooms the tracks; Escape clears the selection; + and - zoom
  tracksHost.addEventListener("wheel", (e) => {
    if (!(e.ctrlKey || e.metaKey) || !seq.length) return;
    e.preventDefault();
    setScale(scale * (e.deltaY < 0 ? 1.25 : 0.8));
  }, { passive: false });
  tracksHost.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && sel) { select(null); e.preventDefault(); }
    else if (e.key === "+" || e.key === "=") { setScale(scale * 1.6); e.preventDefault(); }
    else if (e.key === "-") { setScale(scale / 1.6); e.preventDefault(); }
  });

  // dropping a file anywhere in the document opens it
  main.addEventListener("dragover", (e) => { e.preventDefault(); main.classList.add("pr-drop"); });
  main.addEventListener("dragleave", (e) => { if (e.target === main) main.classList.remove("pr-drop"); });
  main.addEventListener("drop", (e) => {
    e.preventDefault();
    main.classList.remove("pr-drop");
    const files = [...(e.dataTransfer?.files || [])];
    if (files.length) takeFiles(files);
  });

  function recompute() {
    stats = seq ? proteinStats(seq) : null;
    if (stats) {
      stats.pIExpasy = pIBjellqvist(seq);
      stats.instability = instabilityIndex(seq);
    }
    peptides = seq ? digest(seq, { enzyme: protease, missed, minLength: minPeptide }) : [];
    motifHits = [];
    for (const m of MOTIFS) {
      if (!motifPicks.has(m.id)) continue;
      for (const hit of findPattern(seq, m.pattern) || []) motifHits.push({ ...hit, label: m.label, pattern: m.pattern, note: m.note });
    }
    if (userPattern.trim()) {
      const hits = findPattern(seq, userPattern.trim());
      for (const hit of hits || []) motifHits.push({ ...hit, label: "Your pattern", pattern: userPattern.trim(), note: "" });
    }
    motifHits.sort((a, b) => a.start - b.start || a.end - b.end);
    membrane = seq ? membraneSegments(seq) : [];
    signal = seq ? signalPeptide(seq) : null;
  }

  // --- selection, shared by everything ---------------------------------------------------
  function select(from, to, { fromTable = "", live = false } = {}) {
    if (from == null) sel = null;
    else {
      const a = Math.max(1, Math.min(seq.length, Math.round(from)));
      const b = Math.max(1, Math.min(seq.length, Math.round(to ?? from)));
      sel = { from: Math.min(a, b), to: Math.max(a, b) };
      wheelFrom = sel.from;
    }
    drawSelection();
    if (live) return;                    // mid-drag: the panel follows when the button is let go
    if (viewer && structure) viewer.setSelection(selectedResidueKeys());
    if (tab === "structure") return;
    // a range picked on the tracks shows its first peptide or motif in the table
    const table = tab === "peptides" ? pepTable : tab === "motifs" ? motifTable : null;
    if (table && !fromTable && panel.contains(table.el)) {
      const list = tab === "peptides" ? peptides : motifHits;
      const hit = sel && list.find((r) => r.start <= sel.to && r.end >= sel.from && !r.missed);
      if (hit) table.reveal(hit);
      return;
    }
    renderPanel(fromTable);
  }
  function selectedResidueKeys() {
    if (!sel || !structure) return [];
    const chain = structure.viewChain || mainChain(structure);
    if (!chain) return [];
    const off = structure.offset || 0;      // where the document's residue 1 sits in the chain
    return chain.polymer.filter((r) => r.index + 1 + off >= sel.from && r.index + 1 + off <= sel.to).map((r) => r.key);
  }

  // --- the tracks ------------------------------------------------------------------------
  let fitted = false;
  function trackWidth() {
    return Math.max(320, Math.round(seq.length * scale) + 2);
  }
  /** One profile as a polyline, thinned to about a point a pixel. */
  function plotLine(list, { x0, y0, hh, lo, hi, cls }) {
    if (!list.length) return null;
    const span = hi - lo || 1;
    const stepBy = Math.max(1, Math.floor(list.length / Math.max(1, trackWidth())));
    const pts = [];
    for (let i = 0; i < list.length; i += stepBy) {
      const p = list[i];
      pts.push(`${(x0 + (p.at - 0.5) * scale).toFixed(1)},${(y0 + hh - ((p.value - lo) / span) * hh).toFixed(1)}`);
    }
    return svgEl("polyline", { points: pts.join(" "), class: "pr-line " + cls, fill: "none" });
  }
  function rangeOf(list) {
    let lo = Infinity;
    let hi = -Infinity;
    for (const p of list) { if (p.value < lo) lo = p.value; if (p.value > hi) hi = p.value; }
    if (!Number.isFinite(lo)) return [0, 1];
    if (hi - lo < 1e-9) { lo -= 0.5; hi += 0.5; }
    return [lo, hi];
  }

  let svg = null;
  function drawTracks() {
    if (!seq.length) {
      fill(tracksHost, emptyBox());
      fill(trackBar);
      return;
    }
    if (!fitted && tracksHost.clientWidth > 0) {
      fitted = true;
      const fit = (tracksHost.clientWidth - 4) / seq.length;
      if (seq.length * scale < tracksHost.clientWidth - 4) scale = Math.min(16, fit);
    }
    const W = trackWidth();
    const L = 0;
    const rows = TRACKS.filter((t) => shown.has(t.id));
    const letters = scale >= 8 && seq.length <= 3000;
    const rulerH = 18;
    const lettersH = letters ? 16 : 0;
    const featureH = 20;
    const nameH = 16;                    // room for a track's name above it
    let y = rulerH + lettersH + nameH + featureH + 4 + nameH;
    const placed = rows.map((t) => { const at = y; y += t.h + nameH + 4; return { ...t, y: at }; });
    const H = y + 6;
    svg = svgEl("svg", { viewBox: `0 0 ${W} ${H}`, width: W, height: H, class: "pr-svg", role: "img",
      "aria-label": "Analysis tracks along the protein" });

    // the ruler
    const every = scale >= 8 ? 10 : scale >= 3 ? 25 : scale >= 1 ? 50 : 200;
    for (let p = every; p <= seq.length; p += every) {
      const x = L + (p - 0.5) * scale;
      svg.append(svgEl("line", { x1: x, x2: x, y1: rulerH - 4, y2: rulerH, class: "pr-tick" }),
        svgEl("text", { x, y: rulerH - 6, class: "pr-pos", "text-anchor": "middle" }, String(p)));
    }
    // the residues, when there is room
    if (letters) {
      for (let i = 0; i < seq.length; i++) {
        svg.append(svgEl("text", { x: L + (i + 0.5) * scale, y: rulerH + 12, class: "pr-aa", "text-anchor": "middle" }, seq[i]));
      }
    }
    // signal peptide and membrane helices
    const fy = rulerH + lettersH + nameH;
    svg.append(svgEl("text", { x: 2, y: fy - 4, class: "pr-track-name" },
      "Rule-based estimates: signal peptide (von Heijne 1985), membrane helices (Kyte & Doolittle 1982)"));
    svg.append(svgEl("rect", { x: L, y: fy, width: W - L, height: featureH - 6, class: "pr-track-bg" }));
    if (!signal?.found && !membrane.length) svg.append(svgEl("text", { x: L + 4, y: fy + 10, class: "pr-axis" }, "none found"));
    if (signal?.found) {
      svg.append(box(L, fy, 1, signal.cleavage, featureH - 6, "pr-signal", `Signal peptide by the von Heijne rule, cut after residue ${signal.cleavage}. A rule-based estimate.`));
    }
    for (const m of membrane) {
      svg.append(box(L, fy, m.start, m.end, featureH - 6, "pr-tm", `Possible membrane helix ${m.start}-${m.end}: mean Kyte-Doolittle over 1.6 across a window of 19. A rule of thumb, not a prediction.`));
    }

    for (const t of placed) {
      const name = svgEl("text", { x: 2, y: t.y - 4, class: "pr-track-name" }, trackLabel(t.id));
      if (t.id === "struct") {
        for (const [word, cls] of [["helix", "s1"], ["sheet", "s2"], ["turn", "s3"]]) {
          name.append(svgEl("tspan", { class: "pr-key-" + cls, dx: 8 }, "\u25A0 " + word));
        }
      }
      svg.append(name);
      svg.append(svgEl("rect", { x: L, y: t.y, width: W - L, height: t.h, class: "pr-track-bg" }));
      drawTrack(t, L, W);
    }
    // the selection, over everything
    selRect = svgEl("rect", { y: 0, height: H, class: "pr-sel" });
    svg.append(selRect);
    fill(tracksHost, svg);
    fill(trackBar, trackControls());
    drawSelection();
    bindTrackPointer(L);
  }
  /** Move the selection band and its note, without drawing the tracks again. */
  let selRect = null;
  let selNote = null;
  function drawSelection() {
    if (selRect) {
      selRect.style.display = sel ? "" : "none";
      if (sel) {
        selRect.setAttribute("x", (sel.from - 1) * scale);
        selRect.setAttribute("width", Math.max(1.5, (sel.to - sel.from + 1) * scale));
      }
    }
    if (selNote) {
      selNote.textContent = sel ? `Selected ${sel.from}-${sel.to} (${plural(sel.to - sel.from + 1, "residue")})` : "Drag across a track to select a range.";
      selNote.classList.toggle("muted", !sel);
    }
  }
  const box = (L, y, from, to, hh, cls, title) => {
    const g = svgEl("g");
    const r = svgEl("rect", { x: L + (from - 1) * scale, y, width: Math.max(2, (to - from + 1) * scale), height: hh, rx: 2, class: cls });
    if (title) r.append(svgEl("title", {}, title));
    g.append(r);
    return g;
  };
  const trackLabel = (id) => ({
    hydro: SCALES[hydroScale].label + `, window ${hydroWindow}`,
    struct: "Chou-Fasman secondary-structure propensity (a propensity, not a fold):",
    disorder: `FoldIndex disorder, window ${disorderWindow} (below the line looks disordered)`,
    antigen: "Antigenic index in the Jameson-Wolf style (a rough estimate: the GOR term is left out)",
    kolaskar: "Kolaskar-Tongaonkar antigenicity",
    emini: "Emini surface accessibility",
    motifs: "Motif hits",
    peptides: `${PROTEASES[protease].label} peptides`,
  }[id] || id);

  function drawTrack(t, L, W) {
    const y = t.y;
    const hh = t.h;
    if (t.id === "hydro") {
      const list = profile(seq, SCALES[hydroScale].table, hydroWindow);
      const [lo, hi] = rangeOf(list);
      zeroLine(y, hh, lo, hi, SCALES[hydroScale].zero, L, W);
      svg.append(plotLine(list, { x0: L, y0: y, hh, lo, hi, cls: "s1" }));
      axis(y, hh, lo, hi, L);
    } else if (t.id === "struct") {
      const sets = [["helix", "s1"], ["sheet", "s2"], ["turn", "s3"]];
      const all = sets.map(([id]) => profile(seq, SCALES[id].table, SCALES[id].window));
      const lo = Math.min(...all.flatMap((l) => l.map((p) => p.value)), 0.5);
      const hi = Math.max(...all.flatMap((l) => l.map((p) => p.value)), 1.5);
      zeroLine(y, hh, lo, hi, 1, L, W);
      all.forEach((list, i) => svg.append(plotLine(list, { x0: L, y0: y, hh, lo, hi, cls: sets[i][1] })));
      axis(y, hh, lo, hi, L);
    } else if (t.id === "disorder") {
      const list = foldIndex(seq, disorderWindow);
      const [lo, hi] = rangeOf(list);
      zeroLine(y, hh, lo, hi, 0, L, W);
      svg.append(plotLine(list, { x0: L, y0: y, hh, lo, hi, cls: "s2" }));
      axis(y, hh, lo, hi, L);
    } else if (t.id === "antigen") {
      const list = antigenicIndex(seq, hydroWindow);
      svg.append(plotLine(list, { x0: L, y0: y, hh, lo: 0, hi: 1, cls: "s1" }));
      axis(y, hh, 0, 1, L);
    } else if (t.id === "kolaskar") {
      const list = profile(seq, SCALES.kolaskar.table, 7);
      const [lo, hi] = rangeOf(list);
      zeroLine(y, hh, lo, hi, 1, L, W);
      svg.append(plotLine(list, { x0: L, y0: y, hh, lo, hi, cls: "s3" }));
      axis(y, hh, lo, hi, L);
    } else if (t.id === "emini") {
      const list = eminiProfile(seq, 6);
      const [lo, hi] = rangeOf(list);
      zeroLine(y, hh, lo, hi, 1, L, W);
      svg.append(plotLine(list, { x0: L, y0: y, hh, lo, hi, cls: "s2" }));
      axis(y, hh, lo, hi, L);
    } else if (t.id === "motifs") {
      for (const m of motifHits) svg.append(box(L, y + 4, m.start, m.end, hh - 8, "pr-motif", `${m.label}: ${m.seq} at ${m.start}-${m.end}`));
    } else if (t.id === "peptides") {
      const many = peptides.length > 4000;
      for (const p of many ? peptides.slice(0, 4000) : peptides) {
        if (p.missed) continue;
        svg.append(box(L, y + 4, p.start, p.end, hh - 8, "pr-pep", `${p.seq.length > 30 ? p.seq.slice(0, 30) + "…" : p.seq} · ${p.mass.toFixed(2)} Da`));
      }
    }
  }
  function zeroLine(y, hh, lo, hi, at, L, W) {
    if (at < lo || at > hi) return;
    const yy = y + hh - ((at - lo) / (hi - lo || 1)) * hh;
    svg.append(svgEl("line", { x1: L, x2: W, y1: yy, y2: yy, class: "pr-zero" }));
  }
  function axis(y, hh, lo, hi, L) {
    svg.append(svgEl("text", { x: L + 3, y: y + 9, class: "pr-axis" }, hi.toFixed(1)),
      svgEl("text", { x: L + 3, y: y + hh - 2, class: "pr-axis" }, lo.toFixed(1)));
  }

  function bindTrackPointer(L) {
    const at = (e) => {
      const b = svg.getBoundingClientRect();
      const x = ((e.clientX - b.left) / b.width) * trackWidth();
      return Math.max(1, Math.min(seq.length, Math.floor((x - L) / scale) + 1));
    };
    let from = null;
    svg.addEventListener("pointerdown", (e) => {
      if (e.button) return;
      svg.setPointerCapture(e.pointerId);
      from = at(e);
      select(from, from, { live: true });
    });
    svg.addEventListener("pointermove", (e) => { if (from != null) select(from, at(e), { live: true }); });
    svg.addEventListener("pointerup", () => { if (from != null && sel) select(sel.from, sel.to); from = null; });
    svg.addEventListener("pointercancel", () => { from = null; });
    svg.addEventListener("dblclick", () => select(null));
  }

  function trackControls() {
    const sc = h("select", { "aria-label": "Hydropathy scale", onchange: (e) => { hydroScale = e.target.value; hydroWindow = SCALES[hydroScale].window; pref.set("protein.hydroScale", hydroScale); pref.set("protein.hydroWindow", hydroWindow); drawTracks(); } },
      ["kd", "hopp"].map((id) => h("option", { value: id, selected: id === hydroScale }, SCALES[id].label)));
    const win = h("input", { type: "number", min: 3, max: 51, step: 2, value: hydroWindow, "aria-label": "Window",
      onchange: (e) => { hydroWindow = Math.max(3, Math.min(51, Number(e.target.value) || 9)); pref.set("protein.hydroWindow", hydroWindow); drawTracks(); } });
    const zoomIn = h("button.btn.mini", { type: "button", title: "Zoom in", onclick: () => setScale(scale * 1.6) }, "+");
    const zoomOut = h("button.btn.mini", { type: "button", title: "Zoom out", onclick: () => setScale(scale / 1.6) }, "-");
    const fit = h("button.btn.mini", { type: "button", onclick: () => setScale((tracksHost.clientWidth - 8) / Math.max(1, seq.length)) }, "Fit");
    return [
      h("label.field.inline", h("span.label", "Scale"), sc),
      h("label.field.inline", h("span.label", "Window"), win),
      h("span.pr-space"),
      h("button.btn.mini", { type: "button", onclick: (e) => tracksMenu(e.currentTarget) }, "Tracks…"),
      zoomOut, zoomIn, fit,
      (selNote = h("span.pr-selnote")),
    ];
  }
  function setScale(v) {
    const maxW = 24000;
    scale = Math.max(0.15, Math.min(16, v, maxW / Math.max(1, seq.length)));
    pref.set("protein.scale", scale);
    drawTracks();
  }
  function tracksMenu(atEl) {
    menu(atEl, TRACKS.map((t) => ({ label: t.label, checked: shown.has(t.id),
      run: () => { if (shown.has(t.id)) shown.delete(t.id); else shown.add(t.id); pref.set("protein.tracks", [...shown]); drawTracks(); } })));
  }

  // --- the panels -------------------------------------------------------------------------
  const PANELS = { summary: "Summary", peptides: "Peptides", motifs: "Motifs", wheel: "Helical wheel", structure: "Structure" };
  function renderTabs() {
    fill(panelTabs, Object.entries(PANELS).map(([id, label]) => h("button", { type: "button", role: "tab",
      "aria-selected": String(tab === id), class: tab === id ? "on" : "",
      onclick: () => { tab = id; pref.set("protein.tab", id); renderTabs(); renderPanel(); } }, label)));
  }
  function renderPanel(fromTable = "") {
    if (!seq.length && tab !== "structure") return fill(panel);
    if (tab === "summary") return renderSummary();
    if (tab === "peptides") return renderPeptides(fromTable);
    if (tab === "motifs") return renderMotifs(fromTable);
    if (tab === "wheel") return renderWheel();
    if (tab === "structure") return renderStructure();
  }

  function renderSummary() {
    const s = stats;
    const counts = Object.entries(s.counts).sort((a, b) => b[1] - a[1]);
    fill(panel, h("div.pr-summary",
      h("div.pr-cards",
        card("Length", `${s.length.toLocaleString()} residues`),
        card("Average mass", `${s.mass.toFixed(2)} Da`, (s.mass / 1000).toFixed(2) + " kDa"),
        card("Monoisotopic mass", `${s.monoisotopic.toFixed(3)} Da`),
        card("Isoelectric point", s.pIExpasy.toFixed(2), `Bjellqvist pK values, as ProtParam; ${s.pI.toFixed(2)} with the EMBOSS set`),
        card("Charge at pH 7", chargeBjellqvist(seq, 7).toFixed(2), `${s.positive} positive, ${s.negative} negative`),
        card("Extinction at 280 nm", s.extinction.reduced.toLocaleString() + " M⁻¹cm⁻¹",
          s.extinction.hasAromatics ? `all cysteines reduced; ${s.extinction.cystines.toLocaleString()} if paired as cystines. A(1 g/l) ${s.absorbance.reduced.toFixed(3)}, Pace et al. 1995` : "no tryptophan or tyrosine: cannot be measured at 280 nm"),
        card("GRAVY", s.gravy.toFixed(3), s.gravy > 0 ? "hydrophobic overall (Kyte & Doolittle)" : "hydrophilic overall (Kyte & Doolittle)"),
        card("Aliphatic index", s.aliphatic.toFixed(2), "Ikai 1980"),
        card("Instability index", s.instability.toFixed(2), `${s.instability > 40 ? "over 40: may be unstable" : "under 40: likely stable"}. An estimate, Guruprasad et al. 1990`)),
      h("div.pr-two",
        h("section",
          h("h3", "Charge against pH"),
          chargeChart(),
          h("p.muted", "The curve crosses zero at the isoelectric point. pK values are the Bjellqvist set (Bjellqvist et al. 1993), as ExPASy ProtParam uses. A real protein's charge also depends on folding and modifications.")),
        h("section",
          h("h3", "What the rules say"),
          h("ul.pr-rules",
            h("li", signal?.found ? `A signal peptide is likely: cut after residue ${signal.cleavage}.` : "No signal peptide by the von Heijne rule.",
              h("small", " " + (signal?.reasons || []).join(" "))),
            h("li", membrane.length ? `${plural(membrane.length, "possible membrane helix", "possible membrane helices")}: ${membrane.map((m) => `${m.start}-${m.end}`).join(", ")}.`
              : "No stretch passes the membrane-helix rule.",
            h("small", " Mean Kyte-Doolittle over 1.6 across a window of 19 (Kyte & Doolittle 1982). A rule of thumb: it also marks signal peptides and buried cores.")),
            h("li", "Secondary structure here is Chou-Fasman propensity from residue tables (Chou & Fasman 1978), not a fold prediction. GOR is not included: its published tables are not reproduced here."))))
      ,
      h("section",
        h("h3", "Residues"),
        h("div.pr-comp", counts.map(([c, n]) => h("button.pr-aa-chip", { type: "button", title: `${AA_NAME[c]}: ${n} (${((100 * n) / s.length).toFixed(1)}%)`,
          onclick: () => highlightResidue(c) },
        h("b", c), h("span", String(n)), h("small", ((100 * n) / s.length).toFixed(1) + "%"))),
        s.other ? h("p.muted", `${plural(s.other, "letter")} are not one of the twenty residues and are counted as 110 Da each.`) : null))));
  }
  const card = (label, value, note) => h("div.pr-card", h("span.label", label), h("b", value), note ? h("small", note) : null);

  function chargeChart() {
    const W = 420;
    const H = 150;
    const pad = { l: 34, r: 8, t: 8, b: 22 };
    const g = svgEl("svg", { viewBox: `0 0 ${W} ${H}`, class: "chart pr-charge", role: "img", "aria-label": "Net charge against pH" });
    const pts = [];
    let lo = Infinity;
    let hi = -Infinity;
    const vals = [];
    for (let ph = 0; ph <= 14.001; ph += 0.2) {
      const v = chargeAtPh(ph);
      vals.push([ph, v]);
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    const px = (ph) => pad.l + ((W - pad.l - pad.r) * ph) / 14;
    const py = (v) => pad.t + (H - pad.t - pad.b) * (1 - (v - lo) / (hi - lo || 1));
    for (const [ph, v] of vals) pts.push(`${px(ph).toFixed(1)},${py(v).toFixed(1)}`);
    g.append(svgEl("line", { x1: pad.l, x2: W - pad.r, y1: py(0), y2: py(0), class: "pr-zero" }));
    g.append(svgEl("polyline", { points: pts.join(" "), class: "pr-line s1", fill: "none" }));
    const pi = stats.pIExpasy;
    g.append(svgEl("line", { x1: px(pi), x2: px(pi), y1: pad.t, y2: H - pad.b, class: "pr-zero" }),
      svgEl("text", { x: px(pi) + 4, y: pad.t + 12, class: "pr-axis" }, `pI ${pi.toFixed(2)}`));
    for (const ph of [0, 2, 4, 6, 8, 10, 12, 14]) {
      g.append(svgEl("text", { x: px(ph), y: H - 6, class: "pr-axis", "text-anchor": "middle" }, String(ph)));
    }
    g.append(svgEl("text", { x: 4, y: py(0) - 3, class: "pr-axis" }, "0"));
    return g;
  }
  const chargeAtPh = (ph) => chargeBjellqvist(seq, ph);
  function highlightResidue(letter) {
    const at = seq.indexOf(letter, sel ? sel.to : 0);
    const i = at >= 0 ? at : seq.indexOf(letter);
    if (i >= 0) select(i + 1, i + 1);
  }

  function renderPeptides(fromTable) {
    if (fromTable === "peptides" && pepTable) return;
    const host = h("div.pr-table-host");
    const enzyme = h("select", { "aria-label": "Protease", onchange: (e) => { protease = e.target.value; pref.set("protein.protease", protease); recompute(); drawTracks(); renderPanel(); } },
      Object.entries(PROTEASES).map(([id, p]) => h("option", { value: id, selected: id === protease }, p.label)));
    const miss = h("input", { type: "number", min: 0, max: 4, value: missed, "aria-label": "Missed cleavages",
      onchange: (e) => { missed = Math.max(0, Math.min(4, Number(e.target.value) || 0)); pref.set("protein.missed", missed); recompute(); renderPanel(); } });
    const minLen = h("input", { type: "number", min: 1, max: 60, value: minPeptide, "aria-label": "Shortest peptide",
      onchange: (e) => { minPeptide = Math.max(1, Math.min(60, Number(e.target.value) || 1)); pref.set("protein.minPeptide", minPeptide); recompute(); renderPanel(); } });
    fill(panel,
      h("div.pr-controls",
        h("label.field.inline", h("span.label", "Protease"), enzyme),
        h("label.field.inline", h("span.label", "Missed cleavages"), miss),
        h("label.field.inline", h("span.label", "Shortest"), minLen),
        h("span.pr-note", PROTEASES[protease].note)),
      host);
    pepTable = dataTable(host, {
      id: "protein-peptides",
      label: "Peptides",
      filter: "Filter peptides",
      save: `${safe(name)}-${protease}-peptides.tsv`,
      rows: peptides,
      columns: [
        { key: "start", label: "Start", num: true },
        { key: "end", label: "End", num: true },
        { key: "length", label: "Length", num: true },
        { key: "missed", label: "Missed", num: true },
        { key: "seq", label: "Peptide", cls: "mono", width: 260 },
        { key: "mass", label: "Average mass", num: true, text: (r) => r.mass.toFixed(2) },
        { key: "mono", label: "Monoisotopic", num: true, text: (r) => r.mono.toFixed(4) },
        { key: "mh", label: "[M+H]+", num: true, value: (r) => mz(r.mono, 1), text: (r) => mz(r.mono, 1).toFixed(4) },
        { key: "mh2", label: "[M+2H]2+", num: true, value: (r) => mz(r.mono, 2), text: (r) => mz(r.mono, 2).toFixed(4) },
      ],
      activate: (r) => select(r.start, r.end, { fromTable: "peptides" }),
      select: (rows) => { if (rows.length) select(Math.min(...rows.map((r) => r.start)), Math.max(...rows.map((r) => r.end)), { fromTable: "peptides" }); },
      empty: "No peptides: the protease does not cut this sequence.",
    });
  }

  function renderMotifs(fromTable) {
    if (fromTable === "motifs" && motifTable) return;
    const host = h("div.pr-table-host");
    const pat = h("input", { type: "text", value: userPattern, spellcheck: false, placeholder: "PROSITE-style pattern, for example C-x(2,4)-C",
      "aria-label": "Your own pattern" });
    const problem = h("span.pr-note");
    pat.addEventListener("change", () => {
      const text = pat.value.trim();
      if (text && !prositeToRegex(text)) { problem.textContent = "That pattern cannot be read. Use letters, x, [AB], {AB} and (n) or (n,m)."; return; }
      problem.textContent = "";
      userPattern = text;
      pref.set("protein.pattern", userPattern);
      recompute();
      drawTracks();
      renderPanel();
    });
    fill(panel,
      h("div.pr-controls",
        h("div.pr-motif-picks", MOTIFS.map((m) => h("label.pr-check", h("input", { type: "checkbox", checked: motifPicks.has(m.id),
          onchange: (e) => { if (e.target.checked) motifPicks.add(m.id); else motifPicks.delete(m.id); pref.set("protein.motifs", [...motifPicks]); recompute(); drawTracks(); renderPanel(); } }),
        h("span", m.label), h("small", " " + m.pattern)))),
        h("label.field.inline.pr-pattern", h("span.label", "Your pattern"), pat), problem),
      host);
    motifTable = dataTable(host, {
      id: "protein-motifs",
      label: "Motifs",
      filter: "Filter motifs",
      save: `${safe(name)}-motifs.tsv`,
      rows: motifHits,
      columns: [
        { key: "label", label: "Motif", width: 200 },
        { key: "start", label: "Start", num: true },
        { key: "end", label: "End", num: true },
        { key: "seq", label: "Match", cls: "mono" },
        { key: "pattern", label: "Pattern", cls: "mono" },
        { key: "note", label: "Note", width: 300 },
      ],
      activate: (r) => select(r.start, r.end, { fromTable: "motifs" }),
      select: (rows) => { if (rows.length === 1) select(rows[0].start, rows[0].end, { fromTable: "motifs" }); },
      empty: "No hits. Tick a motif above, or type a pattern.",
    });
  }

  let wheelSvg = null;
  function renderWheel() {
    const from = sel ? sel.from : wheelFrom;
    const to = sel ? sel.to : Math.min(seq.length, from + 17);
    const text = seq.slice(from - 1, to);
    const w = helicalWheel(text);
    const R = 120;
    const size = 320;
    wheelSvg = svgEl("svg", { viewBox: `0 0 ${size} ${size}`, class: "pr-wheel", role: "img", "aria-label": "Helical wheel" });
    wheelSvg.append(svgEl("circle", { cx: size / 2, cy: size / 2, r: R, class: "pr-wheel-ring", fill: "none" }));
    w.points.forEach((p, i) => {
      const a = p.angle - Math.PI / 2;
      const rr = R - Math.floor(i / 18) * 34;
      const x = size / 2 + rr * Math.cos(a);
      const y = size / 2 + rr * Math.sin(a);
      const g = svgEl("g");
      const circ = svgEl("circle", { cx: x, cy: y, r: 13, class: "pr-wheel-dot", "data-kd": p.kd > 1.5 ? "greasy" : p.kd < -1.5 ? "polar" : "mid" });
      circ.append(svgEl("title", {}, `${AA_NAME[p.residue] || p.residue} ${from + i}`));
      g.append(circ, svgEl("text", { x, y: y + 4, class: "pr-wheel-aa", "text-anchor": "middle" }, p.residue));
      wheelSvg.append(g);
    });
    if (w.moment > 0.01) {
      const a = w.momentAngle - Math.PI / 2;
      wheelSvg.append(svgEl("line", { x1: size / 2, y1: size / 2, x2: size / 2 + R * 0.8 * Math.cos(a), y2: size / 2 + R * 0.8 * Math.sin(a), class: "pr-moment" }));
    }
    fill(panel, h("div.pr-wheel-wrap",
      h("div",
        wheelSvg,
        h("div.toolbar",
          h("button.btn.mini", { type: "button", onclick: () => saveSvg(wheelSvg, `${safe(name)}-wheel`) }, "Save SVG"),
          h("button.btn.mini", { type: "button", onclick: () => savePng(wheelSvg, `${safe(name)}-wheel`) }, "Save PNG"))),
      h("div.pr-wheel-side",
        h("h3", `Residues ${from} to ${to}`),
        h("p.mono.pr-wheel-seq", text),
        h("dl.pr-dl",
          h("dt", "Residues a turn"), h("dd", "3.6 (100 degrees each)"),
          h("dt", "Hydrophobic moment"), h("dd", w.moment.toFixed(3)),
          h("dt", "Mean hydropathy"), h("dd", (text.length ? [...text].reduce((a, c) => a + (KD[c] ?? 0), 0) / text.length : 0).toFixed(2))),
        h("p.muted", "The moment is worked out on the Kyte-Doolittle scale (Eisenberg's method). A large moment with greasy residues on one side is the mark of an amphipathic helix."),
        h("p.muted", "Orange: hydrophobic (Kyte-Doolittle over 1.5). Blue: hydrophilic (under -1.5). The line points to the hydrophobic face."),
        h("p.muted", "Select a range in the tracks to turn the wheel on it."))));
  }

  // --- the structure tab -------------------------------------------------------------------
  function chooseFile() {
    const input = h("input", { type: "file", multiple: true, accept: ".pdb,.ent,.cif,.mmcif,.fa,.fasta,.faa,.gb,.gbk,.txt",
      onchange: () => { takeFiles([...input.files]); } });
    input.click();
  }
  let viewStyle = pref.get("protein.style", "ribbon");
  let viewColour = pref.get("protein.colour", "chain");
  let showWaters = pref.get("protein.waters", false);
  let showLigands = pref.get("protein.ligands", true);
  let hiddenChains = new Set();
  let measureText = "";
  let measuring = false;
  let viewerFor = null;
  let infoEl = null;

  function setStructure(st) {
    structure = st;
    hiddenChains = new Set();
    const chain = mainChain(st);
    structure.viewChain = chain;
    // line the file's chain up with the document's sequence, when they are the same protein
    structure.offset = 0;
    if (chain && seq && chain.seq) {
      const at = seq.indexOf(chain.seq.replace(/X+$/, "").slice(0, 30));
      if (at > 0) structure.offset = at;
    }
    if (!seq && chain?.seq) { seq = cleanProtein(chain.seq); name = st.title || st.name || name; origin = `from ${st.format} file ${st.name}`; recompute(); render(); return; }
    renderPanel();
  }

  function renderStructure() {
    const viewHost = h("div.pr-3d-host");
    const legend = h("div.pr-legend");
    const info = h("p.pr-3d-info", measureText || (structure ? "Drag to turn. Shift-drag to move. Wheel to zoom. Click an atom to select its residue." : ""));
    if (!structure) {
      fill(panel, h("div.pr-3d-empty",
        h("h3", "Open a structure file"),
        h("p", "Drop a PDB or mmCIF file here, or choose one. The file is read in this browser and goes nowhere else."),
        h("div.toolbar", h("button.btn.primary", { type: "button", onclick: chooseFile }, "Choose a file…")),
        h("p.muted", "Structure prediction is not offered: it needs far more memory than a browser has. Open a file you already have.")));
      return;
    }
    const styleSel = h("select", { "aria-label": "Style", onchange: (e) => { viewStyle = e.target.value; pref.set("protein.style", viewStyle); viewer?.setStyle(viewStyle); } },
      Object.entries(STYLES).map(([id, label]) => h("option", { value: id, selected: id === viewStyle }, label)));
    const colourSel = h("select", { "aria-label": "Colour by", onchange: (e) => { viewColour = e.target.value; pref.set("protein.colour", viewColour); renderPanel(); } },
      Object.entries(COLOURINGS).map(([id, label]) => h("option", { value: id, selected: id === viewColour }, label)));
    fill(panel, h("div.pr-3d",
      h("div.pr-controls",
        h("label.field.inline", h("span.label", "Style"), styleSel),
        h("label.field.inline", h("span.label", "Colour by"), colourSel),
        viewColour === "track" ? h("label.field.inline", h("span.label", "Track"), h("select", { "aria-label": "Track to colour by",
          onchange: (e) => { colourTrack = e.target.value; pref.set("protein.colourTrack", colourTrack); renderPanel(); } },
        Object.entries(COLOUR_TRACKS).map(([id, label]) => h("option", { value: id, selected: id === colourTrack }, label)))) : null,
        h("label.pr-check", h("input", { type: "checkbox", checked: showLigands, onchange: (e) => { showLigands = e.target.checked; pref.set("protein.ligands", showLigands); viewer?.setShow({ ligands: showLigands }); } }), h("span", "Ligands")),
        h("label.pr-check", h("input", { type: "checkbox", checked: showWaters, onchange: (e) => { showWaters = e.target.checked; pref.set("protein.waters", showWaters); viewer?.setShow({ waters: showWaters }); } }), h("span", "Waters")),
        h("button.btn.mini", { type: "button", onclick: (e) => chainMenu(e.currentTarget) }, "Chains…"),
        h("button.btn.mini" + (measuring ? ".on" : ""), { type: "button", onclick: () => { measuring = !measuring; viewer?.setMeasuring(measuring); renderPanel(); } }, measuring ? "Measuring: pick two atoms" : "Measure"),
        h("button.btn.mini", { type: "button", onclick: () => viewer?.reset() }, "Reset view"),
        h("button.btn.mini", { type: "button", onclick: savePngStructure }, "Save PNG"),
        h("button.btn.mini", { type: "button", onclick: chooseFile }, "Open another…")),
      viewHost, legend, info,
      h("p.muted.pr-3d-note", `${structure.format} file ${structure.name || ""}: ${plural(structure.chains.length, "chain")}, ${structure.atoms.length.toLocaleString()} atoms, ${plural(structure.ligands.length, "ligand")}, ${structure.waters.length.toLocaleString()} waters.`)));
    infoEl = info;
    // the viewer lives on between renders of this panel, so the view keeps its turn and zoom
    if (viewer && viewerFor === structure) viewHost.append(viewer.el);
    else {
      viewer?.destroy();
      viewerFor = structure;
      viewer = structureViewer(viewHost, {
        KD,
        onPick: (res) => {
          if (!res) return;
          const chain = structure.viewChain;
          if (res.kind === "protein" && chain && res.chain === chain.id) select(res.index + 1 + (structure.offset || 0), res.index + 1 + (structure.offset || 0));
          else toast(`${res.resName} ${res.resSeq} on chain ${res.chain}`);
        },
        onMeasure: (text) => { measureText = text || ""; if (infoEl) infoEl.textContent = measureText || "Pick two atoms to measure the distance between them."; },
        trackColour: (res) => {
          if (res.kind !== "protein" || res.chain !== structure.viewChain?.id) return null;
          const by = trackColourMap();
          return by.get(res.index + 1 + (structure.offset || 0)) || null;
        },
      });
      viewer.setStructure(structure);
      if (measuring) viewer.setMeasuring(true);
    }
    viewer.setStyle(viewStyle);
    viewer.setColouring(viewColour);
    viewer.setShow({ waters: showWaters, ligands: showLigands, chains: structure.chains.filter((c) => !hiddenChains.has(c.id)).map((c) => c.id) });
    viewer.redraw();
    viewer.setSelection(selectedResidueKeys());
    drawLegend();
    function drawLegend() {
      const keys = viewColour === "track" ? [[`${COLOUR_TRACKS[colourTrack]}: low`, "#3d7fd1"], ["high", "#d9541f"], ["chains not in the document", "#8b949e"]]
        : viewerLegend(viewColour, structure);
      fill(legend, [...keys, ["selected", PICK]].map(([label, colour]) => h("span.pr-key", h("i", { style: `background:${colour}` }), label)));
    }
  }
  /** Residue -> colour for "Analysis track" colouring, worked out once per setting. */
  let trackColours = null;
  let trackColoursFor = "";
  let colourTrack = pref.get("protein.colourTrack", "hydro");
  const COLOUR_TRACKS = { hydro: "Hydropathy", disorder: "Disorder", antigen: "Antigenic index", kolaskar: "Antigenicity (Kolaskar)", emini: "Surface (Emini)", flex: "Flexibility" };
  function colourTrackValues() {
    if (colourTrack === "disorder") return foldIndex(seq, disorderWindow);
    if (colourTrack === "antigen") return antigenicIndex(seq, hydroWindow);
    if (colourTrack === "kolaskar") return profile(seq, SCALES.kolaskar.table, 7);
    if (colourTrack === "emini") return eminiProfile(seq, 6);
    if (colourTrack === "flex") return profile(seq, SCALES.flex.table, SCALES.flex.window);
    return profile(seq, SCALES[hydroScale].table, hydroWindow);
  }
  function trackColourMap() {
    const stamp = `${colourTrack}|${hydroScale}|${hydroWindow}|${disorderWindow}|${seq.length}`;
    if (trackColours && trackColoursFor === stamp) return trackColours;
    const list = colourTrackValues();
    let lo = Infinity;
    let hi = -Infinity;
    for (const p of list) { if (p.value < lo) lo = p.value; if (p.value > hi) hi = p.value; }
    // blue (low) to orange (high), as hex: the viewer shades colours by depth
    const ramp = (f) => "#" + [[0x3d, 0xd9], [0x7f, 0x54], [0xd1, 0x1f]]
      .map(([a, b]) => Math.round(a + (b - a) * f).toString(16).padStart(2, "0")).join("");
    trackColours = new Map(list.map((p) => [p.at, ramp((p.value - lo) / (hi - lo || 1))]));
    trackColoursFor = stamp;
    return trackColours;
  }

  function chainMenu(atEl) {
    menu(atEl, structure.chains.map((c) => ({ label: `Chain ${c.id} (${c.polymer.length || c.residues.length} residues)`, checked: !hiddenChains.has(c.id),
      run: () => {
        if (hiddenChains.has(c.id)) hiddenChains.delete(c.id); else hiddenChains.add(c.id);
        viewer?.setShow({ chains: structure.chains.filter((x) => !hiddenChains.has(x.id)).map((x) => x.id) });
      } })));
  }
  async function savePngStructure() {
    const blob = await viewer?.toPng();
    if (blob) download(`${safe(name)}-structure.png`, blob);
  }

  // --- files -------------------------------------------------------------------------------
  async function takeFiles(files) {
    for (const f of files) {
      const text = await f.text();
      if (looksLikeStructure(text) && !/^>/.test(text.trim())) {
        try {
          const st = readStructure(text, f.name);
          if (!st.atoms.length) { toast(`No atoms were found in ${f.name}.`); continue; }
          setStructure(st);
          tab = "structure";
          pref.set("protein.tab", tab);
          renderTabs();
          renderPanel();
          toast(`${f.name}: ${plural(st.chains.length, "chain")}, ${st.atoms.length.toLocaleString()} atoms.`);
        } catch { toast(`${f.name} could not be read as a structure.`); }
        continue;
      }
      try {
        const recs = await readSequenceFile(f);
        const rec = recs.find((r) => /^[ACDEFGHIKLMNPQRSTVWYXBZU*\s]+$/i.test(r.seq) && !/^[ACGTUN\s]+$/i.test(r.seq)) || recs[0];
        if (!rec) { toast(`Nothing was read from ${f.name}.`); continue; }
        const letters = /^[ACGTUN]+$/i.test(rec.seq.replace(/\s/g, "")) ? translate(rec.seq, { table: 11 }) : rec.seq;
        seq = cleanProtein(letters);
        name = rec.name || f.name;
        origin = `from ${f.name}`;
        row = null;
        sel = null;
        recompute();
        render();
      } catch { toast(`${f.name} could not be read.`); }
    }
  }

  // --- exports ------------------------------------------------------------------------------
  const safe = (t) => String(t || "protein").replace(/[^\w.() -]+/g, "_").slice(0, 60);
  function saveSvg(node, base) {
    if (!node) return;
    const text = inLightTheme(() => svgToString(node));
    download(base + ".svg", new Blob([text], { type: "image/svg+xml" }));
  }
  async function savePng(node, base) {
    if (!node) return;
    const blob = await svgToPng(node, { scale: 3 });
    if (blob) download(base + ".png", blob);
  }
  function tracksTsv() {
    const lines = ["position\tresidue\t" + [`${SCALES[hydroScale].label} (window ${hydroWindow})`, "helix", "sheet", "turn", "disorder", "antigenic", "kolaskar", "emini"].join("\t")];
    const map = (list) => new Map(list.map((p) => [p.at, p.value]));
    const hy = map(profile(seq, SCALES[hydroScale].table, hydroWindow));
    const he = map(profile(seq, SCALES.helix.table, SCALES.helix.window));
    const sh = map(profile(seq, SCALES.sheet.table, SCALES.sheet.window));
    const tu = map(profile(seq, SCALES.turn.table, SCALES.turn.window));
    const di = map(foldIndex(seq, disorderWindow));
    const an = map(antigenicIndex(seq, hydroWindow));
    const ko = map(profile(seq, SCALES.kolaskar.table, 7));
    const em = map(eminiProfile(seq, 6));
    const fmt = (m, i) => (m.has(i) ? m.get(i).toFixed(4) : "");
    for (let i = 1; i <= seq.length; i++) {
      lines.push([i, seq[i - 1], fmt(hy, i), fmt(he, i), fmt(sh, i), fmt(tu, i), fmt(di, i), fmt(an, i), fmt(ko, i), fmt(em, i)].join("\t"));
    }
    return lines.join("\n") + "\n";
  }
  async function saveToLibrary() {
    const wanted = await ask({ title: "Save the protein", label: "Name", value: library.nextName(name), action: "Save" });
    if (!wanted) return;
    // library features are 0-based and half-open; the ranges here are 1-based and inclusive
    const features = [];
    if (signal?.found) features.push({ name: "signal peptide", type: "sig_peptide", start: 0, end: signal.cleavage, strand: 1, q: { note: "von Heijne rule, a rule-based estimate" } });
    for (const m of membrane) features.push({ name: "possible membrane helix", type: "Region", start: m.start - 1, end: m.end, strand: 1, q: { note: "Kyte-Doolittle window 19 over 1.6" } });
    for (const m of motifHits.slice(0, 500)) features.push({ name: m.label, type: "Site", start: m.start - 1, end: m.end, strand: 1, q: { note: m.pattern } });
    await library.addSequence({ name: wanted, type: "protein", seq, circular: false, features, description: origin },
      { origin: origin || "protein document" });
    toast(`${wanted} was added to the library.`);
  }

  function exportMenu(atEl) {
    menu(atEl, [
      { label: "Save the track values (.tsv)", disabled: !seq.length, run: () => download(`${safe(name)}-tracks.tsv`, tracksTsv()) },
      { label: "Save the tracks as a figure…", disabled: !svg, run: () => import("../ui/figure.js").then(({ saveFigure }) =>
        saveFigure({ key: "protein", name: `${safe(name)}-tracks`, title: name, render: () => svg })) },
      { label: "Save the tracks as SVG", disabled: !svg, run: () => saveSvg(svg, `${safe(name)}-tracks`) },
      { label: "Save the tracks as PNG", disabled: !svg, run: () => savePng(svg, `${safe(name)}-tracks`) },
      "-",
      { label: "Save the sequence (FASTA)", disabled: !seq.length, run: () => download(`${safe(name)}.fasta`, `>${name}\n${(seq.match(/.{1,60}/g) || []).join("\n")}\n`) },
      { label: "Copy the sequence", disabled: !seq.length, run: () => navigator.clipboard?.writeText(seq).then(() => toast("Copied.")) },
      "-",
      { label: "Add to the library…", disabled: !seq.length, run: saveToLibrary },
    ]);
  }

  // --- paste ----------------------------------------------------------------------------------
  function pasteDialog() {
    const area = h("textarea", { rows: 10, spellcheck: false, placeholder: "Paste residues, or a FASTA record" });
    dialog({ title: "Paste a protein", body: h("div.pr-paste", area,
      h("p.muted", "DNA is translated with the bacterial code. A PDB or mmCIF file can be dropped onto this page instead.")),
    buttons: [{ label: "Cancel" }, { label: "Open", primary: true, run: () => {
      const text = area.value.trim();
      if (!text) return false;
      if (looksLikeStructure(text)) {
        const st = readStructure(text, "pasted");
        if (st.atoms.length) { setStructure(st); tab = "structure"; renderTabs(); renderPanel(); return true; }
      }
      const first = text.split(/^>/m).filter(Boolean)[0] || text;
      const lines = first.split(/\r?\n/);
      const title = text.trim().startsWith(">") ? lines[0].trim() : "";
      const letters = (title ? lines.slice(1) : lines).join("").replace(/\s/g, "").toUpperCase();
      const aa = /^[ACGTUN]+$/.test(letters) ? translate(letters, { table: 11 }) : letters;
      if (!cleanProtein(aa).length) return false;
      seq = cleanProtein(aa);
      name = title || "Pasted protein";
      origin = "pasted";
      row = null;
      sel = null;
      recompute();
      render();
      return true;
    } }] });
  }

  function emptyBox() {
    return h("div.pr-empty",
      h("h3", "Nothing open yet"),
      h("p", "Paste a protein, drop a FASTA, PDB or mmCIF file, or open a protein from the library."),
      h("div.toolbar",
        h("button.btn.primary", { type: "button", onclick: pasteDialog }, "Paste a sequence…"),
        h("button.btn", { type: "button", onclick: chooseFile }, "Open a file…"),
        h("button.btn.quiet", { type: "button", onclick: (e) => fromLibrary(e.currentTarget) }, "From the library…")));
  }
  function fromLibrary(atEl) {
    const list = library.sequences.filter((s) => s.type === "protein");
    if (!list.length) return toast("The library has no protein sequences yet.");
    menu(atEl, list.slice(0, 40).map((s) => ({ label: s.name, run: () => app.go(`#/protein/${s.id}`) })));
  }

  // --- putting it together ----------------------------------------------------------------
  function render() {
    main.querySelector(".pr-title").textContent = name;
    if (pending.has(key)) pending.get(key).name = name;   // the tab's title, next time the tabs are drawn
    sub.textContent = seq.length
      ? `${seq.length.toLocaleString()} residues · ${(stats.mass / 1000).toFixed(2)} kDa · pI ${stats.pIExpasy.toFixed(2)}${origin ? " · " + origin : ""}`
      : "Paste a sequence, or drop a FASTA, PDB or mmCIF file.";
    fill(actions,
      h("button.btn.mini", { type: "button", onclick: pasteDialog }, "Paste…"),
      h("button.btn.mini", { type: "button", onclick: chooseFile }, "Open a file…"),
      h("button.btn.mini", { type: "button", disabled: !seq.length, onclick: saveToLibrary }, "Add to the library"),
      h("button.btn.mini", { type: "button", onclick: (e) => exportMenu(e.currentTarget) }, icon("download"), "Export"));
    renderTabs();
    drawTracks();
    renderPanel();
  }

  // --- loading (last, once everything above exists) -------------------------------------------------------------------------
  const key = route?.id || "";
  if (pending.has(key)) {
    const p = pending.get(key);
    name = p.name;
    seq = p.seq;
    origin = p.origin;
    if (p.structure) setStructure(p.structure);
    recompute();
  } else if (key) {
    const rec = library.sequences.find((s) => s.id === key);
    if (rec) {
      row = rec;
      name = rec.name;
      origin = rec.origin || "from the library";
      library.fullSequence(rec).then((full) => {
        seq = cleanProtein(full.type === "protein" ? full.seq : translate(full.seq, { table: 11 }));
        if (full.type !== "protein") origin = "translated from " + rec.name;
        recompute();
        render();
      });
    }
  }
  recompute();
  render();

  return {
    update: render,
    destroy() { viewer?.destroy(); },
  };
}
