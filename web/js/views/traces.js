// Sanger traces: the chromatogram of each .ab1 file, where quality says to trim it,
// and the reads lined up against a reference to confirm a clone.
import { h, fill, icon, download, toast, pref, plural } from "../ui/dom.js";
import { menu, ask, confirm, dialog } from "../ui/overlay.js";
import { app } from "../ui/ctx.js";
import * as library from "../core/library.js";
import { parseAbif, trimTrace, meanQuality, callHeights, toFastq, traceToFasta } from "../lib/abif.js";
import { align, locate, alignmentStats } from "../lib/align.js";
import { revcomp } from "../browser/seqtools.js";
import { fileSize } from "../core/runner.js";

const CHANNEL_COLOR = { A: "#1c8257", C: "#2a6ebb", G: "#11161b", T: "#c5352b" };

export function tracesView(main, route) {
  const set = library.traceSets.find((t) => t.id === route.id);
  if (!set) {
    fill(main, h("div.blank", h("p.muted", "Those traces are not in this project any more."),
      h("button.btn", { type: "button", onclick: () => app.go("#/library") }, "Back to the library")));
    return {};
  }
  const traces = [];           // { file, trace, trim, error }
  let current = 0;
  let zoom = pref.get("trace.zoom", 2.2);
  let reference = set.reference || null;  // a library sequence id
  let checks = null;           // the comparison against the reference

  const title = h("input.sample-name", { value: set.name, "aria-label": "Name", spellcheck: false,
    onchange: () => library.updateTraces(set.id, { name: title.value.trim() || set.name }) });
  const chips = h("span.tags");
  const actions = h("div.toolbar");
  const list = h("div.trace-list");
  const stage = h("div.trace-stage");
  const refPane = h("section.trace-ref");
  fill(main,
    h("div.doc-head", h("div.sample-title", title, chips), actions),
    h("div.trace-body", list, h("div.trace-main", stage, refPane)));

  (async () => {
    for (const f of set.files) {
      const blob = await library.traceFile(set, f.name);
      if (!blob) { traces.push({ file: f, error: "The file is missing from this project." }); continue; }
      try {
        const trace = parseAbif(await blob.arrayBuffer(), f.name);
        traces.push({ file: f, trace, trim: trimTrace(trace) });
      } catch (err) {
        traces.push({ file: f, error: String(err.message || err) });
      }
    }
    render();
  })();

  // --- the list of reads -------------------------------------------------------------------
  function renderList() {
    fill(list,
      h("div.clone-head", h("span.label", plural(set.files.length, "read"))),
      h("div.trace-items", traces.map((t, i) => h("button.trace-item" + (i === current ? ".on" : ""), { type: "button",
        onclick: () => { current = i; render(); } },
      h("span.trace-item-name", t.trace?.name || t.file.name),
      t.error ? h("span.trace-item-bad", "unreadable")
        : h("span.trace-item-meta", `${t.trim.end - t.trim.start} of ${t.trace.length} calls${t.trace.quality ? ` · Q${meanQuality(t.trace.quality, t.trim.start, t.trim.end).toFixed(0)}` : ""}`)))));
  }

  // --- the chromatogram --------------------------------------------------------------------
  function renderStage() {
    const t = traces[current];
    if (!t) return fill(stage, h("p.muted", "Reading the trace files…"));
    if (t.error) return fill(stage, h("div.blank", h("p.warn", `${t.file.name}: ${t.error}`)));
    const { trace, trim } = t;
    const head = h("div.trace-head",
      h("div", h("h2", trace.name), h("p.step-sub",
        [trace.run.MCHN, trace.run.DySN, trace.run.RUND, `${trace.length} calls`, trace.quality ? `mean quality ${meanQuality(trace.quality).toFixed(1)}` : "no quality values in the file"]
          .filter(Boolean).join(" · "))),
      h("div.toolbar",
        h("button.btn.mini", { type: "button", onclick: () => { zoom = Math.max(0.8, zoom / 1.4); pref.set("trace.zoom", zoom); renderStage(); } }, "Wider"),
        h("button.btn.mini", { type: "button", onclick: () => { zoom = Math.min(8, zoom * 1.4); pref.set("trace.zoom", zoom); renderStage(); } }, "Closer"),
        h("button.btn.mini", { type: "button", onclick: (e) => menu(e.currentTarget, [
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
    const quality = h("div.trace-qual");
    const canvas = h("canvas.trace-canvas");
    const bar = h("div.trace-scroll", canvas);
    const legend = h("div.trace-legend", Object.entries(CHANNEL_COLOR).map(([b, c]) =>
      h("span.trace-key", h("i", { style: `background:${b === "G" && app.isDark?.() ? "#e9ecef" : c}` }), b)));
    const note = h("p.hint", trace.quality
      ? `Trimmed by quality (Mott's method): calls ${trim.start + 1} to ${trim.end} kept, mean quality ${meanQuality(trace.quality, trim.start, trim.end).toFixed(1)}.`
      : `This file holds no quality values, so the ends were trimmed by how many calls could not be made: ${trim.start + 1} to ${trim.end} kept.`);
    fill(stage, head, legend, bar, note);
    drawTrace(canvas, t);
  }

  // `opts.light` draws the figure version: the light palette on a white ground,
  // whatever theme the app is in, so a chromatogram in a paper is readable.
  /** The chromatogram as a picture: three times the size, light, on white. */
  function saveChromatogram(trace) {
    const t = traces[current];
    if (!t) return;
    const out = document.createElement("canvas");
    const scale = 3;
    drawTrace(out, t, { light: true, scale });
    out.toBlob((blob) => {
      if (!blob) return toast("The browser could not make the picture.");
      download(`${safe(trace.name)}-chromatogram.png`, blob);
    }, "image/png");
  }

  function drawTrace(canvas, t, opts = {}) {
    const { trace, trim } = t;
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
    const x = (i) => (i / n) * width;
    // the part outside the trim, shaded
    const peakAt = (k) => (trace.peaks ? trace.peaks[Math.max(0, Math.min(trace.length - 1, k))] : (k / trace.length) * n);
    ctx.fillStyle = dark ? "rgba(255,255,255,.05)" : "rgba(17,22,27,.05)";
    if (trim.end > trim.start) {
      ctx.fillRect(0, top, x(peakAt(trim.start)), plot);
      ctx.fillRect(x(peakAt(trim.end - 1)), top, width - x(peakAt(trim.end - 1)), plot);
    }
    // each channel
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
    // the calls, and their quality as a bar behind each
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
    // where we are in the read
    ctx.fillStyle = dark ? "#75808b" : "#7b8591";
    ctx.textAlign = "left";
    ctx.fillText("1", 2, height - 4);
    ctx.textAlign = "right";
    ctx.fillText(String(trace.length), width - 2, height - 4);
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
              render();
            } })));
          } }, refRow ? `Reference: ${refRow.name}` : "Choose a reference…"),
          h("button.btn.mini.primary", { type: "button", disabled: !refRow || !traces.length, onclick: runChecks }, "Compare the reads"))),
      checks ? checksTable() : h("p.hint", refRow
        ? "Each read is placed on the reference, aligned there, and every difference inside the good stretch is listed."
        : "Pick the plasmid or product you expected. Reads are aligned to it to show whether the clone is right."));
  }

  async function runChecks() {
    const refRow = library.sequences.find((s) => s.id === reference);
    if (!refRow) return;
    const note = toast("Aligning the reads…", null, 120000);
    try {
      const ref = await library.fullSequence(refRow);
      const contigs = [{ name: ref.name, seq: ref.seq }];
      const out = [];
      for (const t of traces) {
        if (t.error) { out.push({ name: t.file.name, note: t.error }); continue; }
        const read = t.trace.bases.slice(t.trim.start, t.trim.end);
        if (read.length < 40) { out.push({ name: t.trace.name, note: "too little of the read survives trimming" }); continue; }
        // try the sequence as it is and the other way round, on a circular reference too
        const where = locate(contigs, read, { k: 12 }) || (ref.circular ? locate([{ name: ref.name, seq: ref.seq + ref.seq.slice(0, Math.min(ref.seq.length, 2000)) }], read, { k: 12 }) : null);
        if (!where) { out.push({ name: t.trace.name, note: "does not match the reference anywhere" }); continue; }
        const window = where.window;
        const query = where.strand === -1 ? revcomp(read) : read;
        const r = align(window, query, { mode: "fit" });
        const diffs = [];
        let refAt = where.windowStart + r.aStart;
        for (let i = 0; i < r.a.length && diffs.length < 200; i++) {
          const a = r.a[i];
          const b = r.b[i];
          if (a !== "-" && b !== "-" && a !== b) diffs.push({ at: refAt + 1, from: a, to: b, kind: "substitution" });
          else if (a === "-") diffs.push({ at: refAt, from: "", to: b, kind: "insertion" });
          else if (b === "-") diffs.push({ at: refAt + 1, from: a, to: "", kind: "deletion" });
          if (a !== "-") refAt++;
        }
        out.push({ name: t.trace.name, strand: where.strand, start: where.start + r.aStart + 1, end: where.start + r.aEnd,
          identity: r.identity, covered: r.bEnd - r.bStart, read: read.length, diffs });
      }
      checks = { reference: refRow.name, rows: out };
    } catch (err) {
      toast(String(err.message || err));
    }
    note.remove();
    render();
  }

  function checksTable() {
    const good = checks.rows.filter((r) => r.diffs && !r.diffs.length).length;
    return h("div.trace-checks",
      h("p.step-sub", `Against ${checks.reference}: ${good} of ${checks.rows.length} reads match it exactly over the stretch they cover.`),
      h("div.table-card", h("table.grid",
        h("thead", h("tr", h("th", "Read"), h("th", "Where"), h("th", "Strand"), h("th.num", "Covered"), h("th.num", "Identity"), h("th", "Differences"))),
        h("tbody", checks.rows.map((r) => h("tr", { class: r.note ? "" : r.diffs.length ? "" : "ok-row" },
          h("td", r.name),
          h("td.mono", r.note ? "—" : `${r.start.toLocaleString()}–${r.end.toLocaleString()}`),
          h("td", r.note ? "" : r.strand === -1 ? "reverse" : "forward"),
          h("td.num", r.note ? "" : `${r.covered} of ${r.read}`),
          h("td.num", r.note ? "" : `${(r.identity * 100).toFixed(2)}%`),
          h("td", r.note ? h("span.muted", r.note)
            : r.diffs.length
              ? h("span", { title: r.diffs.map((d) => `${d.kind} at ${d.at}: ${d.from || "-"}→${d.to || "-"}`).join("\n") },
                r.diffs.slice(0, 6).map((d) => `${d.from || "-"}${d.at}${d.to || "-"}`).join(", ") + (r.diffs.length > 6 ? ` +${r.diffs.length - 6}` : ""))
              : h("span.ok", "none"))))))));
  }

  function renderChips() {
    const ok = traces.filter((t) => !t.error);
    fill(chips,
      h("span.tag", plural(set.files.length, "read")),
      ok.length ? h("span.tag", `${ok.reduce((a, t) => a + (t.trim.end - t.trim.start), 0).toLocaleString()} good calls`) : null,
      h("span.tag", fileSize(set.files.reduce((a, f) => a + f.size, 0))));
  }
  function renderActions() {
    fill(actions,
      h("button.btn", { type: "button", onclick: () => {
        const text = traces.filter((t) => !t.error).map((t) => traceToFasta(t.trace, t.trim)).join("");
        download(`${safe(set.name)}-trimmed.fasta`, text);
      } }, "Save all trimmed reads"),
      h("button.btn", { type: "button", onclick: async () => {
        const ok = traces.filter((t) => !t.error);
        if (!ok.length) return;
        const rows = [];
        for (const t of ok) rows.push({ name: t.trace.name, seq: t.trace.bases.slice(t.trim.start, t.trim.end) });
        app.alignPick = null;
        app.alignSeqs = rows.map((r) => ({ name: r.name, seq: r.seq, type: "dna" }));
        if (reference) {
          const refRow = library.sequences.find((s) => s.id === reference);
          if (refRow) app.alignPick = [refRow.id];
        }
        app.go("#/align");
      } }, "Align the reads"),
      h("button.btn", { type: "button", onclick: assembleReads }, "Assemble into a contig"),
      h("button.btn.primary", { type: "button", onclick: () => app.go("#/library") }, "Library"));
  }
  const safe = (n) => String(n).replace(/[^\w.() -]+/g, "_");

  // --- joining the reads into one sequence ------------------------------------------------
  /**
   * Assemble the trimmed reads. What comes back is a contig, a picture of which read
   * covers what, and the places the reads disagree — which are the ones worth opening
   * the chromatogram for, so each is a button that does exactly that.
   */
  async function assembleReads() {
    const ok = traces.filter((t) => !t.error);
    if (ok.length < 1) return toast("There are no readable traces here.");
    const { assemble } = await import("../lib/assemble.js");
    // Two traces of the same sample often carry the same name inside the file, so the
    // file name settles it: a row has to point back at exactly one read.
    const seen = new Map();
    const input = ok.map((t) => {
      const base = t.trace.name || t.file.name;
      const n = (seen.get(base) || 0) + 1;
      seen.set(base, n);
      return { name: n > 1 || ok.some((x) => x !== t && (x.trace?.name || x.file.name) === base) ? `${base} (${t.file.name})` : base,
        trace: t, seq: t.trace.bases.slice(t.trim.start, t.trim.end),
        qual: t.trace.quality ? Array.from(t.trace.quality).slice(t.trim.start, t.trim.end) : null };
    });
    const byName = new Map(input.map((x) => [x.name, traces.indexOf(x.trace)]));
    const r = assemble(input.map(({ name, seq, qual }) => ({ name, seq, qual })));
    if (!r.seq) return toast("Nothing could be assembled from these reads.");
    const width = r.width || 1;
    const body = h("div.asm",
      h("p.asm-head", `${r.seq.length.toLocaleString()} bp from ${plural(r.placed.length, "read")}`,
        r.unplaced.length ? h("span.asm-warn", ` · ${r.unplaced.join(", ")} did not overlap anything and ${r.unplaced.length === 1 ? "was" : "were"} left out`) : null),
      h("div.asm-rows", r.rows.map((row) => h("div.asm-row",
        h("span.asm-row-name", { title: row.name }, row.name, row.strand === -1 ? h("small", " ←") : null),
        h("span.asm-row-bar", h("i", { style: `left:${(100 * row.start) / width}%;width:${(100 * (row.end - row.start)) / width}%` }))))),
      h("div.asm-depth", { title: "How many reads cover each part, and where they disagree" },
        r.columns.map((c, i) => (i % Math.max(1, Math.ceil(width / 150)) ? null
          : h("i" + (c.disagrees ? ".bad" : ""), { style: `height:${Math.min(14, 2 + 3 * c.depth)}px` })))),
      r.disagreements.length
        ? h("div.asm-dis",
          h("p.label", plural(r.disagreements.length, "place") + " where the reads disagree"),
          h("div.asm-dis-list", r.disagreements.slice(0, 200).map((d) => h("button.asm-dis-row", { type: "button",
            onclick: () => goToColumn(r, d.at, byName) },
          h("span.asm-dis-at", (d.at + 1).toLocaleString()),
          h("span.asm-dis-calls", d.calls.join(" / ")),
          h("span.asm-dis-depth", d.base === "n" ? `${plural(d.depth, "read")}, evenly split`
            : `${plural(d.depth, "read")}, ${(100 * d.support).toFixed(0)}% for ${d.base}`)))),
          r.disagreements.length > 200 ? h("p.muted.se-note", `and ${r.disagreements.length - 200} more`) : null)
        : h("p.muted.se-note", "The reads agree everywhere they overlap."),
      h("p.muted.se-note", "Every base is the quality-weighted majority of the reads covering it. "
        + "Look at the chromatogram at each disagreement before you trust the sequence: that is what they are for."));
    dialog({ title: `${set.name}: assembled`, wide: true, cls: "asm-dialog", body, buttons: [
      { label: "Close" },
      { label: "Save as FASTA", run: () => { download(`${safe(set.name)}-contig.fasta`,
        `>${safe(set.name)} ${r.seq.length} bp from ${r.placed.length} reads\n${(r.seq.match(/.{1,70}/g) || []).join("\n")}\n`); return false; } },
      { label: "Keep it in the library", primary: true, run: async () => {
        const name = await ask({ title: "Keep the contig", label: "Name", value: library.nextName(`${set.name} contig`), action: "Keep" });
        if (!name) return false;
        const row = await library.addSequence({ name, type: "dna", seq: r.seq, circular: false, features: [],
          description: `Assembled from ${plural(r.placed.length, "Sanger read")}${r.disagreements.length ? `, ${plural(r.disagreements.length, "disagreement")}` : ""}` },
        { origin: `assembled from ${set.name}` });
        toast(`${row.name} is in the library`);
      } }] });
  }

  /** Open the read that covers a column, at that column. */
  function goToColumn(result, at, byName) {
    const row = result.rows.find((x) => at >= x.start && at < x.end);
    if (!row) return;
    const i = byName.get(row.name) ?? -1;
    if (i < 0) return toast(`${row.name} is not one of the traces here.`);
    current = i;
    render();
    toast(`${row.name}, around column ${(at + 1).toLocaleString()} of the contig`);
  }

  function render() {
    renderChips();
    renderActions();
    renderList();
    renderStage();
    renderRef();
  }
  render();
  const off = library.subscribe(() => { if (!library.traceSets.some((t) => t.id === set.id)) app.go("#/library"); });
  return { update: render, closed: off, primaryLabel: () => (reference ? "Compare the reads" : null), primary: () => reference && runChecks() };
}
