// The sequence library: the project's plasmids, primers, genes, proteins, the
// alignments made from them and its sets of Sanger traces. Samples are elsewhere
// (views/samples.js); this is the bench side of the workspace.
import { h, fill, icon, bp, download, plural, toast, pref, MARK } from "../ui/dom.js";
import { menu, confirm, ask, dialog } from "../ui/overlay.js";
import { app } from "../ui/ctx.js";
import * as library from "../core/library.js";
import * as undo from "../core/undo.js";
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

  let shownIds = [];              // what the grid is showing, in order, for select-all and shift-click
  let lastClicked = null;

  const search = h("input", { type: "search", placeholder: "Filter the library", "aria-label": "Filter the library", spellcheck: false,
    oninput: () => { filter = search.value.trim(); update(); } });
  const count = h("span.grid-count");
  const actions = h("div.toolbar");
  const seg = h("div.seg", { role: "group", "aria-label": "What to show" });
  const folderBar = h("div.lib-folders");
  const selBar = h("div.lib-selbar", { hidden: true });
  const body = h("div.lib-body");
  const head = h("div.doc-head", h("div", h("h1", "Library"), h("p.step-sub", "Sequences you draw, edit, clone and align. Everything is kept in this browser, in this project.")), seg);
  fill(main, head, h("div.grid-bar", h("label.grid-filter", icon("search"), search), count, h("span.sb-space"), actions), folderBar, selBar, body);

  const go = (hash) => app.go(hash);

  function renderSeg() {
    fill(seg, Object.entries(KIND_LABEL).map(([k, label]) => h("button", { type: "button", "aria-pressed": String(tab === k),
      onclick: () => { tab = k; pref.set("library.tab", k); selected.clear(); update(); } },
    label, h("span.seg-count", String((k === "sequence" ? library.sequences : k === "alignment" ? library.alignments : library.traceSets).length || "")))));
  }

  // --- adding ---------------------------------------------------------------------------
  function importFiles() {
    const input = h("input", { type: "file", multiple: true, accept: ".gb,.gbk,.gbff,.genbank,.ape,.dna,.fa,.fasta,.fna,.faa,.ffn,.seq,.ab1,.abi,.txt,.gz,.zip",
      onchange: () => addFiles(Array.from(input.files)) });
    input.click();
  }

  /** A .zip (a SnapGene folder, or this library exported) stands in for the files in it. */
  async function expandArchives(files) {
    const out = [];
    const notes = [];
    for (const f of files) {
      if (!/\.zip$/i.test(f.name)) { out.push(f); continue; }
      try {
        const { unzip } = await import("../lib/zip.js");
        const { files: inside, skipped } = await unzip(f);
        let took = 0;
        for (const e of inside) {
          const name = e.path.split("/").pop();
          if (!name || name.startsWith(".") || name.startsWith("__MACOSX") || !seqFileKind(name)) continue;
          out.push(new File([e.blob], name, { type: "application/octet-stream" }));
          took++;
        }
        notes.push(`${f.name}: ${took ? `${plural(took, "file")} taken from the archive` : "nothing in it this app can read"}`
          + (skipped.length ? `, ${skipped.length} it could not unpack` : ""));
      } catch (err) { notes.push(`${f.name}: ${err.message || err}`); }
    }
    return { files: out, notes };
  }

  async function addFiles(input) {
    if (!input.length) return;
    const note = input.length > 2 ? toast(`Reading ${plural(input.length, "file")}…`, null, 120000) : null;
    const { files, notes } = await expandArchives(Array.from(input));
    const traces = files.filter((f) => seqFileKind(f.name) === "abif");
    const rest = files.filter((f) => !traces.includes(f));
    const done = [];
    const failed = [...notes.filter((n) => !/taken from the archive/.test(n))];
    const fromZip = notes.filter((n) => /taken from the archive/.test(n));
    let added = 0;
    for (const f of rest) {
      try {
        const recs = await readSequenceFile(f);
        if (!recs.length) { failed.push(`${f.name}: no sequence in it`); continue; }
        for (const r of recs) {
          await library.addSequence({ ...r, name: library.nextName(r.name) }, { folder, origin: f.name });
          added++;
        }
        done.push(`${f.name}: ${plural(recs.length, "sequence")}`);
      } catch (err) { failed.push(`${f.name}: ${err.message || err}`); }
    }
    if (traces.length) {
      await library.addTraces(traces);
      done.push(`${plural(traces.length, "trace file")}`);
      tab = "traces";
    } else if (added) tab = "sequence";
    pref.set("library.tab", tab);
    note?.remove();
    update();
    // a handful of files is a line at the bottom; a batch deserves a list of what happened
    if (failed.length || done.length > 4 || fromZip.some((n) => /could not unpack|nothing in it/.test(n))) {
      dialog({ title: "What was imported", wide: true, body: h("div.lib-import-report",
        h("p", added || traces.length
          ? `Added ${[added ? plural(added, "sequence") : "", traces.length ? plural(traces.length, "trace file") : ""].filter(Boolean).join(" and ")}.`
          : "Nothing was added."),
        fromZip.length ? h("ul.lib-report-list", fromZip.map((t) => h("li", t))) : null,
        done.length ? h("details", h("summary", `${plural(done.length, "file")} read`), h("ul.lib-report-list", done.map((t) => h("li", t)))) : null,
        failed.length ? [h("p.warn", plural(failed.length, "file") + " could not be read:"),
          h("ul.lib-report-list.warn", failed.map((t) => h("li", t)))] : null),
      buttons: [{ label: "Close", primary: true }] });
      return;
    }
    toast([added ? `Added ${plural(added, "sequence")}` : "", traces.length ? `Added ${plural(traces.length, "trace file")}` : ""]
      .filter(Boolean).join(". ") || "Nothing to add");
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
    shownIds = list.map((s) => s.id);
    const row = (s) => h("tr", { class: selected.has(s.id) ? "sel" : "",
      onclick: (e) => {
        if (e.shiftKey && lastClicked) {
          // a run of rows, as a file list does
          const a = shownIds.indexOf(lastClicked);
          const b = shownIds.indexOf(s.id);
          if (a >= 0 && b >= 0) { for (const id of shownIds.slice(Math.min(a, b), Math.max(a, b) + 1)) selected.add(id); return update(); }
        }
        lastClicked = s.id;
        if (e.metaKey || e.ctrlKey) { selected.has(s.id) ? selected.delete(s.id) : selected.add(s.id); update(); } else go(`#/seq/${s.id}`);
      },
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
        await undo.batch(list.length > 1 ? `move ${list.length} sequences` : "move to a folder", async () => {
          for (const s of list) await library.updateSequence(s.id, { folder: n.trim() });
        });
      } },
      one && { label: "Duplicate", run: () => library.duplicateSequence(one.id) },
      "-",
      { label: list.length > 1 ? "Save as GenBank (.zip)" : "Save as GenBank", run: () => saveAs(list, "gb") },
      { label: list.length > 1 ? "Save as FASTA (one file)" : "Save as FASTA", run: () => saveAs(list, "fa") },
      "-",
      { label: list.length > 1 ? `Delete ${plural(list.length, "sequence")}` : "Delete", danger: true, run: async () => {
        if (!(await confirm({ title: list.length > 1 ? `Delete ${plural(list.length, "sequence")}?` : `Delete ${list[0].name}?`,
          text: "They are removed from this project. Edit > Undo puts them back.", action: "Delete", danger: true }))) return;
        await undo.batch(list.length > 1 ? `delete ${list.length} sequences` : "delete sequence", async () => {
          for (const s of list) await library.removeSequence(s.id);
        });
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

  // --- exporting in bulk ----------------------------------------------------------------
  const safeName = (n) => String(n || "unnamed").replace(/[^\w.() -]+/g, "_").slice(0, 80);

  /** A table of what is in the library, for a notebook or a spreadsheet. */
  function libraryCsv(list) {
    const esc = (v) => (/[",\n]/.test(String(v ?? "")) ? `"${String(v).replace(/"/g, '""')}"` : String(v ?? ""));
    const head = ["name", "kind", "length", "circular", "features", "folder", "description", "origin", "changed"];
    return [head.join(","), ...list.map((s) => [s.name, kindOfSequence(s), s.length, s.circular ? "yes" : "no",
      (s.features || []).length, s.folder || "", s.description || "", s.origin || "",
      new Date(s.modified).toISOString().slice(0, 10)].map(esc).join(","))].join("\n") + "\n";
  }

  async function exportDialog() {
    const picked = library.sequences.filter((s) => selected.has(s.id));
    const scope = h("select",
      picked.length ? h("option", { value: "selection", selected: true }, `The ${plural(picked.length, "sequence")} selected`) : null,
      h("option", { value: "shown", selected: !picked.length }, `The ${plural(shownIds.length, "sequence")} shown`),
      h("option", { value: "all" }, `Everything in the library`));
    const asGb = h("input", { type: "checkbox", checked: true });
    const asFa = h("input", { type: "checkbox", checked: true });
    const asCsv = h("input", { type: "checkbox", checked: true });
    const withAln = h("input", { type: "checkbox", checked: true });
    const withTraces = h("input", { type: "checkbox", checked: false });
    dialog({ title: "Export", body: h("div.form-rows.lib-export",
      h("label.field", h("span.label", "What"), scope),
      h("label.check-row", asGb, h("div", h("span.label", "A GenBank file for each sequence"), h("p.hint", "Keeps the features, the shape and the notes. Folders become folders in the archive."))),
      h("label.check-row", asFa, h("div", h("span.label", "One FASTA file with all of them"), h("p.hint", "For anything that reads plain sequences: BLAST, a read mapper, a tree."))),
      h("label.check-row", asCsv, h("div", h("span.label", "A table of what is in it (.csv)"), h("p.hint", "Name, kind, length, features, folder and description, one row each."))),
      h("label.check-row", withAln, h("div", h("span.label", "The alignments, as FASTA"))),
      h("label.check-row", withTraces, h("div", h("span.label", "The Sanger trace files (.ab1)"), h("p.hint", "The originals, as they were imported. These can be large.")))),
    buttons: [{ label: "Cancel" }, { label: "Export", primary: true, run: async () => {
      if (!asGb.checked && !asFa.checked && !asCsv.checked && !withAln.checked && !withTraces.checked) {
        toast("Pick at least one thing to export.");
        return false;
      }
      const list = scope.value === "selection" ? picked
        : scope.value === "shown" ? shownIds.map((id) => library.sequences.find((s) => s.id === id)).filter(Boolean)
          : library.sequences;
      const note = toast("Packing the files…", null, 120000);
      try {
        const entries = [];
        const recs = [];
        for (const s of list) recs.push(await library.fullSequence(s));
        if (asGb.checked) {
          for (let i = 0; i < recs.length; i++) {
            const dir = list[i].folder ? `Sequences/${safeName(list[i].folder)}` : "Sequences";
            entries.push({ path: `${dir}/${safeName(recs[i].name)}.gb`, blob: new Blob([toGenbank(recs[i])], { type: "text/plain" }) });
          }
        }
        if (asFa.checked && recs.length) {
          const dna = recs.filter((r) => r.type !== "protein");
          const prot = recs.filter((r) => r.type === "protein");
          if (dna.length) entries.push({ path: "sequences.fasta", blob: new Blob([dna.map((r) => toFasta(r)).join("")], { type: "text/plain" }) });
          if (prot.length) entries.push({ path: "proteins.fasta", blob: new Blob([prot.map((r) => toFasta(r)).join("")], { type: "text/plain" }) });
        }
        if (asCsv.checked && list.length) entries.push({ path: "library.csv", blob: new Blob([libraryCsv(list)], { type: "text/csv" }) });
        if (withAln.checked) {
          for (const a of library.alignments) {
            const rows = await library.rowsOf(a);
            if (rows?.length) entries.push({ path: `Alignments/${safeName(a.name)}.fasta`,
              blob: new Blob([rows.map((r) => `>${r.name}\n${r.seq}\n`).join("")], { type: "text/plain" }) });
          }
        }
        if (withTraces.checked) {
          for (const t of library.traceSets) {
            for (const f of t.files) {
              const blob = await library.traceFile(t, f.name);
              if (blob) entries.push({ path: `Traces/${safeName(t.name)}/${f.name}`, blob });
            }
          }
        }
        if (!entries.length) throw new Error("There was nothing to put in the archive.");
        // one file on its own does not need an archive around it
        if (entries.length === 1) download(entries[0].path.split("/").pop(), entries[0].blob);
        else {
          const { zip } = await import("../lib/zip.js");
          download("library.zip", await zip(entries));
        }
        note.remove();
        toast(`Exported ${plural(entries.length, "file")}`);
      } catch (err) { note.remove(); toast(String(err.message || err)); }
    } }] });
  }

  function renderSelBar() {
    const n = tab === "sequence" ? selected.size : 0;
    selBar.hidden = !n;
    if (!n) return;
    const list = library.sequences.filter((s) => selected.has(s.id));
    fill(selBar,
      h("span.lib-selcount", `${plural(n, "sequence")} selected`),
      h("button.btn.mini", { type: "button", onclick: () => { selected = new Set(shownIds); update(); } }, "Select all"),
      h("button.btn.mini", { type: "button", onclick: () => { selected.clear(); update(); } }, "Clear"),
      h("span.sb-space"),
      h("button.btn.mini", { type: "button", onclick: exportDialog }, "Export…"),
      n > 1 ? h("button.btn.mini", { type: "button", onclick: () => { app.alignPick = list.map((s) => s.id); go("#/align"); } }, "Align them") : null,
      h("button.btn.mini", { type: "button", onclick: (e) => menu(e.currentTarget, sequenceMenu(list)) }, "More…"));
  }

  function onKey(e) {
    if (tab !== "sequence" || !(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== "a") return;
    const tag = document.activeElement?.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || document.querySelector(".overlay, dialog[open]")) return;
    e.preventDefault();
    selected = new Set(shownIds);
    update();
  }

  function renderActions() {
    fill(actions,
      h("button.btn", { type: "button", onclick: importFiles }, "Import files…"),
      tab === "sequence" ? [
        h("button.btn", { type: "button", onclick: newSequence }, "New sequence…"),
        h("button.btn", { type: "button", onclick: fromSample }, "From a sample…"),
        h("button.btn", { type: "button", disabled: !library.sequences.length && !library.alignments.length, onclick: exportDialog }, "Export…"),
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
    if (tab === "sequence") selected = new Set([...selected].filter((id) => library.sequences.some((s) => s.id === id)));
    renderSelBar();
    fill(count, table ? `${list.length} shown` : "");
    fill(body, table ? h("div.lib-wrap", table) : empty());
  }

  const off = library.subscribe(update);
  document.addEventListener("keydown", onKey);
  update();
  return { update, closed: () => { off(); document.removeEventListener("keydown", onKey); },
    primaryLabel: () => (tab === "sequence" ? "New sequence" : null), primary: () => (tab === "sequence" ? newSequence() : null) };
}
