// Saving a project to one file, and reading one back: the dialogs around core/archive.js.
// Saving asks what to put in (inputs, results, references, intermediate files) with the
// size of each part, says plainly what cannot go in because it was never kept, and
// writes the file straight to disk. Reading says what is in the file and what is not,
// then either opens it as a new project or adds it to the one that is open; nothing
// already here is overwritten either way.
import { h, fill, toast, download, plural, pref } from "../ui/dom.js";
import { dialog } from "../ui/overlay.js";
import { fileSize } from "../core/runner.js";
import { programsFor } from "../core/report.js";
import * as archive from "../core/archive.js";

/** Free room the browser gives this site, in bytes, or null if it will not say. */
export async function freeRoom() {
  try {
    const e = await navigator.storage?.estimate?.();
    return e?.quota ? Math.max(0, e.quota - (e.usage || 0)) : null;
  } catch { return null; }
}

const PREF = "export.parts";
const readInclude = () => ({ ...archive.DEFAULT_INCLUDE, ...(pref.get(PREF, null) || {}) });
const when = (iso) => (iso ? new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "long", year: "numeric" }) : "");

/** A short list of named files, with "and n more" after the first few. */
function fileLines(list, limit = 6) {
  const rows = list.slice(0, limit).map((m) => h("li", h("span.mono", m.name), ` · ${fileSize(m.size || 0)}`,
    m.where ? ` · ${m.where}` : "", m.why ? ` · ${m.why}` : ""));
  if (list.length > limit) rows.push(h("li.muted", `and ${list.length - limit} more`));
  return h("ul.file-lines", rows);
}

/** Choose what to save, then write the project to a file. */
export async function exportDialog(p, { version = null } = {}) {
  version ||= globalThis.BENCHTOP_CONFIG?.version || null;
  const note = toast(`Looking at ${p.name}…`, null, 600000);
  let plan;
  try { plan = await archive.plan(p.id); } catch (err) { note.remove(); return toast(String(err.message || err)); }
  note.remove();
  if (!plan.samples && !plan.core.files) return toast(`${p.name} has nothing to save yet.`);
  const include = readInclude();
  const total = h("strong");
  const warn = h("p.hint");
  const boxes = plan.parts.map((part) => {
    const box = h("input", { type: "checkbox", checked: include[part.id] !== false, onchange: () => { include[part.id] = box.checked; update(); } });
    return h("label.check-row", box,
      h("div", h("span.label", part.label, h("span.size", ` ${fileSize(part.bytes)}`)),
        h("p.hint", part.files ? `${plural(part.files, "file")}. ${part.hint}` : `Nothing of this kind in ${p.name}.`)));
  });
  function update() {
    const bytes = archive.sizeOf(plan, include);
    fill(total, `${fileSize(bytes)} in ${plural(plan.samples, "sample")}`);
    const over = bytes > archive.LIMIT_BYTES;
    fill(warn, over ? "Over 4 GB: one file cannot hold this. Leave a part out, or save the results as .zip in parts instead." : "");
    warn.classList.toggle("need", over);
    save.disabled = over;
  }
  const save = h("button.btn.primary", { type: "button", onclick: () => run() }, "Save to file…");
  const missing = plan.missing;
  const d = dialog({ title: `Save ${p.name}`, wide: true, body: [
    h("p.dialog-lede", `One file with everything this project holds: the samples and their results, the library, the curation, the tool runs, the settings and the open tabs. It opens on any computer, in any browser.`),
    h("div.check-rows", boxes),
    h("p.form-row", h("span.label", "In the file"), total),
    warn,
    missing.length ? h("div", h("p.need", `${plural(missing.length, "file")} cannot go in: ${missing.length === 1 ? "it was" : "they were"} never kept in this browser.`),
      fileLines(missing),
      h("p.hint", "The results made from them are in the file; the files themselves have to be added again."
        + (missing.some((m) => m.what === "input" && plan.dump.records.some((r) => r.name === m.where))
          ? " To carry a sample's own files next time, turn on \"Keep a copy of the source files\" on its page." : "")
        + " Preferences sets the largest file kept.")) : null,
  ],
  buttons: [{ label: "Cancel" }] });
  d.el.querySelector(".dialog-foot").append(save);
  update();

  async function run() {
    pref.set(PREF, include);
    const bar = toast(`Saving ${p.name}…`, null, 3600000);
    const text = bar.firstElementChild;
    try {
      const out = await archive.save(p, { include, dump: plan.dump, programs: programsFor, app: { version },
        onProgress: (n, all) => { text.textContent = `Saving ${p.name}… ${fileSize(n)} of ${fileSize(all)}`; } });
      bar.remove();
      if (!out) return; // the picker was closed
      if (out.how === "download") download(out.name, out.blob);
      d.close();
      const left = out.manifest.excluded.length;
      toast(`Saved ${plural(out.manifest.totals.samples, "sample")} (${fileSize(out.bytes)})`
        + (left ? `. ${plural(left, "file")} left out by choice.` : ".")
        + (missing.length ? ` ${plural(missing.length, "file")} could not go in: they were never kept.` : ""));
    } catch (err) {
      bar.remove();
      toast(String(err.message || err));
    }
  }
}

