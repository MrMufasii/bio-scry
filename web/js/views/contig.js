// The contig editor of a Sanger assembly: the reads stacked under their consensus, the
// chromatograms of the chosen reads lined up column for column beneath, and every edit
// a person makes at the bench: a call changed, a base put in or taken out, a trim moved,
// a read turned round or taken out, a contig split or two joined.
//
// It draws onto a canvas over a scrolling sizer, so a contig of two hundred reads costs
// what is on screen and no more. The document and its undo belong to views/traces.js;
// every edit here goes through ctx.commit(label, fn), which keeps the undo step.
import { h, fill, icon, toast, pref, plural, keyLabel, isMac } from "../ui/dom.js";
import { menu, ask, dialog } from "../ui/overlay.js";
import { app } from "../ui/ctx.js";
import * as S from "../lib/sanger.js";

const NAME_W = 200;
const RH = 17;
const RULER = 18;
const CONS = 18;
const COVER = 16;
const TOP = RULER + CONS + COVER + 4;
const ZOOMS = [4, 7, 10, 13, 17];
const TRACE_H = 74;
const EXT = 60; // how much of a trimmed end is shown, greyed
const BASE_COLOR = { A: "#1c8257", C: "#2a6ebb", G: "#11161b", T: "#c5352b" };
const BASE_DARK = { A: "#4cc38a", C: "#6aa9f5", G: "#e9ecef", T: "#f0817a" };
const LETTERS = /^[ACGTNRYSWKMBDHV]$/;

/**
 * @param ctx {{ doc, reads, names, commit(label, fn), undo(), redo(), canUndo(), canRedo(),
 *   saveConsensus(ci), exportAll(kind), report(), reassemble(), state }}
 *   `ctx.state` keeps the contig, cursor and zoom across redraws (it lives with the view).
 */
