// A tree you work in: hover and select tips and clades, zoom and pan, re-root,
// sort, collapse, find a tip, and save the tree as it is drawn (SVG, PNG, Newick).
// Used by the core-genome tree results, which Compare shows too.
//
// The drawing is an SVG sized in pixels inside a scrolling box: zoom changes the
// spacing, not the lettering, so labels stay readable at every zoom; pan is the
// box's own scrolling (drag, wheel, scroll bars).
import { h, fill, icon, toast, pref, download, keyLabel, plural } from "./dom.js";
import { menu } from "./overlay.js";
import { leaves, midpointRoot, rerootAbove, cladeOf, ladderize, toNewick } from "../lib/tree.js";
import { svgToString, svgToPng, inLightTheme } from "../lib/svgexport.js";

const NS = "http://www.w3.org/2000/svg";
const ROW = 22, PAD = 16, CHAR = 7.4;
const isMod = (e) => e.ctrlKey || e.metaKey;

function el(tag, attrs, text) {
  const e = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) if (v != null) e.setAttribute(k, v);
  if (text != null) e.textContent = text;
  return e;
}
function clone(n) { return { name: n.name, length: n.length, support: n.support, children: n.children.map(clone) }; }
function hashOf(text) {
  let x = 5381;
  for (let i = 0; i < text.length; i++) x = ((x * 33) ^ text.charCodeAt(i)) >>> 0;
  return x.toString(36);
}
const keyOf = (names) => [...names].sort().join("\u0001");
async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; }
  catch {
    const ta = h("textarea", { value: text, style: "position:fixed;left:-9999px" });
    document.body.append(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  }
}

/**
 * Show `tree` (as parsed, unrooted or rooted) in `host`. Options:
 *  tools: the element to put the toolbar in (default: above the drawing)
 *  highlight: a tip name drawn in the accent colour (the reference)
 *  sampleFor(name): { id, name } of the project sample a tip is, or null
 *  onSelect(names): the selected tip names changed (a Set)
 *  onOrder(names): the tips' top-to-bottom order changed
 *  fileName: base name for saved files
 *  onRoot(side): the rooting changed (and once at the start): null for the midpoint, else the
 *    tip names on one side of the chosen root
 *  annotate: columns drawn to the right of the tip labels, in the same picture, so they stay
 *    lined up with the tips when zooming, scrolling and saving: { width, top, head(ctx), tip(ctx) }.
 *    width and top: the pixels they take beside the labels and above the first tip.
 *    head({ x, top, forExport }): SVG elements for the strip above the tips (x: where the columns start).
 *    tip({ name, names, y, row, labelEnd, x, forExport }): SVG elements for one row (name: the tip, or
 *    null for a collapsed clade; names: its tips; row: the row height; labelEnd: where its label ends).
 * Returns { select(names, add), selected(), order(), redraw(), saveFigure(), destroy() }.
 */
