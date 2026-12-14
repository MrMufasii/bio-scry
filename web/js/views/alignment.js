// The alignment workspace: align sequences from the library (or Sanger reads
// against a reference), read the alignment column by column, and keep it.
//
// Several sequences are aligned by MAFFT (lib/mafft.js, WebAssembly) when it is
// built into this copy of the app; two can also be aligned here and now with
// affine-gap dynamic programming (lib/align.js).
import { h, fill, icon, bp, download, toast, pref, plural, keyLabel } from "../ui/dom.js";
import { menu, ask, dialog } from "../ui/overlay.js";
import { app } from "../ui/ctx.js";
import * as library from "../core/library.js";
import { align, columns, consensusOf, identityMatrix, alignmentStats, locate,
  raggedEnds, gappyColumns, trimColumns, emptyRows, coverage } from "../lib/align.js";
import { svgToString, svgToPng, inLightTheme } from "../lib/svgexport.js";
import { confirm } from "../ui/overlay.js";

const BASE_CLASS = { A: "a", C: "c", G: "g", T: "t", U: "t", "-": "gap" };
let mafftModule = null;      // null = not asked yet, false = not in this build
async function mafft() {
  if (mafftModule === null) {
    try { mafftModule = await import("../lib/mafft.js"); } catch { mafftModule = false; }
  }
  return mafftModule || null;
}