export function contigEditor(listEl, mainEl, ctx) {
  const st = ctx.state;
  st.ci ??= 0;
  st.row ??= -1;
  st.col ??= 0;
  st.sel ??= [];
  st.zoom ??= pref.get("contig.zoom", 3);
  let cons = null;          // the consensus of the contig on screen, worked out once per change
  let consFor = null;
  let drag = null;          // a trim boundary being moved
  let raf = 0;
  let pad = { left: 0, right: 0 }; // room either side for the trimmed ends of reads at the contig's ends

  const bar = h("div.toolbar.sa-bar");
  const info = h("p.sa-info.mono");
  const canvas = h("canvas.sa-canvas");
  const sizer = h("div.sa-sizer");
  const scroller = h("div.sa-scroll", { tabIndex: 0, "aria-label": "Contig editor" }, sizer);
  const gridWrap = h("div.sa-grid", canvas, scroller);
  const traceCanvas = h("canvas.sa-traces");
  const traceWrap = h("div.sa-tracewrap", traceCanvas);
  const keys = h("p.hint.sa-keys",
    `Click a base and type A, C, G, T or N to change it. Shift with a letter puts a base in before it; Delete takes it out. `
    + `Press . or , for the next or previous place to check, [ or ] to trim the read to the cursor, ${keyLabel("mod+Z")} to undo.`);

  const contig = () => ctx.doc.contigs[st.ci];
  const X0 = () => NAME_W + pad.left * cw();
  function margins(c) {
    if (!c) return { left: 0, right: 0 };
    let left = 0;
    let right = 0;
    for (const r of c.rows) {
      const e = extCells(r);
      if (e.left.length) left = Math.max(left, -e.left[e.left.length - 1].col);
      if (e.right.length) right = Math.max(right, e.right[e.right.length - 1].col - c.width + 1);
    }
    return { left: Math.max(0, left), right: Math.max(0, right) };
  }
  const cw = () => ZOOMS[Math.max(0, Math.min(ZOOMS.length - 1, st.zoom))];
  const dark = () => !!app.isDark?.();

  function consensusNow() {
    const c = contig();
    if (!c) return null;
    if (consFor !== c) { cons = S.consensus(c, ctx.reads); consFor = c; cons.before = before(cons, c.width); }
    return cons;
  }
  function before(cn, width) {
    const out = new Int32Array(width + 1);
    for (let i = 0; i < width; i++) out[i + 1] = out[i] + (cn.base[i] !== "-" ? 1 : 0);
    return out;
  }
  /** The places worth a look: reads that disagree, and calls the consensus is unsure of. */
  function checkCols() {
    const c = contig();
    const cn = consensusNow();
    if (!c || !cn) return [];
    const out = [];
    for (let i = 0; i < c.width; i++) {
      const b = cn.base[i];
      if (cn.conflict[i] || (b !== "-" && (cn.qual[i] < S.ASM_DEFAULTS.lowQ || !"ACGT".includes(b)))) out.push(i);
    }
    return out;
  }

  // --- the list of contigs and unplaced reads --------------------------------------------
  function renderList() {
    const doc = ctx.doc;
    fill(listEl,
      h("div.clone-head", h("span.label", plural(doc.contigs.length, "contig")),
        h("button.btn.mini", { type: "button", onclick: () => ctx.reassemble() }, "Assemble again…")),
      h("div.trace-items", doc.contigs.map((c, i) => {
        const n = c.rows.filter((r) => !r.ref).length;
        return h("button.trace-item" + (i === st.ci ? ".on" : ""), { type: "button",
          onclick: () => { st.ci = i; st.row = -1; st.col = 0; st.sel = []; scroller.scrollLeft = 0; scroller.scrollTop = 0; render(); },
          oncontextmenu: (e) => { e.preventDefault(); st.ci = i; render(); menu({ x: e.clientX, y: e.clientY }, contigMenu()); } },
        h("span.trace-item-name", c.name || `Contig ${i + 1}`),
        h("span.trace-item-meta", `${S.consensusText(c, ctx.reads).seq.length.toLocaleString()} bp · ${plural(n, "read")}`));
      })),
      doc.unplaced.length ? [
        h("div.clone-head.sa-unplaced-head", h("span.label", `Not in a contig (${doc.unplaced.length})`)),
        h("div.trace-items", doc.unplaced.map((key) => h("button.trace-item", { type: "button",
          title: "Click to add it to the contig on screen",
          onclick: (e) => menu(e.currentTarget, [
            { label: `Add to ${contig()?.name || "this contig"}`, disabled: !contig(), run: () => addRead(key) },
            { label: "Make a contig of it alone", run: () => ctx.commit("make a contig of one read", () => {
              const read = ctx.reads[key];
              if (!read || read.clip.end <= read.clip.start) return false;
              const c = S.readContig(key, read, 1);
              c.name = nextName();
              ctx.doc.contigs.push(c);
              ctx.doc.unplaced = ctx.doc.unplaced.filter((k) => k !== key);
              st.ci = ctx.doc.contigs.length - 1;
            }) }]) },
        h("span.trace-item-name", ctx.names[key] || key),
        h("span.trace-item-meta", readNote(key)))))] : null);
  }
  const readNote = (key) => {
    const r = ctx.reads[key];
    if (!r) return "unreadable";
    const n = r.clip.end - r.clip.start;
    return n < (ctx.doc.trim.minLength || 0) ? `${n} good calls, too short` : `${n} good calls`;
  };
  const nextName = () => {
    const used = new Set(ctx.doc.contigs.map((c) => c.name));
    let n = ctx.doc.contigs.length + 1;
    while (used.has(`Contig ${n}`)) n++;
    return `Contig ${n}`;
  };

  // --- the toolbar ------------------------------------------------------------------------
  function renderBar() {
    const checks = checkCols();
    const c = contig();
    fill(bar,
      h("div.sa-group",
        h("button.btn.mini", { type: "button", title: "Previous place to check ( , )", disabled: !checks.length, onclick: () => jump(-1) }, icon("up"), "Previous"),
        h("button.btn.mini", { type: "button", title: "Next place to check ( . )", disabled: !checks.length, onclick: () => jump(1) }, icon("down"), "Next"),
        h("span.sa-count", checks.length ? `${plural(checks.length, "place")} to check` : "Nothing to check")),
      h("div.sa-group",
        h("button.btn.mini", { type: "button", title: `Undo (${keyLabel("mod+Z")})`, disabled: !ctx.canUndo(), onclick: () => ctx.undo() }, "Undo"),
        h("button.btn.mini", { type: "button", title: `Redo (${keyLabel(isMac ? "mod+shift+Z" : "mod+Y")})`, disabled: !ctx.canRedo(), onclick: () => ctx.redo() }, "Redo"),
        h("button.btn.mini", { type: "button", disabled: !c, onclick: (e) => menu(e.currentTarget, editMenu()) }, "Edit", icon("down")),
        h("button.btn.mini", { type: "button", disabled: !c, onclick: (e) => menu(e.currentTarget, contigMenu()) }, "Contig", icon("down"))),
      h("div.sa-group",
        h("button.btn.mini", { type: "button", title: "Show more of the contig", onclick: () => zoomBy(-1) }, "Wider"),
        h("button.btn.mini", { type: "button", title: "Show the bases larger", onclick: () => zoomBy(1) }, "Closer"),
        h("button.btn.mini", { type: "button", disabled: !c, onclick: (e) => menu(e.currentTarget, saveMenu()) }, "Save", icon("down"))));
  }
  function zoomBy(d) {
    const mid = (scroller.scrollLeft + (scroller.clientWidth - NAME_W) / 2) / cw() - pad.left;
    st.zoom = Math.max(0, Math.min(ZOOMS.length - 1, st.zoom + d));
    pref.set("contig.zoom", st.zoom);
    layout();
    scroller.scrollLeft = Math.max(0, (mid + pad.left) * cw() - (scroller.clientWidth - NAME_W) / 2);
    draw();
  }

  const row = () => contig()?.rows[st.row];
  const onRead = () => st.row >= 0 && row() && !row().ref;
  function editMenu() {
    const r = row();
    const k = r ? st.col - r.offset : -1;
    const inRead = onRead() && k >= 0 && k < r.idx.length;
    const edited = inRead && r.over[k] != null;
    return [
      { label: "Put back the original call", disabled: !edited, run: () => edit("put back a call", (c) => S.restoreBase(c, st.row, st.col)) },
      { label: "Delete this base", key: "Delete", disabled: !inRead, run: () => edit("delete a base", (c) => S.deleteBase(c, st.row, st.col)) },
      { label: "Put a base in before this one…", disabled: !onRead(), run: async () => {
        const b = await ask({ title: "Put a base in", label: "Base (A, C, G, T or N)", value: "N", action: "Put in" });
        if (b && LETTERS.test(b.toUpperCase())) edit("put a base in", (c) => S.insertBase(c, st.row, st.col, b.toUpperCase()));
      } },
      "-",
      { label: "Trim the read to start here", key: "[", disabled: !onRead(), run: () => trimHere("left") },
      { label: "Trim the read to end here", key: "]", disabled: !onRead(), run: () => trimHere("right") },
      "-",
      { label: "Set the consensus here…", run: async () => {
        const b = await ask({ title: "Set the consensus base", label: "Base (A, C, G, T, N, an IUPAC code, or - for none)", value: consensusNow()?.base[st.col] || "N", action: "Set" });
        if (b && (LETTERS.test(b.toUpperCase()) || b === "-")) edit("set the consensus", (c) => S.setConsensus(c, st.col, b.toUpperCase()));
      } },
      { label: "Let the reads decide the consensus here", disabled: contig()?.over?.[st.col] == null, run: () => edit("clear the consensus edit", (c) => S.setConsensus(c, st.col, null)) },
      "-",
      { label: "Turn this read round", disabled: !onRead(), run: flipRead },
      { label: "Take this read out of the contig", danger: true, disabled: !onRead(), run: removeRead },
    ];
  }
  function contigMenu() {
    const c = contig();
    const others = ctx.doc.contigs.map((x, i) => ({ x, i })).filter(({ i }) => i !== st.ci);
    return [
      { label: "Rename…", run: async () => {
        const name = await ask({ title: "Rename the contig", label: "Name", value: c.name, action: "Rename" });
        if (name) ctx.commit("rename a contig", () => { ctx.doc.contigs[st.ci] = { ...contig(), name }; });
      } },
      { label: "Turn the contig round", disabled: c.rows.some((r) => r.ref), run: () => edit("turn the contig round", (x) => S.flipContig(x), (x) => { st.col = x.width - 1 - st.col; }) },
      { label: "Split the contig before the cursor", disabled: !c, run: splitHere },
      ...others.map(({ x, i }) => ({ label: `Join ${x.name} onto this one`, run: () => joinWith(i) })),
    ];
  }
  function saveMenu() {
    return [
      { label: "Keep the consensus in the library…", run: () => ctx.saveConsensus(st.ci) },
      { label: "Save the consensus as FASTA", run: () => ctx.exportAll("fasta", st.ci) },
      { label: "Save every contig's consensus as FASTA", disabled: ctx.doc.contigs.length < 2, run: () => ctx.exportAll("fasta") },
      "-",
      { label: "Save the assembly as ACE", run: () => ctx.exportAll("ace") },
      { label: "Save the reads as SAM", run: () => ctx.exportAll("sam") },
      { label: "Save a report", run: () => ctx.report() },
    ];
  }

  // --- edits --------------------------------------------------------------------------------
  /** One edit of the contig on screen; `after` adjusts the cursor in the new contig. */
  function edit(label, fn, after) {
    ctx.commit(label, () => {
      const next = fn(contig());
      if (!next) return false;
      ctx.doc.contigs[st.ci] = next;
      after?.(next);
      syncClips(next);
    });
  }
  function syncClips(c) {
    for (const r of c.rows) {
      if (r.ref) continue;
      const clip = S.rowClip(r);
      ctx.doc.clips[r.key] = [clip.start, clip.end];
      if (ctx.reads[r.key]) ctx.reads[r.key].clip = clip;
    }
  }
  function trimHere(side) {
    if (!onRead()) return;
    edit(side === "left" ? "trim the start of a read" : "trim the end of a read", (c) => S.trimTo(c, st.row, side, st.col, ctx.reads));
  }
  function removeRead() {
    const r = row();
    if (!r) return;
    ctx.commit("take a read out", () => {
      const next = S.removeRow(contig(), st.row);
      ctx.doc.unplaced.push(r.key);
      if (!next.rows.filter((x) => !x.ref).length) { ctx.doc.contigs.splice(st.ci, 1); st.ci = Math.max(0, st.ci - 1); }
      else ctx.doc.contigs[st.ci] = next;
      st.row = -1;
      st.sel = st.sel.filter((k) => k !== r.key);
    });
  }
  function flipRead() {
    const r = row();
    const key = r.key;
    const next = S.flipRead(contig(), st.row, ctx.reads);
    if (!next) return toast(`${ctx.names[key] || key} does not fit the contig the other way round.`);
    ctx.commit("turn a read round", () => {
      ctx.doc.contigs[st.ci] = next;
      st.row = next.rows.findIndex((x) => x.key === key);
      syncClips(next);
    });
  }
  function addRead(key) {
    const c = contig();
    const read = ctx.reads[key];
    if (!c || !read) return;
    const put = S.placeRead(c, key, ctx.reads, 0, { ...ctx.doc.params, minIdentity: Math.min(0.8, ctx.doc.params.minIdentity) });
    if (!put) return toast(`${ctx.names[key] || key} does not overlap ${c.name} well enough.`);
    ctx.commit("add a read to a contig", () => {
      ctx.doc.contigs[st.ci] = S.normalize(put.contig);
      ctx.doc.unplaced = ctx.doc.unplaced.filter((k) => k !== key);
      st.row = ctx.doc.contigs[st.ci].rows.findIndex((x) => x.key === key);
    });
  }
  function splitHere() {
    const parts = S.splitContig(contig(), st.col);
    if (!parts) return toast("Reads have to start on both sides of the cursor to split there.");
    ctx.commit("split a contig", () => {
      parts[1].name = nextName();
      ctx.doc.contigs.splice(st.ci, 1, parts[0], parts[1]);
      st.row = -1;
    });
  }
  function joinWith(i) {
    const a = contig();
    const b = ctx.doc.contigs[i];
    const r = S.joinContigs(a, b, ctx.reads);
    ctx.commit("join two contigs", () => {
      ctx.doc.contigs[st.ci] = r.contig;
      ctx.doc.contigs.splice(i, 1);
      if (i < st.ci) st.ci--;
    });
    toast(r.overlapped ? `${b.name} joined where the two overlap.` : `${b.name} does not overlap ${a.name}, so it was put right after it.`);
  }
  function jump(dir) {
    const list = checkCols();
    if (!list.length) return;
    let next = dir > 0 ? list.find((c) => c > st.col) : [...list].reverse().find((c) => c < st.col);
    if (next == null) next = dir > 0 ? list[0] : list[list.length - 1];
    st.col = next;
    // the first read that disagrees there, so its trace is the one shown
    const c = contig();
    const cn = consensusNow();
    const r = c.rows.findIndex((x) => !x.ref && x.offset <= next && next < x.offset + x.idx.length
      && S.cellBase(x, next - x.offset, ctx.reads) !== cn.base[next]);
    if (r >= 0) st.row = r;
    reveal();
    render();
  }

  // --- layout and drawing -----------------------------------------------------------------
  function layout() {
    const c = contig();
    pad = margins(c);
    sizer.style.width = `${NAME_W + ((c ? c.width : 0) + pad.left + pad.right) * cw() + 40}px`;
    sizer.style.height = `${TOP + (c ? c.rows.length : 0) * RH + 8}px`;
  }
  function reveal() {
    const x = X0() + st.col * cw();
    const view = scroller.clientWidth;
    if (x - scroller.scrollLeft < NAME_W + 40 || x - scroller.scrollLeft > view - 40) scroller.scrollLeft = Math.max(0, x - NAME_W - (view - NAME_W) / 2);
    if (st.row >= 0) {
      const y = TOP + st.row * RH;
      if (y - scroller.scrollTop < TOP) scroller.scrollTop = Math.max(0, y - TOP);
      else if (y + RH - scroller.scrollTop > scroller.clientHeight) scroller.scrollTop = y + RH - scroller.clientHeight + 4;
    }
  }
  function colors() {
    const cs = getComputedStyle(document.documentElement);
    const v = (n) => cs.getPropertyValue(n).trim();
    return { ink: v("--ink"), ink2: v("--ink-2"), ink3: v("--ink-3"), line: v("--line"), surface: v("--surface"), surface2: v("--surface-2"),
      bad: v("--bad"), warn: v("--warn"), ok: v("--ok"), accent: v("--accent"), base: dark() ? BASE_DARK : BASE_COLOR };
  }
  function sizeCanvas(cv, w, hgt) {
    const dpr = Math.min(2, devicePixelRatio || 1);
    if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(hgt * dpr)) {
      cv.width = Math.round(w * dpr);
      cv.height = Math.round(hgt * dpr);
      cv.style.width = w + "px";
      cv.style.height = hgt + "px";
    }
    const g = cv.getContext("2d");
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    return g;
  }
  /** The calls just past each end of a read's clear range: [{ col, i }]. */
  function extCells(r) {
    const read = ctx.reads[r.key];
    if (!read || r.ref) return { left: [], right: [] };
    const clip = S.rowClip(r);
    const n = read.bases.length;
    const left = [];
    const right = [];
    const fwd = r.strand !== -1;
    for (let s = 1; s <= EXT; s++) {
      const iL = fwd ? clip.start - s : clip.end - 1 + s;
      if (iL >= 0 && iL < n) left.push({ col: r.offset - s, i: iL });
      const iR = fwd ? clip.end - 1 + s : clip.start - s;
      if (iR >= 0 && iR < n) right.push({ col: r.offset + r.idx.length - 1 + s, i: iR });
    }
    return { left, right };
  }
  const traceBase = (r, i) => { const b = ctx.reads[r.key]?.bases[i] || "N"; return r.strand === -1 ? S.comp(b) : b; };

  function draw() {
    cancelAnimationFrame(raf);
    raf = requestAnimationFrame(() => { drawGrid(); drawTraces(); });
  }
  function drawGrid() {
    const c = contig();
    const W = scroller.clientWidth;
    const H = scroller.clientHeight;
    if (!W || !H) return;
    const g = sizeCanvas(canvas, W, H);
    const col = colors();
    g.clearRect(0, 0, W, H);
    if (!c) return;
    const cn = consensusNow();
    const size = cw();
    const sl = scroller.scrollLeft;
    const stp = scroller.scrollTop;
    const c0 = Math.max(0, Math.floor(sl / size) - pad.left - 1);
    const c1 = Math.min(c.width, Math.ceil((sl + W - X0()) / size) + 1);
    const x = (cc) => X0() + cc * size - sl;
    const letters = size >= 9;
    g.textAlign = "center";
    g.textBaseline = "middle";
    g.font = `${Math.min(13, size + 1)}px ${getComputedStyle(document.documentElement).getPropertyValue("--mono") || "monospace"}`;

    // the cursor's column, all the way down
    g.fillStyle = col.accent;
    g.globalAlpha = 0.12;
    g.fillRect(x(st.col), 0, size, H);
    g.globalAlpha = 1;

    // ruler: positions on the consensus
    g.fillStyle = col.ink3;
    g.font = `10.5px ${getComputedStyle(document.documentElement).getPropertyValue("--mono") || "monospace"}`;
    const every = size >= 10 ? 10 : size >= 7 ? 20 : 50;
    for (let cc = c0; cc < c1; cc++) {
      if (cn.base[cc] === "-") continue;
      const p = cn.before[cc] + 1;
      if (p % every === 0 || p === 1) {
        g.fillRect(x(cc) + size / 2, RULER - 5, 1, 4);
        g.fillText(p.toLocaleString(), x(cc) + size / 2, 8);
      }
    }
    g.font = `${Math.min(13, size + 1)}px ${getComputedStyle(document.documentElement).getPropertyValue("--mono") || "monospace"}`;

    // the consensus
    const yC = RULER;
    for (let cc = c0; cc < c1; cc++) {
      const b = cn.base[cc];
      const low = b !== "-" && (cn.qual[cc] < S.ASM_DEFAULTS.lowQ || !"ACGT".includes(b));
      if (cn.conflict[cc] || low) {
        g.fillStyle = cn.conflict[cc] ? col.bad : col.warn;
        g.globalAlpha = 0.22;
        g.fillRect(x(cc), yC + 1, size, CONS - 2);
        g.globalAlpha = 1;
      }
      if (c.over?.[cc] != null) { g.strokeStyle = col.accent; g.lineWidth = 1.5; g.strokeRect(x(cc) + 0.75, yC + 1.75, size - 1.5, CONS - 3.5); }
      if (letters) { g.fillStyle = b === "-" ? col.ink3 : col.base[b] || col.ink; g.fillText(b, x(cc) + size / 2, yC + CONS / 2 + 1); }
      else if (b !== "-") { g.fillStyle = col.base[b] || col.ink3; g.fillRect(x(cc), yC + 4, size, CONS - 8); }
    }
    // coverage
    const yV = RULER + CONS;
    let maxD = 1;
    for (let cc = 0; cc < c.width; cc++) if (cn.depth[cc] > maxD) maxD = cn.depth[cc];
    for (let cc = c0; cc < c1; cc++) {
      const d = cn.depth[cc];
      if (!d) continue;
      const hh = Math.max(2, Math.round((COVER - 4) * Math.min(1, d / Math.max(4, maxD))));
      g.fillStyle = d === 1 ? col.warn : col.ok;
      g.globalAlpha = 0.6;
      g.fillRect(x(cc), yV + COVER - 2 - hh, size, hh);
      g.globalAlpha = 1;
    }

    // the reads
    g.save();
    g.beginPath();
    g.rect(0, TOP, W, H - TOP);
    g.clip();
    const r0 = Math.max(0, Math.floor(stp / RH));
    const r1 = Math.min(c.rows.length, Math.ceil((stp + H - TOP) / RH) + 1);
    for (let ri = r0; ri < r1; ri++) {
      const r = c.rows[ri];
      const y = TOP + ri * RH - stp;
      if (ri === st.row) { g.fillStyle = col.accent; g.globalAlpha = 0.06; g.fillRect(0, y, W, RH); g.globalAlpha = 1; }
      // the trimmed ends, greyed
      const ext = extCells(r);
      g.globalAlpha = 0.35;
      for (const e of [...ext.left, ...ext.right]) {
        if (x(e.col) < NAME_W - size || x(e.col) > W) continue;
        g.fillStyle = col.surface2;
        g.fillRect(x(e.col), y + 1, size, RH - 2);
        g.fillStyle = col.ink3;
        if (letters) g.fillText(traceBase(r, e.i), x(e.col) + size / 2, y + RH / 2 + 1);
      }
      g.globalAlpha = 1;
      const from = Math.max(c0, r.offset);
      const to = Math.min(c1, r.offset + r.idx.length);
      if (to > from && !letters) { g.fillStyle = col.line; g.fillRect(x(from), y + 7, (to - from) * size, 3); }
      for (let cc = from; cc < to; cc++) {
        const k = cc - r.offset;
        const b = S.cellBase(r, k, ctx.reads);
        const q = S.cellQual(r, k, ctx.reads);
        const cb = cn.base[cc];
        const differs = !r.ref ? b !== cb && !(b === "N") : b !== cb && cb !== "-";
        if (differs) {
          g.fillStyle = r.ref ? col.warn : col.bad;
          g.globalAlpha = 0.25;
          g.fillRect(x(cc), y + 1, size, RH - 2);
          g.globalAlpha = 1;
        }
        const edited = r.over?.[k] != null;
        if (edited) {
          g.fillStyle = col.accent;
          g.globalAlpha = 0.18;
          g.fillRect(x(cc), y + 1, size, RH - 2);
          g.globalAlpha = 1;
          g.fillStyle = col.accent;
          g.fillRect(x(cc) + 1, y + RH - 3, size - 2, 2);
        }
        if (letters) {
          g.fillStyle = b === "-" ? col.ink3 : col.base[b] || col.ink;
          if (!edited && !r.ref && q < S.ASM_DEFAULTS.lowQ) g.globalAlpha = 0.45;
          g.fillText(b === "-" ? "-" : b, x(cc) + size / 2, y + RH / 2 + 1);
          g.globalAlpha = 1;
        } else if (differs || edited) {
          g.fillStyle = edited ? col.accent : col.bad;
          g.fillRect(x(cc), y + 4, size, RH - 8);
        }
      }
      if (ri === st.row && st.col >= r.offset && st.col < r.offset + r.idx.length) {
        g.strokeStyle = col.accent;
        g.lineWidth = 1.5;
        g.strokeRect(x(st.col) + 0.75, y + 0.75, size - 1.5, RH - 1.5);
      }
      if (drag && drag.r === ri) {
        g.fillStyle = col.accent;
        const bx = drag.side === "left" ? x(drag.col) : x(drag.col + 1);
        g.fillRect(bx - 1, y - 1, 2, RH + 2);
      }
    }
    g.restore();
    if (st.row === -1) { g.strokeStyle = col.accent; g.lineWidth = 1.5; g.strokeRect(x(st.col) + 0.75, yC + 0.75, size - 1.5, CONS - 1.5); }

    // the names, over everything at the left
    g.fillStyle = col.surface;
    g.fillRect(0, 0, NAME_W, H);
    g.fillStyle = col.line;
    g.fillRect(NAME_W - 1, 0, 1, H);
    g.textAlign = "left";
    g.font = `12px ${getComputedStyle(document.body).fontFamily}`;
    g.fillStyle = col.ink3;
    g.fillText("Consensus", 10, yC + CONS / 2 + 1);
    g.fillText("Coverage", 10, yV + COVER / 2);
    g.save();
    g.beginPath();
    g.rect(0, TOP, NAME_W, H - TOP);
    g.clip();
    for (let ri = r0; ri < r1; ri++) {
      const r = c.rows[ri];
      const y = TOP + ri * RH - stp;
      const selected = st.sel.includes(r.key);
      if (selected || ri === st.row) {
        g.fillStyle = col.accent;
        g.globalAlpha = selected ? 0.16 : 0.07;
        g.fillRect(0, y, NAME_W - 1, RH);
        g.globalAlpha = 1;
      }
      g.fillStyle = r.ref ? col.ink2 : col.ink;
      const arrow = r.ref ? "" : r.strand === -1 ? "← " : "→ ";
      const label = r.ref ? `Reference: ${ctx.names["@ref"] || "reference"}` : ctx.names[r.key] || r.key;
      const edits = r.ref ? 0 : Object.keys(r.over || {}).length;
      g.fillStyle = r.strand === -1 ? col.warn : col.ok;
      if (arrow) g.fillText(arrow, 8, y + RH / 2 + 1);
      g.fillStyle = r.ref ? col.ink2 : col.ink;
      g.fillText(clipText(g, label, NAME_W - 30 - (edits ? 26 : 0)), 24, y + RH / 2 + 1);
      if (edits) { g.fillStyle = col.accent; g.textAlign = "right"; g.fillText(`${edits}✎`, NAME_W - 8, y + RH / 2 + 1); g.textAlign = "left"; }
    }
    g.restore();
    g.textAlign = "center";
  }
  function clipText(g, text, max) {
    if (g.measureText(text).width <= max) return text;
    let s = text;
    while (s.length > 1 && g.measureText(s + "…").width > max) s = s.slice(0, -1);
    return s + "…";
  }

  /** Which reads get a chromatogram: the chosen ones, else those under the cursor. */
  function traceRows() {
    const c = contig();
    if (!c) return [];
    let list = st.sel.map((k) => c.rows.findIndex((r) => r.key === k)).filter((i) => i >= 0);
    if (!list.length) {
      if (onRead()) list = [st.row];
      list = [...list, ...c.rows.map((r, i) => i).filter((i) => i !== st.row && !c.rows[i].ref
        && c.rows[i].offset <= st.col && st.col < c.rows[i].offset + c.rows[i].idx.length)];
    }
    return list.filter((i) => ctx.reads[c.rows[i].key]?.trace?.peaks).slice(0, 3);
  }
  function drawTraces() {
    const c = contig();
    const list = traceRows();
    const W = scroller.clientWidth;
    const H = Math.max(1, list.length) * TRACE_H;
    traceWrap.style.height = `${H}px`;
    const g = sizeCanvas(traceCanvas, W || 1, H);
    const col = colors();
    g.clearRect(0, 0, W, H);
    if (!c || !list.length) {
      g.fillStyle = col.ink3;
      g.font = `12px ${getComputedStyle(document.body).fontFamily}`;
      g.textAlign = "left";
      g.fillText("Click a read's name to see its chromatogram here (Ctrl or ⌘ click for more than one).", 12, TRACE_H / 2);
      return;
    }
    const size = cw();
    const sl = scroller.scrollLeft;
    const c0 = Math.floor(sl / size) - pad.left - 1;
    const c1 = Math.ceil((sl + W - X0()) / size) + 1;
    const x = (cc) => X0() + cc * size - sl;
    g.save();
    g.beginPath();
    g.rect(NAME_W, 0, W - NAME_W, H);
    g.clip();
    g.fillStyle = col.accent;
    g.globalAlpha = 0.12;
    g.fillRect(x(st.col), 0, size, H);
    g.globalAlpha = 1;
    list.forEach((ri, n) => {
      const r = c.rows[ri];
      const read = ctx.reads[r.key];
      const tr = read.trace;
      const y0 = n * TRACE_H;
      const top = y0 + 6;
      const plotH = TRACE_H - 12;
      // every visible call of this read: in the clear range, and greyed past it
      const cells = [];
      const ext = extCells(r);
      for (const e of ext.left) if (e.col >= c0 && e.col < c1) cells.push({ col: e.col, i: e.i, grey: true });
      for (let cc = Math.max(c0, r.offset); cc < Math.min(c1, r.offset + r.idx.length); cc++) {
        const i = r.idx[cc - r.offset];
        cells.push({ col: cc, i, grey: false, edited: r.over?.[cc - r.offset] != null });
      }
      for (const e of ext.right) if (e.col >= c0 && e.col < c1) cells.push({ col: e.col, i: e.i, grey: true });
      cells.sort((a, b) => a.col - b.col);
      let max = 1;
      for (const cell of cells) {
        if (cell.i < 0) continue;
        const p = tr.peaks[cell.i];
        for (const data of Object.values(tr.channels)) if (data[p] > max) max = data[p];
      }
      max *= 1.08;
      const peakAt = (i) => tr.peaks[Math.max(0, Math.min(tr.peaks.length - 1, i))];
      for (const [base, data] of Object.entries(tr.channels)) {
        const shown = r.strand === -1 ? S.comp(base) : base;
        for (const grey of [true, false]) {
          g.strokeStyle = col.base[shown] || col.ink3;
          g.globalAlpha = grey ? 0.3 : 1;
          g.lineWidth = 1;
          g.beginPath();
          let prev = null;
          for (const cell of cells) {
            if (cell.grey !== grey || cell.i < 0) { prev = null; continue; }
            const i = cell.i;
            const p = peakAt(i);
            const L = i > 0 ? (peakAt(i - 1) + p) / 2 : p - 6;
            const R = i < tr.peaks.length - 1 ? (p + peakAt(i + 1)) / 2 : p + 6;
            const span = Math.max(1, R - L);
            const step = Math.max(1, span / Math.max(2, size));
            const contiguous = prev != null && prev.col === cell.col - 1 && prev.i === i - (r.strand === -1 ? -1 : 1);
            let first = !contiguous;
            for (let t = L; t <= R + 0.001; t += step) {
              const v = data[Math.max(0, Math.min(data.length - 1, Math.round(t)))] || 0;
              const fx = r.strand === -1 ? (R - t) / span : (t - L) / span;
              const px = x(cell.col) + fx * size;
              const py = top + plotH - (v / max) * plotH;
              if (first) { g.moveTo(px, py); first = false; } else g.lineTo(px, py);
            }
            prev = cell;
          }
          g.stroke();
        }
      }
      g.globalAlpha = 1;
      // edited calls are marked on the trace too
      for (const cell of cells) {
        if (!cell.edited) continue;
        g.fillStyle = col.accent;
        g.fillRect(x(cell.col), y0 + TRACE_H - 4, size, 3);
      }
      g.fillStyle = col.line;
      g.fillRect(NAME_W, y0 + TRACE_H - 1, W, 1);
    });
    g.restore();
    // names
    g.fillStyle = col.surface;
    g.fillRect(0, 0, NAME_W, H);
    g.fillStyle = col.line;
    g.fillRect(NAME_W - 1, 0, 1, H);
    g.textAlign = "left";
    g.textBaseline = "middle";
    g.font = `12px ${getComputedStyle(document.body).fontFamily}`;
    list.forEach((ri, n) => {
      const r = c.rows[ri];
      g.fillStyle = col.ink;
      g.fillText(clipText(g, `${r.strand === -1 ? "←" : "→"} ${ctx.names[r.key] || r.key}`, NAME_W - 16), 8, n * TRACE_H + 16);
      g.fillStyle = col.ink3;
      const k = st.col - r.offset;
      if (k >= 0 && k < r.idx.length) {
        const b = S.cellBase(r, k, ctx.reads);
        const q = S.cellQual(r, k, ctx.reads);
        g.fillText(`${b === "-" ? "gap" : b} · quality ${q}${r.over?.[k] != null ? " · edited" : ""}`, 8, n * TRACE_H + 34);
      }
      g.fillStyle = col.line;
      g.fillRect(0, n * TRACE_H + TRACE_H - 1, NAME_W, 1);
    });
  }

  function renderInfo() {
    const c = contig();
    if (!c) return fill(info, "");
    const cn = consensusNow();
    const b = cn.base[st.col];
    const parts = [`Column ${(st.col + 1).toLocaleString()} of ${c.width.toLocaleString()}`];
    parts.push(b === "-" ? "no consensus base here" : `consensus base ${(cn.before[st.col] + 1).toLocaleString()}: ${b}, quality ${cn.qual[st.col]}${c.over?.[st.col] != null ? " (set by hand)" : ""}`);
    parts.push(`${plural(cn.depth[st.col], "read")} here`);
    const r = row();
    if (r && !r.ref) {
      const k = st.col - r.offset;
      if (k >= 0 && k < r.idx.length) {
        const now = S.cellBase(r, k, ctx.reads);
        const i = r.idx[k];
        const orig = i >= 0 ? traceBase(r, i) : null;
        parts.push(`${ctx.names[r.key] || r.key}: ${now === "-" ? "gap" : now}${r.over?.[k] != null ? `, edited (the trace says ${orig || "nothing"})` : ""}${i >= 0 ? `, call ${i + 1}` : ""}`);
      }
    }
    fill(info, parts.join(" · "));
  }

  // --- pointer and keys ---------------------------------------------------------------------
  function hit(e) {
    const rect = scroller.getBoundingClientRect();
    const px = e.clientX - rect.left;
    const py = e.clientY - rect.top;
    if (px > scroller.clientWidth || py > scroller.clientHeight) return null;
    const colAt = Math.floor((px - X0() + scroller.scrollLeft) / cw());
    if (py < TOP) return { px, py, row: -1, col: colAt, top: true };
    return { px, py, row: Math.floor((py - TOP + scroller.scrollTop) / RH), col: colAt };
  }
  scroller.addEventListener("pointerdown", (e) => {
    const c = contig();
    if (!c || e.button) return;
    const at = hit(e);
    if (!at) return;
    scroller.focus({ preventScroll: true });
    if (at.top) {
      if (at.px >= NAME_W && at.col >= 0 && at.col < c.width) { st.row = -1; st.col = at.col; render(); }
      return;
    }
    const r = c.rows[at.row];
    if (!r) return;
    if (at.px < NAME_W) {
      const mod = isMac ? e.metaKey : e.ctrlKey;
      if (r.ref) { st.row = at.row; render(); return; }
      if (mod) st.sel = st.sel.includes(r.key) ? st.sel.filter((k) => k !== r.key) : [...st.sel, r.key];
      else st.sel = st.sel.length === 1 && st.sel[0] === r.key ? [] : [r.key];
      st.row = at.row;
      if (st.col < r.offset || st.col >= r.offset + r.idx.length) st.col = r.offset;
      render();
      return;
    }
    // a trim boundary: grab the greyed end, or the edge of the first or last call
    if (!r.ref) {
      const ext = extCells(r);
      const last = r.offset + r.idx.length - 1;
      const edgeX = (cc) => X0() + cc * cw() - scroller.scrollLeft;
      let side = null;
      if (ext.left.some((x) => x.col === at.col) || (at.col === r.offset && at.px - edgeX(r.offset) < 4)) side = "left";
      else if (ext.right.some((x) => x.col === at.col) || (at.col === last && edgeX(last + 1) - at.px < 4)) side = "right";
      if (side) {
        e.preventDefault();
        scroller.setPointerCapture(e.pointerId);
        drag = { r: at.row, side, col: at.col };
        draw();
        return;
      }
    }
    if (at.col >= 0 && at.col < c.width) { st.row = at.row; st.col = at.col; render(); }
  });
  scroller.addEventListener("pointermove", (e) => {
    if (!drag) {
      const at = hit(e);
      const r = at && !at.top && contig()?.rows[at.row];
      let cursor = "";
      if (r && !r.ref && at.px >= NAME_W) {
        const ext = extCells(r);
        if (ext.left.some((x) => x.col === at.col) || ext.right.some((x) => x.col === at.col)) cursor = "ew-resize";
      }
      scroller.style.cursor = cursor;
      return;
    }
    const at = hit(e) || {};
    if (at.col == null) return;
    const r = contig().rows[drag.r];
    const last = r.offset + r.idx.length - 1;
    drag.col = drag.side === "left" ? Math.min(at.col, last) : Math.max(at.col, r.offset);
    draw();
  });
  const endDrag = (apply) => {
    if (!drag) return;
    const d = drag;
    drag = null;
    if (!apply) { draw(); return; }
    st.row = d.r;
    edit(d.side === "left" ? "move the start of a read" : "move the end of a read", (c) => S.trimTo(c, d.r, d.side, d.col, ctx.reads));
  };
  scroller.addEventListener("pointerup", () => endDrag(true));
  scroller.addEventListener("pointercancel", () => endDrag(false));
  scroller.addEventListener("lostpointercapture", () => endDrag(true));
  scroller.addEventListener("scroll", draw, { passive: true });
  scroller.addEventListener("dblclick", (e) => {
    const at = hit(e);
    const r = at && !at.top && contig()?.rows[at.row];
    if (r && at.px < NAME_W && !r.ref) { st.sel = [r.key]; render(); }
  });
  scroller.addEventListener("contextmenu", (e) => {
    const at = hit(e);
    if (!at || !contig()) return;
    e.preventDefault();
    if (!at.top && contig().rows[at.row]) { st.row = at.row; if (at.col >= 0) st.col = at.col; }
    else if (at.top && at.col >= 0) { st.row = -1; st.col = at.col; }
    render();
    menu({ x: e.clientX, y: e.clientY }, editMenu());
  });

  scroller.addEventListener("keydown", (e) => {
    const c = contig();
    if (!c) return;
    const mod = e.metaKey || e.ctrlKey;
    if (mod || e.altKey) return; // undo and the rest belong to the window
    const k = e.key;
    let handled = true;
    if (k === "ArrowLeft") st.col = Math.max(0, st.col - 1);
    else if (k === "ArrowRight") st.col = Math.min(c.width - 1, st.col + 1);
    else if (k === "ArrowUp") st.row = Math.max(-1, st.row - 1);
    else if (k === "ArrowDown") st.row = Math.min(c.rows.length - 1, st.row + 1);
    else if (k === "Home") st.col = 0;
    else if (k === "End") st.col = c.width - 1;
    else if (k === "." || k === ">") { e.preventDefault(); e.stopPropagation(); jump(1); return; }
    else if (k === "," || k === "<") { e.preventDefault(); e.stopPropagation(); jump(-1); return; }
    else if (k === "[" || k === "]") { e.preventDefault(); e.stopPropagation(); trimHere(k === "[" ? "left" : "right"); return; }
    else if (LETTERS.test(k.toUpperCase()) && k.length === 1) {
      const b = k.toUpperCase();
      if (st.row === -1) edit("set the consensus", (x) => S.setConsensus(x, st.col, b));
      else if (onRead()) {
        if (e.shiftKey) edit("put a base in", (x) => S.insertBase(x, st.row, st.col, b), () => { st.col++; });
        else edit("change a call", (x) => S.setBase(x, st.row, st.col, b, ctx.reads), () => { st.col = Math.min(contig().width - 1, st.col + 1); });
      }
    } else if (k === "-") {
      if (st.row === -1) edit("set the consensus", (x) => S.setConsensus(x, st.col, "-"));
      else if (onRead()) edit("delete a base", (x) => S.deleteBase(x, st.row, st.col));
    } else if (k === "Delete" || k === "Backspace") {
      if (st.row === -1) edit("clear the consensus edit", (x) => S.setConsensus(x, st.col, null));
      else if (onRead()) {
        const at = k === "Backspace" && st.col > 0 && !(row().offset <= st.col && st.col < row().offset + row().idx.length) ? st.col - 1 : st.col;
        edit("delete a base", (x) => S.deleteBase(x, st.row, at));
      }
    } else if (k === "Escape") { st.sel = []; }
    else handled = false;
    if (!handled) return;
    e.preventDefault();
    e.stopPropagation();
    reveal();
    render();
  });

  const ro = new ResizeObserver(() => draw());
  ro.observe(scroller);

  fill(mainEl, h("div.sa-editor", bar, info, gridWrap, traceWrap, keys));

  function render() {
    if (st.ci >= ctx.doc.contigs.length) st.ci = Math.max(0, ctx.doc.contigs.length - 1);
    const c = contig();
    if (c) {
      st.col = Math.max(0, Math.min(c.width - 1, st.col));
      st.row = Math.max(-1, Math.min(c.rows.length - 1, st.row));
      st.sel = st.sel.filter((k) => c.rows.some((r) => r.key === k));
    }
    renderList();
    renderBar();
    renderInfo();
    layout();
    draw();
  }
  render();
  return { render, focus: () => scroller.focus({ preventScroll: true }), destroy: () => { ro.disconnect(); cancelAnimationFrame(raf); } };
}

