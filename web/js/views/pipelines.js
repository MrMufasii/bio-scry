// The pipelines: what "Run pipeline" does for a sample. The built-in, saved and this
// project's own pipelines in a list, beside an editor for the one selected: its steps, the
// assembler for each kind of reads, and each step's settings in that step's own form (the
// real form, so every option a tool has is there, and stays in step as the tools change).
// Only what differs from a form's defaults is kept (core/pipelines.js).
import { h, fill, icon, plural, toast, download } from "../ui/dom.js";
import { menu, ask, dialog } from "../ui/overlay.js";
import { app } from "../ui/ctx.js";
import * as project from "../core/project.js";
import * as pipes from "../core/pipelines.js";
import { createStep } from "../core/runner.js";
import { WORKFLOWS } from "../workflows/index.js";
import * as datastore from "../engine/datastore.js";
import * as undoStack from "../core/undo.js";

const wfById = (id) => WORKFLOWS.find((w) => w.id === id);
const STEP = Object.fromEntries(project.PIPELINE_STEPS.map((p) => [p.id, p]));
const METHOD_LABEL = Object.fromEntries(project.methodsFor({ short: [1], long: [1] }).map((m) => [m.id, m]));
const KIND_LABEL = { long: "Long reads", short: "Short reads", hybrid: "Short and long reads" };
/** The workflow behind each step (the assembly's depends on the assembler). */
const WF_OF = { qc: "qc", polish: "polish", quality: "quality", annotate: "annotate", amr: "amr", plasmids: "plasmids" };

// --- the forms: one per workflow for the session, filled with the pipeline being edited -----------
const forms = new Map(); // wf id -> { step, defaults, owner: pipeline id, onEdit }
function formOf(wfId) {
  if (!forms.has(wfId)) {
    const step = createStep(wfById(wfId), { fixedInputs: true });
    const f = { step, defaults: step.values(), owner: null, onEdit: null };
    let timer = 0;
    const edited = (e) => {
      if (!e.isTrusted || !e.target.id) return;
      clearTimeout(timer);
      timer = setTimeout(() => f.onEdit?.(), e.type === "change" ? 0 : 400);
    };
    step.root.addEventListener("input", edited, true);
    step.root.addEventListener("change", edited, true);
    step.root.addEventListener("submit", (e) => e.preventDefault(), true);
    // what a pipeline never holds is not offered (the threads, the read type the sample's reads decide)
    for (const id of pipes.NOT_KEPT) { const el = step.root.querySelector("form #" + CSS.escape(id)); const box = el?.closest(".field, label"); if (box) box.hidden = true; }
    forms.set(wfId, f);
  }
  return forms.get(wfId);
}
const fieldEls = (root) => [...root.querySelectorAll("form input[id], form select[id]")]
  .filter((el) => el.type !== "file" && el.type !== "hidden" && !pipes.NOT_KEPT.has(el.id));
/** A workflow form's defaults ({ id: value }). */
export const defaultsOf = (wfId) => formOf(wfId).defaults;
/** A workflow form's fields, for checking a pipeline from a file: { id: { type, options } }. */
export function fieldsOf(wfId) {
  if (!wfById(wfId)) return {};
  const out = {};
  for (const el of fieldEls(formOf(wfId).step.root)) {
    out[el.id] = el.tagName === "SELECT" ? { type: "select", options: [...el.options].map((o) => o.value) }
      : { type: el.type === "checkbox" ? "checkbox" : el.type || "text" };
  }
  return out;
}
/** Put a pipeline's settings into a form: the defaults first, then what the pipeline holds. */
function fillForm(f, values) {
  for (const el of fieldEls(f.step.root)) {
    const v = el.id in values ? values[el.id] : f.defaults[el.id];
    if (v === undefined) continue;
    if (el.type === "checkbox" ? el.checked === !!v : el.value === String(v)) continue;
    if (el.type === "checkbox") el.checked = !!v; else el.value = String(v);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  }
}

