// Pipelines: what "Run pipeline" does for a sample. A pipeline is a name, a note, the
// steps that run, the assembler for each kind of reads and the settings changed from each
// step's defaults:
//   { id, name, note, steps: ["qc", ...], method: { long, short, hybrid },
//     settings: { <workflow id>: { <form field id>: value } } }
// A few are built in and cannot be changed. The lab's own are kept in this browser for
// every project (core/store.js). A project names its default and carries a copy of each
// pipeline its samples use (settings.pipelines), so a saved project file runs the same way
// on another computer; a copy marked `local` belongs to that project alone.
//
// Plain data, no page: tested in Node (core/test/pipelines.test.mjs).
import { BRAND } from "./brand.js";

/** The steps a pipeline turns on or off, in the order they run. */
export const STEPS = ["qc", "assemble", "polish", "quality", "annotate", "amr", "plasmids"];
/** The kinds of reads a sample can have, for the choice of assembler. */
export const KINDS = ["long", "short", "hybrid"];
/** The assemblers a pipeline can choose for each kind, the usual one first. (Reference-guided stays a sample's own choice: it needs a reference.) */
export const METHODS = { long: ["flye", "raven"], short: ["short-asm"], hybrid: ["hybrid", "flye", "raven", "short-asm"] };
/** The workflows whose settings a pipeline can hold. */
export const WORKFLOWS = ["qc", "flye", "raven", "short-asm", "hybrid", "polish", "quality", "annotate", "amr", "plasmids"];
/** Form fields a pipeline never holds: the computer's threads, and what the sample's reads decide. */
export const NOT_KEPT = new Set(["threads", "qc-type"]);
export const DEFAULT_ID = "full";
const FORMAT = "pipeline";
const VERSION = 1;

/** What turning a step off means for the rest. */
export const OFF_MEANS = {
  qc: "The reads go to the assembler as they were added, and the species is not checked.",
  assemble: "Samples with only reads get no assembly, so nothing after it runs for them. Samples given an assembly still go on.",
  polish: "A long-read assembly is used as it is, even when the sample has short reads too.",
  quality: "No completeness or contamination figures.",
  annotate: "No gene table, and no annotated genome (GenBank, GFF3) for other tools.",
  amr: "No resistance or virulence genes.",
  plasmids: "No plasmid reconstruction or typing.",
};

const builtIn = (p) => Object.freeze({ method: {}, settings: {}, ...p, builtIn: true });
/** The pipelines that come with the app. "Full" is the default and does what the app always did. */
export const BUILT_IN = [
  builtIn({ id: "full", name: "Full", note: "Every step: read QC, assembly, polishing, quality, annotation, resistance and plasmids.", steps: STEPS.slice() }),
  builtIn({ id: "assembly", name: "Assembly only", note: "Read QC, assembly, polishing and the quality check. No annotation, resistance or plasmid screens.",
    steps: ["qc", "assemble", "polish", "quality"] }),
  builtIn({ id: "quick", name: "Quick look", note: "Read QC and the fastest assembler for long reads (Raven). Nothing that needs a database besides the species check.",
    steps: ["qc", "assemble"], method: { long: "raven", hybrid: "raven" } }),
];
export const isBuiltIn = (id) => BUILT_IN.some((p) => p.id === id);

/** A step key of a sample ("qc-short", "assemble", ...) as a pipeline step. */
export const stepOf = (key) => (String(key).startsWith("qc") ? "qc" : key);
/** Whether the pipeline runs this step. */
export const isOn = (p, key) => !p || (p.steps || STEPS).includes(stepOf(key));
/** The kind of reads a sample has: "hybrid", "long", "short", or null (an assembly only). */
export const kindOf = (s) => (s.short?.length && s.long?.length ? "hybrid" : s.long?.length ? "long" : s.short?.length ? "short" : null);
/** The assembler the pipeline chooses for this kind of reads, or null (the usual one). */
export const methodFor = (p, kind) => (kind && METHODS[kind]?.includes(p?.method?.[kind]) ? p.method[kind] : null);
/** The settings the pipeline holds for a workflow (a copy). */
export const settingsFor = (p, wfId) => ({ ...(p?.settings?.[wfId] || {}) });

// --- making and comparing ---------------------------------------------------------------------
/** A new id: short, letters and digits. */
export const newId = () => "p" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
/** `want`, or `want (2)`, `want (3)`... whichever is not taken. */
export function uniqueName(want, taken) {
  const used = new Set(taken);
  const base = String(want || "Pipeline").trim() || "Pipeline";
  let name = base;
  for (let i = 2; used.has(name); i++) name = `${base} (${i})`;
  return name;
}
const sortObj = (o) => Object.fromEntries(Object.keys(o || {}).sort().map((k) => [k, o[k] && typeof o[k] === "object" ? sortObj(o[k]) : o[k]]));
/** What a pipeline does, as one string: two with the same are the same pipeline. */
const contentOf = (p) => JSON.stringify({ name: p.name || "", note: p.note || "", steps: STEPS.filter((x) => (p.steps || []).includes(x)),
  method: sortObj(p.method), settings: sortObj(Object.fromEntries(Object.entries(p.settings || {}).filter(([, v]) => Object.keys(v || {}).length))) });
