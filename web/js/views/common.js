// Pieces several views share: a sample's state, its chips, its menu.
import { buildReport } from "../core/report.js";
import { h, toast, download, plural, STATUS } from "../ui/dom.js";
import { ask, dialog } from "../ui/overlay.js";
import { app } from "../ui/ctx.js";
import * as project from "../core/project.js";
import * as undoStack from "../core/undo.js";
import { hooks, missing } from "../core/runner.js";
import { zip } from "../lib/zip.js";

/** One word for where a sample stands: running, queued, failed, done, partial, idle. */
export function sampleState(s) {
  const sts = project.stepDefs(s).map((d) => project.statusOf(s, d.key));
  return sts.includes("running") ? "running" : sts.includes("queued") || s.pipeline ? "queued"
    : sts.includes("failed") ? "failed" : sts.length && sts.every((x) => x === "done" || x === "skipped") && sts.includes("done") ? "done"
      : sts.includes("done") ? "partial" : "idle";
}
export const STATE_LABEL = { running: "Running", queued: "Queued", failed: "A step failed", done: "Complete", partial: "In progress", idle: "Not run" };
export const sampleDot = (s) => h("span.dot", { "data-st": sampleState(s) });

export function dataChips(s) {
  const chips = [];
  if (s.short.length) chips.push(h("span.tag", s.short.length === 2 ? "short reads, paired" : "short reads"));
  if (s.long.length) chips.push(h("span.tag", "long reads"));
  if (s.assembly) chips.push(h("span.tag", "assembly"));
  return chips;
}
export const dataText = (s) => [s.short.length ? (s.short.length === 2 ? "Short, paired" : "Short") : "", s.long.length ? "Long" : "",
  s.assembly ? "Assembly" : ""].filter(Boolean).join(" + ");

export function pipelineDots(s) {
  return h("span.dots", project.stepDefs(s).map((d) => {
    const st = project.statusOf(s, d.key);
    return h("span.dot", { "data-st": st, title: `${d.label}: ${st === "skipped" ? s.skipped[d.key] : STATUS[st]}` });
  }));
}

/**
 * The sample's genome, as a document of its own (views/genome.js): its assembly with what the
 * steps found on it. region: a place to go to ({ chr, start, end }, 0-based).
 */
export function viewGenome(s, region = null) {
  if (!project.currentAssembly(s)) return toast("This sample has no assembly yet.");
  hooks.openGenome("s:" + s.id, region);
}

export async function renameSample(s) {
  const name = await ask({ title: "Rename sample", label: "Name", value: s.name, action: "Rename" });
  if (name) project.renameSample(s, name);
}

/** Ask for a group name and give it to these samples (an empty name takes them out of their group). */
export async function setGroup(list) {
  const now = [...new Set(list.map((s) => s.meta?.group || ""))];
  const known = project.groups();
  const name = await ask({ title: list.length > 1 ? `Group for ${list.length} samples` : `Group for ${list[0].name}`,
    label: known.length ? `Group (in use: ${known.slice(0, 6).join(", ")}${known.length > 6 ? "…" : ""}). Leave empty for none` : "Group, e.g. an outbreak, a ward or a batch", value: now.length === 1 ? now[0] : "", action: "Set", allowEmpty: true });
  if (name == null) return;
  project.setMeta(list, { group: name });
}

/** The pipeline a sample runs, in words: "Assembly only" (or "Full, the project's default"). */
export function pipelineText(s, { always = false } = {}) {
  const p = project.pipelineOf(s);
  if (s.pipelineId && project.pipelineById(s.pipelineId)) return p.name;
  return always ? `${p.name} (the project's default)` : "";
}

/** Choose the pipeline of one or several samples (or the project's default for them). Undoable. */
export function choosePipeline(list) {
  if (!list.length) return;
  const busy = list.filter(project.isBusy);
  if (busy.length) return toast(`${busy[0].name} is running. Stop it first.`);
  const own = new Set(list.map((s) => (s.pipelineId && project.pipelineById(s.pipelineId) ? s.pipelineId : "")));
  const now = own.size === 1 ? [...own][0] : null;
  const def = project.defaultPipeline();
  const name = "pipe-" + Math.random().toString(36).slice(2);
  const row = (id, label, note) => h("label.check-row",
    h("input", { type: "radio", name, value: id, checked: now === id }),
    h("div", h("span.label", label), note ? h("p.hint", note) : null));
  const body = [
    h("p.dialog-lede", list.length > 1 ? `${list.length} samples: ${list.slice(0, 4).map((s) => s.name).join(", ")}${list.length > 4 ? "…" : ""}.` : `What "Run pipeline" does for ${list[0].name}. Steps that have run stay as they are.`),
    h("div.check-rows.pipe-choice",
      row("", `The project's default (${def.name})`, "Follows the default when it changes."),
      project.pipelineList().map(({ p }) => row(p.id, p.name, p.note))),
    h("p.hint", h("a", { href: "#/pipelines", onclick: () => d.close() }, "Edit pipelines")),
  ];
  const d = dialog({ title: list.length > 1 ? `Pipeline for ${list.length} samples` : `Pipeline for ${list[0].name}`, body, buttons: [
    { label: "Cancel" },
    { label: "Use", primary: true, run: () => {
      const picked = d.el.querySelector(`input[name="${name}"]:checked`);
      if (!picked) return false;
      try { project.setSamplePipeline(list, picked.value || null); } catch (err) { toast(String(err.message || err)); }
    } }] });
}