/** The dialog for assembly settings. Resolves { minOverlap, minIdentity, reference } or null. */
export function assemblyDialog({ params, sequences, hasEdits }) {
  return new Promise((resolve) => {
    let out = null;
    const overlap = h("input", { type: "number", min: 10, max: 500, step: 1, value: params.minOverlap });
    const ident = h("input", { type: "number", min: 50, max: 100, step: 1, value: Math.round(params.minIdentity * 100) });
    const ref = h("select", h("option", { value: "" }, "No reference: join the reads to each other"),
      sequences.map((s) => h("option", { value: s.id, selected: s.id === params.reference }, s.name)));
    const body = h("div.sa-form",
      h("label.field", h("span.label", "Against"), ref),
      h("div.sa-form-row",
        h("label.field", h("span.label", "Shortest overlap (bases)"), overlap),
        h("label.field", h("span.label", "Lowest identity in an overlap (%)"), ident)),
      h("p.hint", "Reads are trimmed first, by the settings under Trim. Each pair of reads is compared both ways round; "
        + "reads that overlap well enough are joined, and the rest are listed apart so you can add them by hand."),
      hasEdits ? h("p.warn", "This replaces the assembly you have now, edits included. Undo brings it back.") : null);
    const d = dialog({ title: "Assemble the reads", wide: true, body, buttons: [
      { label: "Cancel", run: () => resolve(null) },
      { label: "Assemble", primary: true, run: () => {
        out = { minOverlap: Math.max(10, Math.min(500, Number(overlap.value) || 30)),
          minIdentity: Math.max(0.5, Math.min(1, (Number(ident.value) || 85) / 100)), reference: ref.value || null };
        resolve(out);
      } }] });
    d.el.addEventListener("close", () => resolve(out));
  });
}

