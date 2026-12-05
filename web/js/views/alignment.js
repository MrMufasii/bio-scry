// The alignment workspace: align sequences from the library (or Sanger reads
// against a reference), read the alignment column by column, and keep it.
//
// Several sequences are aligned by MAFFT (lib/mafft.js, WebAssembly) when it is
// built into this copy of the app; two can also be aligned here and now with
// affine-gap dynamic programming (lib/align.js).
import { h, fill, icon, bp, download, toast, pref, plural } from "../ui/dom.js";
import { menu, ask, dialog } from "../ui/overlay.js";
import { app } from "../ui/ctx.js";
import * as library from "../core/library.js";
import { align, columns, consensusOf, identityMatrix, alignmentStats, locate } from "../lib/align.js";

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
      library.rowsOf(rec).then((list) => { rows = list; recompute(); render(); });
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
        rows = [{ name: picked[0].rec.name, seq: r.a }, { name: picked[1].rec.name, seq: r.b }];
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
  const nameCol = h("div.aln-names");
  const scroll = h("div.aln-scroll");
  const inner = h("div.aln-inner");
  const colRuler = h("div.aln-ruler");
  const detail = h("div.aln-detail");
  scroll.append(colRuler, inner);
  let charW = 0;
  function measure() {
    const probe = h("pre.aln-row", "ACGT".repeat(10));
    inner.append(probe);
    charW = probe.getBoundingClientRect().width / 40 || 7.6;
    probe.remove();
  }
  function renderViewer() {
    if (!rows.length) { viewer.hidden = true; return; }
    viewer.hidden = false;
    fill(seg, [["diff", "Differences"], ["base", "Bases"], ["plain", "Plain"]].map(([k, label]) =>
      h("button", { type: "button", "aria-pressed": String(colouring === k), onclick: () => { colouring = k; pref.set("align.colour", k); drawRows(); } }, label)));
    if (!viewer.contains(scroll)) {
      fill(viewer,
        h("div.aln-bar",
          h("span.aln-stat", `${plural(rows.length, "sequence")} · ${stats.width.toLocaleString()} columns · ${((100 * stats.identical) / Math.max(1, stats.width)).toFixed(1)}% of columns identical`),
          h("span.sb-space"), seg),
        h("div.aln-grid", nameCol, scroll), detail);
    }
    fill(nameCol, [h("div.aln-name.aln-head", ""), ...rows.map((r) => h("div.aln-name", { title: r.name }, r.name)), h("div.aln-name.aln-consensus", "Consensus")]);
    if (!charW) measure();
    inner.style.width = stats.width * charW + "px";
    drawRows();
    renderDetail();
  }
  function drawRows() {
    if (!rows.length) return;
    const from = Math.max(0, Math.floor(scroll.scrollLeft / charW) - 20);
    const to = Math.min(stats.width, Math.ceil((scroll.scrollLeft + scroll.clientWidth) / charW) + 20);
    const esc = (s) => s.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));
    const slice = (seq) => seq.slice(from, to).padEnd(to - from, " ");
    const html = (seq) => {
      const text = slice(seq);
      if (colouring === "plain") return esc(text);
      let out = "";
      let open = "";
      for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        const cls = colouring === "base" ? BASE_CLASS[ch] || "" : ch === "-" ? "gap" : ch === stats.consensus[from + i]?.toUpperCase() ? "" : "diff";
        if (cls !== open) { if (open) out += "</span>"; if (cls) out += `<span class="b-${cls}">`; open = cls; }
        out += esc(ch);
      }
      if (open) out += "</span>";
      return out;
    };
    // the ruler every ten columns
    let marks = "";
    for (let c = Math.ceil(from / 10) * 10; c < to; c += 10) marks += `<span style="left:${(c - from) * charW}px">${(c + 1).toLocaleString()}</span>`;
    fill(inner,
      h("div.aln-shift", { style: `transform:translateX(${from * charW}px)` },
        h("div.aln-ticks", { html: marks }),
        ...rows.map((r) => h("pre.aln-row", { html: html(r.seq) })),
        h("pre.aln-row.aln-cons", { html: html(stats.consensus) })));
  }
  scroll.addEventListener("scroll", () => drawRows(), { passive: true });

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
      rows.length && !record ? h("button.btn.primary", { type: "button", onclick: keep }, "Keep it in the library") : null,
      rows.length ? h("button.btn", { type: "button", onclick: () => { rows = []; record = null; stats = null; fill(viewer, ""); render(); } }, "New alignment") : null);
    fill(sub, record ? `${plural(record.rows, "sequence")} · ${record.method || "kept"} · ${new Date(record.created).toLocaleDateString()}`
      : rows.length ? `${plural(rows.length, "sequence")} aligned` : "Align sequences from the library, or a Sanger read against its reference.");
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