export function treeView(host, tree, { tools = null, highlight = null, sampleFor = () => null, onSelect = () => {},
  onOrder = () => {}, onRoot = () => {}, fileName = "tree", go = (hash) => { location.hash = hash; }, annotate = null } = {}) {
  const topH = () => annotate?.top || 0;   // (read on every draw: the caller may change it, then redraw())
  const tipNames = leaves(tree).map((t) => t.name);
  const prefKey = "tree.view." + hashOf(keyOf(tipNames));
  const saved = pref.get(prefKey, {}) || {};
  const opts = {
    order: saved.order || "last",          // larger clades last, "first", or "none" (as built)
    lengths: saved.lengths !== false,      // phylogram; false: cladogram
    support: saved.support !== false,
  };
  const hasSupport = (function any(n) { return (n.support != null && n.children.length > 0) || n.children.some(any); })(tree);
  let collapsed = new Set((saved.collapsed || []).map(keyOf));
  let rootPref = saved.root || null;       // tip names on one side of a chosen root; null: midpoint

  let base = midpointRoot(tree);
  if (Array.isArray(rootPref)) {
    const c = cladeOf(base, rootPref);
    if (c) base = rerootAbove(base, c.node); else rootPref = null;
  }

  let selected = new Set();
  let anchor = null;      // the tip a shift-click extends from
  let cursor = null;      // the tip the arrow keys move from
  let kx = 1, ky = 1;     // zoom across and down
  let disp = null;        // the tree as drawn (sorted copy of base)
  let nodes = [];         // every node of disp, by data-i
  let rows = [];          // the visible rows top to bottom: a tip or a collapsed clade
  let lastOrder = "";
  let showScale = true;   // the "substitutions per site" bar (the figure dialog can turn it off)

  const status = h("p.tv-status");
  const findBox = h("input.tv-find", { type: "search", placeholder: "Find a tip", spellcheck: false, "aria-label": "Find a tip by name" });
  const svg = el("svg", { class: "tree tv-svg", role: "img", "aria-label": "Phylogenetic tree" });
  const view = h("div.tv-view", { tabIndex: 0, "aria-label": "Tree. Arrow keys move between tips." });
  view.append(svg);
  const bar = tools || h("div.fig-tools");
  const lengthsSeg = h("div.seg.mini", { role: "group", "aria-label": "Branches" });
  function renderBar() {
    fill(lengthsSeg, [[true, "Branch lengths"], [false, "Cladogram"]].map(([v, label]) => h("button", { type: "button",
      "aria-pressed": String(opts.lengths === v), onclick: () => { opts.lengths = v; draw(); save(); renderBar(); } }, label)));
    fill(bar,
      h("button.btn.mini", { type: "button", title: `Fit the whole tree (${keyLabel("0")})`, onclick: fit }, "Fit"),
      h("button.btn.mini", { type: "button", "aria-label": "Zoom out", title: "Zoom out (-)", onclick: () => zoomBy(1 / 1.4) }, "−"),
      h("button.btn.mini", { type: "button", "aria-label": "Zoom in", title: "Zoom in (+)", onclick: () => zoomBy(1.4) }, "+"),
      h("button.btn.mini", { type: "button", onclick: (e) => menu(e.currentTarget, rootItems()) }, "Root", icon("down")),
      h("button.btn.mini", { type: "button", onclick: (e) => menu(e.currentTarget, orderItems()) }, "Order", icon("down")),
      lengthsSeg,
      hasSupport ? h("label.check.tv-support", h("input", { type: "checkbox", checked: opts.support,
        onchange: (e) => { opts.support = e.target.checked; draw(); save(); } }), "Support") : null,
      findBox,
      h("span.sb-space"),
      h("button.btn.mini", { type: "button", onclick: (e) => menu(e.currentTarget, [
        { label: "Save figure…", run: saveFigureAs },
        "-",
        { label: "Save as SVG", run: () => saveAs("svg") },
        { label: "Save as PNG", run: () => saveAs("png") },
        { label: "Save as Newick (as rooted here)", run: () => download(fileName + ".nwk", toNewick(disp)) },
      ]) }, "Save", icon("down")));
  }
  const rootItems = (n = null) => {
    const target = n || mrca();
    return [
      { label: "Root at the midpoint", checked: !rootPref, run: () => { base = midpointRoot(tree); rootPref = null; changed(); } },
      { label: selected.size ? "Root on the branch above the selection" : "Root above the selection (select a clade first)",
        disabled: !target || target === disp, run: () => reroot(target) },
    ];
  };
  const orderItems = () => [["last", "Larger clades at the bottom"], ["first", "Larger clades at the top"], ["none", "As built"]]
    .map(([v, label]) => ({ label, checked: opts.order === v, run: () => { opts.order = v; draw(); save(); } }));

  if (!tools) host.append(bar);
  host.append(view, status);
  renderBar();

  // --- the model ----------------------------------------------------------------------------
  function save() {
    const live = new Set(nodes.filter((n) => n.children.length).map((n) => n._key));
    pref.set(prefKey, { ...opts, root: rootPref, collapsed: [...collapsed].filter((k) => live.has(k) || !nodes.length).map((k) => k.split("\u0001")) });
  }
  let rootSaid;
  function changed() {
    draw(); save();
    const now = rootPref ? rootPref.join("\u0001") : "";
    if (now !== rootSaid) { rootSaid = now; onRoot(rootPref ? rootPref.slice() : null); }
  }
  function reroot(n) {
    if (!n || n === disp) return;
    base = rerootAbove(disp, n);
    rootPref = base.children[0] ? leaves(base.children[0]).map((t) => t.name) : null;
    changed();
  }
  /** The smallest clade holding every selected tip (or the cursor's tip). */
  function mrca(names = selected) {
    if (!names.size || !disp) return null;
    let best = null;
    for (const n of nodes) if (n._tips.length >= names.size && (!best || n._tips.length < best._tips.length)
      && [...names].every((t) => n._tipSet.has(t))) best = n;
    return best;
  }
  function setSelection(names, { quiet = false } = {}) {
    selected = new Set(names);
    paintSelection();
    if (!quiet) onSelect(new Set(selected));
  }

  // --- layout and drawing -------------------------------------------------------------------
  function prepare() {
    disp = clone(base);
    if (opts.order !== "none") ladderize(disp, opts.order === "first" ? -1 : 1);
    nodes = [];
    (function walk(n, parent, d) {
      n._i = nodes.length;
      nodes.push(n);
      n._parent = parent;
      n._d = parent ? d + n.length : 0;
      n._tips = n.children.length ? [] : [n.name];
      n._h = 0;
      n._far = n._d;
      for (const c of n.children) {
        walk(c, n, n._d);
        for (const t of c._tips) n._tips.push(t);
        n._h = Math.max(n._h, c._h + 1);
        n._far = Math.max(n._far, c._far);
      }
      n._tipSet = n.children.length ? new Set(n._tips) : null;
    })(disp, null, 0);
    for (const n of nodes) {
      if (!n.children.length) n._tipSet = new Set(n._tips);
      if (n.children.length && (collapsed.size || n === disp)) n._key = keyOf(n._tips);
    }
    rows = [];
    (function place(n) {
      if (!n.children.length || (n !== disp && collapsed.has(n._key))) { n._row = rows.length; rows.push(n); return; }
      for (const c of n.children) place(c);
    })(disp);
    const order = rows.flatMap((r) => r._tips);
    if (order.join("\n") !== lastOrder) { lastOrder = order.join("\n"); onOrder(order); }
  }
  const rowLabel = (r) => (r.children.length ? `${r.name || r._tips[0] + " and others"} (${r._tips.length} tips)` : r.name);

  function geometry(forExport) {
    const maxLen = Math.max(4, ...rows.map((r) => rowLabel(r).length));
    const labelW = Math.min(320, maxLen * CHAR + 18);
    const viewW = forExport ? 760 : Math.max(360, view.clientWidth - 2);
    const annW = annotate?.width || 0;
    const plotW = Math.max(160, viewW - 2 * PAD - labelW - (forExport ? 0 : annW)) * (forExport ? 1 : kx);
    const row = forExport ? ROW : ROW * ky;
    const maxDepth = disp._far || 0;
    const maxH = disp._h || 1;
    const x = (n) => PAD + (opts.lengths ? (maxDepth ? (n._d / maxDepth) * plotW : 0) : ((maxH - n._h) / maxH) * plotW);
    const farX = (n) => PAD + (opts.lengths ? (maxDepth ? (n._far / maxDepth) * plotW : 0) : plotW);
    const scaleH = opts.lengths && maxDepth > 0 ? 34 : 0;
    return { labelW, plotW, row, x, farX, maxDepth, W: PAD * 2 + plotW + labelW + annW, H: PAD * 2 + topH() + rows.length * row + scaleH,
      labels: row >= 11, annX: PAD + plotW + labelW };
  }

  function render(target, forExport = false) {
    const G = geometry(forExport);
    const { x, row } = G;
    // y of every node: rows for the visible ones, the middle of the children above them
    (function ys(n) {
      if (n._row != null && rows[n._row] === n) { n._y = PAD + topH() + n._row * row + row / 2; return; }
      for (const c of n.children) ys(c);
      n._y = (n.children[0]._y + n.children[n.children.length - 1]._y) / 2;
    })(disp);
    target.replaceChildren();
    target.setAttribute("width", G.W);
    target.setAttribute("height", G.H);
    if (forExport) target.setAttribute("viewBox", `0 0 ${G.W} ${G.H}`);
    else target.removeAttribute("viewBox");
    const supportShown = (n) => opts.support && n !== disp && n.support != null && n.support >= (n.support <= 1 ? 0.7 : 70);
    function nodeG(n, parentX) {
      const isRow = rows[n._row] === n;
      const tip = !n.children.length;
      const g = el("g", { class: "tn" + (tip ? " leaf" : isRow ? " folded" : " inner") + (n.name === highlight && tip ? " ref" : ""), "data-i": n._i });
      const nx = x(n);
      if (n !== disp) {
        if (!forExport) g.append(el("line", { x1: parentX, y1: n._y, x2: nx, y2: n._y, class: "hit" }));
        g.append(el("line", { x1: parentX, y1: n._y, x2: nx, y2: n._y, class: "branch" }));
      }
      if (tip || isRow) {
        const label = rowLabel(n);
        const lx = tip ? nx : G.farX(n);
        if (!tip) g.append(el("path", { d: `M${nx},${n._y}L${lx},${n._y - Math.min(row, 22) * 0.42}L${lx},${n._y + Math.min(row, 22) * 0.42}Z`, class: "fold" }));
        else g.append(el("circle", { cx: nx, cy: n._y, r: G.labels ? 3 : 2, class: "tip" + (n.name === highlight ? " ref" : "") }));
        if (G.labels) {
          const w = label.length * CHAR + 10;
          if (!forExport || n._tips.every((t) => selected.has(t))) {
            g.append(el("rect", { x: lx + 4, y: n._y - Math.min(row, 22) / 2 + 1, width: w, height: Math.min(row, 22) - 2, rx: 3, class: "lbl-bg" }));
          }
          g.append(el("text", { x: lx + 8, y: n._y + 4, class: "tip-label" + (n.name === highlight && tip ? " ref" : "") }, label));
        }
        if (annotate?.tip) {
          const extra = annotate.tip({ name: tip ? n.name : null, names: n._tips, y: n._y, row, x: G.annX, forExport,
            labelEnd: G.labels ? lx + 12 + label.length * CHAR : lx + 6 });
          if (extra) g.append(...[].concat(extra).filter(Boolean));
        }
      } else {
        const ys = n.children.map((c) => c._y);
        const y1 = Math.min(...ys), y2 = Math.max(...ys);
        if (!forExport) g.append(el("line", { x1: nx, y1, x2: nx, y2, class: "hit" }));
        g.append(el("line", { x1: nx, y1, x2: nx, y2, class: "branch" }));
        if (supportShown(n)) {
          const near = nx < PAD + 30;   // (by the left edge the number goes to the right of the node)
          g.append(el("text", { x: near ? nx + 4 : nx - 4, y: n._y - 4, "text-anchor": near ? "start" : "end", class: "support" },
            n.support <= 1 ? n.support.toFixed(2) : String(n.support)));
        }
        if (!forExport) g.append(el("circle", { cx: nx, cy: n._y, r: 3.5, class: "nd" }));
        for (const c of n.children) g.append(nodeG(c, nx));
      }
      return g;
    }
    target.append(nodeG(disp, x(disp)));
    if (annotate?.head) {
      const extra = annotate.head({ x: G.annX, top: PAD + topH(), forExport });
      if (extra) target.append(...[].concat(extra).filter(Boolean));
    }
    // scale bar: a round number near a fifth of the tree depth
    if (opts.lengths && G.maxDepth > 0 && showScale) {
      const raw = G.maxDepth / 5;
      const p = 10 ** Math.floor(Math.log10(raw));
      const step = [1, 2, 5, 10].map((m) => m * p).find((v) => v >= raw * 0.75) || p;
      const y = G.H - PAD - 10;
      target.append(el("line", { x1: PAD, y1: y, x2: PAD + (step / G.maxDepth) * G.plotW, y2: y, class: "scale" }));
      target.append(el("text", { x: PAD, y: y + 16, class: "scale-label" }, `${Number(step.toPrecision(2))} substitutions per site`));
    }
    return G;
  }

  let geo = null;
  function draw() {
    prepare();
    geo = render(svg);
    paintSelection();
    view.classList.toggle("tv-small", !geo.labels);
  }
  function paintSelection() {
    for (const g of svg.querySelectorAll("g.tn")) {
      const n = nodes[g.dataset.i];
      const on = !!n && n._tips.every((t) => selected.has(t));
      g.classList.toggle("sel", on);
      g.classList.toggle("cur", !!n && rows[n._row] === n && cursor != null && n._tipSet.has(cursor));
    }
    const names = [...selected];
    fill(status, names.length
      ? [h("strong", plural(names.length, "tip") + " selected"), ": ", names.slice(0, 8).join(", "), names.length > 8 ? ` and ${names.length - 8} more` : "",
        sampleFor(names[0]) && names.length === 1 ? [" · ", h("button.link", { type: "button", onclick: () => openSample(names[0]) }, "Open the sample")] : null]
      : `${plural(tipNames.length, "tip")}. Click a tip or branch to select it; right-click for more. ${keyLabel("mod")} and the wheel zoom; drag to move.`);
  }
  function openSample(name) {
    const s = sampleFor(name);
    if (s) go(`#/s/${s.id}`);
  }

  // --- zoom and pan -------------------------------------------------------------------------
  function zoomBy(f, at = null) {
    const minKy = Math.min(1, Math.max(0.05, (Math.min(innerHeight * 0.7, 900) - 2 * PAD - topH() - 40) / (rows.length * ROW)));
    const nkx = Math.max(1, Math.min(30, kx * f));
    const nky = Math.max(minKy, Math.min(30, ky * f));
    if (nkx === kx && nky === ky) return;
    const r = view.getBoundingClientRect();
    const px = at ? at.x - r.left : view.clientWidth / 2;
    const py = at ? at.y - r.top : view.clientHeight / 2;
    const cx = view.scrollLeft + px, cy = view.scrollTop + py;
    const fx = nkx / kx, fy = nky / ky;
    kx = nkx; ky = nky;
    draw();
    view.scrollLeft = (cx - PAD) * fx + PAD - px;
    view.scrollTop = (cy - PAD - topH()) * fy + PAD + topH() - py;
  }
  function fit() {
    kx = 1;
    ky = Math.min(1, Math.max(0.05, (Math.min(innerHeight * 0.7, 900) - 2 * PAD - topH() - 40) / (rows.length * ROW)));
    draw();
    view.scrollTo(0, 0);
  }
  let wheelF = 1, wheelAt = null, wheelRaf = 0;
  view.addEventListener("wheel", (e) => {
    if (!isMod(e)) return;   // (a trackpad pinch arrives as a wheel with ctrl in Chrome, Edge and Firefox)
    e.preventDefault();
    wheelF *= Math.exp(-e.deltaY * (e.deltaMode === 1 ? 0.05 : 0.0025));
    wheelAt = { x: e.clientX, y: e.clientY };
    if (!wheelRaf) wheelRaf = requestAnimationFrame(() => { wheelRaf = 0; const f = wheelF; wheelF = 1; zoomBy(f, wheelAt); });
  }, { passive: false });
  // Safari's trackpad pinch
  let gestureK = 1;
  view.addEventListener("gesturestart", (e) => { e.preventDefault(); gestureK = 1; });
  view.addEventListener("gesturechange", (e) => { e.preventDefault(); zoomBy(e.scale / gestureK, { x: e.clientX, y: e.clientY }); gestureK = e.scale; });
  // drag to pan (a press that does not move is a click); two fingers on a touch screen pinch
  const touches = new Map();
  let press = null;
  view.addEventListener("pointerdown", (e) => {
    if (e.pointerType === "touch") {
      touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (touches.size === 2) press = null;
      if (touches.size > 1) return;
    }
    if (e.button !== 0) return;
    press = { x: e.clientX, y: e.clientY, sl: view.scrollLeft, st: view.scrollTop, moved: false, id: e.pointerId };
  });
  view.addEventListener("pointermove", (e) => {
    if (e.pointerType === "touch" && touches.has(e.pointerId) && touches.size === 2) {
      const [a, b] = [...touches.values()];
      const before = Math.hypot(a.x - b.x, a.y - b.y);
      touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
      const [c, d] = [...touches.values()];
      const after = Math.hypot(c.x - d.x, c.y - d.y);
      if (before > 0) zoomBy(after / before, { x: (c.x + d.x) / 2, y: (c.y + d.y) / 2 });
      return;
    }
    if (!press || e.pointerId !== press.id) return;
    const dx = e.clientX - press.x, dy = e.clientY - press.y;
    if (!press.moved && Math.hypot(dx, dy) < 4) return;
    if (!press.moved) { press.moved = true; view.setPointerCapture(e.pointerId); view.classList.add("panning"); }
    view.scrollLeft = press.sl - dx;
    view.scrollTop = press.st - dy;
  });
  const release = (e) => {
    touches.delete(e.pointerId);
    if (press && e.pointerId === press.id && press.moved) { view.classList.remove("panning"); press.wasDrag = true; }
  };
  view.addEventListener("pointerup", release);
  view.addEventListener("pointercancel", (e) => { release(e); press = null; });

  // --- hover, click, keys, menu ---------------------------------------------------------------
  let hot = null;
  const nodeAt = (target) => {
    const g = target.closest?.("g.tn");
    return g && svg.contains(g) ? nodes[g.dataset.i] : null;
  };
  svg.addEventListener("pointerover", (e) => {
    const g = e.target.closest("g.tn");
    if (g === hot) return;
    hot?.classList.remove("hot");
    hot = g;
    g?.classList.add("hot");
    const n = g ? nodes[g.dataset.i] : null;
    view.title = !n ? "" : !n.children.length ? `${n.name}\nbranch ${Number(n.length.toPrecision(4))}`
      : `${plural(n._tips.length, "tip")}${n.support != null ? `, support ${n.support}` : ""}\nbranch ${Number(n.length.toPrecision(4))}`;
  });
  svg.addEventListener("pointerleave", () => { hot?.classList.remove("hot"); hot = null; });

  view.addEventListener("click", (e) => {
    if (press?.wasDrag) { press = null; return; }
    press = null;
    const n = nodeAt(e.target);
    if (!n) { if (!isMod(e) && !e.shiftKey) { cursor = null; setSelection([]); } return; }
    clickNode(n, e);
  });
  function clickNode(n, e) {
    const row = rows[n._row] === n;
    if (e.shiftKey && anchor != null && row) {
      const a = rows.findIndex((r) => r._tipSet.has(anchor));
      const b = n._row;
      const span = rows.slice(Math.min(a, b), Math.max(a, b) + 1).flatMap((r) => r._tips);
      cursor = n._tips[0];
      return setSelection(isMod(e) ? [...selected, ...span] : span);
    }
    if (isMod(e)) {
      const all = n._tips.every((t) => selected.has(t));
      const next = new Set(selected);
      for (const t of n._tips) all ? next.delete(t) : next.add(t);
      anchor = cursor = n._tips[0];
      return setSelection(next);
    }
    anchor = cursor = n._tips[0];
    setSelection(n._tips);
  }
  view.addEventListener("dblclick", (e) => {
    const n = nodeAt(e.target);
    if (n && n.children.length) { toggleCollapse(n); e.preventDefault(); }
    else if (n && sampleFor(n.name)) openSample(n.name);
  });
  function toggleCollapse(n) {
    if (!n.children.length || n === disp) return;
    if (collapsed.has(n._key)) collapsed.delete(n._key);
    else { if (!n._key) n._key = keyOf(n._tips); collapsed.add(n._key); }
    changed();
  }
  const namesFor = (n) => (n && !n._tips.every((t) => selected.has(t)) ? n._tips : [...selected]);
  view.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    const n = nodeAt(e.target);
    if (n && !n._tips.every((t) => selected.has(t))) { anchor = cursor = n._tips[0]; setSelection(n._tips); }
    const names = namesFor(n);
    const sample = names.length === 1 ? sampleFor(names[0]) : null;
    const clade = n && n.children.length ? n : null;
    menu({ x: e.clientX, y: e.clientY }, [
      clade ? { label: `Select the clade (${plural(clade._tips.length, "tip")})`, run: () => setSelection(clade._tips) } : null,
      n && n !== disp ? { label: "Root here", run: () => reroot(n) } : null,
      clade && clade !== disp ? { label: collapsed.has(clade._key) ? "Expand" : "Collapse", run: () => toggleCollapse(clade) } : null,
      names.length ? { label: names.length === 1 ? "Copy the name" : `Copy ${names.length} names`, key: "mod+c", run: () => copyNames(names) } : null,
      sample ? { label: `Open the sample ${sample.name}`, run: () => openSample(names[0]) } : null,
      "-",
      { label: "Root at the midpoint", checked: !rootPref, run: () => { base = midpointRoot(tree); rootPref = null; changed(); } },
      collapsed.size ? { label: "Expand everything", run: () => { collapsed.clear(); changed(); } } : null,
      { label: "Select all", key: "mod+a", run: () => setSelection(tipNames) },
      { label: "Fit the whole tree", key: "0", run: fit },
    ]);
  });
  async function copyNames(names) {
    if (await copyText(names.join("\n") + "\n")) toast(names.length === 1 ? `Copied ${names[0]}` : `Copied ${names.length} names`);
  }
  view.addEventListener("copy", (e) => {
    if (!selected.size) return;
    e.preventDefault();
    e.clipboardData.setData("text/plain", [...selected].join("\n") + "\n");
    toast(`Copied ${plural(selected.size, "name")}`);
  });
  view.addEventListener("keydown", (e) => {
    const k = e.key;
    if (k === "ArrowDown" || k === "ArrowUp") {
      e.preventDefault();
      if (!rows.length) return;
      let i = cursor != null ? rows.findIndex((r) => r._tipSet.has(cursor)) : -1;
      i = i < 0 ? 0 : Math.max(0, Math.min(rows.length - 1, i + (k === "ArrowDown" ? 1 : -1)));
      const r = rows[i];
      clickNode(r, { shiftKey: e.shiftKey, ctrlKey: false, metaKey: false });
      reveal(r);
    } else if (k === "ArrowLeft") {
      e.preventDefault();
      const m = mrca();
      const up = m && (m.children.length && m._tips.length > selected.size ? m : m._parent);
      if (up) { setSelection(up._tips); reveal(up); }
    } else if (k === "ArrowRight") {
      e.preventDefault();
      const m = mrca();
      if (m && m.children.length) { const r = rows.find((x) => m._tipSet.has(x._tips[0])); if (r) clickNode(r, {}); }
    } else if (k === "Escape") { if (selected.size) { e.preventDefault(); setSelection([]); } }
    else if (k === "Enter") { if (selected.size === 1) openSample([...selected][0]); }
    else if ((k === "a" || k === "A") && isMod(e)) { e.preventDefault(); setSelection(tipNames); }
    // Firefox only fires "copy" when the page itself has a text selection, and the picked
    // tips are kept in script, not in the DOM: copy here and stop the default, so the
    // engines that would fire "copy" (WebKit, Chrome) do not copy a second time.
    else if ((k === "c" || k === "C") && isMod(e) && !e.shiftKey && !e.altKey) {
      if (!selected.size) return;
      e.preventDefault();
      copyNames([...selected]);
    }
    else if (k === "+" || k === "=") { e.preventDefault(); zoomBy(1.4); }
    else if (k === "-" || k === "_") { e.preventDefault(); zoomBy(1 / 1.4); }
    else if (k === "0" && !isMod(e)) { e.preventDefault(); fit(); }
  });
  function reveal(n) {
    if (n._y == null) return;
    const top = n._y - 30, bottom = n._y + 30;
    if (top < view.scrollTop) view.scrollTop = top;
    else if (bottom > view.scrollTop + view.clientHeight) view.scrollTop = bottom - view.clientHeight;
    const left = Math.max(0, geo.x(n) - 40);
    if (left < view.scrollLeft || left > view.scrollLeft + view.clientWidth - 80) view.scrollLeft = left;
  }

  // --- find ---------------------------------------------------------------------------------
  let found = [], foundAt = 0;
  findBox.addEventListener("input", () => {
    const q = findBox.value.trim().toLowerCase();
    found = q ? tipNames.filter((t) => t.toLowerCase().includes(q)) : [];
    foundAt = 0;
    if (!q) return;
    if (!found.length) { fill(status, "No tip has that in its name."); return; }
    showFound();
  });
  findBox.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && found.length) { e.preventDefault(); foundAt = (foundAt + (e.shiftKey ? found.length - 1 : 1)) % found.length; showFound(true); }
    else if (e.key === "Escape") { findBox.value = ""; found = []; view.focus(); }
  });
  function showFound(one = false) {
    const t = found[foundAt];
    // open any collapsed clade the tip is in
    let opened = false;
    for (const n of nodes) if (n.children.length && collapsed.has(n._key) && n._tipSet.has(t)) { collapsed.delete(n._key); opened = true; }
    if (opened) changed();
    anchor = cursor = t;
    setSelection(one ? [t] : found);
    const r = rows.find((x) => x._tipSet.has(t));
    if (r) reveal(r);
    if (found.length > 1) status.append(` · ${foundAt + 1} of ${found.length} (Enter for the next)`);
  }

  // --- saving -------------------------------------------------------------------------------
  // The tree drawn afresh at its normal size for a file: no hover or keyboard marks, the
  // selected tips still marked. The figure dialog says whether to show support values and
  // the scale bar.
  function exportSvg({ support = opts.support, scaleBar = true } = {}) {
    const wasSupport = opts.support, wasScale = showScale;
    opts.support = support;
    showScale = scaleBar;
    const out = el("svg", { class: "tree tv-export" });
    try { render(out, true); } finally { opts.support = wasSupport; showScale = wasScale; }
    for (const g of out.querySelectorAll("g.tn")) {
      const n = nodes[g.dataset.i];
      if (n && n._tips.every((t) => selected.has(t))) g.classList.add("sel");
    }
    return out;
  }
  async function saveFigureAs() {
    const { saveFigure } = await import("./figure.js");
    saveFigure({ key: "tree", name: fileName, title: "", tree: true, treeScale: true,
      render: (o) => exportSvg({ support: o.support, scaleBar: o.scaleBar !== false }) });
  }
  async function saveAs(kind) {
    // drawn afresh at the normal size, without the hover and keyboard marks; selected tips stay marked
    const out = el("svg", { class: "tree tv-export" });
    const holder = h("div", { style: "position:fixed;left:-10000px;top:0;visibility:hidden" });
    holder.append(out);
    document.body.append(holder);
    try {
      inLightTheme(() => render(out, true));
      for (const g of out.querySelectorAll("g.tn")) {
        const n = nodes[g.dataset.i];
        if (n && n._tips.every((t) => selected.has(t))) g.classList.add("sel");
      }
      if (kind === "svg") download(fileName + ".svg", inLightTheme(() => svgToString(out)));
      else download(fileName + ".png", await svgToPng(out, { scale: 3 }));
    } catch (err) { toast(String(err.message || err)); }
    finally { holder.remove(); }
  }

  // --- size changes -------------------------------------------------------------------------
  let lastW = 0;
  const ro = new ResizeObserver(() => {
    const w = view.clientWidth;
    if (w && Math.abs(w - lastW) > 1) { lastW = w; draw(); }
  });
  ro.observe(view);
  draw();
  rootSaid = rootPref ? rootPref.join("\u0001") : "";
  onRoot(rootPref ? rootPref.slice() : null);

  return {
    select(names, add = false) {
      const list = [...names].filter((t) => tipNames.includes(t));
      if (list.length) { anchor = cursor = list[0]; }
      setSelection(add ? [...selected, ...list] : list, { quiet: true });
      const r = list.length ? rows.find((x) => x._tipSet.has(list[0])) : null;
      if (r) reveal(r);
    },
    selected: () => new Set(selected),
    order: () => rows.flatMap((r) => r._tips),
    /** Draw again (what `annotate` shows has changed). */
    redraw: () => draw(),
    /** Open "Save figure" for the tree as drawn. */
    saveFigure: () => saveFigureAs(),
    destroy() { ro.disconnect(); },
  };
}