/** The dialog for trim settings and vector or primer sequences. Resolves the settings or null. */
export function trimDialog({ trim, vectors, sequences }) {
  return new Promise((resolve) => {
    let out = null;
    const num = (v, min, max, step = 1) => h("input", { type: "number", min, max, step, value: v });
    const win = num(trim.window, 1, 100);
    const minQ = num(trim.minQ, 0, 60);
    const maxN = num(trim.maxN, 0, 20);
    const minLen = num(trim.minLength, 0, 2000);
    const picked = new Set(vectors);
    const filter = h("input", { type: "search", placeholder: "Filter the library", spellcheck: false });
    const list = h("div.sa-vectors");
    const dna = sequences.filter((s) => s.type !== "protein");
    const drawList = () => {
      const q = filter.value.trim().toLowerCase();
      fill(list, dna.filter((s) => !q || s.name.toLowerCase().includes(q)).slice(0, 200).map((s) => h("label.sa-vector",
        h("input", { type: "checkbox", checked: picked.has(s.id), onchange: (e) => (e.target.checked ? picked.add(s.id) : picked.delete(s.id)) }),
        h("span", s.name), h("small.muted", `${(s.length || 0).toLocaleString()} bp`))));
      if (!dna.length) fill(list, h("p.muted", "The library has no DNA sequences yet."));
    };
    filter.addEventListener("input", drawList);
    drawList();
    const body = h("div.sa-form",
      h("p.hint", "Each end is cut back until a window of calls has a good mean quality and few calls the base caller could not make."),
      h("div.sa-form-row",
        h("label.field", h("span.label", "Window (calls)"), win),
        h("label.field", h("span.label", "Lowest mean quality"), minQ),
        h("label.field", h("span.label", "Most Ns in a window"), maxN),
        h("label.field", h("span.label", "Shortest read kept"), minLen)),
      h("div.field", h("span.label", "Also cut away vector or primer sequence"), filter, list),
      h("p.warn", "Trims you moved by hand are reset."));
    const d = dialog({ title: "Trim the reads", wide: true, body, buttons: [
      { label: "Cancel", run: () => resolve(null) },
      { label: "Trim every read", primary: true, run: () => {
        const n = (el, lo, hi, dflt) => Math.max(lo, Math.min(hi, Number(el.value) || (Number(el.value) === 0 ? 0 : dflt)));
        out = { trim: { window: n(win, 1, 100, 10), minQ: n(minQ, 0, 60, 20), maxN: n(maxN, 0, 20, 1), minLength: n(minLen, 0, 2000, 50) },
          vectors: [...picked] };
        resolve(out);
      } }] });
    d.el.addEventListener("close", () => resolve(out));
  });
}
