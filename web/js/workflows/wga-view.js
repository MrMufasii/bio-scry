// The results of "Compare genomes": stacked genomes joined by bands where they align
// (or a dot plot of one pair), with the numbers, the collinear blocks and the unique
// regions in tables linked to the drawing both ways. Drawn on a canvas; the same drawing
// code writes the SVG and PNG exports (a painter for each).
//
// Everything is worked out again from the saved alignments (lib/wga.js: compare) when the
// minimum block length, the gap allowance or the minimum unique length change.
import { h, icon, pref, download, toast, isMac } from "../ui/dom.js";
import { dataTable } from "../ui/table.js";
import { hooks } from "../core/runner.js";
import { compare, layoutGenomes, toDisplay, fromDisplay, project, side, blocksTsv, uniqueTsv, pairsTsv, FastaSlicer } from "../lib/wga.js";
import { fromGenbank } from "../lib/seqio.js";
import { DEFAULTS } from "./wga.js";

const BAR_H = 12, ROW_TOP = 17, ROW = ROW_TOP + BAR_H + 17, LEFT = 176, RIGHT = 14;
const LIGHT = { ink: "#11161b", ink2: "#4a535d", ink3: "#7b8591", line: "#e2e5e9", line2: "#cdd2d8", surface: "#ffffff",
  surface2: "#f3f4f6", accent: "#1f4fa8", fwd: "#2f6fb8", inv: "#cf7c10", uniq: "#8a46b8", gene: "#5d6b78", bar1: "#c9d0d8", bar2: "#aeb7c2" };
const DARK = { fwd: "#5d98e3", inv: "#e9a446", uniq: "#b47ae0", gene: "#93a0ad", bar1: "#3a434d", bar2: "#4b5662" };
const fmt = (n) => Math.round(n).toLocaleString();
const pct = (x, d = 1) => (100 * x).toFixed(d);
function bpShort(n) {
  const a = Math.abs(n);
  if (a >= 1e6) return (n / 1e6).toFixed(a >= 1e7 ? 0 : a % 1e6 ? 2 : 0).replace(/\.?0+$/, "") + " Mb";
  if (a >= 1e3) return (n / 1e3).toFixed(a % 1e3 ? 1 : 0).replace(/\.0$/, "") + " kb";
  return Math.round(n) + " bp";
}
function tickStep(span, px) {
  const want = span / Math.max(2, px / 110);
  const p = 10 ** Math.floor(Math.log10(want));
  for (const m of [1, 2, 5, 10]) if (m * p >= want) return m * p;
  return 10 * p;
}
const idAlpha = (id) => Math.max(0.16, Math.min(0.85, 0.16 + 0.69 * ((id - 0.75) / 0.25)));

function palette(light = false) {
  if (light) return { ...LIGHT };
  const cs = getComputedStyle(document.documentElement);
  const v = (name, fb) => cs.getPropertyValue(name).trim() || fb;
  const dark = document.documentElement.dataset.theme === "dark";
  return { ...LIGHT, ...(dark ? DARK : {}), ink: v("--ink", LIGHT.ink), ink2: v("--ink-2", LIGHT.ink2), ink3: v("--ink-3", LIGHT.ink3),
    line: v("--line", LIGHT.line), line2: v("--line-2", LIGHT.line2), surface: v("--surface", LIGHT.surface),
    surface2: v("--surface-2", LIGHT.surface2), accent: v("--accent", LIGHT.accent) };
}
// where the pointer last went down (a menu for a table row opens there)
let lastPoint = null;
if (typeof addEventListener === "function") addEventListener("pointerdown", (e) => { lastPoint = { x: e.clientX, y: e.clientY }; }, true);
const SANS = '"IBM Plex Sans", system-ui, -apple-system, "Segoe UI", sans-serif';