// --- making one -------------------------------------------------------------------------------------
const names = () => project.pipelineList().map((x) => x.p.name);
let lastSel = null; // the pipeline the page shows (kept while the page is closed and opened again)

/** A pipeline from a sample: the steps it runs, its assembler and the settings in its steps' forms. */
/** Settings of a step that describe one sample, never kept in a pipeline made from it. */
const SAMPLE_OWN = { annotate: ["genus", "species"] };

export async function saveAsPipeline(s) {
  const from = project.pipelineOf(s);
  const name = await ask({ title: "Save as a pipeline", label: `Name (made from ${s.name}: its steps, assembler and settings)`, value: pipes.uniqueName(`${s.name} pipeline`, names()), action: "Save" });
  if (!name) return;
  const p = pipes.duplicate(from, names());
  p.name = pipes.uniqueName(name, names());
  p.note = `Made from ${s.name}.`;
  const kind = pipes.kindOf(s);
  const m = project.methodOf(s);
  if (kind && pipes.METHODS[kind].includes(m)) {
    if (m === pipes.METHODS[kind][0]) delete p.method[kind]; else p.method[kind] = m;
  }
  // the settings in its step forms, where it has them (the others stay as its pipeline has them)
  const mine = {};
  for (const def of project.stepDefs(s)) {
    const step = project.peekStep(s, def.key);
    const wf = def.wf.id;
    if (!step || !pipes.WORKFLOWS.includes(wf)) continue;
    await step.settled;
    // what its form holds now (what a run would use), less what belongs to this sample only:
    // its own data's settings (the example's genome size, read type) and its species
    const own = new Set([...Object.keys(s.presets?.[wf] || {}), ...(SAMPLE_OWN[wf] || [])]);
    const values = Object.fromEntries(Object.entries(step.values()).filter(([id]) => !own.has(id)));
    const kept = Object.fromEntries(Object.entries(p.settings[wf] || {}).filter(([id]) => own.has(id))); // (left as its pipeline has them)
    mine[wf] = { ...(mine[wf] || {}), ...kept, ...pipes.diff(values, defaultsOf(wf)) };
  }
  for (const [wf, v] of Object.entries(mine)) { if (Object.keys(v).length) p.settings[wf] = v; else delete p.settings[wf]; }
  project.addPipeline(p, "save as a pipeline");
  lastSel = p.id;
  toast(`Saved the pipeline "${p.name}"`, { label: "Show", run: () => app.go("#/pipelines") });
}

/** Read pipeline files (from the picker or dropped on the list) and keep them in this browser. */
async function importFiles(files, then) {
  for (const file of Array.from(files || [])) {
    let got;
    try { got = pipes.fromFile(await file.text(), { fields: fieldsOf }); } catch (err) { toast(`${file.name}: ${err.message || err}`); continue; }
    let p = got.pipeline;
    const here = project.pipelineById(p.id);
    if (here && pipes.sameContent(here, p)) { toast(`"${here.name}" is already here.`); then?.(here.id); continue; }
    if (here) p = { ...p, id: pipes.newId() };
    p.name = pipes.uniqueName(here ? `${p.name} (imported)` : p.name, names());
    project.addPipeline(p, "import pipeline");
    then?.(p.id);
    if (got.ignored.length) {
      dialog({ title: `Imported "${p.name}"`, body: [
        h("p.dialog-lede", `Some of ${file.name} was left out because this version does not know it:`),
        h("ul.lib-report-list", got.ignored.map((x) => h("li", x))),
        h("p.hint", "Everything else was kept. Check the pipeline before you use it.")],
      buttons: [{ label: "OK", primary: true }] });
    } else toast(`Imported "${p.name}"`);
  }
}