/**
 * Read a project file. `open(id)` opens a project; `current` is the open one;
 * `busy()` says a run is in progress (and tells the user so).
 */
export async function importDialog(file, { open, current, busy, reload, stored } = {}) {
  let info;
  try { info = await archive.inspect(file); } catch (err) { return toast(String(err.message || err)); }
  // warn before it would pass what the browser gives this site, rather than fail half way
  const room = await freeRoom();
  const tight = room != null && info.bytes > room;
  const date = when(info.exported);
  const parts = (info.manifest.parts || []).filter((x) => x.included && x.files);
  const body = [
    h("p.dialog-lede", `${plural(info.samples, "sample")}, ${fileSize(info.bytes)}${date ? `, saved on ${date}` : ""}.`
      + (info.manifest.app?.version ? ` Saved with version ${info.manifest.app.version}.` : "")),
    parts.length ? h("p.hint", "In the file: " + parts.map((x) => `${x.label.toLowerCase()} (${fileSize(x.bytes)})`).join(", ") + ".") : null,
    info.left.length ? h("p.need", `${plural(info.left.length, "file")} ${info.left.length === 1 ? "was" : "were"} left out when this was saved: `
      + [...new Set(info.left.map((x) => x.part))].join(", ") + ".") : null,
    info.missing.length ? h("div", h("p.need", `${plural(info.missing.length, "file")} ${info.missing.length === 1 ? "was" : "were"} never kept by the copy that saved it, so ${info.missing.length === 1 ? "it is" : "they are"} not here:`),
      fileLines(info.missing)) : null,
    info.damaged.length ? h("div", h("p.need", `${plural(info.damaged.length, "file")} listed in this project file ${info.damaged.length === 1 ? "is" : "are"} missing from it or the wrong size. The rest can still be read.`),
      fileLines(info.damaged)) : null,
    tight ? h("p.need", `This needs ${fileSize(info.bytes)}, and this browser has about ${fileSize(room)} free for this site. Delete a project you no longer need, or free space on this computer, then try again.`) : null,
    h("p.hint", `Opening it as a new project changes nothing you have. Adding it to ${current?.name || "the open project"} keeps that project's own samples, tabs and settings; the samples from the file are added beside them.`),
  ];
  const finish = (what, result) => {
    const notes = [];
    if (result.damaged?.length) notes.push(`${plural(result.damaged.length, "file")} could not be read.`);
    if (result.missing?.length) notes.push(`${plural(result.missing.length, "file")} ${result.missing.length === 1 ? "was" : "were"} never kept and ${result.missing.length === 1 ? "is" : "are"} not in it.`);
    if (result.kept?.length) notes.push(`Kept as ${result.kept.length === 1 ? "it was" : "they were"}: ${result.kept.join(", ")}.`);
    return [what, ...notes].join(" ");
  };
  const d = dialog({ title: `Open ${info.name}?`, wide: true, body, buttons: [
    { label: "Cancel" },
    { label: `Add to ${current?.name || "this project"}`, run: async () => {
      if (busy?.()) return false;
      if (tight) { toast("There is not enough room in this browser for it."); return false; }
      const bar = toast(`Adding ${info.name}…`, null, 600000);
      try {
        const out = await archive.mergeInto(current.id, file);
        bar.remove();
        stored?.();
        toast(finish(`Added ${plural(out.samples, "sample")} to ${current.name}.`, out), { label: "Show them", run: () => reload?.() }, 20000);
      } catch (err) { bar.remove(); stored?.(); toast("It could not be added: " + String(err.message || err)); }
    } },
    { label: "Open as a new project", primary: !tight, run: async () => {
      if (tight) { toast("There is not enough room in this browser for it."); return false; }
      const bar = toast(`Reading ${info.name}…`, null, 600000);
      try {
        const out = await archive.importProject(file);
        bar.remove();
        stored?.();
        toast(finish(`Read ${out.name}.`, out), { label: "Open it", run: () => open?.(out.id) }, 20000);
      } catch (err) { bar.remove(); stored?.(); toast("It could not be read: " + String(err.message || err)); }
    } },
  ] });
  return d;
}
