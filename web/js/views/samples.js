// The samples table: sort, filter, select; an inspector for what is selected.
import { h, fill, icon, MARK, bp, plural, download, pref, isMac, keyLabel } from "../ui/dom.js";
import { menu } from "../ui/overlay.js";
import { app } from "../ui/ctx.js";
import * as project from "../core/project.js";
import { missing, fileSize } from "../core/runner.js";
import { sampleState, STATE_LABEL, dataChips, dataText, pipelineDots, sampleMenu, viewGenome, renameSample, removeSamples,
  runPipelines, exportResults, metaFields, setGroup } from "./common.js";

const selected = new Set(); // sample ids
let cursor = null; // id the keyboard is on
let anchor = null; // where a shift-selection started
app.selectedSamples = () => project.samples.filter((s) => selected.has(s.id));

const num = (v) => (v == null || Number.isNaN(v) ? null : v);
const COLS = [
  { id: "name", label: "Sample", get: (s) => s.name.toLowerCase(), cell: (s) => h("a.cell-name", { href: `#/s/${s.id}`, onclick: (e) => e.stopPropagation() }, s.name) },
  { id: "group", label: "Group", get: (s) => s.meta?.group?.toLowerCase() || null, cell: (s) => s.meta?.group && h("span.tag.group", s.meta.group) },
  { id: "data", label: "Data", get: dataText, cell: (s) => h("span.tags", dataChips(s)) },
  ...project.META_FIELDS.filter((m) => m.id !== "group").map((m) => ({ id: "meta-" + m.id, label: m.label, off: true, get: (s) => s.meta?.[m.id]?.toLowerCase() || null, cell: (s) => s.meta?.[m.id] })),
  { id: "species", label: "Species", get: (s) => s.facts.species?.name || null,
    cell: (s) => (s.facts.species ? h("span", { class: s.facts.species.mixed ? "warn" : "", title: s.facts.species.flags.join(", ") },
      h("i", s.facts.species.name), s.facts.species.mixed ? " · mixed?" : "") : null) },
  { id: "size", label: "Size", n: true, get: (s) => num(s.facts.assembly?.total), cell: (s) => s.facts.assembly && bp(s.facts.assembly.total) },
  { id: "contigs", label: "Contigs", n: true, get: (s) => num(s.facts.assembly?.contigs), cell: (s) => s.facts.assembly && String(s.facts.assembly.contigs) },
  { id: "n50", label: "N50", n: true, get: (s) => num(s.facts.assembly?.n50), cell: (s) => s.facts.assembly && bp(s.facts.assembly.n50) },
  { id: "complete", label: "Complete", n: true, title: "Completeness and contamination (CheckM)", get: (s) => num(s.facts.quality?.completeness),
    cell: (s) => (num(s.facts.quality?.completeness) != null ? h("span", { title: `${s.facts.quality.contamination.toFixed(2)}% contamination` }, s.facts.quality.completeness.toFixed(1) + "%") : null) },
  { id: "amr", label: "Resistance", n: true, get: (s) => num(s.facts.amr?.genes),
    cell: (s) => s.facts.amr && h("span", { title: s.facts.amr.classes.join(", ") }, plural(s.facts.amr.genes, "gene")) },
  { id: "genes", label: "Genes", n: true, off: true, title: "Protein-coding genes (annotation)", get: (s) => num(s.facts.annotation?.cds),
    cell: (s) => s.facts.annotation && s.facts.annotation.cds.toLocaleString() },
  { id: "plasmids", label: "Plasmids", get: (s) => s.facts.plasmids?.text || null, cell: (s) => s.facts.plasmids?.text },
  { id: "notes", label: "Notes", off: true, get: (s) => (s.notes || "").toLowerCase() || null, cell: (s) => s.notes && h("span.cell-notes", { title: s.notes }, s.notes) },
  { id: "status", label: "Pipeline", get: (s) => ["running", "queued", "failed", "partial", "idle", "done"].indexOf(sampleState(s)), cell: (s) => pipelineDots(s) },
];