/** The fields for a sample's details, saved as they are changed. */
export function metaFields(s) {
  const listId = "groups-" + s.id;
  return h("div.meta-fields", project.META_FIELDS.map((m) => h("label.meta-field",
    h("span", m.label),
    h("input", { type: m.type === "date" ? "date" : "text", value: s.meta?.[m.id] || "", placeholder: m.hint || "", spellcheck: false,
      list: m.id === "group" ? listId : null, onchange: (e) => project.setMeta(s, { [m.id]: e.target.value }) }))),
  h("datalist", { id: listId }, project.groups().map((g) => h("option", { value: g }))));
}

/** Remove samples, with Undo in the message. */
export function removeSamples(list) {
  const busy = list.filter(project.isBusy);
  if (busy.length) return toast(`${busy[0].name} is running. Stop it first.`);
  const entry = project.removeSamples(list);
  toast(list.length === 1 ? `Removed ${list[0].name}` : `Removed ${list.length} samples`,
    { label: "Undo", run: () => undoStack.revert(entry).catch((err) => toast(String(err.message || err))) });
}

export function runPipelines(list) {
  if (missing.length) return toast("This browser can't run the tools.");
  const idle = list.filter((s) => !s.pipeline);
  for (const s of idle) project.runPipeline(s);
  if (idle.length > 1) toast(`Queued the pipeline for ${idle.length} samples`);
}

/** Download every result of these samples as one .zip. */
export async function exportResults(list, name = project.projects.current().name) {
  const entries = project.exportEntries(list);
  if (entries.length < 2) return toast("No results to export yet.");
  const tools = app.reportTools();
  try { entries.splice(1, 0, { path: "report.html", blob: new Blob([await buildReport(list, { tools })], { type: "text/html" }) }); } catch (err) { console.warn("report not added:", err); }
  if (list.length > 1) {
    for (const [dir, st] of [["Variants vs reference", tools.variants], ["Core-genome tree", tools.tree]]) {
      for (const [file, blob] of Object.entries(st?.outputs || {})) entries.push({ path: `Comparison/${dir}/${file}`, blob });
    }
  }
  // the library goes with it: sequences as GenBank, alignments as FASTA, trace files as they came
  try {
    const library = await import("../core/library.js");
    entries.push(...(await library.exportEntries()));
  } catch (err) { console.warn("library not added:", err); }
  const note = toast(`Preparing ${plural(entries.length - 1, "file")}…`, null, 600000);
  try {
    download(name.replace(/[^\w.-]+/g, "_") + "-results.zip", await zip(entries));
    note.remove();
  } catch (err) {
    note.remove();
    toast(String(err.message || err));
  }
}

/** Menu entries for one or several samples. */
export function sampleMenu(list) {
  const one = list.length === 1 ? list[0] : null;
  return [
    one && { label: "Open", key: "enter", run: () => app.openSample(one) },
    one && { label: "View genome", disabled: !project.currentAssembly(one), run: () => viewGenome(one) },
    one && { label: "Open in tool…", disabled: !project.toolsFor(one).length, run: () => app.openInTool(one) },
    "-",
    { label: list.length > 1 ? `Run pipeline for ${list.length} samples` : "Run pipeline", disabled: list.every((s) => s.pipeline) || missing.length > 0,
      run: () => runPipelines(list) },
    list.some(project.isBusy) && { label: "Stop", run: () => list.forEach(stopSample) },
    "-",
    one && { label: "Add files…", run: () => app.chooseFiles(one) },
    one && { label: "Rename…", key: "F2", run: () => renameSample(one) },
    { label: list.length > 1 ? `Set the group of ${list.length} samples…` : "Set group…", run: () => setGroup(list) },
    { label: list.length > 1 ? `Pipeline for ${list.length} samples…` : "Pipeline…", disabled: list.some(project.isBusy), run: () => choosePipeline(list) },
    list.length > 1 && { label: "Merge into one sample", title: "The selected samples are one isolate: put their files together",
      disabled: list.some(project.isBusy), run: () => project.mergeSamples(list[0], list.slice(1)) },
    "-",
    { label: list.length > 1 ? `Report for ${list.length} samples` : "Report", run: () => app.openReport(list) },
    { label: "Export results (.zip)", run: () => exportResults(list, one ? one.name : undefined) },
    "-",
    { label: list.length > 1 ? `Remove ${list.length} samples` : "Remove", danger: true, key: "delete", run: () => removeSamples(list) },
  ];
}

/** Stop whatever a sample is running or waiting to run. */
export function stopSample(s) {
  for (const st of Object.values(s.steps)) if (st.state === "queued") st.stop();
  for (const st of Object.values(s.steps)) if (st.state === "running") st.stop();
}
