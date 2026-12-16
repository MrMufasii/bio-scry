// Sanger traces: the chromatogram of each .ab1 file and where to trim it, the reads
// lined up against a reference to confirm a clone, and the reads assembled into
// contigs that can be edited call by call (views/contig.js).
//
// The set's assembly document (trims, contigs, edits) is kept on the trace set record as
// `asm`, so it reopens as it was left. It has its own undo, like the sequence editor:
// every change to it is one step, taken as a snapshot of the (small, packed) document.
import { h, fill, download, toast, pref, plural, isMac } from "../ui/dom.js";
import { menu, ask, confirm } from "../ui/overlay.js";
import { app } from "../ui/ctx.js";
import * as library from "../core/library.js";
import { parseAbif, meanQuality, toFastq, traceToFasta } from "../lib/abif.js";
import * as S from "../lib/sanger.js";
import { contigEditor, assemblyDialog, trimDialog } from "./contig.js";
import { fileSize } from "../core/runner.js";

const CHANNEL_COLOR = { A: "#1c8257", C: "#2a6ebb", G: "#11161b", T: "#c5352b" };
const MAX_UNDO = 200;

export function tracesView(main, route) {
  const set = library.traceSets.find((t) => t.id === route.id);
  if (!set) {
    fill(main, h("div.blank", h("p.muted", "Those traces are not in this project any more."),
      h("button.btn", { type: "button", onclick: () => app.go("#/library") }, "Back to the library")));
    return {};
  }
  const traces = [];           // { file, key, trace, error }
  const reads = {};            // key -> { bases, qual, clip, trace } (what lib/sanger.js works on)
  const names = {};            // key -> the name shown
  let loaded = false;
  let current = 0;
  let zoom = pref.get("trace.zoom", 2.2);
  let reference = set.reference || null;  // a library sequence id, for checking the clone
  let checks = null;           // the comparison against the reference
  let doc = readDoc(set.asm);
  let vectorSeqs = [];         // the letters of doc.vectors
  const past = [];
  const future = [];
  const editorState = {};
  let editor = null;
  let saveTimer = 0;

  const title = h("input.sample-name", { value: set.name, "aria-label": "Name", spellcheck: false,
    onchange: () => library.updateTraces(set.id, { name: title.value.trim() || set.name }) });
  const chips = h("span.tags");
  const actions = h("div.toolbar");
  const list = h("div.trace-list");
  const stage = h("div.trace-stage");
  const refPane = h("section.trace-ref");
  const mainPane = h("div.trace-main");
  fill(main,
    h("div.doc-head", h("div.sample-title", title, chips), actions),
    h("div.trace-body", list, mainPane));

  (async () => {
    for (const f of set.files) {
      const blob = await library.traceFile(set, f.name);
      if (!blob) { traces.push({ file: f, key: f.name, error: "The file is missing from this project." }); continue; }
      try {
        const trace = parseAbif(await blob.arrayBuffer(), f.name);
        traces.push({ file: f, key: f.name, trace });
      } catch (err) {
        traces.push({ file: f, key: f.name, error: String(err.message || err) });
      }
    }
    const seen = new Map();
    for (const t of traces) { const n = t.trace?.name || t.file.name; seen.set(n, (seen.get(n) || 0) + 1); }
    for (const t of traces) {
      const n = t.trace?.name || t.file.name;
      names[t.key] = seen.get(n) > 1 ? `${n} (${t.file.name})` : n;
    }
    vectorSeqs = await vectorLetters(doc.vectors);
    for (const t of traces) {
      if (!t.trace) continue;
      const saved = doc.clips[t.key];
      const n = t.trace.length;
      const clip = saved ? { start: Math.max(0, Math.min(n, saved[0])), end: Math.max(0, Math.min(n, saved[1])) } : autoClip(t.trace);
      doc.clips[t.key] = [clip.start, clip.end];
      reads[t.key] = { bases: t.trace.bases, qual: t.trace.quality, clip, trace: t.trace };
    }
    // a contig whose reads have gone (a file removed) loses them
    doc.contigs = doc.contigs.map((c) => ({ ...c, rows: c.rows.filter((r) => r.ref || reads[r.key]) }))
      .filter((c) => c.rows.some((r) => !r.ref));
    await loadReference();
    loaded = true;
    render();
  })();

  // --- the document --------------------------------------------------------------------------
  function readDoc(asm) {
    const fresh = { v: 1, trim: { ...S.TRIM_DEFAULTS }, vectors: [], clips: {}, manual: {},
      params: { minOverlap: S.ASM_DEFAULTS.minOverlap, minIdentity: S.ASM_DEFAULTS.minIdentity, reference: null },
      contigs: [], unplaced: [], ref: null, mode: "reads" };
    if (!asm || asm.v !== 1) return fresh;
    return { ...fresh, ...asm, trim: { ...fresh.trim, ...asm.trim }, params: { ...fresh.params, ...asm.params },
      clips: { ...asm.clips }, manual: { ...asm.manual }, contigs: (asm.contigs || []).map(S.unpackContig), unplaced: [...(asm.unplaced || [])] };
  }
  const packDoc = () => ({ ...doc, contigs: doc.contigs.map(S.packContig) });
  function autoClip(trace) {
    const q = S.qualityTrim(trace.bases, trace.quality, doc.trim);
    return vectorSeqs.length ? S.vectorTrim(trace.bases, q, vectorSeqs) : q;
  }
  async function vectorLetters(ids) {
    const out = [];
    for (const id of ids || []) {
      const rec = library.sequences.find((s) => s.id === id);
      if (rec) out.push(await library.lettersOf(rec));
    }
    return out;
  }
  async function loadReference() {
    if (!doc.ref) { delete reads["@ref"]; return; }
    if (reads["@ref"]?.id === doc.ref.id) return;
    const rec = library.sequences.find((s) => s.id === doc.ref.id);
    if (!rec) {
      // the reference left the library: the reads stay, its row goes
      doc.contigs = doc.contigs.map((c) => S.normalize({ ...c, rows: c.rows.filter((r) => !r.ref) })).filter((c) => c.rows.length);
      doc.ref = null;
      return;
    }
    const seq = (await library.lettersOf(rec)).toUpperCase();
    reads["@ref"] = { id: rec.id, bases: seq, qual: null, clip: { start: 0, end: seq.length } };
    names["@ref"] = rec.name;
  }
  function save() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(flush, 400);
  }
  function flush() {
    clearTimeout(saveTimer);
    saveTimer = 0;
    if (library.traceSets.some((t) => t.id === set.id)) library.updateTraces(set.id, { asm: packDoc() });
  }
  /** Sync each read's clip from the doc (after an undo or a fresh assembly). */
  function syncReads() {
    for (const [key, r] of Object.entries(reads)) {
      if (key === "@ref") continue;
      const c = doc.clips[key];
      if (c) r.clip = { start: c[0], end: c[1] };
    }
  }

  /** One undoable change: `fn` changes `doc` in place; returning false means nothing changed. */
  function commit(label, fn) {
    const before = JSON.stringify(packDoc());
    let result;
    try { result = fn(); } catch (err) { restore(before); toast(String(err.message || err)); return; }
    if (result === false) { restore(before); toast("That does not apply here."); return; }
    const after = JSON.stringify(packDoc());
    if (after === before) { refresh(); return; }
    past.push({ label, before, after });
    if (past.length > MAX_UNDO) past.shift();
    future.length = 0;
    save();
    refresh();
  }
  function restore(json) {
    const keep = doc.mode;
    doc = readDoc(JSON.parse(json));
    doc.mode = keep;
    syncReads();
  }
  async function undoRedo(which) {
    const from = which === "undo" ? past : future;
    const to = which === "undo" ? future : past;
    const e = from.pop();
    if (!e) return toast(`Nothing to ${which}`);
    restore(which === "undo" ? e.before : e.after);
    to.push(e);
    vectorSeqs = await vectorLetters(doc.vectors);
    await loadReference();
    save();
    refresh();
    toast(`${which === "undo" ? "Undid" : "Redid"}: ${e.label}`);
  }
  /** Redraw after a change, keeping the editor (and its scroll) if it is up. */
  function refresh() {
    renderChips();
    renderActions();
    if (doc.mode === "assembly" && editor && doc.contigs.length) editor.render();
    else renderBody();
  }

  /** Move a read's clip, and its row in any contig with it. */
  function applyClip(key, clip) {
    const old = reads[key].clip;
    for (let ci = 0; ci < doc.contigs.length; ci++) {
      let c = doc.contigs[ci];
      const r = c.rows.findIndex((x) => x.key === key && !x.ref);
      if (r < 0) continue;
      if (clip.end - clip.start < 1) {
        // trimmed to nothing: it leaves the contig
        const rest = S.removeRow(c, r);
        if (rest.rows.some((x) => !x.ref)) doc.contigs[ci] = rest; else { doc.contigs.splice(ci, 1); ci--; }
        if (!doc.unplaced.includes(key)) doc.unplaced.push(key);
        continue;
      }
      const fwd = c.rows[r].strand !== -1;
      const left = fwd ? old.start - clip.start : clip.end - old.end;
      const right = fwd ? clip.end - old.end : old.start - clip.start;
      if (left) c = S.adjustEnd(c, r, "left", left, reads) || c;
      if (right) c = S.adjustEnd(c, r, "right", right, reads) || c;
      doc.contigs[ci] = c;
      clip = S.rowClip(c.rows[r]);
    }
    reads[key].clip = clip;
    doc.clips[key] = [clip.start, clip.end];
  }
  const where = (key) => {
    const c = doc.contigs.find((x) => x.rows.some((r) => r.key === key && !r.ref));
    return c ? c.name : doc.unplaced.includes(key) ? "not in a contig" : "";
  };

  // --- the list of reads -------------------------------------------------------------------
  function renderList() {
    fill(list,
      h("div.clone-head", h("span.label", plural(set.files.length, "read")),
        h("button.btn.mini", { type: "button", disabled: !loaded, onclick: retrim }, "Trim…")),
      h("div.trace-items", traces.map((t, i) => {
        const r = reads[t.key];
        const n = r ? r.clip.end - r.clip.start : 0;
        return h("button.trace-item" + (i === current ? ".on" : ""), { type: "button",
          onclick: () => { current = i; renderBody(); } },
        h("span.trace-item-name", names[t.key] || t.file.name),
        t.error ? h("span.trace-item-bad", "unreadable")
          : r ? h("span.trace-item-meta", `${n} of ${t.trace.length} calls${t.trace.quality ? ` · Q${meanQuality(t.trace.quality, r.clip.start, r.clip.end).toFixed(0)}` : ""}`
            + (n < doc.trim.minLength ? " · too short" : "") + (where(t.key) ? ` · ${where(t.key)}` : "")) : null);
      })));
  }

  // --- the chromatogram --------------------------------------------------------------------
  function renderStage() {
    const t = traces[current];
    if (!t || !loaded) return fill(stage, h("p.muted", "Reading the trace files…"));
    if (t.error) return fill(stage, h("div.blank", h("p.warn", `${t.file.name}: ${t.error}`)));
    const { trace } = t;
    const trim = reads[t.key].clip;
    const head = h("div.trace-head",
      h("div", h("h2", names[t.key]), h("p.step-sub",
        [trace.run.MCHN, trace.run.DySN, trace.run.RUND, `${trace.length} calls`, trace.quality ? `mean quality ${meanQuality(trace.quality).toFixed(1)}` : "no quality values in the file"]
          .filter(Boolean).join(" · "))),
      h("div.toolbar",
        h("button.btn.mini", { type: "button", onclick: () => { zoom = Math.max(0.8, zoom / 1.4); pref.set("trace.zoom", zoom); renderStage(); } }, "Wider"),
        h("button.btn.mini", { type: "button", onclick: () => { zoom = Math.min(8, zoom * 1.4); pref.set("trace.zoom", zoom); renderStage(); } }, "Closer"),
        h("button.btn.mini", { type: "button", onclick: (e) => menu(e.currentTarget, [
          { label: "Trim this read by the settings again", run: () => commit("trim a read again", () => { applyClip(t.key, autoClip(trace)); delete doc.manual[t.key]; }) },
          { label: "Use the whole read", run: () => commit("use the whole read", () => { applyClip(t.key, { start: 0, end: trace.length }); doc.manual[t.key] = 1; }) },
          "-",
          { label: "Save the trimmed read as FASTA", run: () => download(`${safe(trace.name)}.fasta`, traceToFasta(trace, trim)) },
          { label: "Save the trimmed read as FASTQ", disabled: !trace.quality, run: () => download(`${safe(trace.name)}.fastq`, toFastq(trace, trim)) },
          { label: "Save the whole read as FASTA", run: () => download(`${safe(trace.name)}-untrimmed.fasta`, traceToFasta(trace)) },
          "-",
          { label: "Save the chromatogram as a PNG", run: () => saveChromatogram(trace) },
          { label: "Add the trimmed read to the library", run: async () => {
            const saved = await library.addSequence({ name: library.nextName(trace.name), type: "dna", circular: false,
              seq: trace.bases.slice(trim.start, trim.end), description: `Sanger read, trimmed (${trim.start + 1}-${trim.end})`, features: [] },
            { origin: `${set.name} · ${t.file.name}` });
            toast(`${saved.name} is in the library`, { label: "Open it", run: () => app.go(`#/seq/${saved.id}`) });
          } }]) }, "Save…")));
    const canvas = h("canvas.trace-canvas.sa-trimmable");
    const bar = h("div.trace-scroll", canvas);
    const legend = h("div.trace-legend", Object.entries(CHANNEL_COLOR).map(([b, c]) =>
      h("span.trace-key", h("i", { style: `background:${b === "G" && app.isDark?.() ? "#e9ecef" : c}` }), b)));
    const kept = trim.end - trim.start;
    const note = h("p.hint", kept <= 0 ? "Nothing in this read passes the trim settings. Drag the grey edges in, or change the settings under Trim."
      : `Calls ${trim.start + 1} to ${trim.end} kept (${kept} calls${trace.quality ? `, mean quality ${meanQuality(trace.quality, trim.start, trim.end).toFixed(1)}` : ""})`
        + `${doc.manual[t.key] ? ", set by hand" : `, by a ${doc.trim.window}-call window of mean quality ${doc.trim.minQ} or better with at most ${doc.trim.maxN} N`}. `
        + "Drag the edge of a grey end to move it.");
    fill(stage, head, legend, bar, note);
    drawTrace(canvas, t);
    trimDrag(canvas, t);
  }

  /** The chromatogram as a picture: three times the size, light, on white. */
  function saveChromatogram(trace) {
    const t = traces[current];
    if (!t) return;
    const out = document.createElement("canvas");
    drawTrace(out, t, { light: true, scale: 3 });
    out.toBlob((blob) => {
      if (!blob) return toast("The browser could not make the picture.");
      download(`${safe(trace.name)}-chromatogram.png`, blob);
    }, "image/png");
  }

  /** Where the trace's calls and trim edges fall across a canvas of a given width. */
  function geometry(trace, width) {
    const n = trace.traceLength;
    const x = (i) => (i / n) * width;
    const peakAt = (k) => (trace.peaks ? trace.peaks[Math.max(0, Math.min(trace.length - 1, k))] : ((k + 0.5) / trace.length) * n);
    // the edge before call k: halfway between it and the call before
    const edge = (k) => (k <= 0 ? 0 : k >= trace.length ? width : (x(peakAt(k - 1)) + x(peakAt(k))) / 2);
    return { x, peakAt, edge };
  }

  // `opts.light` draws the figure version: the light palette on a white ground.
  function drawTrace(canvas, t, opts = {}) {
    const { trace } = t;
    const trim = opts.trim || reads[t.key].clip;
    const dpr = opts.scale || Math.min(2, devicePixelRatio || 1);
    const height = 170;
    const width = Math.max(600, Math.round(trace.traceLength * zoom * 0.12));
    canvas.style.width = width + "px";
    canvas.style.height = height + "px";
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    const ctx = canvas.getContext("2d");
    ctx.scale(dpr, dpr);
    const dark = opts.light ? false : app.isDark?.();
    if (opts.light) { ctx.fillStyle = "#ffffff"; ctx.fillRect(0, 0, width, height); } else ctx.clearRect(0, 0, width, height);
    const top = 26;
    const plot = height - top - 22;
    const n = trace.traceLength;
    const { x, peakAt, edge } = geometry(trace, width);
    // the trimmed ends, greyed, with an edge to drag
    const a = edge(trim.start);
    const b = trim.end > trim.start ? edge(trim.end) : a;
    ctx.fillStyle = dark ? "rgba(255,255,255,.07)" : "rgba(17,22,27,.07)";
    ctx.fillRect(0, 0, a, height);
    ctx.fillRect(b, 0, width - b, height);
    if (!opts.light) {
      ctx.fillStyle = dark ? "#f0703c" : "#d9541f";
      ctx.fillRect(a - 1, 0, 2, height);
      ctx.fillRect(b - 1, 0, 2, height);
      ctx.fillRect(a - 5, height / 2 - 12, 4, 24);
      ctx.fillRect(b + 1, height / 2 - 12, 4, 24);
    }
    let max = 1;
    for (const data of Object.values(trace.channels)) for (let i = 0; i < data.length; i++) if (data[i] > max) max = data[i];
    for (const [base, data] of Object.entries(trace.channels)) {
      ctx.strokeStyle = base === "G" && dark ? "#e9ecef" : CHANNEL_COLOR[base] || "#888";
      ctx.lineWidth = 1;
      ctx.beginPath();
      const stepBy = Math.max(1, Math.floor(n / (width * 2)));
      for (let i = 0; i < data.length; i += stepBy) {
        const px = x(i);
        const py = top + plot - (data[i] / max) * plot;
        i === 0 ? ctx.moveTo(px, py) : ctx.lineTo(px, py);
      }
      ctx.stroke();
    }
    ctx.font = "11px var(--mono, monospace)";
    ctx.textAlign = "center";
    const spacing = trace.peaks && trace.length > 1 ? (x(peakAt(trace.length - 1)) - x(peakAt(0))) / trace.length : 6;
    const everyNth = spacing < 6 ? Math.ceil(6 / Math.max(0.5, spacing)) : 1;
    for (let k = 0; k < trace.length; k++) {
      const px = x(peakAt(k));
      if (trace.quality) {
        const q = Math.min(60, trace.quality[k]) / 60;
        ctx.fillStyle = q > 0.6 ? "rgba(28,130,87,.25)" : q > 0.3 ? "rgba(154,91,0,.25)" : "rgba(197,53,43,.3)";
        ctx.fillRect(px - Math.max(1, spacing / 2), height - 20, Math.max(2, spacing), 18 * Math.max(0.12, q));
      }
      if (k % everyNth) continue;
      const inside = k >= trim.start && k < trim.end;
      ctx.fillStyle = inside ? (CHANNEL_COLOR[trace.bases[k]] || (dark ? "#e9ecef" : "#11161b")) : dark ? "#75808b" : "#9aa3ad";
      if (trace.bases[k] === "G" && dark && inside) ctx.fillStyle = "#e9ecef";
      ctx.fillText(trace.bases[k], px, top - 12);
    }
    ctx.fillStyle = dark ? "#75808b" : "#7b8591";
    ctx.textAlign = "left";
    ctx.fillText("1", 2, height - 4);
    ctx.textAlign = "right";
    ctx.fillText(String(trace.length), width - 2, height - 4);
  }

  /** Drag a grey end's edge to move the trim; the change is one undo step. */
  function trimDrag(canvas, t) {
    const { trace } = t;
    let drag = null;
    const callAt = (px) => {
      const width = parseFloat(canvas.style.width);
      const { edge } = geometry(trace, width);
      let lo = 0;
      let hi = trace.length;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (edge(mid) < px) lo = mid + 1; else hi = mid; }
      // the nearer of the two edges either side
      return lo > 0 && px - edge(lo - 1) < edge(lo) - px ? lo - 1 : lo;
    };
    const px = (e) => e.clientX - canvas.getBoundingClientRect().left;
    const near = (e) => {
      const width = parseFloat(canvas.style.width);
      const { edge } = geometry(trace, width);
      const clip = reads[t.key].clip;
      const x = px(e);
      const a = edge(clip.start);
      const b = clip.end > clip.start ? edge(clip.end) : a;
      if (Math.abs(x - a) <= 7 || x < a) return "start";
      if (Math.abs(x - b) <= 7 || x > b) return "end";
      return null;
    };
    canvas.addEventListener("pointermove", (e) => {
      if (!drag) { canvas.style.cursor = near(e) ? "ew-resize" : ""; return; }
      const k = callAt(px(e));
      const c = { ...drag.clip };
      if (drag.side === "start") c.start = Math.min(k, c.end); else c.end = Math.max(k, c.start);
      drag.now = c;
      drawTrace(canvas, t, { trim: c });
    });
    canvas.addEventListener("pointerdown", (e) => {
      if (e.button) return;
      const side = near(e);
      if (!side) return;
      e.preventDefault();
      canvas.setPointerCapture(e.pointerId);
      drag = { side, clip: { ...reads[t.key].clip }, now: null };
    });
    const end = (apply) => {
      if (!drag) return;
      const d = drag;
      drag = null;
      if (!apply || !d.now || (d.now.start === d.clip.start && d.now.end === d.clip.end)) { drawTrace(canvas, t); return; }
      commit(d.side === "start" ? "move the start of a read" : "move the end of a read", () => {
        applyClip(t.key, d.now);
        doc.manual[t.key] = 1;
      });
    };
    canvas.addEventListener("pointerup", () => end(true));
    canvas.addEventListener("pointercancel", () => end(false));
  }

  /** Trim settings for every read, and vector or primer sequence to cut away. */
  async function retrim() {
    const got = await trimDialog({ trim: doc.trim, vectors: doc.vectors, sequences: library.sequences });
    if (!got) return;
    const letters = await vectorLetters(got.vectors);
    commit("trim the reads", () => {
      doc.trim = got.trim;
      doc.vectors = got.vectors;
      vectorSeqs = letters;
      doc.manual = {};
      for (const t of traces) if (t.trace) applyClip(t.key, autoClip(t.trace));
    });
    vectorSeqs = letters;
  }

  // --- assembly -----------------------------------------------------------------------------
  async function assembleNow() {
    if (!loaded) return;
    const sequences = library.sequences.filter((s) => s.type !== "protein");
    const hasEdits = doc.contigs.some((c) => S.editList(c, reads).length);
    const got = await assemblyDialog({ params: doc.params, sequences, hasEdits });
    if (!got) return;
    let ref = null;
    if (got.reference) {
      const rec = library.sequences.find((s) => s.id === got.reference);
      if (!rec) return toast("That sequence is not in the library any more.");
      ref = { id: rec.id, name: rec.name, seq: (await library.lettersOf(rec)).toUpperCase() };
    }
    const order = traces.filter((t) => reads[t.key]).map((t) => t.key);
    const usable = order.filter((k) => reads[k].clip.end - reads[k].clip.start >= Math.max(doc.trim.minLength, 20));
    const tooShort = order.filter((k) => !usable.includes(k));
    if (!usable.length) return toast("No read is long enough after trimming. Look at the trim settings.");
    const payload = {};
    for (const k of usable) {
      const r = reads[k];
      payload[k] = { bases: r.bases, qual: r.qual ? Array.from(r.qual) : null, clip: { ...r.clip } };
    }
    const note = toast(`Assembling ${plural(usable.length, "read")}…`, null, 600000);
    let res;
    try {
      res = await runAssembly({ reads: payload, order: usable, ref: ref && { name: ref.name, seq: ref.seq },
        opts: { minOverlap: got.minOverlap, minIdentity: got.minIdentity } });
    } catch (err) {
      note.remove();
      return toast(String(err.message || err));
    }
    note.remove();
    if (ref) {
      reads["@ref"] = { id: ref.id, bases: ref.seq, qual: null, clip: { start: 0, end: ref.seq.length } };
      names["@ref"] = ref.name;
    }
    Object.assign(editorState, { ci: 0, row: -1, col: 0, sel: [] });
    editor?.destroy();
    editor = null;
    doc.mode = "assembly";
    commit(ref ? "assemble against a reference" : "assemble the reads", () => {
      doc.params = { minOverlap: got.minOverlap, minIdentity: got.minIdentity, reference: got.reference };
      doc.ref = ref ? { id: ref.id, name: ref.name } : null;
      doc.contigs = res.contigs.map(S.unpackContig);
      doc.unplaced = [...res.unplaced, ...tooShort];
    });
    const placed = usable.length - res.unplaced.length;
    toast(res.contigs.length
      ? `${plural(placed, "read")} in ${plural(res.contigs.length, "contig")}${doc.unplaced.length ? `, ${doc.unplaced.length} left out` : ""}`
      : "No two reads overlapped well enough to join. Try a shorter overlap or a lower identity.");
  }
  /** Off the page when the browser allows it; the work is the same either way. */
  function runAssembly(msg) {
    return new Promise((resolve, reject) => {
      let worker;
      try { worker = new Worker(new URL("../lib/sanger-worker.js", import.meta.url), { type: "module" }); } catch { worker = null; }
      if (!worker) {
        try {
          const r = msg.ref ? S.assembleToReference(msg.ref, msg.reads, msg.order, msg.opts) : S.assemble(msg.reads, msg.order, msg.opts);
          resolve({ contigs: r.contigs.map(S.packContig), unplaced: r.unplaced });
        } catch (err) { reject(err); }
        return;
      }
      worker.onmessage = ({ data }) => { worker.terminate(); data.error ? reject(new Error(data.error)) : resolve(data); };
      worker.onerror = (e) => { worker.terminate(); reject(new Error(e.message || "The assembly stopped.")); };
      worker.postMessage({ id: 1, ...msg });
    });
  }

  // --- outputs ------------------------------------------------------------------------------
  async function saveConsensus(ci) {
    const c = doc.contigs[ci];
    if (!c) return;
    const { seq } = S.consensusText(c, reads);
    if (!seq) return toast("This contig has no consensus.");
    const name = await ask({ title: "Keep the consensus", label: "Name", value: library.nextName(`${set.name} ${c.name}`), action: "Keep" });
    if (!name) return;
    let features = [];
    if (doc.ref) {
      const rec = library.sequences.find((s) => s.id === doc.ref.id);
      if (rec?.features?.length) features = S.carryFeatures(c, reads, rec.features);
    }
    const st = S.contigStats(c, reads);
    const row = await library.addSequence({ name, type: "dna", circular: false, seq, features,
      description: `Consensus of ${plural(st.reads, "Sanger read")}${doc.ref ? ` against ${doc.ref.name}` : ""}`
        + `${st.conflicts ? `, ${plural(st.conflicts, "place")} where they disagree` : ""}` },
    { origin: `assembled from ${set.name}` });
    toast(`${row.name} is in the library${features.length ? ` with ${plural(features.length, "feature")}` : ""}`,
      { label: "Open it", run: () => app.go(`#/seq/${row.id}`) });
  }
  function exportAll(kind, ci = null) {
    const list = ci == null ? doc.contigs : [doc.contigs[ci]];
    if (!list.length || !list[0]) return;
    if (kind === "fasta") {
      const text = list.map((c) => {
        const { seq } = S.consensusText(c, reads);
        return `>${safe(c.name).replace(/\s+/g, "_")} ${seq.length} bp from ${plural(c.rows.filter((r) => !r.ref).length, "read")}\n${(seq.match(/.{1,70}/g) || []).join("\n")}\n`;
      }).join("");
      download(`${safe(set.name)}${ci == null ? "" : `-${safe(list[0].name)}`}.fasta`, text);
    } else if (kind === "ace") download(`${safe(set.name)}.ace`, S.toAce(list, reads, names));
    else if (kind === "sam") download(`${safe(set.name)}.sam`, S.toSam(list, reads, names));
  }
  function report() {
    const lines = [`Sanger assembly: ${set.name}`, `Made ${new Date().toLocaleString()}`, "",
      `Trim: ${doc.trim.window}-call window, mean quality ${doc.trim.minQ} or better, at most ${doc.trim.maxN} N per window, reads under ${doc.trim.minLength} calls left out`
        + (doc.vectors.length ? `; vector or primer cut: ${doc.vectors.map((id) => library.sequences.find((s) => s.id === id)?.name || id).join(", ")}` : ""),
      `Assembly: ${doc.ref ? `against ${doc.ref.name}` : "reads joined to each other"}, overlaps of ${doc.params.minOverlap} bases or more at ${Math.round(doc.params.minIdentity * 100)}% identity or more`,
      "", "Reads", ["read", "file", "calls", "kept from", "kept to", "kept", "mean quality kept", "trim", "strand", "contig"].join("\t")];
    for (const t of traces) {
      if (!t.trace) { lines.push([names[t.key] || t.key, t.file.name, "", "", "", "", "", "", "", t.error].join("\t")); continue; }
      const r = reads[t.key];
      const contig = doc.contigs.find((c) => c.rows.some((x) => x.key === t.key && !x.ref));
      const rowOf = contig?.rows.find((x) => x.key === t.key);
      lines.push([names[t.key], t.file.name, t.trace.length, r.clip.start + 1, r.clip.end, r.clip.end - r.clip.start,
        t.trace.quality ? meanQuality(t.trace.quality, r.clip.start, r.clip.end).toFixed(1) : "",
        doc.manual[t.key] ? "by hand" : "by the settings",
        rowOf ? (rowOf.strand === -1 ? "reverse" : "forward") : "",
        contig ? contig.name : (r.clip.end - r.clip.start < doc.trim.minLength ? "too short" : "not in a contig")].join("\t"));
    }
    for (const c of doc.contigs) {
      const st = S.contigStats(c, reads);
      lines.push("", c.name,
        `Length ${st.length} bp from ${plural(st.reads, "read")}; coverage mean ${st.meanDepth.toFixed(1)}, lowest ${st.minDepth}, highest ${st.maxDepth}; ${st.single} bases read once only`,
        `${plural(st.conflicts, "place")} where the reads disagree; ${plural(st.low, "consensus call")} below quality ${S.ASM_DEFAULTS.lowQ}; ${plural(st.ambiguous, "ambiguity code")}`,
        `Edits: ${st.edits.changed} calls changed, ${st.edits.inserted} bases put in, ${st.edits.deleted} calls deleted, ${st.edits.consensus} consensus bases set by hand`);
      const edits = S.editList(c, reads);
      if (edits.length) {
        lines.push(["column", "read", "was", "now", "kind"].join("\t"));
        for (const e of edits) lines.push([e.col + 1, e.key ? names[e.key] || e.key : "consensus", e.from || "", e.to, e.kind].join("\t"));
      }
    }
    if (doc.unplaced.length) lines.push("", `Not in a contig: ${doc.unplaced.map((k) => names[k] || k).join(", ")}`);
    download(`${safe(set.name)}-assembly-report.tsv`, lines.join("\n") + "\n");
  }

  // --- against a reference -----------------------------------------------------------------
  function renderRef() {
    const refRow = reference ? library.sequences.find((s) => s.id === reference) : null;
    fill(refPane,
      h("div.clone-head", h("span.label", "Check against a reference"),
        h("div.toolbar",
          h("button.btn.mini", { type: "button", onclick: (e) => {
            const list2 = library.sequences.filter((s) => s.type !== "protein");
            if (!list2.length) return toast("Add the expected sequence to the library first.");
            menu(e.currentTarget, list2.slice(0, 40).map((s) => ({ label: s.name, checked: s.id === reference, run: () => {
              reference = s.id;
              library.updateTraces(set.id, { reference });
              checks = null;
              renderRef();
            } })));
          } }, refRow ? `Reference: ${refRow.name}` : "Choose a reference…"),
          h("button.btn.mini.primary", { type: "button", disabled: !refRow || !traces.length, onclick: runChecks }, "Compare the reads"))),
      checks ? checksTable() : h("p.hint", refRow
        ? "Each read is placed on the reference, every difference is listed with the feature it falls in and what it does to the protein, and the stretches nobody read are named."
        : "Pick the plasmid or product you expected. The reads are placed on it to say whether the clone is right, and which parts of it the reads never reached."));
  }

  /** Check the reads against the reference: lib/verify.js does the work. */
  async function runChecks() {
    const refRow = library.sequences.find((s) => s.id === reference);
    if (!refRow) return;
    const note = toast("Checking the reads against the reference…", null, 180000);
    try {
      const { verify, verdict } = await import("../lib/verify.js");
      const ref = await library.fullSequence(refRow);
      const queries = [];
      const index = new Map();
      traces.forEach((t, i) => {
        if (t.error || !reads[t.key]) return;
        const clip = reads[t.key].clip;
        queries.push({ name: names[t.key], seq: t.trace.bases.slice(clip.start, clip.end) });
        index.set(names[t.key], i);
      });
      if (!queries.length) { note.remove(); return toast("None of these traces could be read."); }
      const result = verify(ref, queries);
      checks = { ref, refId: refRow.id, result, index, verdict: verdict(result, { features: ref.features || [] }) };
    } catch (err) {
      toast(String(err.message || err));
    }
    note.remove();
    if (doc.mode !== "reads") { doc.mode = "reads"; renderActions(); }
    renderBody();
  }

  function checksTable() {
    const { result, verdict: v } = checks;
    const n = result.reference.length;
    const placed = result.reads.filter((r) => !r.note);
    return h("div.trace-checks",
      h("div.ver-verdict" + (v.ok ? ".ok" : ".no"),
        h("span.ver-mark", v.ok ? "✓" : "!"),
        h("div", h("p.ver-line", v.text),
          h("p.hint", `${plural(placed.length, "read")} placed on ${result.reference.name}`
            + ` · ${result.covered.bases.toLocaleString()} of ${n.toLocaleString()} bases read`
            + ` · ${result.covered.depth.max}× deepest`)),
        h("button.btn.mini", { type: "button", onclick: saveCheckReport }, "Save the report")),
      coverageBand(result),
      h("div.table-card", h("table.grid",
        h("thead", h("tr", h("th", "Read"), h("th", "Where it sits"), h("th", "Strand"),
          h("th.num", "Used"), h("th.num", "Identity"), h("th.num", "Differences"))),
        h("tbody", result.reads.map((r) => h("tr", { class: r.note ? "" : r.differences ? "" : "ok-row" },
          h("td", r.note ? r.name : h("button.linkish", { type: "button", onclick: () => {
            const i = checks.index.get(r.name);
            if (i != null) { current = i; renderBody(); }
          } }, r.name)),
          h("td.mono", r.note ? "—" : `${(r.start + 1).toLocaleString()}–${(r.wraps ? ((r.end - 1) % n) + 1 : r.end).toLocaleString()}${r.wraps ? " (over the origin)" : ""}`),
          h("td", r.note ? "" : r.strand === -1 ? "reverse" : "forward"),
          h("td.num", r.note ? "" : `${r.covered.toLocaleString()} of ${r.length.toLocaleString()}`),
          h("td.num", r.note ? "" : `${(r.identity * 100).toFixed(2)}%`),
          h("td.num", r.note ? h("span.muted", r.note) : r.differences ? String(r.differences) : h("span.ok", "none"))))))),
      differenceTable(),
      result.gaps.length ? h("details.ver-gaps",
        h("summary", `${plural(result.gaps.length, "stretch", "stretches")} of ${result.reference.name} nobody read`
          + ` · ${result.gaps.reduce((a, g) => a + g.length, 0).toLocaleString()} bases`),
        h("div.ver-gaplist", result.gaps.map((g) => h("span.mono", `${(g.start + 1).toLocaleString()}–${g.end.toLocaleString()}`)))) : null);
  }

  /** The reference end to end: how deeply each part was read, and its features. */
  function coverageBand(result) {
    const n = result.reference.length;
    const cells = Math.min(n, 300);
    const track = [];
    for (let i = 0; i < cells; i++) {
      const from = Math.floor((i * n) / cells);
      const to = Math.max(from + 1, Math.floor(((i + 1) * n) / cells));
      let low = Infinity;
      let high = 0;
      for (let j = from; j < to; j++) { const c = result.coverage[j]; if (c < low) low = c; if (c > high) high = c; }
      const cls = high === 0 ? "none" : low === 0 ? "part" : high >= 2 ? "deep" : "once";
      track.push(h(`span.ver-cell.${cls}`, { title: `${(from + 1).toLocaleString()}–${to.toLocaleString()}: `
        + (low === high ? `${high} read${high === 1 ? "" : "s"}` : `${low}–${high} reads`) }));
    }
    const feats = [];
    for (const f of checks.ref.features || []) {
      const pieces = f.start >= f.end ? [[f.start, n], [0, f.end]] : [[f.start, f.end]];
      const read = pieces.every(([a, b]) => { for (let i = a; i < b; i++) if (!result.coverage[i]) return false; return true; });
      pieces.forEach(([a, b], k) => feats.push(h(`span.ver-feat.${read ? "read" : "miss"}`,
        { style: `left:${((100 * a) / n).toFixed(3)}%;width:${Math.max(0.5, (100 * (b - a)) / n).toFixed(3)}%`,
          title: `${f.name || f.type} · ${(a + 1).toLocaleString()}–${b.toLocaleString()} · ${read ? "read right through" : "not read in full"}` },
        k === 0 ? f.name || f.type || "" : "")));
    }
    return h("div.ver-cov",
      h("div.ver-track", track),
      feats.length ? h("div.ver-feats", feats) : null,
      h("div.ver-key",
        h("span", h("i.ver-swatch.deep"), "read twice or more"),
        h("span", h("i.ver-swatch.once"), "read once"),
        h("span", h("i.ver-swatch.none"), "not read"),
        h("span.ver-ends.mono", `1 – ${n.toLocaleString()}`)));
  }

  /** Every difference, with the feature it falls in and what it does to the protein. */
  function differenceTable() {
    const rows = checks.result.differences;
    if (!rows.length) return h("p.hint", "Every read agrees with the reference wherever it reaches.");
    return h("div.ver-diffs",
      h("p.step-sub", `${plural(rows.length, "difference")} from ${checks.result.reference.name}`),
      h("div.table-card", h("table.grid",
        h("thead", h("tr", h("th.num", "Position"), h("th", "Change"), h("th", "Seen by"),
          h("th", "Feature"), h("th", "Effect"), h("th", "Protein"), h("th", ""))),
        h("tbody", rows.map((d) => h("tr", { class: d.impact === "HIGH" ? "bad-row" : "" },
          h("td.num.mono", d.pos.toLocaleString()),
          h("td.mono", changeText(d)),
          h("td", h("span", { title: d.reads.join("\n") },
            d.depth > 1 ? `${d.support} of ${d.depth} reads` : `${plural(d.support, "read")}`),
            d.depth > 1 && !d.agreed ? h("span.warn-pill", "the reads disagree") : null),
          h("td", d.feature || h("span.muted", d.nearby || "—")),
          h("td", d.effect ? h("span", { class: d.impact === "HIGH" ? "bad" : d.impact === "MODERATE" ? "warn" : "" }, d.effect.replace(/_/g, " ")) : h("span.muted", "—")),
          h("td.mono", d.hgvsP || d.hgvsC || ""),
          h("td", h("button.btn.mini", { type: "button", onclick: () => {
            app.seqGoto = { id: checks.refId, start: d.at, end: d.at + Math.max(1, d.ref.length) };
            app.go(`#/seq/${checks.refId}`);
          } }, "Show"))))))));
  }

  const changeText = (d) => d.kind === "substitution" ? `${d.ref} → ${d.alt}`
    : d.kind === "deletion" ? `${d.ref.length === 1 ? d.ref : `${d.ref.length} bases`} lost`
      : `${d.alt} gained`;

  /** The clone check as a tab-separated file, which is what gets pasted into a lab record. */
  function saveCheckReport() {
    const { result, verdict: v } = checks;
    const lines = [`# ${result.reference.name} (${result.reference.length} bp${result.reference.circular ? ", circular" : ""})`,
      `# ${v.text}`,
      `# ${result.covered.bases} of ${result.reference.length} bases read, deepest ${result.covered.depth.max} reads`,
      "", "read\tstrand\tstart\tend\tbases used\tidentity %\tdifferences\tnote"];
    for (const r of result.reads) {
      lines.push(r.note ? `${r.name}\t\t\t\t\t\t\t${r.note}`
        : [r.name, r.strand === -1 ? "reverse" : "forward", r.start + 1, r.end, r.covered,
          (r.identity * 100).toFixed(2), r.differences, r.wraps ? "crosses the origin" : ""].join("\t"));
    }
    lines.push("", "position\tchange\tref\talt\tseen by\tdepth\tfeature\teffect\timpact\tHGVS c.\tHGVS p.\treads");
    for (const d of result.differences) {
      lines.push([d.pos, d.kind, d.ref || "-", d.alt || "-", d.support, d.depth, d.feature || d.nearby || "",
        d.effect, d.impact, d.hgvsC, d.hgvsP, d.reads.join(",")].join("\t"));
    }
    if (result.gaps.length) {
      lines.push("", "not read from\tto\tlength");
      for (const g of result.gaps) lines.push(`${g.start + 1}\t${g.end}\t${g.length}`);
    }
    download(`${safe(set.name)}-against-${safe(result.reference.name)}.tsv`, lines.join("\n") + "\n");
  }

  // --- the frame ------------------------------------------------------------------------------
  function renderChips() {
    const ok = traces.filter((t) => reads[t.key]);
    fill(chips,
      h("span.tag", plural(set.files.length, "read")),
      ok.length ? h("span.tag", `${ok.reduce((a, t) => a + Math.max(0, reads[t.key].clip.end - reads[t.key].clip.start), 0).toLocaleString()} good calls`) : null,
      doc.contigs.length ? h("span.tag", plural(doc.contigs.length, "contig")) : null,
      h("span.tag", fileSize(set.files.reduce((a, f) => a + f.size, 0))));
  }
  function setMode(mode) {
    if (doc.mode === mode) return;
    doc.mode = mode;
    save();
    renderActions();
    renderBody();
  }
  function renderActions() {
    const seg = h("div.seg", { role: "group", "aria-label": "View" },
      h("button", { type: "button", "aria-pressed": String(doc.mode !== "assembly"), onclick: () => setMode("reads") }, "Reads"),
      h("button", { type: "button", "aria-pressed": String(doc.mode === "assembly"), onclick: () => setMode("assembly") },
        "Assembly", doc.contigs.length ? h("span.seg-count", String(doc.contigs.length)) : null));
    fill(actions,
      seg,
      h("button.btn", { type: "button", disabled: !loaded, onclick: retrim }, "Trim…"),
      h("button.btn", { type: "button", disabled: !loaded, onclick: (e) => menu(e.currentTarget, [
        { label: "Save all trimmed reads as FASTA", run: () => {
          const text = traces.filter((t) => reads[t.key]).map((t) => traceToFasta(t.trace, reads[t.key].clip)).join("");
          download(`${safe(set.name)}-trimmed.fasta`, text);
        } },
        { label: "Align the trimmed reads", run: () => {
          const ok = traces.filter((t) => reads[t.key]);
          if (!ok.length) return;
          app.alignPick = null;
          app.alignSeqs = ok.map((t) => ({ name: names[t.key], seq: t.trace.bases.slice(reads[t.key].clip.start, reads[t.key].clip.end), type: "dna" }));
          if (reference && library.sequences.some((s) => s.id === reference)) app.alignPick = [reference];
          app.go("#/align");
        } }]) }, "Reads…"),
      h("button.btn.primary", { type: "button", disabled: !loaded, onclick: assembleNow }, doc.contigs.length ? "Assemble again…" : "Assemble…"));
  }
  const safe = (n) => String(n).replace(/[^\w.() -]+/g, "_");

  const editorCtx = {
    get doc() { return doc; },
    reads, names, state: editorState,
    commit, undo: () => undoRedo("undo"), redo: () => undoRedo("redo"),
    canUndo: () => past.length > 0, canRedo: () => future.length > 0,
    saveConsensus, exportAll, report, reassemble: assembleNow,
  };

  function renderBody() {
    renderList();
    if (doc.mode === "assembly") {
      main.classList.add("sa-mode");
      if (!loaded) { fill(mainPane, h("p.muted", "Reading the trace files…")); editor = null; return; }
      if (!doc.contigs.length) {
        editor?.destroy();
        editor = null;
        fill(mainPane, h("div.blank.sa-blank",
          h("h2", doc.unplaced.length ? "No two reads overlapped" : "Assemble the reads"),
          h("p.muted", doc.unplaced.length
            ? "Try a shorter overlap or a lower identity, or check the trims: a read trimmed too hard has little left to overlap."
            : "The trimmed reads are joined where they overlap, both ways round, into contigs you can check and edit call by call. "
              + "Or place them on a sequence from the library."),
          h("button.btn.primary", { type: "button", onclick: assembleNow }, "Assemble…")));
        return;
      }
      editor?.destroy();
      editor = contigEditor(list, mainPane, editorCtx);
      return;
    }
    main.classList.remove("sa-mode");
    editor?.destroy();
    editor = null;
    fill(mainPane, stage, refPane);
    renderStage();
    renderRef();
  }
  function render() {
    renderChips();
    renderActions();
    renderBody();
  }

  // Undo and redo of this document; the app leaves Ctrl+Z to a view that says it has its own.
  const onKey = (e) => {
    if (main.hidden || !main.isConnected) return;
    const mod = isMac ? e.metaKey : e.ctrlKey;
    if (!mod || e.altKey) return;
    if (e.target.closest?.("input, textarea, select, [contenteditable]")) return;
    if (document.querySelector("dialog[open]")) return;
    const k = e.key.toLowerCase();
    if (k === "z") { e.preventDefault(); undoRedo(e.shiftKey ? "redo" : "undo"); }
    else if (k === "y" && !isMac) { e.preventDefault(); undoRedo("redo"); }
  };
  addEventListener("keydown", onKey);

  render();
  const off = library.subscribe(() => { if (!library.traceSets.some((t) => t.id === set.id)) app.go("#/library"); });
  return {
    ownUndo: true,
    // the project changed (this view's own saves included): only what shows the library
    update: () => {
      if (document.activeElement !== title && title.value !== set.name) title.value = set.name;
      if (doc.mode !== "assembly") renderRef();
    },
    closed: () => { off(); removeEventListener("keydown", onKey); editor?.destroy(); if (saveTimer) flush(); },
    primaryLabel: () => (doc.mode === "assembly" ? null : reference ? "Compare the reads" : null),
    primary: () => doc.mode !== "assembly" && reference && runChecks(),
  };
}
