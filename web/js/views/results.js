// Saved results (core/results.js): the list of them (#/results), and one result in a tab of
// its own (#/result/<uid>): what it was made from, then the tool's results view. The steps
// that show a result are made by the app when its tab opens and let go when it closes.
import { h, fill, icon, clock, plural, pref } from "../ui/dom.js";
import { dataTable } from "../ui/table.js";
import { app } from "../ui/ctx.js";
import * as project from "../core/project.js";
import * as results from "../core/results.js";
import { fileSize } from "../core/runner.js";
import { isTreeResult, treeOverview, treeActions } from "./tree-result.js";

const sampleName = (id) => project.samples.find((s) => s.id === id)?.name || null;
const when = (r) => results.shortDate(r.when);

/** "Made from": a link to each sample, then the loose files by name. */
export function madeFromChips(rec) {
  return results.madeFrom(rec, sampleName).map((x) => (x.file ? h("span.tag.mono", { title: "A file given to the tool" }, x.file)
    : x.removed ? h("span.tag.unsure", { title: "This sample has been removed from the project" }, x.name)
      : h("a.tag.res-sample", { href: `#/s/${x.sampleId}`, title: `Open ${x.name}` }, icon("sample"), x.name)));
}
/** What it was made from, in words (the sidebar's and the table's). */
export function madeFromText(rec) {
  const list = results.madeFrom(rec, sampleName);
  return list.map((x) => x.file || x.name).join(", ");
}

export function resultsView(main) {
  const sub = h("p.step-sub");
  const host = h("div.res-table");
  fill(main, h("div.doc-head", h("div", h("h1", "Results"), sub)), host);
  let rows = [];
  const t = dataTable(host, {
    id: "results", label: "Results", filter: "Filter results", rows,
    columns: [
      { key: "name", label: "Name", width: 320, value: (r) => results.displayName(r, results.list) },
      { key: "kind", label: "Kind", width: 170, value: (r) => r.toolName || r.tool },
      { key: "from", label: "Made from", width: 260, value: madeFromText },
      { key: "when", label: "Date", width: 140, value: (r) => r.when || 0, text: when },
      { key: "secs", label: "Time taken", num: true, width: 96, value: (r) => r.seconds || 0, text: (r) => clock(r.seconds || 0) },
      { key: "size", label: "Size", num: true, width: 96, value: (r) => r.bytes || 0, text: (r) => (r.bytes ? fileSize(r.bytes) : "") },
    ],
    activate: (r) => app.go(`#/result/${results.uidOf(r)}`),
    menu: (list, r) => app.resultItems(list.length ? list : [r]).slice(1),
    empty: "No results yet. When a tool on its own page, or the core-genome tree, finishes, its result is kept here.",
    save: "results.tsv",
  });
  function update() {
    rows = results.newestFirst(results.list);
    const bytes = rows.reduce((a, r) => a + (r.bytes || 0), 0);
    fill(sub, rows.length ? `${plural(rows.length, "result")}, ${fileSize(bytes)} kept in this browser. Each one names the samples it was made from.`
      : "Every finished tool run is kept here, with the samples it was made from.");
    t.setRows(rows);
  }
  update();
  let shownSig = "";
  return {
    update() {
      // (only when the list itself changed: a run elsewhere refreshes every second)
      const sig = results.list.map((r) => r.id + r.name).join("|") + project.samples.map((s) => s.id + s.name).join("|");
      if (sig !== shownSig) { shownSig = sig; update(); }
    },
    key(e) {
      const sel = t.selected();
      if ((e.key === "Delete" || e.key === "Backspace") && sel.length) { e.preventDefault(); app.deleteResults(sel); }
      else if (e.key === "F2" && sel.length === 1) { e.preventDefault(); app.renameResult(sel[0]); }
    },
  };
}