export const sameContent = (a, b) => contentOf(a) === contentOf(b);

/** A plain, editable copy (no built-in mark). */
export function copyOf(p) {
  return { id: p.id, name: p.name, note: p.note || "", steps: (p.steps || STEPS).slice(), method: { ...(p.method || {}) },
    settings: Object.fromEntries(Object.entries(p.settings || {}).map(([k, v]) => [k, { ...v }])), ...(p.local ? { local: true } : {}) };
}
/** An editable copy of a pipeline under a new id and name. */
export function duplicate(p, taken = []) {
  const { local, ...rest } = copyOf(p);
  return { ...rest, id: newId(), name: uniqueName(`${p.name} copy`, taken) };
}

/** The values of a form that differ from its defaults (both { id: value }), leaving out what a pipeline never holds. */
export function diff(values, defaults) {
  const out = {};
  for (const [id, v] of Object.entries(values || {})) {
    if (NOT_KEPT.has(id)) continue;
    const d = defaults?.[id];
    if (typeof v === "boolean" ? v !== !!d : String(v ?? "") !== String(d ?? "")) out[id] = v;
  }
  return out;
}

const same = (a, b) => (typeof a === "boolean" || typeof b === "boolean" ? !!a === !!b && a != null && b != null : String(a ?? "") === String(b ?? ""));
/**
 * Whether a finished step's settings are out of date: the pipeline's settings for its workflow
 * were `was` when it ran (with `ran`, the values it ran with) and are `now`. Only what the
 * pipeline changed counts: a value typed into the step by hand is the user's.
 */
export function settingsChanged(was = {}, now = {}, ran = {}) {
  for (const k of new Set([...Object.keys(was), ...Object.keys(now)])) {
    if (k in was && k in now && same(was[k], now[k])) continue;
    if (k in now ? !same(ran[k], now[k]) : same(ran[k], was[k])) return true;
  }
  return false;
}

// --- reading one from a file (or a project) ------------------------------------------------------
const STEP_LABEL = { qc: "Read QC", assemble: "Assembly", polish: "Polishing", quality: "Quality", annotate: "Annotation", amr: "Resistance", plasmids: "Plasmids" };
const KIND_LABEL = { long: "long reads", short: "short reads", hybrid: "short and long reads" };
const quote = (x) => `"${String(x).slice(0, 40)}"`;

/**
 * Check a pipeline from outside (a file, a project from another computer) and keep what this
 * version knows. `fields(wfId)`: the form's fields, { id: { type, options } }, or null when not
 * known here (then any field id is kept). Returns { pipeline, ignored: [what was left out, in words] }.
 */