// --- painters: the same drawing on a canvas or into SVG ----------------------------------------
function canvasPainter(ctx) {
  const font = (o) => `${o.weight || 400} ${o.size || 11}px ${SANS}`;
  return {
    rect(x, y, w, hh, c, a = 1) { ctx.globalAlpha = a; ctx.fillStyle = c; ctx.fillRect(x, y, w, hh); },
    frame(x, y, w, hh, c, lw = 1, a = 1) { ctx.globalAlpha = a; ctx.strokeStyle = c; ctx.lineWidth = lw; ctx.strokeRect(x, y, w, hh); },
    poly(pts, c, a = 1) {
      ctx.globalAlpha = a; ctx.fillStyle = c; ctx.beginPath(); ctx.moveTo(pts[0][0], pts[0][1]);
      for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
      ctx.closePath(); ctx.fill();
    },
    line(x1, y1, x2, y2, c, lw = 1, a = 1, dash = null) {
      ctx.globalAlpha = a; ctx.strokeStyle = c; ctx.lineWidth = lw; ctx.setLineDash(dash || []);
      ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke(); ctx.setLineDash([]);
    },
    text(x, y, s, o = {}) {
      ctx.globalAlpha = o.alpha ?? 1; ctx.fillStyle = o.color; ctx.font = font(o);
      ctx.textAlign = o.align || "left"; ctx.textBaseline = o.baseline || "alphabetic"; ctx.fillText(s, x, y);
    },
    measure(s, o = {}) { ctx.font = font(o); return ctx.measureText(s).width; },
    clip(x, y, w, hh) { ctx.save(); ctx.beginPath(); ctx.rect(x, y, w, hh); ctx.clip(); },
    unclip() { ctx.restore(); },
  };
}
function svgPainter() {
  const out = [];
  let clips = 0;
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  const r = (x) => Math.round(x * 100) / 100;
  const op = (a) => (a < 1 ? ` fill-opacity="${r(a)}"` : "");
  return {
    rect(x, y, w, hh, c, a = 1) { out.push(`<rect x="${r(x)}" y="${r(y)}" width="${r(Math.max(0, w))}" height="${r(hh)}" fill="${c}"${op(a)}/>`); },
    frame(x, y, w, hh, c, lw = 1, a = 1) { out.push(`<rect x="${r(x)}" y="${r(y)}" width="${r(w)}" height="${r(hh)}" fill="none" stroke="${c}" stroke-width="${lw}" stroke-opacity="${a}"/>`); },
    poly(pts, c, a = 1) { out.push(`<polygon points="${pts.map(([x, y]) => r(x) + "," + r(y)).join(" ")}" fill="${c}"${op(a)}/>`); },
    line(x1, y1, x2, y2, c, lw = 1, a = 1, dash = null) {
      out.push(`<line x1="${r(x1)}" y1="${r(y1)}" x2="${r(x2)}" y2="${r(y2)}" stroke="${c}" stroke-width="${lw}" stroke-opacity="${a}"${dash ? ` stroke-dasharray="${dash.join(" ")}"` : ""}/>`);
    },
    text(x, y, s, o = {}) {
      const anchor = { left: "start", center: "middle", right: "end" }[o.align || "left"];
      const base = o.baseline === "middle" ? ' dominant-baseline="central"' : o.baseline === "top" ? ' dominant-baseline="hanging"' : "";
      out.push(`<text x="${r(x)}" y="${r(y)}" font-family='${SANS.replace(/'/g, "")}' font-size="${o.size || 11}" font-weight="${o.weight || 400}" fill="${o.color}" text-anchor="${anchor}"${base}${o.alpha != null && o.alpha < 1 ? ` fill-opacity="${o.alpha}"` : ""}>${esc(s)}</text>`);
    },
    measure(s, o = {}) { return String(s).length * (o.size || 11) * 0.56; },
    clip(x, y, w, hh) { const id = `c${++clips}`; out.push(`<clipPath id="${id}"><rect x="${r(x)}" y="${r(y)}" width="${r(w)}" height="${r(hh)}"/></clipPath><g clip-path="url(#${id})">`); },
    unclip() { out.push("</g>"); },
    svg(W, H) { return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">\n${out.join("\n")}\n</svg>\n`; },
  };
}
function pointInPoly(x, y, pts) {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [xi, yi] = pts[i], [xj, yj] = pts[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
function distToSeg(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1, dy = y2 - y1;
  const t = dx || dy ? Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / (dx * dx + dy * dy))) : 0;
  return Math.hypot(px - x1 - t * dx, py - y1 - t * dy);
}
function fit(P, s, maxW, o) {
  if (P.measure(s, o) <= maxW) return s;
  let t = s;
  while (t.length > 1 && P.measure(t + "…", o) > maxW) t = t.slice(0, -1);
  return t + "…";
}

// --- the view ---------------------------------------------------------------------------------
export function mountView(root, host, data) {
  host.wgaCleanup?.();
  const { genomes, pairs: raw } = data;
  const n = genomes.length;
  const settings = { ...DEFAULTS };
  for (const [k, v] of Object.entries(pref.get("wga.settings", {}))) if (k in settings && Number(v) >= 0) settings[k] = Number(v);
  const st = {
    order: genomes.map((_, i) => i), mode: "tracks", linked: pref.get("wga.linked", true),
    model: null, lay: null, maxLen: 1, win: [], sel: null, proj: null, shapes: [], drag: null,
    genesAt: [], uniqAt: [], hitBlock: new Map(),
    dot: { x: 0, y: 1, win: null },
  };
  const pairOf = (i, j) => st.model.pairs.find((p) => (p.a === i && p.b === j) || (p.a === j && p.b === i));

  // --- controls ---------------------------------------------------------------------------
  const segBtn = (mode, label) => h("button", { type: "button", "aria-pressed": String(st.mode === mode), onclick: () => setMode(mode) }, label);
  const seg = h("div.seg", { role: "group", "aria-label": "View" }, segBtn("tracks", "Genomes"), segBtn("dot", "Dot plot"));
  const genomeSelect = (key) => {
    const s = h("select", { onchange: () => { st.dot[key] = Number(s.value); st.dot.win = null; redraw(); } },
      genomes.map((g, i) => h("option", { value: i }, g.name)));
    return s;
  };
  const dotX = genomeSelect("x"), dotY = genomeSelect("y");
  const dotBar = h("span.wga-dotpick", h("label", "Across ", dotX), h("label", "Up ", dotY),
    h("button.btn.mini", { type: "button", title: "Swap the axes", onclick: () => { [st.dot.x, st.dot.y] = [st.dot.y, st.dot.x]; st.dot.win = null; syncDotPick(); redraw(); } }, "Swap"));
  const linked = h("input", { type: "checkbox", checked: st.linked, onchange: () => { st.linked = linked.checked; pref.set("wga.linked", st.linked); } });
  const linkLabel = h("label.wga-check", { title: "Zoom and move every genome together: the others follow the one you point at, through the alignments" }, linked, "Zoom together");
  const num = (key, label, title) => {
    const input = h("input", { type: "number", min: 0, step: 100, value: settings[key], title });
    input.addEventListener("change", () => {
      const v = Math.max(0, Math.round(Number(input.value) || 0));
      input.value = v;
      if (v === settings[key]) return;
      settings[key] = v;
      pref.set("wga.settings", settings);
      recompute(true);
    });
    return h("label.wga-num", { title }, label, input, h("small", "bp"));
  };
  const zoomBtn = (label, title, run) => h("button.btn.mini", { type: "button", title, "aria-label": title, onclick: run }, label);
  const exportBtn = h("button.btn.mini", { type: "button", onclick: () => exportMenu(exportBtn) }, icon("download"), "Export");
  const bar = h("div.wga-bar",
    seg, dotBar,
    h("span.wga-zoom", zoomBtn("−", "Zoom out", () => zoomAll(1 / 0.6)), zoomBtn("+", "Zoom in", () => zoomAll(0.6)),
      zoomBtn("Fit", "Show whole genomes", () => { fitAll(); redraw(); })),
    linkLabel,
    h("span.wga-space"),
    num("minLen", "Min. block", "Blocks shorter than this are left out of the drawing, the tables and the numbers"),
    num("maxGap", "Join gaps up to", "Alignments in the same order on both genomes join into one block across gaps up to this size"),
    num("minUnique", "Min. unique", "Shortest stretch listed as a unique region"),
    exportBtn);
  const canvas = h("canvas.wga-canvas", { tabIndex: 0, "aria-label": "Genome comparison drawing. Arrow keys move, plus and minus zoom, 0 shows whole genomes." });
  const tip = h("div.wga-tip", { hidden: true });
  const wrap = h("div.wga-wrap", canvas, tip);
  const zoomKey = isMac ? "⌘" : "Ctrl";
  const caption = h("p.hint.wga-caption");
  const pairsHost = h("div.dt-host"), blocksHost = h("div.dt-host"), uniqueHost = h("div.dt-host");
  const blockFilter = h("select", { onchange: () => blocksTable?.refresh() });
  const uniqueFilter = h("select", { onchange: () => uniqueTable?.refresh() },
    h("option", { value: "all" }, "All genomes"), genomes.map((g, i) => h("option", { value: i }, g.name)));
  const pairsHead = h("h4.sub-head", "Pairs"), blocksHead = h("h4.sub-head", "Collinear blocks"), uniqueHead = h("h4.sub-head", "Unique regions");
  host.append(h("div.wga", bar, wrap, caption, pairsHead, pairsHost, blocksHead, blocksHost, uniqueHead, uniqueHost));

  function syncDotPick() { dotX.value = st.dot.x; dotY.value = st.dot.y; }
  function setMode(mode) {
    st.mode = mode;
    for (const b of seg.children) b.setAttribute("aria-pressed", String(b.textContent === (mode === "dot" ? "Dot plot" : "Genomes")));
    dotBar.hidden = mode !== "dot";
    linkLabel.hidden = mode === "dot";
    syncDotPick();
    setCaption();
    redraw();
  }
  function setCaption() {
    caption.textContent = st.mode === "dot"
      ? `Each line is an alignment: rising, same direction; falling, opposite direction. Orange: inverted against the rest of the contig; paler, lower identity. ` +
        `Grey lines are contig ends. ${zoomKey}+scroll or pinch to zoom, drag to move, click a line to select its block.`
      : `Each bar is a genome with its contigs to scale, in order and orientation along the top genome (contig ends are marked). ` +
        `Bands join the stretches neighbouring genomes share (crossed where one is on the other strand): orange, inverted against the rest of the contig; paler, lower identity. ` +
        `Purple under a bar: regions no other genome has. Drag a name to reorder; ${zoomKey}+scroll or pinch to zoom, drag to move, click a band to select its block.`;
  }

  // --- working out --------------------------------------------------------------------------
  function recompute(keepView = false) {
    st.model = compare(genomes, raw, settings);
    st.hitBlock = new Map();
    for (const p of st.model.pairs) {
      const m = new Int32Array(p.hits.length).fill(-1);
      p.blocks.forEach((b, i) => { for (const k of b.hits) m[k] = i; });
      st.hitBlock.set(p, m);
    }
    // a selection is kept when its stretch still exists
    if (st.sel?.b) {
      const p = pairOf(st.sel.p.a, st.sel.p.b);
      const b = p.blocks.find((x) => x.ac === st.sel.b.ac && x.as <= st.sel.b.as && x.ae >= st.sel.b.ae) || null;
      st.sel = b ? { ...st.sel, p, b } : null;
    } else if (st.sel?.u) st.sel = null;
    relayout(keepView);
    if (st.sel) setProjection();
    fillNumbers();
    fillTables();
  }
  function relayout(keepView) {
    st.lay = layoutGenomes(genomes, st.model.pairs, st.order);
    st.maxLen = Math.max(1, ...st.lay.map((l) => l.length));
    st.genesAt = genomes.map((g, gi) => {
      if (!g.genes) return null;
      const list = [];
      for (const [ci, s, e, strand, name] of g.genes) {
        const c = g.contigs[ci];
        const d = c && toDisplay(st.lay[gi], c.name, s, e);
        if (!d) continue;
        list.push({ s: d[0], e: d[1], strand: strand * (st.lay[gi].byName.get(c.name).flip ? -1 : 1), name, contig: c.name, cs: s, ce: e });
      }
      return list.sort((x, y) => x.s - y.s);
    });
    st.uniqAt = genomes.map(() => []);
    for (const u of st.model.unique) {
      const d = toDisplay(st.lay[u.g], u.contig, u.start, u.end);
      if (d) st.uniqAt[u.g].push({ s: d[0], e: d[1], u });
    }
    if (!keepView || st.win.length !== n) fitAll();
    if (st.sel) setProjection();
    redraw();
  }
  function fitAll() {
    st.win = genomes.map(() => ({ s: -st.maxLen * 0.005, e: st.maxLen * 1.005 }));
    st.dot.win = null;
  }

  // --- numbers and tables ------------------------------------------------------------------
  function fillNumbers() {
    const t = st.model.totals;
    const uniqueBp = t.uniqueBp.reduce((a, b) => a + b, 0);
    const verdict = root.querySelector("#verdict");
    verdict.className = "verdict";
    verdict.textContent = `${n} genomes compared in ${st.model.pairs.length} pair${st.model.pairs.length === 1 ? "" : "s"}. ` +
      `Identity over aligned bases: ${pct(t.identity, 2)}% on average. ${fmt(t.blocks)} collinear blocks, ${fmt(t.inversions)} inverted, ` +
      `${fmt(t.breakpoints)} rearrangement breakpoint${t.breakpoints === 1 ? "" : "s"}. ` +
      `${bpShort(uniqueBp)} in ${fmt(st.model.unique.length)} region${st.model.unique.length === 1 ? "" : "s"} only one genome has.`;
    const stat = (label, v, unit = "") => h("div", h("dt", label), h("dd", v, unit ? h("small", unit) : null));
    const stats = root.querySelector("#stats");
    stats.replaceChildren(stat("Genomes", String(n)), stat("Average identity", pct(t.identity, 2), "%"), stat("Collinear blocks", fmt(t.blocks)),
      stat("Inverted blocks", fmt(t.inversions)), stat("Breakpoints", fmt(t.breakpoints)), stat("Unique regions", fmt(st.model.unique.length)),
      stat("Unique bases", bpShort(uniqueBp)));
  }

  let pairsTable = null, blocksTable = null, uniqueTable = null;
  let blockRows = [], rowOfBlock = new Map();
  function fillTables() {
    const pairs = st.model.pairs;
    // pairs
    if (!pairsTable) {
      pairsTable = dataTable(pairsHost, {
        id: "wga-pairs", label: "Pairs", rows: pairs, filter: false, save: "pairs.tsv",
        columns: [
          { key: "a", label: "Genome A", value: (p) => genomes[p.a].name },
          { key: "b", label: "Genome B", value: (p) => genomes[p.b].name },
          { key: "fa", label: "A aligned", num: true, value: (p) => p.stats.fracA, text: (p) => pct(p.stats.fracA) + "%" },
          { key: "fb", label: "B aligned", num: true, value: (p) => p.stats.fracB, text: (p) => pct(p.stats.fracB) + "%" },
          { key: "id", label: "Identity", num: true, value: (p) => p.stats.identity, text: (p) => pct(p.stats.identity, 2) + "%" },
          { key: "blocks", label: "Blocks", num: true, value: (p) => p.stats.blocks },
          { key: "inv", label: "Inverted", num: true, value: (p) => p.stats.inversions },
          { key: "bp", label: "Breakpoints", num: true, value: (p) => p.stats.breakpoints },
          { key: "preset", label: "Preset", value: (p) => p.preset || "" },
        ],
        select: (rows) => { if (rows[0] && st.mode === "dot") showPair(rows[0]); },
        activate: (p) => { setMode("dot"); showPair(p); },
        activateLabel: "Show as dot plot",
      });
    } else pairsTable.setRows(pairs);

    // blocks
    blockRows = [];
    rowOfBlock = new Map();
    for (const p of pairs) for (const b of p.blocks) { const r = { p, b }; blockRows.push(r); rowOfBlock.set(b, r); }
    const prev = blockFilter.value;
    blockFilter.replaceChildren(h("option", { value: "all" }, "All pairs"), h("option", { value: "view" }, "Neighbours in the drawing"),
      pairs.map((p, i) => h("option", { value: String(i) }, `${genomes[p.a].name} and ${genomes[p.b].name}`)));
    blockFilter.value = prev && [...blockFilter.options].some((o) => o.value === prev) ? prev : n > 3 ? "view" : "all";
    if (!blocksTable) {
      blocksTable = dataTable(blocksHost, {
        id: "wga-blocks", label: "Collinear blocks", rows: blockRows, filter: "Filter blocks", save: "blocks.tsv",
        tools: [blockFilter],
        where: (r) => {
          const v = blockFilter.value;
          if (v === "all") return true;
          if (v === "view") return isNeighbourPair(r.p);
          return st.model.pairs[Number(v)] === r.p;
        },
        columns: [
          { key: "ga", label: "Genome A", value: (r) => genomes[r.p.a].name },
          { key: "ca", label: "Contig A", value: (r) => r.b.ac },
          { key: "sa", label: "Start A", num: true, value: (r) => r.b.as + 1, text: (r) => fmt(r.b.as + 1) },
          { key: "ea", label: "End A", num: true, value: (r) => r.b.ae, text: (r) => fmt(r.b.ae) },
          { key: "gb", label: "Genome B", value: (r) => genomes[r.p.b].name },
          { key: "cb", label: "Contig B", value: (r) => r.b.bc },
          { key: "sb", label: "Start B", num: true, value: (r) => r.b.bs + 1, text: (r) => fmt(r.b.bs + 1) },
          { key: "eb", label: "End B", num: true, value: (r) => r.b.be, text: (r) => fmt(r.b.be) },
          { key: "len", label: "Length", num: true, value: (r) => r.b.len, text: (r) => fmt(r.b.len) },
          { key: "or", label: "Orientation", value: (r) => (r.p.stats.inverted(r.b) ? "inverted" : "same"),
            cellCls: (r) => (r.p.stats.inverted(r.b) ? "wga-inv" : "") },
          { key: "id", label: "Identity", num: true, value: (r) => r.b.identity, text: (r) => pct(r.b.identity, 2) + "%" },
        ],
        select: (rows) => { if (rows[0]) selectBlock(rows[0].p, rows[0].b, { focus: true, fromTable: true }); },
        activate: (r) => menuAt(blockItems(r)),
        activateLabel: "Show in genome browser…",
        menu: (rows, r) => blockItems(r).slice(1),
        empty: "No blocks at this minimum length.",
      });
    } else blocksTable.setRows(blockRows);

    // unique regions
    if (!uniqueTable) {
      uniqueTable = dataTable(uniqueHost, {
        id: "wga-unique", label: "Unique regions", rows: st.model.unique, filter: "Filter regions", save: "unique-regions.tsv",
        tools: [uniqueFilter],
        where: (u) => uniqueFilter.value === "all" || Number(uniqueFilter.value) === u.g,
        columns: [
          { key: "g", label: "Genome", value: (u) => genomes[u.g].name },
          { key: "c", label: "Contig", value: (u) => u.contig },
          { key: "s", label: "Start", num: true, value: (u) => u.start + 1, text: (u) => fmt(u.start + 1) },
          { key: "e", label: "End", num: true, value: (u) => u.end, text: (u) => fmt(u.end) },
          { key: "len", label: "Length", num: true, value: (u) => u.end - u.start, text: (u) => fmt(u.end - u.start) },
        ],
        select: (rows) => { if (rows[0]) selectUnique(rows[0], { focus: true }); },
        activate: (u) => menuAt(uniqueItems(u)),
        activateLabel: "Show in genome browser…",
        menu: (rows, u) => uniqueItems(u).slice(1),
        empty: "No region is found in one genome only at this minimum length.",
      });
    } else uniqueTable.setRows(st.model.unique);
    blocksHead.textContent = `Collinear blocks (${fmt(blockRows.length)})`;
    uniqueHead.textContent = `Unique regions (${fmt(st.model.unique.length)})`;
  }
  const isNeighbourPair = (p) => {
    for (let k = 0; k + 1 < st.order.length; k++) {
      const x = st.order[k], y = st.order[k + 1];
      if ((p.a === x && p.b === y) || (p.a === y && p.b === x)) return true;
    }
    return false;
  };

  // --- the genome browser ------------------------------------------------------------------
  const browserFiles = new Map(); // genome -> [File] (the same array: the browser does not load it twice)
  function fileOf(g) {
    const want = genomes[g];
    return (root.wgaFiles || []).find((f) => f.name === want.file && f.size === want.size) || null;
  }
  function openInBrowser(g, contig, start, end) {
    const f = fileOf(g);
    if (!f) { toast(`Add ${genomes[g].file} again (above) to open it in the genome browser.`); return; }
    if (browserFiles.get(g)?.[0] !== f) browserFiles.set(g, [f]);
    const pad = Math.max(200, Math.round((end - start) * 0.05));
    hooks.openBrowser(browserFiles.get(g), { chr: contig, start: Math.max(0, start - pad), end: end + pad });
  }
  async function menuAt(items) {
    const { menu } = await import("../ui/overlay.js");
    const row = document.activeElement?.closest?.(".dt") ? document.activeElement : null;
    menu(lastPoint || row || canvas, items);
  }
  function blockItems(r) {
    const { p, b } = r;
    return [
      { label: "Show in the drawing", run: () => selectBlock(p, b, { focus: true }) },
      { label: `Show ${genomes[p.a].name} in genome browser`, run: () => openInBrowser(p.a, b.ac, b.as, b.ae) },
      { label: `Show ${genomes[p.b].name} in genome browser`, run: () => openInBrowser(p.b, b.bc, b.bs, b.be) },
      st.mode === "tracks" ? { label: "Show this pair as a dot plot", run: () => { setMode("dot"); showPair(p); selectBlock(p, b, { focus: true }); } } : null,
    ];
  }
  function uniqueItems(u) {
    return [
      { label: "Show in the drawing", run: () => selectUnique(u, { focus: true }) },
      { label: `Show in genome browser (${genomes[u.g].name})`, run: () => openInBrowser(u.g, u.contig, u.start, u.end) },
    ];
  }
  function showPair(p) {
    const i = st.order.indexOf(p.a), j = st.order.indexOf(p.b);
    [st.dot.x, st.dot.y] = i <= j ? [p.a, p.b] : [p.b, p.a];
    st.dot.win = null;
    syncDotPick();
    redraw();
  }

  // --- selection ----------------------------------------------------------------------------
  function setProjection() {
    const s = st.sel;
    const proj = project(st.model.pairs, s.g, s.contig, s.s, s.e);
    proj.set(s.g, [{ c: s.contig, s: s.s, e: s.e }]);
    st.proj = new Map();
    for (const [g, list] of proj) {
      st.proj.set(g, list.map((x) => toDisplay(st.lay[g], x.c, x.s, x.e)).filter(Boolean));
    }
  }
  function selectBlock(p, b, { focus = false, fromTable = false } = {}) {
    st.sel = { p, b, g: p.a, contig: b.ac, s: b.as, e: b.ae };
    setProjection();
    if (!fromTable) {
      const r = rowOfBlock.get(b);
      if (r && !blocksTable.reveal(r) && blockFilter.value !== "all") { blockFilter.value = "all"; blocksTable.refresh(); blocksTable.reveal(r); }
    }
    if (focus) focusSelection();
    redraw();
  }
  function selectUnique(u, { focus = false, fromTable = true } = {}) {
    st.sel = { u, g: u.g, contig: u.contig, s: u.start, e: u.end };
    setProjection();
    if (!fromTable) {
      if (!uniqueTable.reveal(u) && uniqueFilter.value !== "all") { uniqueFilter.value = "all"; uniqueTable.refresh(); uniqueTable.reveal(u); }
    }
    if (focus) focusSelection();
    redraw();
  }
  function clearSelection() { st.sel = null; st.proj = null; redraw(); }
  function focusSelection() {
    if (!st.proj) return;
    if (st.mode === "dot") {
      const X = st.proj.get(st.dot.x), Y = st.proj.get(st.dot.y);
      if (!X?.length || !Y?.length) return;
      const big = (list) => list.reduce((m, x) => (x[1] - x[0] > m[1] - m[0] ? x : m));
      const [x0, x1] = big(X), [y0, y1] = big(Y);
      const sx = Math.max((x1 - x0) * 3, 5000), sy = Math.max((y1 - y0) * 3, 5000);
      st.dot.win = { xs: (x0 + x1) / 2 - sx / 2, xe: (x0 + x1) / 2 + sx / 2, ys: (y0 + y1) / 2 - sy / 2, ye: (y0 + y1) / 2 + sy / 2 };
      return;
    }
    let span = 0;
    const centers = new Map();
    for (const [g, list] of st.proj) {
      if (!list.length) continue;
      const big = list.reduce((m, x) => (x[1] - x[0] > m[1] - m[0] ? x : m));
      centers.set(g, (big[0] + big[1]) / 2);
      span = Math.max(span, (big[1] - big[0]) * 1.8);
    }
    span = Math.min(Math.max(span, 4000), st.maxLen * 1.01);
    for (const g of st.order) {
      const c = centers.get(g);
      if (c == null) {
        if (!st.linked) continue;
        const w = st.win[g], mid = (w.s + w.e) / 2;
        st.win[g] = { s: mid - span / 2, e: mid + span / 2 };
        continue;
      }
      st.win[g] = { s: c - span / 2, e: c + span / 2 };
    }
  }

  // --- geometry -----------------------------------------------------------------------------
  const gap = () => (n <= 3 ? 104 : n <= 6 ? 78 : 54);
  const rowY = (k) => 8 + k * (ROW + gap());
  const barY = (k) => rowY(k) + ROW_TOP;
  const tracksHeight = () => 8 + n * ROW + (n - 1) * gap() + 6;
  const plotW = (W) => Math.max(50, W - LEFT - RIGHT);
  const X = (g, pos, W) => LEFT + ((pos - st.win[g].s) / (st.win[g].e - st.win[g].s)) * plotW(W);
  const posAt = (g, x, W) => st.win[g].s + ((x - LEFT) / plotW(W)) * (st.win[g].e - st.win[g].s);
  const curW = () => st.W || wrap.clientWidth || 1000;
  // (the colour says what the tables say: a block on the other strand from most of its contig pair)
  const inverted = (p, b) => p.stats.inverted(b);
  const flipOf = (g, c) => !!st.lay[g].byName.get(c)?.flip;
  const DOT = { L: 84, T: 12, B: 46 };
  const dotSize = (W) => Math.max(160, Math.min(W - DOT.L - 24, 680, Math.max(360, (globalThis.innerHeight || 900) - 300)));

  // --- drawing ------------------------------------------------------------------------------
  function renderTracks(P, W, pal, record) {
    const shapes = [];
    const PW = plotW(W);
    const H = tracksHeight();
    P.rect(0, 0, W, H, pal.surface, 1);
    // bands between neighbours
    P.clip(LEFT, 0, PW, H);
    for (let k = 0; k + 1 < n; k++) {
      const gT = st.order[k], gB = st.order[k + 1];
      const p = pairOf(gT, gB);
      if (!p) continue;
      const topIsA = p.a === gT;
      const yT = barY(k) + BAR_H + 1, yB = barY(k + 1) - 1;
      const map = st.hitBlock.get(p);
      for (let hi = 0; hi < p.hits.length; hi++) {
        const bi = map[hi];
        if (bi < 0) continue;
        const hit = p.hits[hi], b = p.blocks[bi];
        const T = side(hit, topIsA ? "a" : "b"), B = side(hit, topIsA ? "b" : "a");
        const dT = toDisplay(st.lay[gT], T.c, T.s, T.e), dB = toDisplay(st.lay[gB], B.c, B.s, B.e);
        if (!dT || !dB) continue;
        const ds = hit.strand * (flipOf(gT, T.c) ? -1 : 1) * (flipOf(gB, B.c) ? -1 : 1);
        let x1 = X(gT, dT[0], W), x2 = X(gT, dT[1], W), x3 = X(gB, dB[0], W), x4 = X(gB, dB[1], W);
        if (Math.max(x1, x2, x3, x4) < LEFT || Math.min(x1, x2, x3, x4) > LEFT + PW) continue;
        if (x2 - x1 < 0.7) x2 = x1 + 0.7;
        if (x4 - x3 < 0.7) x4 = x3 + 0.7;
        const pts = ds > 0 ? [[x1, yT], [x2, yT], [x4, yB], [x3, yB]] : [[x1, yT], [x2, yT], [x3, yB], [x4, yB]];
        const chosen = st.sel?.b === b;
        let a = idAlpha(hit.alen ? hit.match / hit.alen : 0);
        if (st.sel && !chosen) a *= 0.3;
        if (chosen) a = Math.max(a, 0.85);
        P.poly(pts, inverted(p, b) ? pal.inv : pal.fwd, a);
        if (record) shapes.push({ kind: "hit", pts, p, b, hit, k });
      }
    }
    P.unclip();
    // the genomes
    for (let k = 0; k < n; k++) {
      const g = st.order[k], L = st.lay[g], by = barY(k);
      const dragging = st.drag && st.drag.from === k && st.drag.moved;
      const nameO = { size: 12.5, weight: 600, color: dragging ? pal.accent : pal.ink, baseline: "middle" };
      P.text(18, by + 2, fit(P, genomes[g].name, LEFT - 30, nameO), nameO);
      const subO = { size: 11, color: pal.ink3, baseline: "middle" };
      P.text(18, by + 17, fit(P, `${bpShort(L.length)} · ${L.contigs.length} contig${L.contigs.length === 1 ? "" : "s"}`, LEFT - 30, subO), subO);
      for (const dy of [-3, 2, 7]) for (const dx of [6, 10]) P.rect(dx, by + dy, 2, 2, pal.ink3, 0.8);
      P.clip(LEFT - 1, rowY(k) - 2, PW + 2, ROW + 4);
      const w = st.win[g], span = w.e - w.s;
      // ruler
      const step = tickStep(span, PW);
      for (let t = Math.max(0, Math.ceil(w.s / step) * step); t <= Math.min(L.length, w.e); t += step) {
        const x = X(g, t, W);
        P.line(x, by - 4, x, by - 1, pal.ink3, 1);
        P.text(x, by - 6, bpShort(t), { size: 10, color: pal.ink3, align: "center" });
      }
      // contigs
      const x0 = X(g, 0, W), x1 = X(g, L.length, W);
      P.rect(Math.max(LEFT - 1, x0), by, Math.min(LEFT + PW + 1, x1) - Math.max(LEFT - 1, x0), BAR_H, pal.bar1, 1);
      L.contigs.forEach((c, i) => {
        const xs = X(g, c.offset, W), xe = X(g, c.offset + c.length, W);
        if (xe < LEFT || xs > LEFT + PW) return;
        if (i % 2) P.rect(xs, by, xe - xs, BAR_H, pal.bar2, 1);
        if (c.flip && xe - xs > 14) P.text((Math.max(xs, LEFT) + Math.min(xe, LEFT + PW)) / 2, by + BAR_H / 2 + 0.5, "◂ reversed", { size: 9, color: pal.ink2, align: "center", baseline: "middle" });
        if (i > 0) P.line(xs, by - 3, xs, by + BAR_H + 3, pal.ink2, 1);
      });
      // unique regions
      for (const r of st.uniqAt[g]) {
        if (r.e < w.s || r.s > w.e) continue;
        const xs = X(g, r.s, W), xe = X(g, r.e, W);
        P.rect(xs, by + BAR_H + 1, Math.max(1, xe - xs), 3, pal.uniq, 0.9);
      }
      // genes
      const genes = st.genesAt[g];
      if (genes && span < 2.5e6) {
        const gy = by + BAR_H + 6;
        let lo = 0, hi = genes.length;
        while (lo < hi) { const m = (lo + hi) >> 1; if (genes[m].s < w.s - 30000) lo = m + 1; else hi = m; }
        for (let i = lo; i < genes.length && genes[i].s <= w.e; i++) {
          const ge = genes[i];
          if (ge.e < w.s) continue;
          const xs = X(g, ge.s, W), xe = X(g, ge.e, W);
          P.rect(xs, ge.strand > 0 ? gy : gy + 5, Math.max(0.8, xe - xs), 4, pal.gene, 0.8);
        }
      }
      // the selection
      for (const [a, b] of st.proj?.get(g) || []) {
        if (b < w.s || a > w.e) continue;
        const xs = X(g, a, W), xe = Math.max(X(g, b, W), xs + 2);
        P.rect(xs, by - 3, xe - xs, BAR_H + 6, pal.accent, 0.22);
        P.frame(xs, by - 3, xe - xs, BAR_H + 6, pal.accent, 1.5, 1);
      }
      P.unclip();
      if (record) shapes.push({ kind: "track", k, g, y0: by - 6, y1: by + BAR_H + 16 });
    }
    // where a dragged genome would go
    if (st.drag?.moved && st.drag.to != null) {
      const y = st.drag.to <= 0 ? rowY(0) - 4 : st.drag.to >= n ? rowY(n - 1) + ROW + 4 : rowY(st.drag.to) - gap() / 2;
      P.line(6, y, W - RIGHT, y, pal.accent, 2, 1);
    }
    return { H, shapes };
  }

  function dotWin() {
    const Lx = st.lay[st.dot.x], Ly = st.lay[st.dot.y];
    return st.dot.win || { xs: 0, xe: Lx.length, ys: 0, ye: Ly.length };
  }
  function renderDot(P, W, pal, record) {
    const shapes = [];
    const S = dotSize(W), H = DOT.T + S + DOT.B;
    const gx = st.dot.x, gy = st.dot.y, Lx = st.lay[gx], Ly = st.lay[gy];
    const v = dotWin();
    const px = (x) => DOT.L + ((x - v.xs) / (v.xe - v.xs)) * S;
    const py = (y) => DOT.T + S - ((y - v.ys) / (v.ye - v.ys)) * S;
    P.rect(0, 0, W, H, pal.surface, 1);
    P.rect(DOT.L, DOT.T, S, S, pal.surface2, 1);
    // ticks
    const sx = tickStep(v.xe - v.xs, S), sy = tickStep(v.ye - v.ys, S * 0.7);
    for (let t = Math.max(0, Math.ceil(v.xs / sx) * sx); t <= Math.min(Lx.length, v.xe); t += sx) {
      P.line(px(t), DOT.T + S, px(t), DOT.T + S + 4, pal.ink3, 1);
      P.text(px(t), DOT.T + S + 15, bpShort(t), { size: 10, color: pal.ink3, align: "center" });
    }
    for (let t = Math.max(0, Math.ceil(v.ys / sy) * sy); t <= Math.min(Ly.length, v.ye); t += sy) {
      P.line(DOT.L - 4, py(t), DOT.L, py(t), pal.ink3, 1);
      P.text(DOT.L - 7, py(t), bpShort(t), { size: 10, color: pal.ink3, align: "right", baseline: "middle" });
    }
    const xName = { size: 12, weight: 600, color: pal.ink, align: "center" };
    P.text(DOT.L + S / 2, H - 8, fit(P, genomes[gx].name, S, xName), xName);
    P.text(10, DOT.T + 2, fit(P, genomes[gy].name, DOT.L - 14, { size: 12, weight: 600 }), { size: 12, weight: 600, color: pal.ink, baseline: "top" });
    P.clip(DOT.L, DOT.T, S, S);
    // contig ends
    for (const c of Lx.contigs.slice(1)) P.line(px(c.offset), DOT.T, px(c.offset), DOT.T + S, pal.line2, 1);
    for (const c of Ly.contigs.slice(1)) P.line(DOT.L, py(c.offset), DOT.L + S, py(c.offset), pal.line2, 1);
    // the selection
    if (st.proj) {
      for (const [a, b] of st.proj.get(gx) || []) P.rect(px(a), DOT.T, Math.max(2, px(b) - px(a)), S, pal.accent, 0.1);
      for (const [a, b] of st.proj.get(gy) || []) P.rect(DOT.L, py(b), S, Math.max(2, py(a) - py(b)), pal.accent, 0.1);
    }
    const p = gx === gy ? null : pairOf(gx, gy);
    if (p) {
      const xIsA = p.a === gx;
      const map = st.hitBlock.get(p);
      for (let hi = 0; hi < p.hits.length; hi++) {
        const bi = map[hi];
        if (bi < 0) continue;
        const hit = p.hits[hi], b = p.blocks[bi];
        const sX = side(hit, xIsA ? "a" : "b"), sY = side(hit, xIsA ? "b" : "a");
        const dX = toDisplay(Lx, sX.c, sX.s, sX.e), dY = toDisplay(Ly, sY.c, sY.s, sY.e);
        if (!dX || !dY) continue;
        const ds = hit.strand * (flipOf(gx, sX.c) ? -1 : 1) * (flipOf(gy, sY.c) ? -1 : 1);
        const [x1, x2] = [px(dX[0]), px(dX[1])];
        const [y1, y2] = ds > 0 ? [py(dY[0]), py(dY[1])] : [py(dY[1]), py(dY[0])];
        const chosen = st.sel?.b === b;
        let a = Math.min(1, idAlpha(hit.alen ? hit.match / hit.alen : 0) + 0.25);
        if (st.sel && !chosen) a *= 0.45;
        P.line(x1, y1, x2, y2, chosen ? pal.accent : inverted(p, b) ? pal.inv : pal.fwd, chosen ? 3 : 1.8, a);
        if (record) shapes.push({ kind: "seg", x1, y1, x2, y2, p, b, hit });
      }
    } else {
      P.text(DOT.L + S / 2, DOT.T + S / 2, "Pick two different genomes.", { size: 12, color: pal.ink3, align: "center", baseline: "middle" });
    }
    P.unclip();
    P.frame(DOT.L, DOT.T, S, S, pal.line2, 1, 1);
    return { H, shapes };
  }

  let raf = 0;
  function redraw() { if (!raf) raf = requestAnimationFrame(() => { raf = 0; paint(); }); }
  function paint() {
    const W = Math.floor(wrap.clientWidth);
    if (W <= 0) return;
    const H = st.mode === "dot" ? DOT.T + dotSize(W) + DOT.B : tracksHeight();
    const dpr = Math.min(3, window.devicePixelRatio || 1);
    if (canvas.width !== Math.round(W * dpr) || canvas.height !== Math.round(H * dpr)) {
      canvas.width = Math.round(W * dpr);
      canvas.height = Math.round(H * dpr);
      canvas.style.width = W + "px";
      canvas.style.height = H + "px";
    }
    const ctx = canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    const P = canvasPainter(ctx);
    const res = st.mode === "dot" ? renderDot(P, W, palette(), true) : renderTracks(P, W, palette(), true);
    ctx.globalAlpha = 1;
    st.shapes = res.shapes;
    st.W = W;
  }

  // --- zoom and move ------------------------------------------------------------------------
  function clampWin(g) {
    const w = st.win[g];
    let span = Math.min(Math.max(w.e - w.s, 200), st.maxLen * 1.2);
    const mid = (w.s + w.e) / 2;
    let s = mid - span / 2;
    s = Math.min(Math.max(s, -0.5 * span), st.lay[g].length - 0.5 * span);
    st.win[g] = { s, e: s + span };
  }
  function zoomTrack(g, f, x) {
    const w = st.win[g], span = w.e - w.s;
    const at = posAt(g, x, curW());
    const ns = Math.min(Math.max(span * f, 200), st.maxLen * 1.2);
    const s = at - ((at - w.s) * ns) / span;
    st.win[g] = { s, e: s + ns };
    clampWin(g);
  }
  function panTrack(g, dx) {
    const w = st.win[g], d = (dx / plotW(curW())) * (w.e - w.s);
    st.win[g] = { s: w.s - d, e: w.e - d };
    clampWin(g);
  }
  function trackAt(y) {
    let best = 0, dist = Infinity;
    for (let k = 0; k < n; k++) { const d = Math.abs(y - (barY(k) + BAR_H / 2)); if (d < dist) { dist = d; best = k; } }
    return st.order[best];
  }
  // Zoom together: the genome under the pointer (or the top one) leads; the others follow it
  // through the alignments, each centred on where the middle of the lead's view aligns, at
  // the same scale. Zoomed far out they simply share the lead's window.
  function act(y, fn) {
    if (!st.linked) { fn(trackAt(y)); return; }
    const lead = y == null ? st.order[0] : trackAt(y);
    fn(lead);
    follow(lead);
  }
  function follow(g0) {
    const w = st.win[g0], span = w.e - w.s, mid = (w.s + w.e) / 2;
    const done = new Set([g0]);
    if (span < st.maxLen * 0.5) {
      const at = fromDisplay(st.lay[g0], Math.max(0, Math.min(st.lay[g0].length - 1, mid)));
      for (const half of at ? [span / 200, span / 20, span / 2] : []) {
        for (const [g, list] of project(st.model.pairs, g0, at.contig, Math.max(0, at.pos - half), at.pos + half)) {
          if (done.has(g)) continue;
          const best = list.reduce((m, x) => (x.e - x.s > m.e - m.s ? x : m));
          const d = toDisplay(st.lay[g], best.c, best.s, best.e);
          if (!d) continue;
          const c = (d[0] + d[1]) / 2;
          st.win[g] = { s: c - span / 2, e: c + span / 2 };
          clampWin(g);
          done.add(g);
        }
        if (done.size === n) break;
      }
    }
    for (const g of st.order) {
      if (done.has(g)) continue;
      st.win[g] = span >= st.maxLen * 0.5 ? { ...w } : { s: (st.win[g].s + st.win[g].e) / 2 - span / 2, e: (st.win[g].s + st.win[g].e) / 2 + span / 2 };
      clampWin(g);
    }
  }
  function zoomDot(f, x, y) {
    const v = dotWin(), S = dotSize(curW());
    const fx = Math.min(1, Math.max(0, (x - DOT.L) / S)), fy = Math.min(1, Math.max(0, 1 - (y - DOT.T) / S));
    const ax = v.xs + fx * (v.xe - v.xs), ay = v.ys + fy * (v.ye - v.ys);
    const nx = Math.max(200, (v.xe - v.xs) * f), ny = Math.max(200, (v.ye - v.ys) * f);
    st.dot.win = { xs: ax - fx * nx, xe: ax - fx * nx + nx, ys: ay - fy * ny, ye: ay - fy * ny + ny };
  }
  function panDot(dx, dy) {
    const v = dotWin(), S = dotSize(curW());
    const mx = (dx / S) * (v.xe - v.xs), my = (dy / S) * (v.ye - v.ys);
    st.dot.win = { xs: v.xs - mx, xe: v.xe - mx, ys: v.ys + my, ye: v.ye + my };
  }
  function zoomAll(f) {
    if (st.mode === "dot") { const S = dotSize(curW()); zoomDot(f, DOT.L + S / 2, DOT.T + S / 2); }
    else if (st.linked) act(null, (g) => zoomTrack(g, f, LEFT + plotW(curW()) / 2));
    else for (const g of st.order) zoomTrack(g, f, LEFT + plotW(curW()) / 2);
    redraw();
  }

  // --- pointer, wheel and keys ----------------------------------------------------------------
  const local = (e) => { const r = canvas.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
  function hitAt(x, y) {
    if (st.mode === "dot") {
      let best = null, bd = 6;
      for (const s of st.shapes) { const d = distToSeg(x, y, s.x1, s.y1, s.x2, s.y2); if (d < bd) { bd = d; best = s; } }
      return best;
    }
    for (let i = st.shapes.length - 1; i >= 0; i--) {
      const s = st.shapes[i];
      if (s.kind === "track" && y >= s.y0 && y <= s.y1 && x >= LEFT) return s;
    }
    for (let i = st.shapes.length - 1; i >= 0; i--) {
      const s = st.shapes[i];
      if (s.kind === "hit" && pointInPoly(x, y, s.pts)) return s;
    }
    return null;
  }
  function trackInfo(s, x, y) {
    const g = s.g, pos = posAt(g, x, curW());
    const at = fromDisplay(st.lay[g], pos);
    if (!at || pos < 0 || pos > st.lay[g].length) return null;
    const c = st.lay[g].byName.get(at.contig);
    const gene = st.genesAt[g]?.find((ge) => pos >= ge.s && pos <= ge.e && y > barY(st.order.indexOf(g)) + BAR_H + 4);
    const uniq = st.uniqAt[g].find((r) => pos >= r.s && pos <= r.e);
    return { g, pos, at, c, gene, uniq };
  }
  function describe(s, x, y) {
    if (s.kind === "track") {
      const t = trackInfo(s, x, y);
      if (!t) return null;
      return [`${genomes[t.g].name} · ${t.at.contig}${t.c.flip ? " (shown reversed)" : ""}`, `Position ${fmt(t.at.pos + 1)} of ${fmt(t.c.length)}`,
        t.gene ? `${t.gene.name} (${fmt(t.gene.cs + 1)}-${fmt(t.gene.ce)})` : null,
        t.uniq ? `Unique region, ${fmt(t.uniq.u.end - t.uniq.u.start)} bp` : null].filter(Boolean);
    }
    const { p, b, hit } = s;
    const inv = p.stats.inverted(b);
    return [`${genomes[p.a].name} ${hit.ac}:${fmt(hit.as + 1)}-${fmt(hit.ae)}`, `${genomes[p.b].name} ${hit.bc}:${fmt(hit.bs + 1)}-${fmt(hit.be)}`,
      `${pct(hit.alen ? hit.match / hit.alen : 0, 2)}% identity · ${hit.strand > 0 ? "same strand" : "opposite strand"}`,
      `Block of ${fmt(b.len)} bp${inv ? ", inverted" : ""}`];
  }
  function clickAt(x, y) {
    const s = hitAt(x, y);
    if (!s) { clearSelection(); return; }
    if (s.kind === "hit" || s.kind === "seg") { selectBlock(s.p, s.b); return; }
    const t = trackInfo(s, x, y);
    if (!t) { clearSelection(); return; }
    if (t.uniq) { selectUnique(t.uniq.u, { fromTable: false }); return; }
    // a block of this genome here, from a neighbour first
    const k = st.order.indexOf(t.g);
    const near = [st.order[k - 1], st.order[k + 1]].filter((x) => x != null);
    const cands = st.model.pairs.filter((p) => p.a === t.g || p.b === t.g)
      .sort((p, q) => (near.includes(p.a === t.g ? p.b : p.a) ? 0 : 1) - (near.includes(q.a === t.g ? q.b : q.a) ? 0 : 1));
    for (const p of cands) {
      const me = p.a === t.g ? "a" : "b";
      const b = p.blocks.find((bl) => { const sd = side(bl, me); return sd.c === t.at.contig && t.at.pos >= sd.s && t.at.pos < sd.e; });
      if (b) { selectBlock(p, b); return; }
    }
    clearSelection();
  }

  let press = null;
  canvas.addEventListener("pointerdown", (e) => {
    if (e.button) return;
    const { x, y } = local(e);
    canvas.focus({ preventScroll: true });
    canvas.setPointerCapture(e.pointerId);
    press = { x, y, lx: x, ly: y, moved: false };
    if (st.mode === "tracks" && x < LEFT - 4) {
      const k = st.order.indexOf(trackAt(y));
      if (Math.abs(y - (barY(k) + BAR_H / 2)) < ROW / 2 + 6) { st.drag = { from: k, to: null, moved: false }; press.reorder = true; }
    }
  });
  canvas.addEventListener("pointermove", (e) => {
    const { x, y } = local(e);
    if (!press) {
      const s = hitAt(x, y);
      const lines = s && describe(s, x, y);
      canvas.style.cursor = st.mode === "tracks" && x < LEFT - 4 ? "grab" : s ? "pointer" : "default";
      if (lines) {
        tip.replaceChildren(...lines.map((l, i) => h(i ? "div" : "strong", l)));
        tip.hidden = false;
        const ww = wrap.clientWidth;
        tip.style.left = Math.min(x + 14, ww - tip.offsetWidth - 4) + "px";
        tip.style.top = y + 16 + "px";
      } else tip.hidden = true;
      return;
    }
    tip.hidden = true;
    if (!press.moved && Math.hypot(x - press.x, y - press.y) > 4) press.moved = true;
    if (!press.moved) return;
    if (press.reorder) {
      st.drag.moved = true;
      let to = n;
      for (let k = 0; k < n; k++) if (y < barY(k) + BAR_H / 2) { to = k; break; }
      st.drag.to = to;
      canvas.style.cursor = "grabbing";
    } else if (st.mode === "dot") panDot(x - press.lx, y - press.ly);
    else act(press.y, (g) => panTrack(g, x - press.lx));
    press.lx = x; press.ly = y;
    redraw();
  });
  const release = (e) => {
    if (!press) return;
    const { x, y } = local(e);
    const p = press;
    press = null;
    if (p.reorder) {
      const d = st.drag;
      st.drag = null;
      if (d.moved && d.to != null && d.to !== d.from && d.to !== d.from + 1) {
        const [g] = st.order.splice(d.from, 1);
        st.order.splice(d.to > d.from ? d.to - 1 : d.to, 0, g);
        relayout(false);
        blocksTable?.refresh();
      } else if (!d.moved) clickAt(x, y);
      redraw();
      return;
    }
    if (!p.moved && e.type === "pointerup") clickAt(x, y);
  };
  canvas.addEventListener("pointerup", release);
  canvas.addEventListener("pointercancel", release);
  canvas.addEventListener("pointerleave", () => { if (!press) tip.hidden = true; });
  canvas.addEventListener("wheel", (e) => {
    const { x, y } = local(e);
    const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1;
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      const f = Math.exp(Math.max(-1, Math.min(1, e.deltaY * unit * 0.004)));
      if (st.mode === "dot") zoomDot(f, x, y);
      else act(y, (g) => zoomTrack(g, f, x));
      redraw();
    } else if (Math.abs(e.deltaX) > Math.abs(e.deltaY) || e.shiftKey) {
      e.preventDefault();
      const d = (e.shiftKey && !e.deltaX ? e.deltaY : e.deltaX) * unit;
      if (st.mode === "dot") panDot(-d, 0);
      else act(y, (g) => panTrack(g, -d));
      redraw();
    }
  }, { passive: false });
  canvas.addEventListener("dblclick", (e) => {
    const { x, y } = local(e);
    const f = e.shiftKey ? 2 : 0.5;
    if (st.mode === "dot") zoomDot(f, x, y);
    else if (x >= LEFT) act(y, (g) => zoomTrack(g, f, x));
    redraw();
  });
  canvas.addEventListener("keydown", (e) => {
    const W = curW();
    const step = plotW(W) * 0.2;
    let done = true;
    if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      const d = e.key === "ArrowLeft" ? step : -step;
      if (st.mode === "dot") panDot(d, 0); else if (st.linked) act(null, (g) => panTrack(g, d)); else for (const g of st.order) panTrack(g, d);
    } else if ((e.key === "ArrowUp" || e.key === "ArrowDown") && st.mode === "dot") panDot(0, e.key === "ArrowUp" ? step : -step);
    else if (e.key === "+" || e.key === "=") zoomAll(0.6);
    else if (e.key === "-" || e.key === "_") zoomAll(1 / 0.6);
    else if (e.key === "0") fitAll();
    else if (e.key === "Escape") clearSelection();
    else done = false;
    if (done) { e.preventDefault(); redraw(); }
  });

  // --- export -------------------------------------------------------------------------------
  function figure(painter) {
    const W = Math.max(600, curW());
    const res = st.mode === "dot" ? renderDot(painter, W, palette(true), false) : renderTracks(painter, W, palette(true), false);
    return { W, H: res.H };
  }
  function exportSvg() {
    const P = svgPainter();
    const { W, H } = figure(P);
    download("genome-comparison.svg", new Blob([P.svg(W, H)], { type: "image/svg+xml" }));
  }
  async function saveFigureDialog() {
    const { saveFigure } = await import("../ui/figure.js");
    const pal = palette(true);
    const W = Math.max(600, curW());
    const lead = st.win[st.order[0]];
    saveFigure({
      key: st.mode === "dot" ? "wga-dot" : "wga",
      name: st.mode === "dot" ? "genome-comparison-dotplot" : "genome-comparison",
      title: "",
      defaults: { legend: "below", column: "double", widthMm: 178, labelSize: "match" },
      render: () => { const P = svgPainter(); const { W: w, H } = figure(P); return P.svg(w, H); },
      // the bar is for the top genome; with genomes zoomed apart it is only a guide for the rest
      scale: st.mode === "dot" || !lead ? null : { perPx: (lead.e - lead.s) / plotW(W), unit: "bp", left: LEFT },
      legend: [{ label: "Same direction", colour: pal.fwd }, { label: "Inverted", colour: pal.inv }, { label: "Unique", colour: pal.uniq }],
    });
  }
  function exportPng() {
    const W = Math.max(600, curW());
    const H = st.mode === "dot" ? DOT.T + dotSize(W) + DOT.B : tracksHeight();
    const scale = 3;
    const c = document.createElement("canvas");
    c.width = W * scale; c.height = H * scale;
    const ctx = c.getContext("2d");
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
    figure(canvasPainter(ctx));
    c.toBlob((b) => (b ? download("genome-comparison.png", b) : toast("The picture could not be made.")), "image/png");
  }
  async function exportFasta() {
    const regions = st.model.unique;
    if (!regions.length) { toast("No unique regions to save."); return; }
    const missing = [...new Set(regions.map((u) => u.g))].filter((g) => !fileOf(g));
    if (missing.length) { toast(`Add ${missing.map((g) => genomes[g].file).join(", ")} again (above) to save the sequences.`); return; }
    const parts = [];
    const wrapSeq = (s) => s.replace(/(.{70})/g, "$1\n").replace(/\n$/, "");
    for (const g of [...new Set(regions.map((u) => u.g))]) {
      const mine = regions.filter((u) => u.g === g).map((u) => ({ contig: u.contig, start: u.start, end: u.end }));
      const f = fileOf(g);
      let got;
      if (genomes[g].kind === "genbank") {
        const head = new Uint8Array(await f.slice(0, 2).arrayBuffer());
        const text = await new Response(head[0] === 0x1f && head[1] === 0x8b ? f.stream().pipeThrough(new DecompressionStream("gzip")) : f.stream()).text();
        const recs = new Map(fromGenbank(text).map((r) => [r.name, r.seq]));
        got = mine.map((u) => ({ ...u, seq: (recs.get(u.contig) || "").slice(u.start, u.end) }));
      } else {
        const sl = new FastaSlicer(mine);
        const head = new Uint8Array(await f.slice(0, 2).arrayBuffer());
        let stream = f.stream();
        if (head[0] === 0x1f && head[1] === 0x8b) stream = stream.pipeThrough(new DecompressionStream("gzip"));
        const reader = stream.pipeThrough(new TextDecoderStream()).getReader();
        for (;;) { const { value, done } = await reader.read(); if (done) break; sl.push(value); }
        got = sl.end();
      }
      for (const u of got) parts.push(`>${genomes[g].name}|${u.contig}:${u.start + 1}-${u.end} length=${u.end - u.start}\n${wrapSeq(u.seq)}\n`);
    }
    download("unique-regions.fasta", new Blob(parts, { type: "text/plain" }));
  }
  async function exportMenu(at) {
    const { menu } = await import("../ui/overlay.js");
    const tsv = (name, text) => () => download(name, new Blob([text()], { type: "text/tab-separated-values" }));
    menu(at, [
      { label: "Save figure…", run: () => saveFigureDialog().catch((err) => toast(String(err.message || err))) },
      { label: "Figure as SVG", run: exportSvg },
      { label: "Figure as PNG", run: exportPng },
      "-",
      { label: "Collinear blocks (TSV)", run: tsv("blocks.tsv", () => blocksTsv(genomes, st.model.pairs)) },
      { label: "Numbers per pair (TSV)", run: tsv("pairs.tsv", () => pairsTsv(genomes, st.model.pairs)) },
      { label: "Unique regions (TSV)", run: tsv("unique-regions.tsv", () => uniqueTsv(genomes, st.model.unique)) },
      { label: "Unique regions (FASTA)", run: () => exportFasta().catch((err) => toast("Could not read the genomes: " + (err.message || err))) },
    ]);
  }

  // --- start --------------------------------------------------------------------------------
  const resize = new ResizeObserver(() => redraw());
  resize.observe(wrap);
  const themeWatch = new MutationObserver(() => redraw());
  themeWatch.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  host.wgaCleanup = () => { resize.disconnect(); themeWatch.disconnect(); };
  if (n > 1) { st.dot.x = 0; st.dot.y = 1; }
  dotBar.hidden = true;
  setCaption();
  const lost = raw.filter((p) => p.missing).length;
  if (lost) host.prepend(h("p.notice", `${lost} pair${lost === 1 ? "'s alignments were" : "s' alignments were"} too large to keep in this browser: run again to see ${lost === 1 ? "it" : "them"}.`));
  recompute(false);
}