export function alignmentView(main, route) {
  let picked = [];             // { row, rec } to align
  let rows = [];               // the alignment: { name, seq }
  let record = null;           // the library record, when one is open or saved
  let method = pref.get("align.method", "auto");
  let colouring = pref.get("align.colour", "diff");
  let running = false;
  let problem = "";
  let stats = null;

  const seg = h("div.seg", { role: "group", "aria-label": "Colouring" });
  const sub = h("p.step-sub");
  const setup = h("section.aln-setup");
  const viewer = h("section.aln-viewer");
  const actions = h("div.toolbar");
  fill(main, h("div.doc-head", h("div", h("h1", "Alignment"), sub), actions), setup, viewer);

  // an alignment opened from the library
  if (route?.id) {
    const rec = library.alignments.find((a) => a.id === route.id);
    if (rec) {
      record = rec;
      library.rowsOf(rec).then((list) => { rows = matchLibrary(list); recompute(); render(); });
    }
  } else if (app.alignPick?.length || app.alignSeqs?.length) {
    const want = app.alignPick || [];
    // sequences handed over without being in the library (Sanger reads, say)
    const loose = (app.alignSeqs || []).map((r) => ({ row: { id: `loose:${r.name}`, name: r.name, type: r.type || "dna", length: r.seq.length },
      rec: { name: r.name, type: r.type || "dna", seq: r.seq, circular: false, features: [], description: "" } }));
    app.alignPick = null;
    app.alignSeqs = null;
    Promise.all(want.map(async (id) => {
      const row = library.sequences.find((s) => s.id === id);
      return row ? { row, rec: await library.fullSequence(row) } : null;
    })).then((list) => { picked = [...list.filter(Boolean), ...loose]; render(); });
  }

  // --- choosing what to align -------------------------------------------------------------
  function addSequence(at) {
    const list = library.sequences.filter((s) => !picked.some((p) => p.row.id === s.id));
    if (!list.length) return toast("Nothing left in the library to add.");
    menu(at, list.slice(0, 40).map((s) => ({ label: s.name, title: `${s.type === "protein" ? "protein" : "DNA"} · ${bp(s.length)}`,
      run: async () => { picked = [...picked, { row: s, rec: await library.fullSequence(s) }]; render(); } })));
  }
  async function addFromSamples(at) {
    const project = await import("../core/project.js");
    const items = project.samples.map((s) => ({ s, file: project.currentAssembly(s) })).filter((x) => x.file);
    if (!items.length) return toast("No sample has an assembly yet.");
    menu(at, items.map(({ s, file }) => ({ label: s.name, run: async () => {
      const { readSequenceFile } = await import("../lib/seqio.js");
      const recs = await readSequenceFile(file);
      // a draft assembly has many contigs: align the longest, and say so
      const longest = recs.sort((a, b) => b.seq.length - a.seq.length)[0];
      picked = [...picked, { row: { id: `sample:${s.id}`, name: s.name, type: "dna", length: longest.seq.length }, rec: { ...longest, name: s.name } }];
      if (recs.length > 1) toast(`${s.name} has ${recs.length} contigs; the longest (${bp(longest.seq.length)}) was taken.`);
      render();
    } })));
  }

  function renderSetup() {
    if (record && rows.length) { setup.hidden = true; return; }
    setup.hidden = false;
    const canPairwise = picked.length === 2;
    const protein = picked.some((p) => p.rec.type === "protein");
    const methods = [
      { id: "auto", label: "MAFFT, chosen for the size", need: "mafft" },
      { id: "fftns2", label: "MAFFT FFT-NS-2 (fast)", need: "mafft" },
      { id: "linsi", label: "MAFFT L-INS-i (accurate, small sets)", need: "mafft" },
      { id: "global", label: "Pairwise, whole of both (Needleman-Wunsch)", need: "pair" },
      { id: "local", label: "Pairwise, best matching piece (Smith-Waterman)", need: "pair" },
    ];
    const pick = h("select", { onchange: (e) => { method = e.target.value; pref.set("align.method", method); } },
      methods.map((m) => h("option", { value: m.id, selected: m.id === method, disabled: m.need === "pair" && !canPairwise }, m.label)));
    fill(setup,
      h("div.aln-pick",
        h("div.clone-head", h("span.label", "Sequences to align"),
          h("div.toolbar",
            h("button.btn.mini", { type: "button", onclick: (e) => addSequence(e.currentTarget) }, "From the library…"),
            h("button.btn.mini", { type: "button", onclick: (e) => addFromSamples(e.currentTarget) }, "From a sample…"))),
        picked.length ? h("div.aln-list", picked.map((p, i) => h("div.aln-item",
          h("span.clone-order", String(i + 1)),
          h("div.clone-part-text", h("div.clone-part-name", p.rec.name, h("small", ` ${p.rec.type === "protein" ? `${p.rec.seq.length} aa` : bp(p.rec.seq.length)}`))),
          h("button.icon-btn.mini", { type: "button", "aria-label": "Take it out", onclick: () => { picked = picked.filter((_, k) => k !== i); render(); } }, icon("x")))))
          : h("p.muted", "Add two or more sequences. Proteins and DNA are both fine, but keep them to one kind at a time."),
        picked.length >= 2 ? h("div.aln-run",
          h("label.field", h("span.label", "Method"), pick),
          h("button.btn.primary.big", { type: "button", disabled: running, onclick: run }, running ? "Aligning…" : "Align"),
          protein && picked.some((p) => p.rec.type !== "protein") ? h("p.clone-problem", "Some of these are protein and some are DNA. Align one kind at a time.") : null,
          problem ? h("p.clone-problem", problem) : null) : null));
  }

  /** The library sequence id of a picked entry (not for Sanger reads or samples). */
  const libraryId = (p) => (p?.row?.id && !/^(loose|sample):/.test(p.row.id) ? p.row.id : null);
  /** Library ids for rows read back from a kept alignment, matched by name. */
  function matchLibrary(list) {
    return list.map((r) => {
      const hits = library.sequences.filter((s) => s.name === r.name || s.name.replace(/\s+/g, "_") === r.name);
      return hits.length === 1 ? { ...r, id: hits[0].id } : r;
    });
  }

  // --- running -----------------------------------------------------------------------------
  async function run() {
    problem = "";
    running = true;
    render();
    try {
      const protein = picked[0].rec.type === "protein";
      if (method === "global" || method === "local") {
        if (picked.length !== 2) throw new Error("That method aligns two sequences; choose MAFFT for more.");
        const r = align(picked[0].rec.seq, picked[1].rec.seq, { mode: method, protein });
        rows = [{ name: picked[0].rec.name, seq: r.a, id: libraryId(picked[0]) }, { name: picked[1].rec.name, seq: r.b, id: libraryId(picked[1]) }];
        toast(`${(r.identity * 100).toFixed(1)}% identical over ${plural(r.columns, "column")}`);
      } else {
        const m = await mafft();
        if (!m) throw new Error("MAFFT is not in this copy of the app, so only two sequences can be aligned at a time here. Pick the pairwise method.");
        const fasta = picked.map((p) => `>${p.rec.name.replace(/\s+/g, "_")}\n${p.rec.seq}\n`).join("");
        const note = toast("Running MAFFT…", null, 600000);
        const strategy = method === "linsi" ? "linsi" : method === "fftns2" ? "fftns2" : "auto";
        try {
          const out = await m.mafft(fasta, { strategy, onLine: () => {} });
          rows = (out.fasta || "").split(">").slice(1).map((part) => {
            const nl = part.indexOf("\n");
            return { name: part.slice(0, nl).trim(), seq: part.slice(nl + 1).replace(/\s+/g, "").toUpperCase() };
          });
        } finally { note.remove(); }
        if (!rows.length) throw new Error("MAFFT returned no alignment.");
        // which library sequence each row is (MAFFT keeps the input order)
        rows.forEach((r, i) => {
          const p = picked.find((x) => x.rec.name.replace(/\s+/g, "_") === r.name) || picked[i];
          r.id = p ? libraryId(p) : null;
        });
      }
      record = null;
      recompute();
    } catch (err) {
      problem = String(err.message || err);
      rows = [];
    }
    running = false;
    render();
  }

  function recompute() {
    if (!rows.length) { stats = null; return; }
    const cols = columns(rows, { protein: rows.some((r) => /[EFILPQ]/.test(r.seq)) });
    stats = { cols, consensus: cols.map((c) => c.consensus).join(""), identical: cols.filter((c) => c.identical).length,
      width: cols.length, pairs: rows.length <= 40 ? identityMatrix(rows) : null };
  }

  // --- the viewer --------------------------------------------------------------------------
  // The rows are drawn on a canvas the size of the visible box, so a long alignment
  // or a tall one costs only what is on screen. A scrolling box on top of the canvas
  // gives the scroll bars, the wheel and touch scrolling; each scroll repaints.
  const NAME_W = 180, RULER_H = 16, BAR_H = 22, HEAD = RULER_H + BAR_H, ROW_H = 20;
  let selCols = null;          // { a, b }: the selected columns (inclusive, either order)
  let selRows = new Set();     // the selected rows (row objects); none: every row
  let cursor = null;           // { r, c }: where the arrow keys move from
  let hover = null;            // { r, c } under the pointer
  let dropAt = null;           // row index a drag of names would drop at
  let rowAnchor = null;        // the row a shift-click extends from
  const isMod = (e) => e.ctrlKey || e.metaKey;
  const statLine = h("span.aln-stat");
  const where = h("p.aln-where");
  const finder = h("input.aln-find", { type: "search", spellcheck: false, placeholder: "Column number or motif",
    "aria-label": "Go to a column, or find a motif in the sequences", title: "A number goes to that column; letters find a motif (Enter for the next)" });
  const canvas = h("canvas.aln-canvas", { "aria-hidden": "true" });
  const spacer = h("div.aln-spacer");
  const scroll = h("div.aln-scroll", { tabIndex: 0, role: "grid", "aria-label": "Alignment. Arrow keys move; Shift extends the selection." }, spacer);
  const pane = h("div.aln-pane", canvas, scroll);
  const probe = h("div.aln-probe", { "aria-hidden": "true" }, ["a", "c", "g", "t", "gap"].map((k) => h(`span.b-${k}`, "A")));
  const detail = h("div.aln-detail");
  let cw = 0;                  // the width of one column
  let font = "";
  const ctx = canvas.getContext("2d");
  const lo = () => (selCols ? Math.min(selCols.a, selCols.b) : 0);
  const hi = () => (selCols ? Math.max(selCols.a, selCols.b) : stats.width - 1);
  const blockRows = () => (selRows.size ? rows.filter((r) => selRows.has(r)) : rows);

  function measure() {
    const mono = getComputedStyle(document.documentElement).getPropertyValue("--mono").trim() || "monospace";
    font = `12.5px ${mono}`;
    ctx.font = font;
    cw = Math.ceil(ctx.measureText("W").width + 1.5) || 9;
  }
  function size() {
    spacer.style.width = NAME_W + stats.width * cw + 12 + "px";
    spacer.style.height = HEAD + rows.length * ROW_H + ROW_H + 6 + "px";
    paint();
  }
  function paint() {
    if (!rows.length || !stats || !cw) return;
    const W = scroll.clientWidth, H = scroll.clientHeight;
    if (!W || !H) return;
    const dpr = window.devicePixelRatio || 1;
    if (canvas.width !== Math.round(W * dpr) || canvas.height !== Math.round(H * dpr)) {
      canvas.width = Math.round(W * dpr);
      canvas.height = Math.round(H * dpr);
      canvas.style.width = W + "px";
      canvas.style.height = H + "px";
    }
    const css = getComputedStyle(viewer);
    const v = (name, fb) => css.getPropertyValue(name).trim() || fb;
    const C = { bg: v("--surface", "#fff"), bg2: v("--surface-2", "#f4f4f4"), ink: v("--ink", "#111"), ink2: v("--ink-2", "#444"),
      ink3: v("--ink-3", "#888"), line: v("--line", "#ddd"), accent: v("--accent", "#1f4fa8"), accentText: v("--accent-text", "#1c4899") };
    const base = {};
    for (const s of probe.children) base[s.className.slice(2)] = getComputedStyle(s).color;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.font = font;
    ctx.textBaseline = "middle";
    ctx.fillStyle = C.bg;
    ctx.fillRect(0, 0, W, H);
    const sl = scroll.scrollLeft, st = scroll.scrollTop;
    const c0 = Math.max(0, Math.floor(sl / cw)), c1 = Math.min(stats.width, Math.ceil((sl + W - NAME_W) / cw));
    const bodyBottom = H - ROW_H;
    const r0 = Math.max(0, Math.floor(st / ROW_H)), r1 = Math.min(rows.length, Math.ceil((st + bodyBottom - HEAD) / ROW_H));
    const xOf = (c) => NAME_W + c * cw - sl;
    const yOf = (r) => HEAD + r * ROW_H - st;
    const consY = Math.min(HEAD + rows.length * ROW_H - st + 1, bodyBottom);
    const hasSel = !!selCols || selRows.size > 0;
    const inCols = (c) => !selCols || (c >= lo() && c <= hi());

    // the rows
    ctx.save();
    ctx.beginPath();
    ctx.rect(NAME_W, HEAD, W - NAME_W, consY - HEAD);
    ctx.clip();
    ctx.textAlign = "center";
    for (let r = r0; r < r1; r++) {
      const row = rows[r];
      const y = yOf(r);
      if (selRows.has(row)) { ctx.fillStyle = C.accent; ctx.globalAlpha = 0.07; ctx.fillRect(NAME_W, y, W - NAME_W, ROW_H); ctx.globalAlpha = 1; }
      if (colouring === "diff") {
        ctx.fillStyle = C.accent;
        ctx.globalAlpha = 0.24;
        for (let c = c0; c < c1; c++) {
          const ch = row.seq[c];
          if (ch && ch !== "-" && ch.toUpperCase() !== stats.consensus[c]?.toUpperCase()) ctx.fillRect(xOf(c), y + 1, cw, ROW_H - 2);
        }
        ctx.globalAlpha = 1;
      }
      for (let c = c0; c < c1; c++) {
        const ch = row.seq[c];
        if (!ch) continue;
        let colour = C.ink;
        if (ch === "-") { colour = C.ink3; ctx.globalAlpha = 0.6; }
        else if (colouring === "base") colour = base[BASE_CLASS[ch.toUpperCase()]] || C.ink;
        ctx.fillStyle = colour;
        ctx.fillText(ch, xOf(c) + cw / 2, y + ROW_H / 2 + 1);
        ctx.globalAlpha = 1;
      }
    }
    // the selected block
    if (hasSel) {
      const a = selCols ? lo() : 0, b = selCols ? hi() : stats.width - 1;
      const x0 = xOf(a), x1 = xOf(b + 1);
      ctx.fillStyle = C.accent;
      ctx.strokeStyle = C.accent;
      ctx.lineWidth = 1.5;
      const spans = [];  // runs of consecutive selected rows
      for (let r = 0; r < rows.length; r++) {
        if (selRows.size && !selRows.has(rows[r])) continue;
        if (spans.length && spans.at(-1)[1] === r) spans.at(-1)[1] = r + 1; else spans.push([r, r + 1]);
      }
      for (const [ra, rb] of spans) {
        const y0 = yOf(ra), y1 = yOf(rb);
        if (y1 < HEAD || y0 > consY) continue;
        ctx.globalAlpha = 0.14;
        ctx.fillRect(x0, y0, x1 - x0, y1 - y0);
        ctx.globalAlpha = 1;
        ctx.strokeRect(x0 + 0.75, y0 + 0.75, x1 - x0 - 1.5, y1 - y0 - 1.5);
      }
    }
    if (cursor && cursor.r < rows.length) {
      ctx.strokeStyle = C.ink;
      ctx.lineWidth = 1;
      ctx.setLineDash([2, 2]);
      ctx.strokeRect(xOf(cursor.c) + 0.5, yOf(cursor.r) + 0.5, cw - 1, ROW_H - 1);
      ctx.setLineDash([]);
    }
    if (dropAt != null) {
      ctx.fillStyle = C.accent;
      ctx.fillRect(NAME_W, yOf(dropAt) - 1, W - NAME_W, 2);
    }
    ctx.restore();

    // the consensus, kept in sight at the foot
    ctx.fillStyle = C.bg2;
    ctx.fillRect(0, consY, W, ROW_H);
    ctx.fillStyle = C.line;
    ctx.fillRect(0, consY, W, 1);
    ctx.save();
    ctx.beginPath();
    ctx.rect(NAME_W, consY, W - NAME_W, ROW_H);
    ctx.clip();
    ctx.textAlign = "center";
    ctx.font = "600 " + font;
    for (let c = c0; c < c1; c++) {
      const ch = stats.consensus[c];
      ctx.fillStyle = inCols(c) && selCols ? C.accentText : C.ink;
      ctx.fillText(ch, xOf(c) + cw / 2, consY + ROW_H / 2 + 1);
    }
    ctx.restore();

    // the ruler and the agreement bars
    ctx.fillStyle = C.bg;
    ctx.fillRect(0, 0, W, HEAD);
    ctx.save();
    ctx.beginPath();
    ctx.rect(NAME_W, 0, W - NAME_W, HEAD);
    ctx.clip();
    if (selCols) {
      ctx.fillStyle = C.accent;
      ctx.globalAlpha = 0.14;
      ctx.fillRect(xOf(lo()), 0, xOf(hi() + 1) - xOf(lo()), HEAD);
      ctx.globalAlpha = 1;
    }
    ctx.font = "9.5px " + font.split(" ").slice(1).join(" ");
    ctx.textAlign = "left";
    ctx.fillStyle = C.ink3;
    for (let c = Math.ceil((c0 + 1) / 10) * 10 - 1; c < c1; c += 10) {
      ctx.fillRect(xOf(c) + cw / 2, RULER_H - 4, 1, 4);
      ctx.fillText((c + 1).toLocaleString(), xOf(c) + cw / 2 + 2, RULER_H / 2);
    }
    for (let c = c0; c < c1; c++) {
      const col = stats.cols[c];
      if (!col || !col.total) continue;
      const hgt = Math.round(2 + 16 * col.support);
      ctx.fillStyle = col.identical ? C.accent : C.ink3;
      ctx.fillRect(xOf(c), HEAD - 1 - hgt, Math.max(1, cw - 1), hgt);
    }
    ctx.restore();
    ctx.fillStyle = C.line;
    ctx.fillRect(NAME_W, HEAD - 1, W - NAME_W, 1);

    // the names, fixed at the left
    ctx.fillStyle = C.bg2;
    ctx.fillRect(0, 0, NAME_W, H);
    ctx.font = "11.5px " + (getComputedStyle(document.body).fontFamily || "sans-serif");
    ctx.textAlign = "left";
    ctx.fillStyle = C.ink3;
    ctx.fillText("Agreement", 10, RULER_H + BAR_H / 2);
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, HEAD, NAME_W, consY - HEAD);
    ctx.clip();
    for (let r = r0; r < r1; r++) {
      const row = rows[r];
      const y = yOf(r);
      const on = selRows.has(row);
      if (on) { ctx.fillStyle = C.accent; ctx.globalAlpha = 0.16; ctx.fillRect(0, y, NAME_W, ROW_H); ctx.globalAlpha = 1; }
      if (cursor?.r === r) { ctx.fillStyle = C.accent; ctx.fillRect(0, y + 3, 3, ROW_H - 6); }
      ctx.fillStyle = on ? C.ink : C.ink2;
      ctx.fillText(fit(row.name, NAME_W - 18), 10, y + ROW_H / 2 + 1);
    }
    if (dropAt != null) { ctx.fillStyle = C.accent; ctx.fillRect(0, yOf(dropAt) - 1, NAME_W, 2); }
    ctx.restore();
    ctx.font = "600 11.5px " + (getComputedStyle(document.body).fontFamily || "sans-serif");
    ctx.fillStyle = C.ink;
    ctx.fillText("Consensus", 10, consY + ROW_H / 2 + 1);
    ctx.fillStyle = C.line;
    ctx.fillRect(NAME_W - 1, 0, 1, H);
  }
  /** A name cut to fit `w` pixels with the current font. */
  function fit(text, w) {
    if (ctx.measureText(text).width <= w) return text;
    let lo2 = 0, hi2 = text.length;
    while (lo2 < hi2) {
      const mid = (lo2 + hi2 + 1) >> 1;
      if (ctx.measureText(text.slice(0, mid) + "…").width <= w) lo2 = mid; else hi2 = mid - 1;
    }
    return text.slice(0, lo2) + "…";
  }
  let painting = 0;
  const repaint = () => { if (!painting) painting = requestAnimationFrame(() => { painting = 0; paint(); }); };
  scroll.addEventListener("scroll", paint, { passive: true });
  new ResizeObserver(() => paint()).observe(scroll);
  // the theme can change under the view
  new MutationObserver(() => repaint()).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });

  // --- where the pointer is -------------------------------------------------------------------
  function hit(e) {
    const r = scroll.getBoundingClientRect();
    const x = e.clientX - r.left - scroll.clientLeft, y = e.clientY - r.top - scroll.clientTop;
    if (x < 0 || y < 0 || x >= scroll.clientWidth || y >= scroll.clientHeight) return null;
    const consY = Math.min(HEAD + rows.length * ROW_H - scroll.scrollTop + 1, scroll.clientHeight - ROW_H);
    const col = Math.max(0, Math.min(stats.width - 1, Math.floor((x - NAME_W + scroll.scrollLeft) / cw)));
    const rowAt = Math.floor((y - HEAD + scroll.scrollTop) / ROW_H);
    const area = x < NAME_W ? "names" : y < HEAD ? "head" : y >= consY ? "cons" : "cells";
    return { area, x, y, col, row: y >= HEAD && y < consY && rowAt < rows.length ? rowAt : null,
      drop: Math.max(0, Math.min(rows.length, Math.round((y - HEAD + scroll.scrollTop) / ROW_H))) };
  }
  /** Ungapped position (1-based) of column c in a row, and whether c is a gap there. */
  function positionIn(row, c) {
    let n = 0;
    for (let i = 0; i <= c && i < row.seq.length; i++) if (row.seq[i] !== "-" && row.seq[i] !== ".") n++;
    const ch = row.seq[c] || "-";
    return { pos: n, gap: ch === "-" || ch === ".", ch };
  }
  function describe(at, lead) {
    if (!at) return null;
    const row = at.r != null ? rows[at.r] : null;
    const bits = [`${lead}${lead ? "column" : "Column"} ${(at.c + 1).toLocaleString()}`];
    if (row) {
      const p = positionIn(row, at.c);
      bits.push(p.gap ? `${row.name}: a gap (after position ${p.pos.toLocaleString()})` : `${row.name}: position ${p.pos.toLocaleString()}, ${p.ch}`);
    } else bits.push(`consensus ${stats.consensus[at.c]}`);
    return bits.join(" · ");
  }
  function renderWhere() {
    const parts = [];
    if (cursor) parts.push(describe(cursor, ""));
    if (selCols || selRows.size) {
      const n = hi() - lo() + 1;
      parts.push(`Selected: ${selCols ? (n === 1 ? `column ${(lo() + 1).toLocaleString()}` : `columns ${(lo() + 1).toLocaleString()}-${(hi() + 1).toLocaleString()} (${n.toLocaleString()})`) : "every column"}`
        + ` of ${selRows.size ? plural(selRows.size, "sequence") : "every sequence"}`);
    }
    if (hover && (!cursor || hover.r !== cursor.r || hover.c !== cursor.c)) parts.push(h("span.muted", describe(hover, "Pointer at ")));
    fill(where, parts.length ? parts.map((p, i) => [i ? "  ·  " : "", p]) :
      h("span.muted", `Click a column or drag across several; click names to pick sequences (${keyLabel("mod")} or Shift for more). Right-click for more.`));
  }
  function changedSel() { paint(); renderWhere(); }
  /** Scroll so column c (and row r) is in view; `center` puts the column in the middle (a jump, not a step). */
  function reveal(r, c, { center = false } = {}) {
    const W = scroll.clientWidth - NAME_W, H = scroll.clientHeight - HEAD - ROW_H;
    const x = c * cw, y = (r ?? 0) * ROW_H;
    if (center) scroll.scrollLeft = Math.max(0, Math.round(x + cw / 2 - W / 2));
    else if (x < scroll.scrollLeft) scroll.scrollLeft = Math.max(0, x - cw * 4);
    else if (x + cw > scroll.scrollLeft + W) scroll.scrollLeft = x + cw * 5 - W;
    if (r != null) {
      if (y < scroll.scrollTop) scroll.scrollTop = y;
      else if (y + ROW_H > scroll.scrollTop + H) scroll.scrollTop = y + ROW_H - H;
    }
  }

  // --- mouse --------------------------------------------------------------------------------
  let drag = null;
  scroll.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || !rows.length) return;
    const at = hit(e);
    if (!at) return;      // (the scroll bars)
    e.preventDefault();
    scroll.focus({ preventScroll: true });
    scroll.setPointerCapture(e.pointerId);
    if (at.area === "names") {
      if (at.row == null) return;
      const row = rows[at.row];
      if (isMod(e)) { selRows.has(row) ? selRows.delete(row) : selRows.add(row); rowAnchor = at.row; }
      else if (e.shiftKey && rowAnchor != null) {
        const a = Math.min(rowAnchor, at.row), b = Math.max(rowAnchor, at.row);
        selRows = new Set(rows.slice(a, b + 1));
      } else if (!selRows.has(row)) { selRows = new Set([row]); rowAnchor = at.row; }
      cursor = { r: at.row, c: cursor?.c ?? lo() };
      drag = { kind: "names", y: e.clientY, row: at.row, moved: false };
    } else {
      if (e.shiftKey && selCols) selCols = { a: selCols.a, b: at.col };
      else selCols = { a: at.col, b: at.col };
      if (at.row != null) cursor = { r: at.row, c: at.col };
      else if (cursor) cursor = { r: cursor.r, c: at.col };
      drag = { kind: "cols" };
    }
    changedSel();
  });
  scroll.addEventListener("pointermove", (e) => {
    const at = hit(e);
    if (!drag) {
      const next = at && at.area !== "names" ? { r: at.row, c: at.col } : null;
      if (next?.r !== hover?.r || next?.c !== hover?.c) { hover = next; renderWhere(); }
      return;
    }
    if (drag.kind === "cols") {
      // keep scrolling while the pointer is past an edge
      const r = scroll.getBoundingClientRect();
      if (e.clientX > r.left + scroll.clientWidth - 12) scroll.scrollLeft += cw * 2;
      else if (e.clientX < r.left + NAME_W + 12) scroll.scrollLeft -= cw * 2;
      const x = Math.max(NAME_W, Math.min(scroll.clientWidth - 1, e.clientX - r.left));
      const col = Math.max(0, Math.min(stats.width - 1, Math.floor((x - NAME_W + scroll.scrollLeft) / cw)));
      if (col !== selCols.b) { selCols = { a: selCols.a, b: col }; if (cursor) cursor = { r: cursor.r, c: col }; changedSel(); }
    } else if (drag.kind === "names") {
      if (!drag.moved && Math.abs(e.clientY - drag.y) < 5) return;
      drag.moved = true;
      const r = scroll.getBoundingClientRect();
      if (e.clientY > r.top + scroll.clientHeight - ROW_H - 8) scroll.scrollTop += ROW_H;
      else if (e.clientY < r.top + HEAD + 8) scroll.scrollTop -= ROW_H;
      const y = Math.max(HEAD, Math.min(scroll.clientHeight - ROW_H, e.clientY - r.top));
      dropAt = Math.max(0, Math.min(rows.length, Math.round((y - HEAD + scroll.scrollTop) / ROW_H)));
      paint();
    }
  });
  const endDrag = (e) => {
    if (!drag) return;
    if (drag.kind === "names") {
      if (drag.moved && dropAt != null) moveRowsTo(dropAt);
      else if (!drag.moved && !isMod(e) && !e.shiftKey) { selRows = new Set([rows[drag.row]]); rowAnchor = drag.row; }
    }
    drag = null;
    dropAt = null;
    changedSel();
  };
  scroll.addEventListener("pointerup", endDrag);
  scroll.addEventListener("pointercancel", () => { drag = null; dropAt = null; paint(); });
  scroll.addEventListener("pointerleave", () => { if (hover) { hover = null; renderWhere(); } });
  scroll.addEventListener("dblclick", (e) => {
    const at = hit(e);
    if (at?.area === "names" && at.row != null && rows[at.row].id) openInEditor(rows[at.row]);
  });
  scroll.addEventListener("contextmenu", (e) => {
    const at = hit(e);
    if (!at) return;
    e.preventDefault();
    // a right-click outside the selection selects what was clicked first
    if (at.area === "names" && at.row != null && !selRows.has(rows[at.row])) { selRows = new Set([rows[at.row]]); rowAnchor = at.row; }
    if (at.area !== "names" && selCols && (at.col < lo() || at.col > hi())) selCols = { a: at.col, b: at.col };
    if (at.area !== "names" && !selCols) selCols = { a: at.col, b: at.col };
    if (at.row != null) cursor = { r: at.row, c: at.area === "names" ? cursor?.c ?? lo() : at.col };
    changedSel();
    menu({ x: e.clientX, y: e.clientY }, selectionMenu());
  });
  // --- keys ---------------------------------------------------------------------------------
  scroll.addEventListener("keydown", (e) => {
    if (!rows.length) return;
    const k = e.key;
    const arrows = { ArrowLeft: [0, -1], ArrowRight: [0, 1], ArrowUp: [-1, 0], ArrowDown: [1, 0] };
    if (arrows[k] || k === "Home" || k === "End") {
      e.preventDefault();
      const cur = cursor || { r: 0, c: lo() };
      let [dr, dc] = arrows[k] || [0, 0];
      if (isMod(e) && dc) dc *= 10;                 // ten columns at a time
      let c = k === "Home" ? 0 : k === "End" ? stats.width - 1 : Math.max(0, Math.min(stats.width - 1, cur.c + dc));
      const r = Math.max(0, Math.min(rows.length - 1, cur.r + dr));
      cursor = { r, c };
      if (e.shiftKey && dc !== 0 || e.shiftKey && (k === "Home" || k === "End")) selCols = { a: selCols ? selCols.a : cur.c, b: c };
      else if (e.shiftKey && dr !== 0) {
        if (!selRows.size) selRows.add(rows[cur.r]);
        selRows.add(rows[r]);
      } else if (dc !== 0 || k === "Home" || k === "End") selCols = { a: c, b: c };
      reveal(r, c);
      changedSel();
    } else if (k === "Escape") {
      if (selCols || selRows.size) { e.preventDefault(); selCols = null; selRows = new Set(); changedSel(); }
    } else if ((k === "a" || k === "A") && isMod(e)) {
      e.preventDefault();
      selCols = { a: 0, b: stats.width - 1 };
      selRows = new Set();
      changedSel();
    } else if ((k === "c" || k === "C") && isMod(e) && !e.shiftKey && !e.altKey) {
      // Firefox only fires "copy" when the page itself has a text selection, and this view
      // keeps its selection in script, not in the DOM: copy here and stop the default, so
      // the engines that would fire "copy" (WebKit, Chrome) do not copy a second time.
      e.preventDefault();
      copyText(blockFasta(), copiedNote());
    } else if (k === "ContextMenu" || (k === "F10" && e.shiftKey)) {
      e.preventDefault();
      const r = scroll.getBoundingClientRect();
      menu({ x: r.left + NAME_W + 20, y: r.top + HEAD + 20 }, selectionMenu());
    }
  });
  // Ctrl+C / Cmd+C through the clipboard event (a copy from the menu bar, say): the keydown
  // above handles the shortcut itself and cancels it there.
  scroll.addEventListener("copy", (e) => {
    if (!rows.length) return;
    e.preventDefault();
    e.clipboardData.setData("text/plain", blockFasta());
    toast(copiedNote());
  });
  // --- what can be done with a selection ---------------------------------------------------
  function blockFasta() {
    const a = lo(), b = hi() + 1;
    return blockRows().map((r) => `>${r.name}${selCols ? ` columns ${a + 1}-${b}` : ""}\n${(r.seq.slice(a, b).match(/.{1,70}/g) || []).join("\n")}\n`).join("");
  }
  const copiedNote = () => `Copied ${plural(blockRows().length, "sequence")} × ${plural(hi() - lo() + 1, "column")} as FASTA`;
  async function copyText(text, note) {
    try { await navigator.clipboard.writeText(text); toast(note); }
    catch { toast("The browser did not allow copying. Use " + keyLabel("mod+c") + " instead."); }
  }
  function selectionMenu() {
    const n = selRows.size;
    const one = n === 1 ? [...selRows][0] : cursor ? rows[cursor.r] : null;
    const protein = rows.some((r) => /[EFILPQ]/.test(r.seq));
    const idx = rows.map((r, i) => (selRows.has(r) ? i : -1)).filter((i) => i >= 0);
    return [
      { label: "Copy the selection as FASTA", key: "mod+c", run: () => copyText(blockFasta(), copiedNote()) },
      { label: "Copy the consensus of the selection", run: () => {
        const cons = consensusOf(blockRows().map((r) => ({ name: r.name, seq: r.seq.slice(lo(), hi() + 1) })), { protein });
        copyText(cons + "\n", `Copied a consensus of ${plural(cons.length, "column")}`);
      } },
      "-",
      { label: selCols ? `Trim to the selected columns (${(lo() + 1).toLocaleString()}-${(hi() + 1).toLocaleString()})` : "Trim to the selected columns",
        disabled: !selCols || (lo() === 0 && hi() === stats.width - 1),
        run: () => applyTrim(trimColumns(rows, { keep: { from: lo(), to: hi() + 1 } }), `everything outside columns ${lo() + 1}-${hi() + 1}`) },
      { label: n ? `Remove ${n === 1 ? "the selected sequence" : `the ${n} selected sequences`} from the view` : "Remove the selected sequences from the view",
        disabled: !n || n >= rows.length, run: removeSelected },
      { label: "Move up", disabled: !n || idx[0] === 0, run: () => moveRowsTo(Math.max(0, idx[0] - 1)) },
      { label: "Move down", disabled: !n || idx.at(-1) === rows.length - 1, run: () => moveRowsTo(Math.min(rows.length, idx.at(-1) + 2)) },
      "-",
      one?.id ? { label: `Open ${one.name} in the editor${selCols ? ", at the selection" : ""}`, run: () => openInEditor(one) } : null,
      selCols && hi() > lo() ? { label: "Save the selected columns as a figure…", run: () => figureDialog({ from: lo(), to: hi() + 1 }) } : null,
      { label: "Select everything", key: "mod+a", run: () => { selCols = { a: 0, b: stats.width - 1 }; selRows = new Set(); changedSel(); } },
      { label: "Clear the selection", disabled: !selCols && !n, run: () => { selCols = null; selRows = new Set(); changedSel(); } },
    ];
  }
  /** Put the selected rows (in their order) before row index `at`. */
  function moveRowsTo(at) {
    if (!selRows.size) return;
    const moving = rows.filter((r) => selRows.has(r));
    const before = rows.slice(0, at).filter((r) => !selRows.has(r));
    const after = rows.slice(at).filter((r) => !selRows.has(r));
    const next = [...before, ...moving, ...after];
    if (next.every((r, i) => r === rows[i])) return;
    const curRow = cursor ? rows[cursor.r] : null;
    rows = next;
    if (curRow) cursor = { r: rows.indexOf(curRow), c: cursor.c };
    stats.pairs = rows.length <= 40 ? identityMatrix(rows) : null;
    renderDetail();
    changedSel();
  }
  async function removeSelected() {
    const gone = rows.filter((r) => selRows.has(r));
    if (!gone.length || gone.length >= rows.length) return;
    if (!untrimmed) { untrimmed = rows; untrimmedRecord = record; }
    rows = rows.filter((r) => !selRows.has(r));
    record = null;
    selRows = new Set();
    cursor = null;
    recompute();
    render();
    toast(`${plural(gone.length, "sequence")} taken out of the view`, { label: "Undo", run: undoTrim });
  }
  function openInEditor(row) {
    if (!row?.id) return;
    if (selCols) {
      // the selected columns, as positions in this sequence (gaps skipped)
      let before = 0, inside = 0;
      for (let i = 0; i <= hi() && i < row.seq.length; i++) {
        if (row.seq[i] === "-" || row.seq[i] === ".") continue;
        if (i < lo()) before++; else inside++;
      }
      if (inside) app.seqGoto = { id: row.id, start: before, end: before + inside };
    }
    app.go(`#/seq/${row.id}`);
  }

  // --- go to a column, find a motif ---------------------------------------------------------
  const IUPAC = { R: "[AG]", Y: "[CT]", S: "[CG]", W: "[AT]", K: "[GT]", M: "[AC]", B: "[CGT]", D: "[AGT]", H: "[ACT]", V: "[ACG]", N: "." };
  let lastFind = null;
  finder.addEventListener("keydown", (e) => {
    if (e.key === "Escape") { finder.value = ""; scroll.focus({ preventScroll: true }); return; }
    if (e.key !== "Enter") return;
    e.preventDefault();
    const q = finder.value.trim().replace(/[\s,]/g, "");
    if (!q || !rows.length) return;
    if (/^\d+$/.test(q)) {
      const c = Math.max(1, Math.min(stats.width, Number(q))) - 1;
      selCols = { a: c, b: c };
      cursor = { r: cursor?.r ?? 0, c };
      reveal(cursor.r, c, { center: true });
      return changedSel();
    }
    findMotif(q.toUpperCase(), e.shiftKey);
  });
  function findMotif(q, backwards) {
    const protein = rows.some((r) => /[EFILPQ]/.test(r.seq));
    if (!/^[A-Z*]+$/.test(q)) return toast("Write the motif as letters, like GAATTC.");
    const re = new RegExp(protein ? q.replace(/X/g, ".").replace(/\*/g, "\\*") : [...q.replace(/U/g, "T")].map((ch) => IUPAC[ch] || ch).join(""), "g");
    // search on from just after the last hit (or the cursor), row by row, wrapping round
    const start = lastFind && lastFind.q === q ? lastFind : { r: cursor?.r ?? 0, pos: -1 };
    const order = [];
    for (let k = 0; k <= rows.length; k++) order.push((start.r + (backwards ? -k : k) + rows.length * 2) % rows.length);
    for (let k = 0; k < order.length; k++) {
      const row = rows[order[k]];
      const plain = row.seq.replace(/[-.]/g, "").toUpperCase().replace(/U/g, "T");
      const hits = [];
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(plain))) { hits.push(m.index); re.lastIndex = m.index + 1; }
      let pick;
      if (k === 0) pick = backwards ? hits.filter((p) => p < start.pos).at(-1) : hits.find((p) => p > start.pos);
      else if (k === order.length - 1) pick = backwards ? hits.filter((p) => p >= start.pos).at(-1) : hits.find((p) => p <= start.pos);
      else pick = backwards ? hits.at(-1) : hits[0];
      if (pick == null) continue;
      // the hit's columns
      let n = -1, a = -1, b = -1;
      for (let i = 0; i < row.seq.length; i++) {
        if (row.seq[i] === "-" || row.seq[i] === ".") continue;
        n++;
        if (n === pick) a = i;
        if (n === pick + q.length - 1) { b = i; break; }
      }
      const r = order[k];
      lastFind = { q, r, pos: pick };
      selCols = { a, b };
      selRows = new Set([row]);
      cursor = { r, c: a };
      reveal(r, a, { center: true });
      changedSel();
      return;
    }
    lastFind = null;
    toast(`${q} is not in any of the sequences.`);
  }

  function renderViewer() {
    if (!rows.length) { viewer.hidden = true; return; }
    viewer.hidden = false;
    fill(seg, [["diff", "Differences"], ["base", "Bases"], ["plain", "Plain"]].map(([k, label]) =>
      h("button", { type: "button", "aria-pressed": String(colouring === k), onclick: () => { colouring = k; pref.set("align.colour", k); renderViewer(); } }, label)));
    if (!viewer.contains(pane)) {
      fill(viewer, h("div.aln-bar", statLine, h("span.sb-space"), finder, seg), pane, where, detail, probe);
    }
    // the counts change when the alignment is trimmed, so they are written every time
    fill(statLine, `${plural(rows.length, "sequence")} · ${stats.width.toLocaleString()} columns · `
      + `${((100 * stats.identical) / Math.max(1, stats.width)).toFixed(1)}% of columns identical`);
    // a selection that no longer fits (after trimming) goes
    if (selCols && Math.max(selCols.a, selCols.b) >= stats.width) selCols = null;
    selRows = new Set([...selRows].filter((r) => rows.includes(r)));
    if (cursor && (cursor.r >= rows.length || cursor.c >= stats.width)) cursor = null;
    if (!cw) measure();
    size();
    renderWhere();
    renderDetail();
  }

  function renderDetail() {
    if (!stats?.pairs) return fill(detail, "");
    const names = rows.map((r) => r.name);
    fill(detail,
      h("details.aln-matrix", { open: rows.length <= 8 },
        h("summary", "How alike they are (% identity, over the columns both have a letter in)"),
        h("div.matrix-wrap", h("table.grid.matrix",
          h("thead", h("tr", h("th", ""), names.map((n) => h("th.num", { title: n }, short(n))))),
          h("tbody", names.map((n, i) => h("tr", h("th", { title: n }, short(n)),
            names.map((_, j) => h("td.num", { style: i === j ? "" : `background:${shade(stats.pairs[i][j])}` },
              i === j ? "—" : stats.pairs[i][j].toFixed(1))))))))));
  }
  const short = (n) => (n.length > 18 ? n.slice(0, 17) + "…" : n);
  const shade = (pct) => `color-mix(in srgb, var(--accent) ${Math.max(0, Math.min(100, (pct - 70) * 2.2)).toFixed(0)}%, transparent)`;

  function renderActions() {
    fill(actions,
      rows.length ? h("button.btn", { type: "button", onclick: () => download(`${(record?.name || "alignment").replace(/[^\w.() -]+/g, "_")}.fasta`,
        rows.map((r) => `>${r.name}\n${(r.seq.match(/.{1,70}/g) || []).join("\n")}\n`).join("")) }, "Save as FASTA") : null,
      rows.length ? h("button.btn", { type: "button", onclick: () => download(`${(record?.name || "alignment")}-consensus.fasta`.replace(/[^\w.() -]+/g, "_"),
        `>${record?.name || "consensus"}\n${stats.consensus}\n`) }, "Save the consensus") : null,
      rows.length ? h("button.btn", { type: "button", onclick: (e) => menu(e.currentTarget, trimMenu()) }, "Trim…") : null,
      rows.length ? h("button.btn", { type: "button", onclick: (e) => menu(e.currentTarget, [
        { label: "Save figure…", run: () => figureDialog() },
        "-",
        { label: "The alignment as an SVG (for a figure)", run: () => saveFigure("svg") },
        { label: "The alignment as a 300 dpi PNG", run: () => saveFigure("png") },
      ]) }, "Figure…") : null,
      rows.length && !record ? h("button.btn.primary", { type: "button", onclick: keep }, "Keep it in the library") : null,
      rows.length ? h("button.btn", { type: "button", onclick: () => { rows = []; record = null; stats = null; fill(viewer, ""); render(); } }, "New alignment") : null);
    fill(sub, record ? `${plural(record.rows, "sequence")} · ${record.method || "kept"} · ${new Date(record.created).toLocaleDateString()}`
      : rows.length ? `${plural(rows.length, "sequence")} aligned` : "Align sequences from the library, or a Sanger read against its reference.");
  }

  // --- trimming ----------------------------------------------------------------------------
  // Nothing is trimmed quietly: each one says how many columns went and the alignment can
  // be put back with Undo trimming, which keeps the rows as they came out of the aligner.
  let untrimmed = null;
  let untrimmedRecord = null;
  function trimMenu() {
    const all = raggedEnds(rows, { fraction: 1 });
    const half = raggedEnds(rows, { fraction: 0.5 });
    const gappy = gappyColumns(rows, { maxGaps: 0.5 });
    const cut = (e) => e.from + (stats.width - e.to);
    return [
      { label: `Trim to where every sequence reaches${cut(all) ? ` (${plural(cut(all), "column")})` : ""}`, disabled: !cut(all),
        run: () => applyTrim(trimColumns(rows, { keep: all }), "the ends only some sequences reached") },
      { label: `Trim to where half of them reach${cut(half) ? ` (${plural(cut(half), "column")})` : ""}`, disabled: !cut(half),
        run: () => applyTrim(trimColumns(rows, { keep: half }), "the ends fewer than half reached") },
      { label: gappy.length ? `Remove columns that are mostly gaps (${plural(gappy.length, "column")})` : "Remove columns that are mostly gaps",
        disabled: !gappy.length, run: () => applyTrim(trimColumns(rows, { drop: gappy }), "columns that were mostly gaps") },
      { label: "Keep only some columns…", run: keepRange },
      "-",
      { label: "Undo trimming and removals", disabled: !untrimmed, run: undoTrim },
    ];
  }
  function undoTrim() {
    if (!untrimmed) return;
    rows = untrimmed; record = untrimmedRecord; untrimmed = null; untrimmedRecord = null;
    recompute(); render();
  }
  async function applyTrim(cut, what) {
    if (!cut.removed) return toast("Nothing to trim.");
    const gone = emptyRows(cut.rows);
    if (gone.length && !(await confirm({ title: "Trim the alignment",
      text: `${plural(cut.removed, "column")} would go, and ${gone.length === 1 ? `${gone[0]} would be left with nothing in it` : `${plural(gone.length, "sequence")} would be left with nothing in them`}. Trim anyway?`,
      action: "Trim", danger: true }))) return;
    if (!untrimmed) { untrimmed = rows; untrimmedRecord = record; }
    rows = cut.rows;
    record = null;             // a trimmed alignment is not the one that was saved
    recompute();
    render();
    toast(`${plural(cut.removed, "column")} trimmed: ${what}.`, { label: "Undo", run: undoTrim });
  }
  async function keepRange() {
    const text = await ask({ title: "Keep only some columns", label: `Columns to keep, of ${stats.width} (for example 120-480)`, value: `1-${stats.width}`, action: "Keep" });
    if (!text) return;
    const m = /^\s*(\d+)\s*[-–:]\s*(\d+)\s*$/.exec(text);
    if (!m) return toast("Write the range as two numbers, like 120-480.");
    const from = Math.max(0, Number(m[1]) - 1);
    const to = Math.min(stats.width, Number(m[2]));
    if (to <= from) return toast("The second number has to be larger than the first.");
    applyTrim(trimColumns(rows, { keep: { from, to } }), `everything outside ${m[1]}–${m[2]}`);
  }

  // --- the figure --------------------------------------------------------------------------
  /**
   * The alignment as a figure: the agreement across the top, then one band per sequence.
   * Up to 150 columns it is drawn with letters; beyond that each column is a block, which
   * is what a figure of a whole gene has to be if it is to fit on a page.
   */
  function alignmentSvg({ from = 0, to = stats.width } = {}) {
    const SVGNS = "http://www.w3.org/2000/svg";
    const el = (name, attrs = {}, ...kids) => {
      const node = document.createElementNS(SVGNS, name);
      for (const [k, v] of Object.entries(attrs)) if (v != null) node.setAttribute(k, v);
      node.append(...kids.flat().filter(Boolean));
      return node;
    };
    const width = to - from;
    const letters = width <= 150;
    const colW = letters ? 9 : Math.max(1, Math.min(4, Math.round(1200 / width) || 1));
    const rowH = letters ? 15 : 12;
    const nameW = 128;
    const barH = 26;
    const top = 30;
    const W = nameW + width * colW + 16;
    const H = top + barH + 8 + rows.length * rowH + 28;
    const svg = el("svg", { viewBox: `0 0 ${W} ${H}`, xmlns: SVGNS, class: "aln-figure",
      "aria-label": `An alignment of ${rows.length} sequences over ${width} columns` });
    svg.append(el("rect", { x: 0, y: 0, width: W, height: H, fill: "#ffffff" }));
    svg.append(el("text", { x: 8, y: 18, "font-size": 12, fill: "#333", "font-family": "sans-serif" },
      `${rows.length} sequences · columns ${from + 1}–${to}${width < stats.width ? ` of ${stats.width}` : ""}`));
    // agreement
    for (let c = from; c < to; c++) {
      const col = stats.cols[c];
      if (!col?.total) continue;
      const hgt = 2 + (barH - 4) * col.support;
      svg.append(el("rect", { x: nameW + (c - from) * colW, y: top + barH - hgt, width: Math.max(0.6, colW - 0.4),
        height: hgt, fill: col.identical ? "#2d6a4f" : "#95b8a6" }));
    }
    svg.append(el("text", { x: nameW - 6, y: top + barH, "text-anchor": "end", "font-size": 10, fill: "#666",
      "font-family": "sans-serif" }, "agreement"));
    // the rows
    rows.forEach((r, i) => {
      const y = top + barH + 8 + i * rowH;
      svg.append(el("text", { x: nameW - 6, y: y + rowH - 4, "text-anchor": "end", "font-size": 10, fill: "#222",
        "font-family": "sans-serif" }, r.name.length > 20 ? r.name.slice(0, 19) + "…" : r.name));
      for (let c = from; c < to; c++) {
        const ch = (r.seq[c] || "-").toUpperCase();
        const x = nameW + (c - from) * colW;
        const same = ch !== "-" && ch === stats.consensus[c]?.toUpperCase();
        if (ch === "-") continue;
        svg.append(el("rect", { x, y: y + 1, width: Math.max(0.6, colW - 0.4), height: rowH - 3,
          fill: same ? "#dfe7ef" : "#e07a5f", "fill-opacity": same ? 0.9 : 0.85 }));
        if (letters) svg.append(el("text", { x: x + colW / 2, y: y + rowH - 4, "text-anchor": "middle",
          "font-size": 9.5, "font-family": "monospace", fill: same ? "#334" : "#2b1a14" }, ch));
      }
    });
    // a ruler
    const stepBy = letters ? 10 : Math.max(10, Math.round(width / 10 / 50) * 50 || 50);
    for (let c = Math.ceil((from + 1) / stepBy) * stepBy; c <= to; c += stepBy) {
      const x = nameW + (c - 1 - from) * colW;
      svg.append(el("line", { x1: x, y1: H - 24, x2: x, y2: H - 19, stroke: "#999", "stroke-width": 1 }));
      svg.append(el("text", { x, y: H - 8, "text-anchor": "middle", "font-size": 9, fill: "#666",
        "font-family": "sans-serif" }, String(c)));
    }
    return svg;
  }
  async function figureDialog(range = {}) {
    const { saveFigure: openSaveFigure } = await import("../ui/figure.js");
    const from = range.from ?? 0, to = range.to ?? stats.width;
    const width = to - from;
    const colW = width <= 150 ? 9 : Math.max(1, Math.min(4, Math.round(1200 / width) || 1));
    openSaveFigure({
      key: "alignment",
      name: (record?.name || "alignment").replace(/[^\w.() -]+/g, "_"),
      title: record?.name || "Alignment",
      render: () => alignmentSvg(range),
      scale: { perPx: 1 / colW, unit: "columns" },
      legend: [{ label: "Same as the consensus", colour: "#dfe7ef" }, { label: "Different", colour: "#e07a5f" }],
    });
  }
  async function saveFigure(kind, range = {}) {
    const base = (record?.name || "alignment").replace(/[^\w.() -]+/g, "_");
    const svg = inLightTheme(() => alignmentSvg(range));
    if (kind === "svg") return download(`${base}.svg`, inLightTheme(() => svgToString(svg)));
    try { download(`${base}.png`, await svgToPng(svg, { scale: 3 })); }
    catch (e) { toast(String(e.message || e)); }
  }

  async function keep() {
    const name = await ask({ title: "Keep the alignment", label: "Name", value: picked.map((p) => p.rec.name).join(" + ").slice(0, 60) || "Alignment", action: "Keep" });
    if (!name) return;
    record = await library.addAlignment({ name, rows, kind: picked[0]?.rec.type === "protein" ? "protein" : "dna",
      method: method === "global" ? "Needleman-Wunsch" : method === "local" ? "Smith-Waterman" : `MAFFT ${method}` });
    toast(`${record.name} is in the library`);
    render();
  }

  function render() {
    renderActions();
    renderSetup();
    renderViewer();
  }
  render();
  return { update: render, primaryLabel: () => (picked.length >= 2 && !rows.length ? "Align" : null), primary: () => picked.length >= 2 && run() };
}