export function normalize(raw, { fields = null, keepId = true } = {}) {
  const ignored = [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("This is not a pipeline.");
  const str = (v, max) => (typeof v === "string" ? v.trim().slice(0, max) : "");
  const p = {
    id: keepId && typeof raw.id === "string" && /^[\w-]{1,40}$/.test(raw.id) && !isBuiltIn(raw.id) ? raw.id : newId(),
    name: str(raw.name, 80) || "Imported pipeline",
    note: str(raw.note, 400),
    steps: [], method: {}, settings: {},
  };
  if (Array.isArray(raw.steps)) {
    for (const x of raw.steps) if (!STEPS.includes(x)) ignored.push(`the step ${quote(x)}`);
    p.steps = STEPS.filter((x) => raw.steps.includes(x));
  } else {
    p.steps = STEPS.slice();
    if (raw.steps !== undefined) ignored.push("the list of steps (all steps are on)");
  }
  if (raw.method && typeof raw.method === "object") {
    for (const [kind, m] of Object.entries(raw.method)) {
      if (!KINDS.includes(kind)) { ignored.push(`the assembler for ${quote(kind)}`); continue; }
      if (m == null || m === "") continue;
      if (METHODS[kind].includes(m)) p.method[kind] = m; else ignored.push(`the assembler ${quote(m)} for ${KIND_LABEL[kind]}`);
    }
  }
  if (raw.settings && typeof raw.settings === "object") {
    for (const [wf, vals] of Object.entries(raw.settings)) {
      if (!WORKFLOWS.includes(wf) || !vals || typeof vals !== "object") { ignored.push(`the settings for ${quote(wf)}`); continue; }
      const known = fields ? fields(wf) : null;
      const out = {};
      for (const [id, v] of Object.entries(vals)) {
        const f = known?.[id];
        if (NOT_KEPT.has(id) || (known && !f)) { ignored.push(`the setting ${quote(id)} of ${wf}`); continue; }
        if (f?.type === "checkbox") {
          if (typeof v === "boolean" || v === "true" || v === "false") out[id] = v === true || v === "true";
          else ignored.push(`the value ${quote(typeof v === "object" ? "?" : v)} of ${quote(id)} (${wf})`);
          continue;
        }
        if (typeof v !== "string" && typeof v !== "number" && typeof v !== "boolean") { ignored.push(`the value of ${quote(id)} (${wf})`); continue; }
        const text = String(v).slice(0, 400);
        if (f?.options && !f.options.includes(text)) { ignored.push(`the value ${quote(text)} of ${quote(id)} (${wf})`); continue; }
        out[id] = typeof v === "boolean" && !f ? v : text;
      }
      if (Object.keys(out).length) p.settings[wf] = out;
    }
  }
  if (raw.local === true) p.local = true;
  return { pipeline: p, ignored };
}

/** A pipeline as a small file: { name, text }. */
export function toFile(p) {
  const { local, builtIn: _b, ...rest } = copyOf(p);
  const text = JSON.stringify({ format: FORMAT, version: VERSION, made: BRAND.name, pipeline: rest }, null, 1) + "\n";
  return { name: String(p.name || "pipeline").replace(/[^\w.-]+/g, "_") + `.${BRAND.ext}-pipeline.json`, text };
}

/** Read a pipeline file. Returns { pipeline, ignored }; throws an Error with a plain message when it is not one. */
export function fromFile(text, opts = {}) {
  let data;
  try { data = JSON.parse(String(text).replace(/^﻿/, "")); } catch { throw new Error("This file is not a pipeline: it cannot be read as JSON."); }
  const raw = data?.format === FORMAT ? data.pipeline : data && typeof data === "object" && ("steps" in data || "settings" in data) ? data : null;
  if (!raw) throw new Error("This file is not a pipeline.");
  if (data.format === FORMAT && Number(data.version) > VERSION) throw new Error("This pipeline was saved by a newer version. Reload the page to update, then try again.");
  const out = normalize(raw, { ...opts, keepId: true });
  delete out.pipeline.local;
  return out;
}

/** The step labels for a message: "Annotation and Plasmids". */
export function stepList(ids) {
  const l = ids.map((x) => STEP_LABEL[x] || x);
  return l.length <= 1 ? l.join("") : `${l.slice(0, -1).join(", ")} and ${l.at(-1)}`;
}

// --- a project and the pipelines it uses -----------------------------------------------------------
/** A pipeline by id: built in, kept in this browser (`library`), or carried by the project (`settings.pipelines`). */
export function lookup(id, library = [], settings = {}) {
  if (!id) return null;
  return BUILT_IN.find((p) => p.id === id) || library.find((p) => p.id === id) || (settings.pipelines || []).find((p) => p.id === id) || null;
}

/**
 * A project from before pipelines: steps it had switched off (settings.off) become a pipeline
 * of its own, set as its default, so nothing runs differently. Returns { settings, changed }.
 */
export function migrate(settings = {}) {
  const off = Array.isArray(settings.off) ? settings.off.filter((x) => STEPS.includes(x)) : [];
  if (!("off" in settings)) return { settings, changed: false };
  const { off: _gone, ...rest } = settings;
  if (!off.length || rest.pipeline) return { settings: rest, changed: true };
  const p = { id: newId(), name: "This project's pipeline", note: `Made from the steps this project had switched off: ${stepList(off)}.`,
    steps: STEPS.filter((x) => !off.includes(x)), method: {}, settings: {}, local: true };
  return { settings: { ...rest, pipeline: p.id, pipelines: [...(rest.pipelines || []), p] }, changed: true };
}

/**
 * What a project carries: its own pipelines (local), and a copy of every pipeline from the
 * library it uses (`used`: ids). A copy whose pipeline left the library stays while it is used.
 */
export function carry(settings = {}, library = [], used = []) {
  const want = new Set([...used, settings.pipeline].filter((id) => id && !isBuiltIn(id)));
  const had = settings.pipelines || [];
  const out = had.filter((p) => p.local).map(copyOf);
  for (const id of want) {
    if (out.some((p) => p.id === id)) continue;
    const p = library.find((x) => x.id === id) || had.find((x) => x.id === id);
    if (p) { const c = copyOf(p); delete c.local; out.push(c); }
  }
  return out;
}

/**
 * Take a project's carried pipelines into this browser's library. An id not known here is
 * added; one known with the same contents is left; one known with other contents is added as
 * well, under a new id and a name saying where it came from. `withLocal`: a project's own
 * pipelines are taken too (when its samples join another project).
 * Returns { library, map: { old id: new id }, added: [names] }.
 */
export function adopt(library = [], carried = [], { from = "another project", withLocal = false, fields = null } = {}) {
  const lib = library.slice();
  const map = {};
  const added = [];
  for (const raw of carried || []) {
    if (!raw || (raw.local && !withLocal) || isBuiltIn(raw.id)) continue;
    let p;
    try { p = normalize(raw, { fields }).pipeline; } catch { continue; }
    delete p.local;
    const here = lib.find((x) => x.id === p.id);
    if (here && sameContent(here, p) && !raw.local) continue;
    if (here || raw.local || p.id !== raw.id) {
      const id = newId() + added.length;
      map[raw.id] = id;
      p = { ...p, id, name: uniqueName(raw.local ? p.name.replace(/^This project's pipeline$/, `Pipeline of ${from}`) : `${p.name} (from ${from})`, lib.map((x) => x.name)) };
    }
    lib.push(p);
    added.push(p.name);
  }
  return { library: lib, map, added };
}