export function samplesView(main) {
  let sort = pref.get("grid.sort", { by: null, dir: 1 });
  // which columns show (the name always does): the saved choice, else every column not marked off
  let hidden = new Set(pref.get("grid.hidden", COLS.filter((c) => c.off).map((c) => c.id)));
  const cols = () => COLS.filter((c) => c.id === "name" || !hidden.has(c.id));
  const columnItems = () => COLS.filter((c) => c.id !== "name").map((c) => ({ label: c.label, checked: !hidden.has(c.id), run: () => {
    hidden.has(c.id) ? hidden.delete(c.id) : hidden.add(c.id);
    pref.set("grid.hidden", [...hidden]);
    if (sort.by === c.id && hidden.has(c.id)) sort = { by: null, dir: 1 };
    update();
  } }));
  let filter = "";
  let grouped = pref.get("grid.grouped", true); // rows under a heading per group, when groups are in use
  let rows = []; // samples as shown
  let inspectorFor = "";

  const search = h("input", { type: "search", placeholder: "Filter samples", "aria-label": "Filter samples", spellcheck: false,
    oninput: () => { filter = search.value.trim().toLowerCase(); update(); },
    onkeydown: (e) => { if (e.key === "Escape") { search.value = ""; filter = ""; update(); search.blur(); } else if (e.key === "ArrowDown") { e.preventDefault(); search.blur(); move(1, false); } } });
  const count = h("span.grid-count");
  const actions = h("div.toolbar");
  const table = h("table.grid", { tabIndex: 0, "aria-label": "Samples" });
  const inspector = h("aside.inspector");
  const page = h("div.grid-page",
    h("div.grid-bar", h("label.grid-filter", icon("search"), search), count, h("span.sb-space"), actions),
    h("div.grid-body", h("div.grid-wrap", table), inspector));
  const empty = h("div.empty",
    h("div.empty-mark", { html: MARK }),
    h("h1", "Add your sequencing files"),
    h("p", "Drop reads (FASTQ) or assemblies (FASTA) anywhere on this window. Files are grouped into samples by name, and every analysis runs on this computer."),
    h("div.empty-actions",
      h("button.btn.primary", { type: "button", onclick: () => app.chooseFiles() }, "Choose files"),
      h("button.btn", { type: "button", onclick: () => app.loadExample() }, "Try the example"),
      h("button.btn", { type: "button", title: "Tasks by what they are for: each asks for the files it needs", onclick: () => app.go("#/start") }, "What can I do?")),
    h("ul.empty-notes",
      h("li", h("b", "Reads"), " are checked, assembled and polished."),
      h("li", h("b", "Assemblies"), " are quality-checked, annotated, typed and screened for resistance genes and plasmids."),
      h("li", h("b", "Several samples"), " can be compared: resistance genes side by side, and a core-genome tree.")),
    h("p.empty-keys", "Press ", h("kbd", keyLabel("mod+K")), " to search and run commands, ", h("kbd", "?"), " for all shortcuts."));

  const sel = () => project.samples.filter((s) => selected.has(s.id));
  function select(ids, { keep = false } = {}) {
    if (!keep) selected.clear();
    for (const id of ids) selected.add(id);
    update();
  }
  function click(s, e) {
    const mod = isMac ? e.metaKey : e.ctrlKey;
    if (e.shiftKey && anchor) {
      const a = rows.findIndex((x) => x.id === anchor), b = rows.indexOf(s);
      if (a >= 0) { cursor = s.id; return select(rows.slice(Math.min(a, b), Math.max(a, b) + 1).map((x) => x.id), { keep: mod }); }
    }
    cursor = anchor = s.id;
    if (mod) { selected.has(s.id) ? selected.delete(s.id) : selected.add(s.id); update(); } else select([s.id]);
  }
  function move(d, extend) {
    if (!rows.length) return;
    const i = Math.max(0, Math.min(rows.length - 1, (cursor ? rows.findIndex((x) => x.id === cursor) : (d > 0 ? -1 : rows.length)) + d));
    cursor = rows[i].id;
    if (extend && anchor) {
      const a = rows.findIndex((x) => x.id === anchor);
      select(rows.slice(Math.min(a, i), Math.max(a, i) + 1).map((x) => x.id));
    } else { anchor = cursor; select([cursor]); }
    table.querySelector("tr.cursor")?.scrollIntoView({ block: "nearest" });
  }

  function renderInspector(list) {
    const key = list.map((s) => s.id).join(",");
    if (key === inspectorFor && inspector.contains(document.activeElement) && document.activeElement !== document.body) return;
    inspectorFor = key;
    inspector.hidden = !list.length;
    if (!list.length) return;
    if (list.length > 1) {
      const sizes = list.map((s) => s.facts.assembly?.total).filter(Boolean);
      fill(inspector,
        h("div.insp-head", h("h2", `${list.length} samples`)),
        h("dl.insp-facts",
          h("dt", "With an assembly"), h("dd", String(list.filter((s) => project.currentAssembly(s)).length)),
          h("dt", "Finished"), h("dd", String(list.filter((s) => sampleState(s) === "done").length)),
          sizes.length ? [h("dt", "Genome size"), h("dd", sizes.length > 1 ? `${bp(Math.min(...sizes))} to ${bp(Math.max(...sizes))}` : bp(sizes[0]))] : null),
        h("div.insp-actions",
          h("button.btn.primary", { type: "button", disabled: missing.length > 0 || list.every((s) => s.pipeline), onclick: () => runPipelines(list) }, icon("play"), "Run pipeline"),
          h("button.btn", { type: "button", title: "Resistance and virulence genes side by side, and a core-genome tree, for these samples",
            onclick: () => { app.compareScope = list.map((s) => s.id); app.go("#/compare"); } }, "Compare"),
          h("button.btn", { type: "button", title: "One document for these samples: a summary table, then each sample", onclick: () => app.openReport(list) }, "Report"),
          h("button.btn", { type: "button", title: "Put these samples in a group: they sit under one heading in the table", onclick: () => setGroup(list) }, "Set group"),
          h("button.btn", { type: "button", onclick: () => exportResults(list) }, "Export results"),
          h("button.btn", { type: "button", title: "The selected samples are one isolate: put their files together", disabled: list.some(project.isBusy),
            onclick: () => { project.mergeSamples(list[0], list.slice(1)); select([list[0].id]); } }, "Merge"),
          h("button.btn.danger", { type: "button", onclick: () => removeSamples(list) }, "Remove")));
      return;
    }
    const s = list[0];
    const f = s.facts;
    const fact = (label, value, sub) => (value ? [h("dt", label), h("dd", value, sub ? h("small", sub) : null)] : null);
    const files = [...s.short, ...s.long, ...(s.assembly ? [s.assembly] : [])];
    const st = sampleState(s);
    const notes = h("textarea", { rows: 3, placeholder: "Strain, source, date, anything worth keeping with this sample", value: s.notes || "",
      onchange: () => project.setNotes(s, notes.value.trim()) });
    fill(inspector,
      h("div.insp-head", h("h2", { title: s.name }, s.name), h("button.icon-btn", { type: "button", title: "More", "aria-label": "More actions",
        onclick: (e) => menu(e.currentTarget, sampleMenu([s])) }, icon("more"))),
      h("p.insp-state", h("span.dot", { "data-st": st }), STATE_LABEL[st], h("span.tags", dataChips(s))),
      h("div.insp-actions",
        h("button.btn.primary", { type: "button", onclick: () => app.openSample(s) }, "Open"),
        h("button.btn", { type: "button", disabled: s.pipeline || missing.length > 0, onclick: () => runPipelines([s]) }, icon("play"), s.pipeline ? "Running…" : "Run pipeline"),
        project.currentAssembly(s) ? h("button.btn", { type: "button", onclick: () => viewGenome(s) }, "View genome") : null),
      h("h3", "Results"),
      f.species || f.assembly || f.amr || f.quality || f.annotation || f.plasmids ? h("dl.insp-facts",
        fact("Species", f.species && h("i", f.species.name), f.species?.mixed ? "possible contamination" : ""),
        fact("Assembly", f.assembly && bp(f.assembly.total), f.assembly ? `${plural(f.assembly.contigs, "contig")}, N50 ${bp(f.assembly.n50)}` : ""),
        fact("Completeness", num(f.quality?.completeness) != null && f.quality.completeness.toFixed(1) + "%", f.quality ? `${f.quality.contamination.toFixed(2)}% contamination` : ""),
        fact("Resistance", f.amr && plural(f.amr.genes, "gene"), f.amr?.classes.slice(0, 5).join(", ")),
        fact("Genes", f.annotation && f.annotation.cds.toLocaleString(), f.annotation ? `${f.annotation.trna} tRNA, ${f.annotation.rrna} rRNA` : ""),
        fact("Plasmids", f.plasmids?.text))
        : h("p.muted", "Nothing has run yet."),
      h("h3", "Steps"),
      h("ul.insp-steps", project.stepDefs(s).map((d) => {
        const x = project.statusOf(s, d.key);
        return h("li", h("a", { href: `#/s/${s.id}/${d.key}` }, h("span.dot", { "data-st": x }), d.label),
          h("small", x === "skipped" ? s.skipped[d.key] : x === "done" ? (f.notes?.[d.key] || "Done") : x === "ready" ? "" : x[0].toUpperCase() + x.slice(1)));
      })),
      h("h3", "Files"),
      h("ul.insp-files", files.map((x) => h("li", h("span.mono", { title: x.name }, x.name), h("small", fileSize(x.size)))),
        s.dropped.map((x) => h("li.gone", h("span.mono", x.name), h("small", "add again to re-run")))),
      h("h3", "Details"), metaFields(s),
      h("h3", "Notes"), notes);
  }

  function update() {
    const has = project.samples.length > 0;
    if (!has) { if (empty.parentNode !== main) fill(main, empty); return; }
    if (page.parentNode !== main) fill(main, page);
    for (const id of [...selected]) if (!project.samples.some((s) => s.id === id)) selected.delete(id);
    if (cursor && !project.samples.some((s) => s.id === cursor)) cursor = anchor = null;

    const col = COLS.find((c) => c.id === sort.by);
    rows = project.samples.filter((s) => !filter || `${s.name} ${s.facts.species?.name || ""} ${s.notes || ""} ${dataText(s)} ${Object.values(s.meta || {}).join(" ")}`.toLowerCase().includes(filter));
    if (col) {
      rows = rows.slice().sort((a, b) => {
        const x = col.get(a), y = col.get(b);
        if (x == null || y == null) return (x == null) - (y == null); // blanks last either way
        return (x < y ? -1 : x > y ? 1 : 0) * sort.dir;
      });
    }
    // under group headings: the groups in order, the samples without one last
    const names = project.groups();
    const byGroup = grouped && names.length > 0;
    if (byGroup) {
      const rank = (s) => (s.meta?.group ? names.indexOf(s.meta.group) : names.length);
      rows = rows.map((s, i) => [s, i]).sort((a, b) => rank(a[0]) - rank(b[0]) || a[1] - b[1]).map(([s]) => s);
    }
    const list = sel();
    const targets = list.length ? list : rows;
    fill(count, filter ? `${rows.length} of ${plural(project.samples.length, "sample")}` : plural(project.samples.length, "sample"), list.length ? ` · ${list.length} selected` : "");
    fill(actions,
      h("button.btn.quiet", { type: "button", title: "More", onclick: (e) => menu(e.currentTarget, [
        { label: "Export the table (.tsv)", run: () => download("samples.tsv", project.summaryTsv(targets)) },
        { label: "Report", run: () => app.openReport(targets) },
        { label: "Export results (.zip)", run: () => exportResults(targets) },
        "-",
        { label: "Rows under group headings", checked: grouped, disabled: !names.length, run: () => { grouped = !grouped; pref.set("grid.grouped", grouped); update(); } },
        { label: "Columns…", run: () => menu(actions.firstElementChild, columnItems()) },
        { label: "Pipeline settings…", run: () => app.pipelineSettings() }]) }, icon("more")),
      h("button.btn", { type: "button", onclick: () => app.chooseFiles() }, icon("plus"), "Add files"),
      h("button.btn.primary", { type: "button", disabled: missing.length > 0 || !targets.some((s) => !s.pipeline),
        title: `${keyLabel("mod+enter")}`, onclick: () => runPipelines(targets) },
      icon("play"), list.length ? `Run pipeline (${list.length})` : rows.length > 1 ? "Run all pipelines" : "Run pipeline"));

    const all = rows.length > 0 && rows.every((s) => selected.has(s.id));
    const groupRow = (g) => {
      const members = rows.filter((s) => (s.meta?.group || "") === g);
      return h("tr.group-row", { onclick: () => { cursor = anchor = members[0].id; select(members.map((s) => s.id)); }, title: "Select this group" },
        h("td", { colSpan: cols().length + 1 }, h("span.group-name", g || "No group"), h("span.group-n", plural(members.length, "sample"))));
    };
    fill(table,
      h("thead", { oncontextmenu: (e) => { e.preventDefault(); menu({ x: e.clientX, y: e.clientY }, columnItems()); } }, h("tr",
        h("th.chk", h("input", { type: "checkbox", checked: all, indeterminate: !all && list.length > 0, "aria-label": "Select all",
          onchange: (e) => select(e.target.checked ? rows.map((s) => s.id) : []) })),
        cols().map((c) => h("th" + (c.n ? ".num" : ""), { title: c.title || null, "aria-sort": sort.by === c.id ? (sort.dir > 0 ? "ascending" : "descending") : null,
          onclick: () => { sort = sort.by !== c.id ? { by: c.id, dir: 1 } : sort.dir > 0 ? { by: c.id, dir: -1 } : { by: null, dir: 1 }; pref.set("grid.sort", sort); update(); } },
        h("span", c.label), sort.by === c.id ? icon(sort.dir > 0 ? "up" : "down") : null)))),
      h("tbody", rows.length ? rows.map((s, i) => [byGroup && (i === 0 || (rows[i - 1].meta?.group || "") !== (s.meta?.group || "")) ? groupRow(s.meta?.group || "") : null, h("tr", { class: (selected.has(s.id) ? "sel " : "") + (cursor === s.id ? "cursor" : ""),
        onclick: (e) => click(s, e), ondblclick: () => app.openSample(s),
        oncontextmenu: (e) => {
          e.preventDefault();
          if (!selected.has(s.id)) { cursor = anchor = s.id; select([s.id]); }
          menu({ x: e.clientX, y: e.clientY }, sampleMenu(sel()));
        } },
      h("td.chk", { onclick: (e) => e.stopPropagation() }, h("input", { type: "checkbox", checked: selected.has(s.id), "aria-label": `Select ${s.name}`,
        onchange: (e) => { cursor = anchor = s.id; e.target.checked ? selected.add(s.id) : selected.delete(s.id); update(); } })),
      cols().map((c) => h("td" + (c.n ? ".num" : ""), c.cell(s) || h("span.none", "–"))))])
        : h("tr.none-row", h("td", { colSpan: cols().length + 1 }, "No sample matches the filter."))));
    renderInspector(list);
  }

  function key(e) {
    const mod = isMac ? e.metaKey : e.ctrlKey;
    const list = sel();
    if (e.key === "/") { e.preventDefault(); search.focus(); search.select(); }
    else if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); move(e.key === "ArrowDown" ? 1 : -1, e.shiftKey); }
    else if (mod && e.key.toLowerCase() === "a") { e.preventDefault(); select(rows.map((s) => s.id)); }
    else if (e.key === "Escape" && list.length) { select([]); }
    else if (e.key === "Enter" && !mod && list.length === 1) { e.preventDefault(); app.openSample(list[0]); }
    else if ((e.key === "Delete" || e.key === "Backspace") && list.length) { e.preventDefault(); removeSamples(list); }
    else if (e.key === "F2" && list.length === 1) { e.preventDefault(); renameSample(list[0]); }
  }

  update();
  return { update, key, primary: () => runPipelines(sel().length ? sel() : rows),
    primaryLabel: () => (sel().length ? `Run the pipeline for the selection` : null) };
}