export function pipelinesView(main) {
  const list = h("div.pipe-list", { role: "listbox", tabIndex: 0, "aria-label": "Pipelines" });
  const editor = h("div.pipe-editor");
  const picker = h("input", { type: "file", accept: ".json,application/json", multiple: true, hidden: true,
    onchange: () => { importFiles(picker.files, select); picker.value = ""; } });
  fill(main,
    h("div.doc-head",
      h("div", h("h1", "Pipelines"), h("p.step-sub", "What “Run pipeline” does for a sample: the steps, the assembler and each step's settings. A sample runs the project's default unless it has its own.")),
      h("div.toolbar",
        h("button.btn", { type: "button", title: "Read a pipeline file (or drop one on the list)", onclick: () => picker.click() }, "Import…"),
        h("button.btn.primary", { type: "button", onclick: () => newPipeline() }, icon("plus"), "New pipeline"), picker)),
    h("div.pipe-page", list, editor));

  const all = () => project.pipelineList();
  const current = () => all().find((x) => x.p.id === lastSel) || all().find((x) => x.p.id === project.defaultPipeline().id) || all()[0];
  const editable = (x) => x && x.where !== "built-in";

  function select(id) { lastSel = id; editorKey = ""; update(); }
  function newPipeline() {
    const p = { id: pipes.newId(), name: pipes.uniqueName("New pipeline", names()), note: "", steps: pipes.STEPS.slice(), method: {}, settings: {} };
    project.addPipeline(p);
    select(p.id);
    editor.querySelector(".pipe-name")?.select();
  }
  function duplicate(x) {
    const p = project.addPipeline(pipes.duplicate(x.p, names()), "duplicate pipeline");
    select(p.id);
  }
  async function rename(x) {
    if (!editable(x)) return;
    const name = await ask({ title: "Rename pipeline", label: "Name", value: x.p.name, action: "Rename" });
    if (name && name !== x.p.name) project.updatePipeline({ ...x.p, name: pipes.uniqueName(name, names().filter((n) => n !== x.p.name)) }, "rename pipeline");
  }
  function remove(x) {
    if (!editable(x)) return;
    const n = project.samplesUsing(x.p.id).length;
    const entry = project.deletePipeline(x.p.id);
    const stays = n && x.where === "saved";
    toast(stays ? `Deleted "${x.p.name}". The ${plural(n, "sample")} here that use it keep a copy until you choose another.` : `Deleted "${x.p.name}"`,
      entry ? { label: "Undo", run: () => undoStack.revert(entry).catch((err) => toast(String(err.message || err))) } : null);
    if (!project.pipelineById(x.p.id)) lastSel = null;
    editorKey = "";
    update();
  }
  function exportOne(x) {
    const f = pipes.toFile(x.p);
    download(f.name, new Blob([f.text], { type: "application/json" }));
  }
  const itemMenu = (x) => [
    { label: "Set as this project's default", checked: project.defaultPipeline().id === x.p.id, run: () => project.setDefaultPipeline(x.p.id) },
    "-",
    { label: "Duplicate", run: () => duplicate(x) },
    { label: "Rename…", key: "F2", disabled: !editable(x), run: () => rename(x) },
    { label: "Export…", run: () => exportOne(x) },
    "-",
    { label: "Delete", danger: true, key: "delete", disabled: !editable(x), run: () => remove(x) },
  ];

  // --- the list -----------------------------------------------------------------------------------
  function renderList() {
    const sel = current();
    const def = project.defaultPipeline().id;
    const groups = [["built-in", "Built in"], ["saved", "Saved in this browser"], ["project", "This project only"]];
    fill(list, groups.map(([where, title]) => {
      const items = all().filter((x) => x.where === where);
      if (!items.length && where !== "saved") return null;
      return [h("div.tree-group", title), items.length ? items.map((x) => {
        const n = project.samplesUsing(x.p.id).length;
        return h("button.pipe-item", { type: "button", role: "option", "aria-selected": String(x === sel || x.p.id === sel?.p.id), title: x.p.note || x.p.name,
          onclick: () => { select(x.p.id); focusSel(); },
          oncontextmenu: (e) => { e.preventDefault(); select(x.p.id); menu({ x: e.clientX, y: e.clientY }, itemMenu(x)); } },
        h("span.pipe-item-name", x.p.name),
        h("span.pipe-item-sub", [x.p.id === def ? "Default" : "", n ? plural(n, "sample") : ""].filter(Boolean).join(" · ") || " "));
      }) : h("p.tree-empty", "Duplicate one, make a new one, or drop a pipeline file here.")];
    }));
  }
  /** Keys for the list (the app passes them on when no field has the focus). */
  function key(e) {
    const at = document.activeElement;
    if (at && at !== document.body && !list.contains(at)) return;
    const items = all();
    const i = items.findIndex((x) => x.p.id === current()?.p.id);
    if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); const x = items[Math.max(0, Math.min(items.length - 1, i + (e.key === "ArrowDown" ? 1 : -1)))]; if (x) select(x.p.id); focusSel(); }
    else if (e.key === "F2") { e.preventDefault(); rename(current()); }
    else if (e.key === "Delete" || e.key === "Backspace") { e.preventDefault(); remove(current()); }
  }
  const focusSel = () => list.querySelector('[aria-selected="true"]')?.focus();
  for (const ev of ["dragenter", "dragover"]) list.addEventListener(ev, (e) => { if ([...(e.dataTransfer?.types || [])].includes("Files")) { e.preventDefault(); e.stopPropagation(); list.classList.add("over"); } });
  list.addEventListener("dragleave", (e) => { if (!list.contains(e.relatedTarget)) list.classList.remove("over"); });
  list.addEventListener("drop", (e) => { e.preventDefault(); e.stopPropagation(); list.classList.remove("over"); importFiles(e.dataTransfer.files, select); });

  // --- the editor ---------------------------------------------------------------------------------
  const opened = new Set(); // "<pipeline id>:<wf id>": settings sections left open
  let editorKey = "";
  const sigOf = (x) => (x ? x.p.id + "|" + x.where + "|" + JSON.stringify(pipes.copyOf(x.p)) + "|" + project.defaultPipeline().id + "|" + project.samplesUsing(x.p.id).length : "");
  const dbState = new Map(); // wf id -> installed (true / false), once known

  function renderEditor() {
    const x = current();
    editorKey = sigOf(x);
    if (!x) return fill(editor);
    const p = x.p;
    const can = editable(x);
    // (from the pipeline as it is now: two clicks can come before the editor is drawn again)
    const latest = () => pipes.copyOf(project.pipelineById(p.id) || p);
    const save = (patch, label) => { const now = latest(); project.updatePipeline({ ...now, ...(typeof patch === "function" ? patch(now) : patch) }, label); };
    const isDefault = project.defaultPipeline().id === p.id;
    const used = project.samplesUsing(p.id);

    const head = h("div.pipe-head",
      h("div.pipe-title",
        can ? h("input.sample-name.pipe-name", { value: p.name, "aria-label": "Pipeline name", spellcheck: false,
          onchange: (e) => { const v = e.target.value.trim(); if (v && v !== p.name) save({ name: pipes.uniqueName(v, names().filter((n) => n !== p.name)) }, "rename pipeline"); else e.target.value = p.name; },
          onkeydown: (e) => { if (e.key === "Enter") e.target.blur(); } }) : h("h2", p.name),
        h("span.tags", h("span.tag", x.where === "built-in" ? "Built in" : x.where === "saved" ? "Saved in this browser" : "This project only"),
          isDefault ? h("span.tag.group", "This project's default") : null,
          used.length ? h("span.tag", plural(used.length, "sample")) : null)),
      h("div.toolbar",
        h("button.btn.quiet", { type: "button", title: "More", "aria-label": "More actions", onclick: (e) => menu(e.currentTarget, itemMenu(x)) }, icon("more")),
        h("button.btn", { type: "button", title: "Save this pipeline as a file, for another computer or a colleague", onclick: () => exportOne(x) }, icon("download"), "Export"),
        h("button.btn", { type: "button", title: "An editable copy", onclick: () => duplicate(x) }, "Duplicate"),
        h("button.btn.primary", { type: "button", disabled: isDefault, title: "Samples without a pipeline of their own run this one",
          onclick: () => project.setDefaultPipeline(p.id) }, isDefault ? "The default here" : "Set as this project's default")));

    const notes = [];
    if (!can) notes.push(h("div.callout", h("div", h("strong", "Built in."), " It can't be changed. Duplicate it to make one you can edit."),
      h("button.btn", { type: "button", onclick: () => duplicate(x) }, "Duplicate")));
    else if (x.where === "project" && !p.local) notes.push(h("p.need", "No longer saved in this browser: this project keeps a copy because its samples use it."));
    else if (p.local) notes.push(h("p.hint", "Belongs to this project only: other projects don't list it. Duplicate it to keep it for every project."));
    if (used.length && can) notes.push(h("p.hint", `Changes apply to the ${plural(used.length, "sample")} that use it the next time they run. Steps that have run stay as they are, marked out of date where their settings change.`));

    const note = can ? h("textarea.pipe-note", { rows: 2, placeholder: "What it is for, when to use it", value: p.note || "",
      onchange: (e) => save({ note: e.target.value.trim() }, "change pipeline note") }) : (p.note ? h("p", p.note) : null);

    // steps
    const stepRows = pipes.STEPS.map((id) => {
      const on = p.steps.includes(id);
      const wfId = WF_OF[id];
      const db = wfId && wfById(wfId)?.data ? dbState.get(wfId) : undefined;
      if (wfId && wfById(wfId)?.data && db === undefined) {
        dbState.set(wfId, null);
        datastore.status(wfById(wfId).data.name).then((st) => { dbState.set(wfId, !!st); editorKey = ""; update(); }, () => {});
      }
      return h("div.pipe-step" + (on ? "" : ".off"), h("label.check-row",
        h("input", { type: "checkbox", checked: on, disabled: !can, "data-fkey": "step:" + id,
          onchange: (e) => save((now) => ({ steps: pipes.STEPS.filter((s) => (s === id ? e.target.checked : now.steps.includes(s))) }), e.target.checked ? `turn on ${STEP[id].label}` : `turn off ${STEP[id].label}`) }),
        h("div", h("span.label", STEP[id].label), h("p.hint", STEP[id].note + "."),
          !on ? h("p.hint.pipe-off", "Off: " + pipes.OFF_MEANS[id]) : null)),
      on && db === false ? h("p.need.pipe-need", "Needs its database, which is not installed in this browser: the step is skipped until it is. ",
        h("a", { href: "#/data" }, "Install it on the Databases page")) : null);
    });

    // the assembler for each kind of reads
    const methodRow = (kind) => {
      const ids = pipes.METHODS[kind];
      const chosen = pipes.methodFor(p, kind) || ids[0];
      return h("div.form-row.pipe-method", h("div", h("span.label", KIND_LABEL[kind])),
        ids.length === 1 ? h("span.pipe-only", METHOD_LABEL[ids[0]].label, h("small", ` ${METHOD_LABEL[ids[0]].note}`))
          : h("div.seg", { role: "group", "aria-label": `Assembler for ${KIND_LABEL[kind].toLowerCase()}` }, ids.map((m) => h("button", { type: "button", "aria-pressed": String(m === chosen),
            title: METHOD_LABEL[m].note, disabled: !can, "data-fkey": `m:${kind}:${m}`,
            onclick: () => save((now) => { const method = { ...now.method }; if (m === ids[0]) delete method[kind]; else method[kind] = m; return { method }; }, "change pipeline assembler") }, METHOD_LABEL[m].label))));
    };

    // each step's settings, in its own form
    const settingsBox = (wfId, label) => {
      const key = p.id + ":" + wfId;
      const held = pipes.settingsFor(p, wfId);
      const n = Object.keys(held).length;
      const box = h("div.pipe-form");
      const reset = h("button.link", { type: "button", disabled: !n, onclick: () => {
        save((now) => { const settings = { ...now.settings }; delete settings[wfId]; return { settings }; }, `reset ${label} settings`);
        const f = forms.get(wfId);
        if (f?.owner === p.id) fillForm(f, {});
      } }, "Reset to defaults");
      const tool = wfById(wfId).name === label ? "" : ` ${wfById(wfId).name} ·`;
      const count = (k) => `${tool} ${k ? `${plural(k, "change")} from the defaults` : "the defaults"}`;
      const small = h("small", count(n));
      const mountForm = () => {
        const f = formOf(wfId);
        f.owner = p.id;
        fillForm(f, held);
        f.onEdit = () => {
          if (f.owner !== p.id || !can) return;
          const now = project.pipelineById(p.id);
          if (!now) return;
          const mine = pipes.diff(f.step.values(), f.defaults);
          const settings = { ...pipes.copyOf(now).settings, [wfId]: mine };
          if (!Object.keys(mine).length) delete settings[wfId];
          project.updatePipeline({ ...pipes.copyOf(now), settings }, `change ${label} settings`);
          // (the editor is not drawn again while a field has the focus)
          small.textContent = count(Object.keys(mine).length);
          reset.disabled = !Object.keys(mine).length;
        };
        fill(box, f.step.root);
      };
      const d = h("details.gs-sub.pipe-settings", { open: opened.has(key),
        ontoggle: (e) => { if (e.currentTarget.open) { opened.add(key); if (!box.firstChild) mountForm(); } else opened.delete(key); } },
      h("summary", `${label} settings`, small),
      can ? h("div.pipe-form-bar", reset) : null, box);
      if (opened.has(key)) mountForm();
      return d;
    };
    const wfsOn = [];
    for (const id of pipes.STEPS) {
      if (!p.steps.includes(id)) continue;
      if (id === "assemble") {
        for (const m of [...new Set(pipes.KINDS.map((k) => pipes.methodFor(p, k) || pipes.METHODS[k][0]))]) wfsOn.push([m, `Assembly (${METHOD_LABEL[m].label})`]);
      } else wfsOn.push([WF_OF[id], STEP[id].label]);
    }

    fill(editor, head, notes, note,
      h("h3.pipe-h", "Steps"), h("div.check-rows.pipe-steps", stepRows),
      p.steps.includes("assemble") ? [h("h3.pipe-h", "Assembler"),
        h("div.form-rows", pipes.KINDS.map(methodRow)),
        h("p.hint", "A sample's own choice on its Assembly step comes first. Reference-guided assembly is chosen per sample, as it needs a reference.")] : null,
      h("h3.pipe-h", "Settings"),
      can || wfsOn.some(([wf]) => Object.keys(pipes.settingsFor(p, wf)).length)
        ? [h("p.hint", "Each step's own settings. Only what you change from the defaults is kept; a value typed into a sample's step still wins there."),
          h("div.pipe-settings-list", wfsOn.map(([wf, label]) => settingsBox(wf, label)))]
        : h("p.hint", "Every step uses its default settings."));
  }

  function update() {
    if (!project.pipelineById(lastSel)) lastSel = null;
    renderList();
    const x = current();
    if (sigOf(x) === editorKey) return;
    // not while a field of the editor is being typed in (its own edits come back here)
    const at = document.activeElement;
    const typing = editor.contains(at) && (at.closest(".pipe-form") || /^(TEXTAREA|SELECT)$/.test(at.tagName) || (at.tagName === "INPUT" && !["checkbox", "radio"].includes(at.type)));
    if (typing && x?.p.id === editorKey.split("|")[0]) return;
    const fkey = editor.contains(at) ? at.dataset?.fkey : null;
    renderEditor();
    if (fkey) editor.querySelector(`[data-fkey="${CSS.escape(fkey)}"]`)?.focus();
  }
  update();
  return {
    update, key,
    closed() { for (const f of forms.values()) { f.onEdit = null; f.owner = null; } },
  };
}
