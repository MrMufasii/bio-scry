// The sequence library: the project's plasmids, primers, genes, proteins, the
// alignments made from them and its sets of Sanger traces. Samples are elsewhere
// (views/samples.js); this is the bench side of the workspace.
import { h, fill, icon, bp, download, plural, toast, pref, MARK } from "../ui/dom.js";
import { menu, confirm, ask, dialog } from "../ui/overlay.js";
import { app } from "../ui/ctx.js";
import * as library from "../core/library.js";
import { toGenbank, toFasta, readSequenceFile, fromText, seqFileKind } from "../lib/seqio.js";
import { fileSize } from "../core/runner.js";

const KIND_LABEL = { sequence: "Sequences", alignment: "Alignments", traces: "Sanger traces" };

/** What a sequence is, in a word: for the Kind column. */
export function kindOfSequence(s) {
  if (s.type === "protein") return "Protein";
  if (s.circular) return "Plasmid";
  if (s.length <= 60) return "Primer";
  return "DNA";
}

export function libraryView(main) {
  let tab = pref.get("library.tab", "sequence");
  let filter = "";
  let folder = pref.get("library.folder", "");
  let selected = new Set();

  const search = h("input", { type: "search", placeholder: "Filter the library", "aria-label": "Filter the library", spellcheck: false,
    oninput: () => { filter = search.value.trim(); update(); } });
  const count = h("span.grid-count");
  const actions = h("div.toolbar");
  const seg = h("div.seg", { role: "group", "aria-label": "What to show" });
  const folderBar = h("div.lib-folders");
  const body = h("div.lib-body");
  const head = h("div.doc-head", h("div", h("h1", "Library"), h("p.step-sub", "Sequences you draw, edit, clone and align. Everything is kept in this browser, in this project.")), seg);
  fill(main, head, h("div.grid-bar", h("label.grid-filter", icon("search"), search), count, h("span.sb-space"), actions), folderBar, body);

  const go = (hash) => app.go(hash);

  function renderSeg() {
    fill(seg, Object.entries(KIND_LABEL).map(([k, label]) => h("button", { type: "button", "aria-pressed": String(tab === k),
      onclick: () => { tab = k; pref.set("library.tab", k); selected.clear(); update(); } },
    label, h("span.seg-count", String((k === "sequence" ? library.sequences : k === "alignment" ? library.alignments : library.traceSets).length || "")))));
  }

  // --- adding ---------------------------------------------------------------------------
  function importFiles() {
    const input = h("input", { type: "file", multiple: true, accept: ".gb,.gbk,.gbff,.genbank,.ape,.dna,.fa,.fasta,.fna,.faa,.ffn,.seq,.ab1,.abi,.txt",
      onchange: () => addFiles(Array.from(input.files)) });
    input.click();
  }
  async function addFiles(files) {
    if (!files.length) return;
    const traces = files.filter((f) => seqFileKind(f.name) === "abif");
    const rest = files.filter((f) => !traces.includes(f));
    let added = 0;
    const failed = [];
    for (const f of rest) {
      try {
        const recs = await readSequenceFile(f);
        if (!recs.length) { failed.push(`${f.name}: no sequence in it`); continue; }
        for (const r of recs) {
          await library.addSequence({ ...r, name: library.nextName(r.name) }, { folder, origin: f.name });
          added++;
        }
      } catch (err) { failed.push(`${f.name}: ${err.message || err}`); }
    }
    if (traces.length) {
      await library.addTraces(traces);
      tab = "traces";
    } else if (added) tab = "sequence";
    pref.set("library.tab", tab);
    update();
    const said = [added ? `Added ${plural(added, "sequence")}` : "", traces.length ? `Added ${plural(traces.length, "trace file")}` : "", ...failed];
    toast(said.filter(Boolean).join(". ") || "Nothing to add");
  }
  app.libraryAddFiles = addFiles;

  async function newSequence() {
    let rec = null;
    const nameInput = h("input", { type: "text", value: library.nextName("New sequence"), spellcheck: false });
    const text = h("textarea", { rows: 8, spellcheck: false, placeholder: "Paste bases or residues, FASTA, or a GenBank file" });
    const circular = h("input", { type: "checkbox" });
    dialog({ title: "New sequence", wide: true, body: h("div.form-rows",
      h("label.field", h("span.label", "Name"), nameInput),
      h("label.field", h("span.label", "Sequence"), text),
      h("label.check-row", circular, h("div", h("span.label", "Circular"), h("p.hint", "A plasmid or a closed chromosome: the map is drawn as a circle and features may cross the origin.")))),
    buttons: [{ label: "Cancel" }, { label: "Add", primary: true, run: async () => {
      const recs = fromText(text.value, nameInput.value.trim() || "New sequence");
      if (!recs.length) { toast("Paste a sequence first."); return false; }
      for (const r of recs) rec = await library.addSequence({ ...r, name: library.nextName(recs.length > 1 ? r.name : nameInput.value.trim() || r.name), circular: circular.checked || r.circular }, { folder });
      update();
      if (rec) go(`#/seq/${rec.id}`);
    } }] });
  }

  async function fromSample() {
    const items = [];
    const project = await import("../core/project.js");
    for (const s of project.samples) {
      const a = project.currentAssembly(s);
      if (a) items.push({ label: s.name, hint: a.name, file: a, sample: s });
    }
    if (!items.length) return toast("No sample has an assembly yet.");
    menu(app.lastPoint || { x: 240, y: 160 }, items.map((it) => ({ label: it.label, title: it.hint, run: async () => {
      const note = toast(`Reading ${it.label}…`, null, 60000);
      try {
        const recs = await readSequenceFile(it.file);
        for (const r of recs) await library.addSequence({ ...r, name: library.nextName(recs.length > 1 ? `${it.label} ${r.name}` : it.label) }, { folder, origin: `${it.label} assembly` });
        note.remove();
        toast(`Added ${plural(recs.length, "sequence")} from ${it.label}`);
        update();
      } catch (err) { note.remove(); toast(String(err.message || err)); }
    } })));
  }

  // --- rows -----------------------------------------------------------------------------
  function sequenceRows() {
    let list = library.findSequences(filter);
    if (folder) list = list.filter((s) => (s.folder || "") === folder);
    const row = (s) => h("tr", { class: selected.has(s.id) ? "sel" : "",
      onclick: (e) => { if (e.metaKey || e.ctrlKey) { selected.has(s.id) ? selected.delete(s.id) : selected.add(s.id); update(); } else go(`#/seq/${s.id}`); },
      ondblclick: () => go(`#/seq/${s.id}`),
      oncontextmenu: (e) => { e.preventDefault(); if (!selected.has(s.id)) { selected.clear(); selected.add(s.id); update(); } menu({ x: e.clientX, y: e.clientY }, sequenceMenu([...library.sequences.filter((x) => selected.has(x.id))])); } },
    h("td.lib-name", h("span.lib-icon", icon(s.circular ? "plasmid" : s.type === "protein" ? "protein" : "dna")), s.name),
    h("td", kindOfSequence(s)),
    h("td.num", s.type === "protein" ? `${s.length.toLocaleString()} aa` : bp(s.length)),
    h("td.num", String((s.features || []).length || "")),
    h("td", s.folder || ""),
    h("td.lib-desc", s.description || s.origin || ""),
    h("td", new Date(s.modified).toLocaleDateString()));
    return { list, table: list.length ? h("table.grid", h("thead", h("tr", h("th", "Name"), h("th", "Kind"), h("th.num", "Size"), h("th.num", "Features"), h("th", "Folder"), h("th", "About"), h("th", "Changed"))), h("tbody", list.map(row))) : null };
  }

  function alignmentRows() {
    const words = filter.toLowerCase().split(/\s+/).filter(Boolean);
    const list = library.alignments.filter((a) => words.every((w) => `${a.name} ${a.method} ${(a.names || []).join(" ")}`.toLowerCase().includes(w)));
    const row = (a) => h("tr", { onclick: () => go(`#/align/${a.id}`),
      oncontextmenu: (e) => { e.preventDefault(); menu({ x: e.clientX, y: e.clientY }, [
        { label: "Open", run: () => go(`#/align/${a.id}`) },
        { label: "Save as FASTA", run: async () => download(`${a.name}.fasta`.replace(/[^\w.() -]+/g, "_"), (await library.rowsOf(a)).map((r) => `>${r.name}\n${r.seq}\n`).join("")) },
        "-",
        { label: "Delete", danger: true, run: async () => { if (await confirm({ title: `Delete ${a.name}?`, text: "The alignment is removed from this project.", action: "Delete", danger: true })) library.removeAlignment(a.id); } }]); } },
    h("td.lib-name", h("span.lib-icon", icon("align")), a.name),
    h("td.num", String(a.rows)),
    h("td.num", `${a.columns.toLocaleString()} cols`),
    h("td", a.method || ""),
    h("td.lib-desc", (a.names || []).join(", ")),
    h("td", new Date(a.created).toLocaleDateString()));
    return { list, table: list.length ? h("table.grid", h("thead", h("tr", h("th", "Name"), h("th.num", "Sequences"), h("th.num", "Length"), h("th", "Method"), h("th", "Of"), h("th", "Made"))), h("tbody", list.map(row))) : null };
  }

  function traceRows() {
    const words = filter.toLowerCase().split(/\s+/).filter(Boolean);
    const list = library.traceSets.filter((t) => words.every((w) => `${t.name} ${t.files.map((f) => f.name).join(" ")}`.toLowerCase().includes(w)));
    const row = (t) => h("tr", { onclick: () => go(`#/traces/${t.id}`),
      oncontextmenu: (e) => { e.preventDefault(); menu({ x: e.clientX, y: e.clientY }, [
        { label: "Open", run: () => go(`#/traces/${t.id}`) },
        { label: "Rename…", run: async () => { const n = await ask({ title: "Rename", label: "Name", value: t.name, action: "Rename" }); if (n) library.updateTraces(t.id, { name: n }); } },
        "-",
        { label: "Delete", danger: true, run: async () => { if (await confirm({ title: `Delete ${t.name}?`, text: `${plural(t.files.length, "trace file")} removed from this project.`, action: "Delete", danger: true })) library.removeTraces(t.id); } }]); } },
    h("td.lib-name", h("span.lib-icon", icon("trace")), t.name),
    h("td.num", String(t.files.length)),
    h("td.num", fileSize(t.files.reduce((a, f) => a + f.size, 0))),
    h("td.lib-desc", t.files.map((f) => f.name).join(", ")),
    h("td", new Date(t.created).toLocaleDateString()));
    return { list, table: list.length ? h("table.grid", h("thead", h("tr", h("th", "Name"), h("th.num", "Traces"), h("th.num", "Size"), h("th", "Files"), h("th", "Added"))), h("tbody", list.map(row))) : null };
  }

  function sequenceMenu(list) {
    if (!list.length) return [{ label: "Nothing selected", disabled: true, run() {} }];
    const one = list.length === 1 ? list[0] : null;
    return [
      one && { label: "Open", run: () => go(`#/seq/${one.id}`) },
      { label: list.length > 1 ? `Use ${plural(list.length, "sequence")} in cloning` : "Use in cloning", run: () => { app.cloningPick = list.map((s) => s.id); go("#/cloning"); } },
      list.length > 1 && { label: `Align these ${list.length}`, run: () => { app.alignPick = list.map((s) => s.id); go("#/align"); } },
      "-",
      one && { label: "Rename…", run: async () => { const n = await ask({ title: "Rename", label: "Name", value: one.name, action: "Rename" }); if (n) library.updateSequence(one.id, { name: n }); } },
      { label: "Move to a folder…", run: async () => {
        const n = await ask({ title: "Move to a folder", label: "Folder (empty for none)", value: list[0].folder || "", action: "Move", allowEmpty: true });
        if (n === null) return;
        for (const s of list) await library.updateSequence(s.id, { folder: n.trim() });
      } },
      one && { label: "Duplicate", run: () => library.duplicateSequence(one.id) },
      "-",
      { label: list.length > 1 ? "Save as GenBank (.zip)" : "Save as GenBank", run: () => saveAs(list, "gb") },
      { label: list.length > 1 ? "Save as FASTA (one file)" : "Save as FASTA", run: () => saveAs(list, "fa") },
      "-",
      { label: list.length > 1 ? `Delete ${plural(list.length, "sequence")}` : "Delete", danger: true, run: async () => {
        if (!(await confirm({ title: list.length > 1 ? `Delete ${plural(list.length, "sequence")}?` : `Delete ${list[0].name}?`,
          text: "They are removed from this project. This cannot be undone.", action: "Delete", danger: true }))) return;
        for (const s of list) await library.removeSequence(s.id);
        selected.clear();
      } }];
  }

  async function saveAs(list, how) {
    const recs = [];
    for (const s of list) recs.push(await library.fullSequence(s));
    const safe = (n) => n.replace(/[^\w.() -]+/g, "_");
    if (how === "fa") return download(recs.length === 1 ? `${safe(recs[0].name)}.fasta` : "library.fasta", recs.map((r) => toFasta(r)).join(""));
    if (recs.length === 1) return download(`${safe(recs[0].name)}.gb`, toGenbank(recs[0]));
    const { zip } = await import("../lib/zip.js");
    const blob = await zip(recs.map((r) => ({ path: `${safe(r.name)}.gb`, blob: new Blob([toGenbank(r)]) })));
    download("library.zip", blob);
  }

  function renderActions() {
    fill(actions,
      h("button.btn", { type: "button", onclick: importFiles }, "Import files…"),
      tab === "sequence" ? [
        h("button.btn", { type: "button", onclick: newSequence }, "New sequence…"),
        h("button.btn", { type: "button", onclick: fromSample }, "From a sample…"),
        h("button.btn.primary", { type: "button", onclick: () => { app.cloningPick = [...selected]; go("#/cloning"); } }, "Cloning"),
      ] : tab === "alignment" ? h("button.btn.primary", { type: "button", onclick: () => { app.alignPick = null; go("#/align"); } }, "New alignment")
        : h("button.btn.primary", { type: "button", onclick: importFiles }, "Add trace files…"));
  }

  function renderFolders() {
    const list = library.folders();
    folderBar.hidden = tab !== "sequence" || list.length <= 1;
    if (folderBar.hidden) return;
    fill(folderBar, [{ name: "", count: library.sequences.length, all: true }, ...list.filter((f) => f.name)].map((f) => h("button.chip",
      { type: "button", "aria-pressed": String(folder === f.name && !(f.all && folder !== "")), onclick: () => { folder = f.all ? "" : f.name; pref.set("library.folder", folder); update(); } },
      f.all ? "All" : f.name, h("small", String(f.count)))));
  }

  const empty = () => h("div.empty",
    h("div.empty-mark", { html: MARK }),
    h("h1", tab === "sequence" ? "No sequences yet" : tab === "alignment" ? "No alignments yet" : "No traces yet"),
    h("p", tab === "sequence" ? "Import a plasmid, a gene or a primer, draw one from pasted letters, or take an assembly from one of your samples. Edit it, map it, cut it and clone with it."
      : tab === "alignment" ? "Align sequences from the library, or Sanger reads against a reference. Alignments you keep show up here."
        : "Drop the .ab1 files from a sequencing run. Traces are shown with their chromatogram, trimmed by quality, and can be aligned to a reference to check a clone."),
    h("div.empty-actions",
      h("button.btn.primary", { type: "button", onclick: tab === "alignment" ? () => go("#/align") : importFiles }, tab === "alignment" ? "New alignment" : "Import files…"),
      tab === "sequence" ? h("button.btn", { type: "button", onclick: newSequence }, "New sequence…") : null));

  function update() {
    renderSeg();
    renderActions();
    renderFolders();
    const { list, table } = tab === "sequence" ? sequenceRows() : tab === "alignment" ? alignmentRows() : traceRows();
    fill(count, table ? `${list.length} shown` : "");
    fill(body, table ? h("div.lib-wrap", table) : empty());
  }

  const off = library.subscribe(update);
  update();
  return { update, closed: off, primaryLabel: () => (tab === "sequence" ? "New sequence" : null), primary: () => (tab === "sequence" ? newSequence() : null) };
}