export function resultView(main, route) {
  const uid = route.id;
  const rec = () => results.get(uid);
  const name = h("input.sample-name", { "aria-label": "Result name", spellcheck: false,
    onchange: (e) => { if (rec()) results.rename(rec(), e.target.value); e.target.value = rec()?.name || ""; },
    onkeydown: (e) => { if (e.key === "Enter") e.target.blur(); else if (e.key === "Escape") { e.target.value = rec()?.name || ""; e.target.blur(); } } });
  const chips = h("span.tags");
  const facts = h("p.step-sub");
  const actions = h("div.toolbar");
  const body = h("div.result-step");
  const note = h("p.muted", "Opening the result…");
  const { step, ready } = app.resultStep(uid);

  // A core-genome tree reads as the tree with its isolates' resistance and SNP distances
  // (views/tree-result.js); what it was made from, the files and the log are under Details.
  let tree = null, line = null, tab = null, seg = null, details = null;
  if (isTreeResult(rec())) {
    line = h("p.step-sub.tc-line");
    tree = treeOverview(uid, { step, ready, onHead: () => fill(line, tree?.headline() || "") });
    tab = pref.get("result.tree.tab", "tree") === "details" ? "details" : "tree";
    seg = h("div.seg.tc-tabs", { role: "group", "aria-label": "Show" });
    details = h("div.tc-details", h("div.res-from", h("span.label", "Made from"), chips), facts, note, body);
    fill(main, h("div.doc-head.res-head.tc-head", h("div.res-title", h("div.sample-title", name), line), actions), seg, tree.root, details);
  } else {
    fill(main, h("div.doc-head.res-head",
      h("div.res-title", h("div.sample-title", name), h("div.res-from", h("span.label", "Made from"), chips), facts), actions), note, body);
  }
  const showTab = () => {
    if (!tree) return;
    tree.root.hidden = tab !== "tree";
    details.hidden = tab !== "details";
    fill(seg, [["tree", "Tree"], ["details", "Details, files and log"]].map(([id, label]) => h("button", { type: "button", "aria-pressed": String(tab === id),
      onclick: () => { tab = id; pref.set("result.tree.tab", id); showTab(); } }, label)));
  };
  showTab();

  if (step) fill(body, step.root);
  ready.then((why) => { fill(note, why || null); note.hidden = !why; }, (err) => fill(note, `This result could not be shown: ${err.message || err}`));

  function update() {
    const r = rec();
    if (!r) return;
    if (document.activeElement !== name) name.value = r.name;
    fill(chips, madeFromChips(r));
    fill(facts, [r.toolName || r.tool, r.when ? new Date(r.when).toLocaleString(undefined, { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }) : "Kept before results were dated",
      r.seconds ? `took ${clock(r.seconds)}` : "", r.bytes ? `${fileSize(r.bytes)} kept` : "",
      r.tooBig?.length ? `${plural(r.tooBig.length, "file")} too large to keep` : ""].filter(Boolean).join(" · "));
    fill(actions,
      tree ? treeActions(r, tree)
        : h("button.btn", { type: "button", title: "Open the tool with the same files and settings", onclick: () => app.runAgain(r) }, icon("play"), "Run again"),
      h("button.btn", { type: "button", onclick: () => { name.focus(); name.select(); } }, "Rename"),
      h("button.btn.quiet", { type: "button", title: "Delete this result (it can be undone)", "aria-label": "Delete", onclick: () => app.deleteResults([r]) }, icon("trash"), "Delete"),
      h("button.btn.quiet", { type: "button", title: "More", "aria-label": "More actions", onclick: (e) => app.resultMenu(r, e.currentTarget) }, icon("more")));
  }
  update();
  return {
    update() { update(); tree?.update(); },
    closed: () => { tree?.destroy(); app.releaseResult(uid); },
    key(e) { if (e.key === "F2") { e.preventDefault(); name.focus(); name.select(); } },
  };
}

/** A result's row in a list (the sample's "Used in"): name, kind, date. */
export function resultRow(r) {
  return h("li", h("a", { href: `#/result/${results.uidOf(r)}`, title: `Made from ${madeFromText(r) || "files"}` }, results.displayName(r, results.list)),
    h("span.muted", ` ${r.toolName || r.tool} · ${when(r)}`));
}

