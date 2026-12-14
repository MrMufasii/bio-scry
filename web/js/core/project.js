// The workspace: samples (isolates), the files that belong to each, and the steps
// that turn reads into an assembly and an assembly into results. Each step takes
// its input from the sample or from the step before it, so nothing is added twice.
import { WORKFLOWS } from "../workflows/index.js";
import { createStep, outputName, onChange as onStepChange } from "./runner.js";
import { guessReadType } from "../lib/reads.js";
import { nx } from "../lib/assembly.js";
import { summarizeSpecies, parseCsv } from "../workflows/qc.js";
import { parseBaktaSummary } from "../workflows/bakta.js";
import * as store from "./store.js";
import { sha256 } from "./hash.js";
import * as undo from "./undo.js";
import { tagOrigin, originOf as taggedOrigin } from "./results.js";
import * as pipes from "./pipelines.js";

const FASTQ_RE = /\.(fastq|fq)(\.gz)?$/i;
const FASTA_RE = /\.(fasta|fna|fa|fas|fsa)(\.gz)?$/i;
const wfById = (id) => WORKFLOWS.find((w) => w.id === id);

export const samples = [];
let nextId = 1;

// --- events -------------------------------------------------------------------------
const listeners = new Set();
/** Called (no arguments) whenever samples, steps or summaries change. */
export function subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); }
function changed() { for (const fn of listeners) fn(); }

// --- adding files -------------------------------------------------------------------
/** A sample name from a file name: no extension, mate number or read-kind suffix. */
export function stemOf(name) {
  const fastq = FASTQ_RE.test(name);
  let s = name.replace(/\.(fastq|fq|fasta|fna|fa|fas|fsa)(\.gz)?$/i, "").replace(/\.qc$/i, "");
  if (fastq) s = s.replace(/[._](R?[12])(_\d+)?$/i, "");
  s = s.replace(/[._-](long|ont|nanopore|pacbio|hifi|short|illumina|reads|assembly|contigs)$/i, "");
  return s || name;
}

async function gunzip(file) {
  const blob = await new Response(file.stream().pipeThrough(new DecompressionStream("gzip"))).blob();
  return new File([blob], file.name.replace(/\.gz$/i, ""));
}

// --- checksums and the record of runs -------------------------------------------------
// Each file's SHA-256 is worked out in the background when it is added, from the file
// as it was given (a gzipped assembly is hashed before it is unpacked).
const given = new WeakMap(); // the file a sample holds -> the file the user gave
const fileKey = (f) => `${f.name}:${f.size}`;
/** { sha256, of } for one of a sample's files: `of` names the file that was hashed when it differs. */
export const checksumOf = (s, f) => s.checksums?.[fileKey(f)] || null;
function hashFiles(s) {
  s.checksums ||= {};
  for (const f of [...s.short, ...s.long, ...(s.assembly ? [s.assembly] : []), ...(s.reference ? [s.reference] : [])]) {
    const key = fileKey(f);
    if (s.checksums[key]) continue;
    const src = given.get(f) || f;
    sha256(src).then((hex) => {
      s.checksums[key] = { sha256: hex, ...(src.name !== f.name ? { of: src.name } : {}) };
      saveMeta(s);
      changed();
    }, () => {});
  }
}
const HISTORY_MAX = 200;
/** Add a finished run to the sample's record: what ran, when, with which settings and files. */
function recordRun(s, key, step) {
  const def = stepDefs(s).find((d) => d.key === key);
  s.history ||= [];
  s.history.push({ key, label: def?.label || key, wf: step.wf.id, tool: step.wf.name, at: Date.now(), seconds: step.seconds || 0,
    ok: !!step.ok, stopped: !!step.stopped, values: step.ranValues || step.values(),
    ...(step.ranUnder ? { pipeline: { id: step.ranUnder.id, name: step.ranUnder.name } } : {}),
    inputs: (step.inputs || []).map((f) => ({ name: f.name, size: f.size })) });
  if (s.history.length > HISTORY_MAX) s.history.splice(0, s.history.length - HISTORY_MAX);
}

function newSample(name) {
  const s = { id: String(nextId++), name, short: [], long: [], assembly: null, steps: {}, method: null, pipelineId: null,
    facts: {}, skipped: {}, pipeline: false, dropped: [], checksums: {}, history: [], meta: {}, keep: false };
  samples.push(s);
  return s;
}

/**
 * Sort files into samples by name. Reads and assemblies with the same stem go to
 * one sample; a stem that matches an existing sample adds to it. With `into`, all
 * go to that sample. readKind(file): "short" or "long" when the user has said which
 * (the guided start), instead of guessing from the reads.
 * Returns { added: [sample], updated: [sample], ignored: [name] }.
 */
export async function addFiles(fileList, into = null, { readKind = null } = {}) {
  const added = new Set(), updated = new Set(), ignored = [];
  // for Undo: what each existing sample was given (a file that took another's place can't be undone)
  const log = new Map(); // sample -> { files: [{ kind, file }], dropped, replaced }
  const logOf = (s) => { if (!log.has(s)) log.set(s, { files: [], dropped: s.dropped.slice(), replaced: false }); return log.get(s); };
  for (const file of Array.from(fileList)) {
    const isReads = FASTQ_RE.test(file.name);
    if (!isReads && !FASTA_RE.test(file.name)) { ignored.push(file.name); continue; }
    const stem = stemOf(file.name);
    let s = into || samples.find((x) => x.name === stem);
    if (s) { if (!added.has(s)) updated.add(s); } else { s = newSample(stem); added.add(s); }
    const mine = added.has(s) ? null : logOf(s);
    if (isReads) {
      let kind = readKind?.(file) || "short";
      if (!readKind?.(file)) try { kind = await guessReadType(file); } catch { /* unreadable: leave as short */ }
      const list = kind === "long" ? s.long : s.short;
      const i = list.findIndex((f) => f.name === file.name);
      if (i >= 0) { list[i] = file; if (mine) mine.replaced = true; } else { list.push(file); mine?.files.push({ kind, file }); }
      list.sort((a, b) => a.name.localeCompare(b.name));
    } else {
      if (mine) { if (s.assembly) mine.replaced = true; }
      s.assembly = /\.gz$/i.test(file.name) ? await gunzip(file) : file;
      if (s.assembly !== file) given.set(s.assembly, file);
      mine?.files.push({ kind: "assembly", file: s.assembly });
      updateAssemblyFacts(s);
    }
  }
  for (const s of [...added, ...updated]) {
    s.dropped = s.dropped.filter((d) => ![...s.short, ...s.long, ...(s.assembly ? [s.assembly] : [])].some((f) => f.name === d.name));
    saveFiles(s);
  }
  changed();
  if ((added.size || updated.size) && ![...log.values()].some((x) => x.replaced)) pushAdd([...added], log);
  return { added: [...added], updated: [...updated], ignored };
}

/** Undo for addFiles: new samples are removed (kept for Redo); files given to others are taken back. */
function pushAdd(news, log) {
  const n = news.length + [...log.values()].reduce((a, x) => a + x.files.length, 0);
  let held = [];
  undo.push({
    label: news.length && !log.size ? (news.length === 1 ? "add sample" : `add ${news.length} samples`) : n === 1 ? "add file" : "add files",
    heavy: true,
    undo: () => {
      notBusy([...news, ...log.keys()]);
      held = news.map((s) => removeSample(s)).reverse();
      for (const [s, x] of log) {
        for (const { kind, file } of x.files) {
          if (kind === "assembly") { if (s.assembly === file) s.assembly = null; } else s[kind] = s[kind].filter((f) => f !== file);
          if (s.checksums) delete s.checksums[fileKey(file)];
          store.dropBlob(`${s.id}:in:${kind}:${file.name}`).catch(() => {});
        }
        s.dropped = x.dropped.slice();
        fileCache.delete(s);
        updateAssemblyFacts(s);
        saveMeta(s);
      }
      changed();
    },
    redo: () => {
      for (const u of held.slice().reverse()) u();
      held = [];
      for (const [s, x] of log) {
        for (const { kind, file } of x.files) {
          if (kind === "assembly") s.assembly = file; else { s[kind].push(file); s[kind].sort((a, b) => a.name.localeCompare(b.name)); }
          if (isKept(s, file)) store.putBlob(`${s.id}:in:${kind}:${file.name}`, file).catch((err) => console.warn("file not saved:", err));
        }
        s.dropped = s.dropped.filter((d) => !x.files.some((y) => y.file.name === d.name));
        fileCache.delete(s);
        updateAssemblyFacts(s);
        hashFiles(s);
        saveMeta(s);
      }
      changed();
    },
    drop: () => { for (const u of held) u.drop(); },
  });
}

/**
 * Remove a sample. Returns undo() (true if it put the sample back), with undo.drop()
 * to delete it for good. Until then its stored files stay, out of sight (store.hide):
 * nothing is copied, and what is left over is deleted when the project next opens.
 */
export function removeSample(s) {
  const i = samples.indexOf(s);
  if (i < 0) { const none = () => false; none.drop = () => {}; return none; }
  samples.splice(i, 1);
  store.hide(s.id);
  let gone = false;
  changed();
  const back = () => {
    if (gone || samples.includes(s)) return false;
    store.unhide(s.id);
    samples.splice(Math.min(i, samples.length), 0, s);
    saveMeta(s);
    changed();
    return true;
  };
  back.drop = () => {
    if (gone || samples.includes(s)) return;
    gone = true;
    store.drop(s.id).catch((err) => console.warn("sample not deleted:", err));
  };
  return back;
}
/** Remove samples as one step of the project's undo. Returns the undo entry. */
export function removeSamples(list) {
  let undos = list.map((s) => removeSample(s)).reverse();
  return undo.push({
    label: list.length === 1 ? "remove sample" : `remove ${list.length} samples`,
    heavy: true,
    undo: () => { undos.forEach((u) => u()); },
    redo: () => { notBusy(list); undos = list.map((s) => removeSample(s)).reverse(); },
    drop: () => undos.forEach((u) => u.drop()),
  });
}

/** The genome a reference-guided assembly follows (FASTA; gzip is unpacked). */
export async function setReference(s, file) {
  const plain = file && /\.gz$/i.test(file.name) ? await gunzip(file) : file;
  // "reference" in the name is how the tool tells it from the reads
  s.reference = plain ? new File([plain], /ref/i.test(plain.name) ? plain.name : "reference_" + plain.name, { lastModified: plain.lastModified }) : null;
  if (s.reference) given.set(s.reference, file);
  if (s.reference && methodsFor(s).some((m) => m.id === "ref-asm")) s.method = "ref-asm";
  await saveFiles(s);
  changed();
}

export function setNotes(s, text) {
  const was = s.notes || "";
  s.notes = text;
  saveMeta(s);
  changed();
  if (was !== (text || "")) undo.push({ label: "edit notes", undo: () => setNotes(s, was), redo: () => setNotes(s, text) });
}

/**
 * Hand corrections to the sample's genome (browser/curation.js): a small list of changes,
 * saved with the sample and applied when the genome is read. label: for Undo (none: not undoable).
 */
export function setCuration(s, overlay, label = null) {
  const was = s.curation || null;
  s.curation = overlay || null;
  saveMeta(s);
  changed();
  if (label && was !== s.curation) undo.push({ label, undo: () => setCuration(s, was), redo: () => setCuration(s, overlay) });
}

// --- details: what the sample is, and the group it belongs to ---------------------------
/** The fields a sample can carry besides its notes. "group" also orders the samples table. */
export const META_FIELDS = [
  { id: "group", label: "Group", hint: "An outbreak, a ward, a batch, a study arm" },
  { id: "strain", label: "Strain or isolate", hint: "The name the isolate goes by" },
  { id: "host", label: "Host", hint: "Homo sapiens, Bos taurus…" },
  { id: "source", label: "Isolation source", hint: "Blood, urine, soil, food…" },
  { id: "collected", label: "Collection date", type: "date" },
  { id: "location", label: "Location", hint: "Country, city or site" },
];
/** Set (or with an empty value, clear) details of one or several samples. */
export function setMeta(list, patch) {
  list = [list].flat();
  const before = list.map((s) => s.meta || {});
  for (const s of list) {
    const meta = { ...(s.meta || {}) };
    for (const [k, v] of Object.entries(patch)) { const t = String(v ?? "").trim(); if (t) meta[k] = t; else delete meta[k]; }
    s.meta = meta;
    saveMeta(s);
  }
  changed();
  const after = list.map((s) => s.meta);
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  if (before.every((m, i) => same(m, after[i]))) return;
  const keys = Object.keys(patch);
  const field = keys.length === 1 ? META_FIELDS.find((m) => m.id === keys[0])?.label.toLowerCase() : "";
  const put = (metas) => { list.forEach((s, i) => { s.meta = metas[i]; saveMeta(s); }); changed(); };
  undo.push({ label: (field ? (keys[0] === "group" ? "set group" : `change ${field}`) : "change details") + (list.length > 1 ? ` of ${list.length} samples` : ""),
    undo: () => put(before), redo: () => put(after) });
}
/** The groups in use, in alphabetical order. */
export const groups = () => [...new Set(samples.map((s) => s.meta?.group).filter(Boolean))].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));

// --- pipelines (core/pipelines.js) ------------------------------------------------------
/** Steps a pipeline run can leave out. */
export const PIPELINE_STEPS = [
  { id: "qc", label: "Read QC", note: "Trim and filter the reads, and check the species" },
  { id: "assemble", label: "Assembly", note: "Reads to contigs" },
  { id: "polish", label: "Polishing", note: "Correct a long-read assembly with short reads" },
  { id: "quality", label: "Quality", note: "Completeness and contamination (CheckM)" },
  { id: "annotate", label: "Annotation", note: "Genes and features (Bakta)" },
  { id: "amr", label: "Resistance", note: "Resistance and virulence genes (AMRFinderPlus)" },
  { id: "plasmids", label: "Plasmids", note: "Plasmid reconstruction and typing (MOB-suite)" },
];
/**
 * The project's own settings: `pipeline`, the id of its default pipeline, and `pipelines`, the
 * copies it carries (core/pipelines.js carry). A project from before pipelines that had steps
 * switched off gets a pipeline of its own with those steps off (pipelines.migrate).
 */
export const settings = (() => {
  const { settings: s, changed: moved } = pipes.migrate(store.projects.settings());
  if (moved) store.projects.saveSettings(s);
  return s;
})();
export function saveSettings() { store.projects.saveSettings(settings); changed(); }

/** Every pipeline this project can use: { p, where: "built-in" | "saved" | "project" }. */
export function pipelineList() {
  const lib = store.pipelines.list();
  return [...pipes.BUILT_IN.map((p) => ({ p, where: "built-in" })), ...lib.map((p) => ({ p, where: "saved" })),
    ...(settings.pipelines || []).filter((p) => !lib.some((x) => x.id === p.id)).map((p) => ({ p, where: "project" }))];
}
export const pipelineById = (id) => pipes.lookup(id, store.pipelines.list(), settings);
/** The project's default pipeline. */
export const defaultPipeline = () => pipelineById(settings.pipeline) || pipes.BUILT_IN[0];
/** The pipeline a sample runs: its own, else the project's default. */
export const pipelineOf = (s) => (s?.pipelineId && pipelineById(s.pipelineId)) || defaultPipeline();
/** Whether the sample's pipeline leaves this step out (the one question the rest asks). */
export const isOff = (s, key) => !pipes.isOn(pipelineOf(s), key);
/** How many samples use a pipeline (by their own choice, or as the default). */
export const samplesUsing = (id) => samples.filter((s) => pipelineOf(s).id === id);

/** Refresh the copies the project carries of the pipelines its samples use. */
function carryPipelines() {
  const next = pipes.carry(settings, store.pipelines.list(), samples.map((s) => s.pipelineId).filter(Boolean));
  if (JSON.stringify(next) !== JSON.stringify(settings.pipelines || [])) { settings.pipelines = next; store.projects.saveSettings(settings); }
}
/** After a change of pipeline: the assembler may be another, and with it the assembly. */
function pipelineChanged(list = samples) {
  for (const s of list) {
    if (!s.method) updateAssemblyFacts(s);
    // the steps' forms show what they would run with now
    for (const step of Object.values(s.steps)) applyPipeline(s, step);
  }
  carryPipelines();
  changed();
}

/** Give samples a pipeline of their own (id), or back to the project's default (null). Undoable. */
export function setSamplePipeline(list, id) {
  list = [list].flat();
  notBusy(list);
  const before = list.map((s) => s.pipelineId || null);
  const put = (ids) => { list.forEach((s, i) => { s.pipelineId = ids[i]; saveMeta(s); }); pipelineChanged(list); };
  put(list.map(() => id || null));
  if (before.every((x) => x === (id || null))) return;
  undo.push({ label: (id ? "set pipeline" : "use the default pipeline") + (list.length > 1 ? ` of ${list.length} samples` : ""),
    undo: () => { notBusy(list); put(before); }, redo: () => { notBusy(list); put(list.map(() => id || null)); } });
}
/** Make a pipeline the project's default. Undoable. */
export function setDefaultPipeline(id) {
  const was = settings.pipeline || pipes.DEFAULT_ID;
  if (was === id) return;
  const put = (x) => { if (x === pipes.DEFAULT_ID) delete settings.pipeline; else settings.pipeline = x; store.projects.saveSettings(settings); pipelineChanged(); };
  put(id);
  undo.push({ label: "change the default pipeline", undo: () => put(was), redo: () => put(id) });
}

/** Where a pipeline is kept and how to put a new version of it there. */
function home(id) {
  if (store.pipelines.list().some((p) => p.id === id)) {
    return { list: () => store.pipelines.list(), put: (l) => store.pipelines.save(l) };
  }
  if ((settings.pipelines || []).some((p) => p.id === id)) {
    return { list: () => settings.pipelines || [], put: (l) => { settings.pipelines = l; store.projects.saveSettings(settings); } };
  }
  return null;
}
/** Save a changed pipeline (not a built-in one) where it is kept. label: for Undo. */
export function updatePipeline(p, label = "change pipeline") {
  const where = home(p.id);
  if (!where || pipes.isBuiltIn(p.id)) return;
  const was = where.list().find((x) => x.id === p.id);
  const now = pipes.copyOf(p);
  if (pipes.sameContent(was, now) && !!was.local === !!now.local) return;
  const put = (x) => { const w = home(x.id) || where; w.put(w.list().map((y) => (y.id === x.id ? x : y))); pipelineChanged(); };
  put(now);
  undo.push({ label, undo: () => put(was), redo: () => put(now) });
}
/** Keep a new pipeline in this browser (for every project). Undoable. Returns it. */
export function addPipeline(p, label = "new pipeline") {
  const now = pipes.copyOf(p);
  delete now.local;
  const put = () => { store.pipelines.save([...store.pipelines.list().filter((x) => x.id !== now.id), now]); pipelineChanged(); };
  const take = () => { store.pipelines.save(store.pipelines.list().filter((x) => x.id !== now.id)); pipelineChanged(); };
  put();
  undo.push({ label, undo: take, redo: put });
  return now;
}
/** Delete a pipeline (not a built-in one). Samples that use it keep a copy until they are given another. Undoable: returns the undo entry. */
export function deletePipeline(id) {
  const where = home(id);
  if (!where || pipes.isBuiltIn(id)) return;
  const list = where.list();
  const i = list.findIndex((p) => p.id === id);
  const was = list[i];
  const take = () => { const w = home(id); if (w) w.put(w.list().filter((p) => p.id !== id)); pipelineChanged(); };
  const put = () => { const l = where.list().filter((p) => p.id !== id); l.splice(Math.min(i, l.length), 0, was); where.put(l); pipelineChanged(); };
  // (a saved pipeline still in use here stays with the project as its copy)
  take();
  return undo.push({ label: "delete pipeline", undo: put, redo: take });
}

export function renameSample(s, name) {
  name = name.trim().replace(/[\s/\\]+/g, "_");
  if (!name || name === s.name) return;
  const was = s.name;
  s.name = name;
  fileCache.delete(s);
  saveMeta(s);
  changed();
  undo.push({ label: "rename sample", undo: () => renameSample(s, was), redo: () => renameSample(s, name) });
}

/** Put the files of `others` into `into` (reads of one isolate added under two names). */
export function mergeSamples(into, others) {
  for (const o of others) {
    if (o === into) continue;
    into.short.push(...o.short);
    into.long.push(...o.long);
    into.assembly ||= o.assembly;
    Object.assign((into.checksums ||= {}), o.checksums);
    into.meta = { ...(o.meta || {}), ...(into.meta || {}) };
    (into.history ||= []).push(...(o.history || []));
    samples.splice(samples.indexOf(o), 1);
    store.dropSample(o.id).catch(() => {});
  }
  saveFiles(into);
  updateAssemblyFacts(into);
  changed();
}

/** Undo and redo leave running samples alone. */
function notBusy(list) {
  const busy = list.find((s) => samples.includes(s) && isBusy(s));
  if (busy) throw new Error(`${busy.name} is running. Stop it first.`);
}
export const isBusy = (s) => s.pipeline || Object.values(s.steps).some((st) => st.state === "queued" || st.state === "running");

// --- steps --------------------------------------------------------------------------
const METHODS = {
  flye: { label: "Flye", note: "long reads, most accurate" },
  raven: { label: "Raven", note: "long reads, fastest" },
  "short-asm": { label: "SPAdes", note: "short reads" },
  hybrid: { label: "Unicycler", note: "short and long reads together" },
  "ref-asm": { label: "Reference-guided", note: "a consensus of the reads along a reference genome you add" },
};

/** Assembly methods that fit the sample's reads, best first. */
export function methodsFor(s) {
  const ids = s.short.length && s.long.length ? ["hybrid", "flye", "raven", "short-asm"]
    : s.long.length ? ["flye", "raven"] : s.short.length ? ["short-asm"] : [];
  if (ids.length) ids.push("ref-asm");
  return ids.map((id) => ({ id, ...METHODS[id] }));
}
/**
 * The assembly method: the sample's own choice, else what its pipeline chooses for its kind of
 * reads (if it fits them), else the usual one.
 */
export function methodOf(s) {
  const fits = methodsFor(s);
  if (fits.some((m) => m.id === s.method)) return s.method;
  const want = pipes.methodFor(pipelineOf(s), pipes.kindOf(s));
  return (want && fits.some((m) => m.id === want) ? want : fits[0]?.id) || null;
}
export function setMethod(s, id) {
  if (undo.isApplying()) notBusy([s]);
  const was = s.method;
  s.method = id;
  saveMeta(s);
  updateAssemblyFacts(s);
  changed();
  if (was !== id) undo.push({ label: "change assembly method", undo: () => setMethod(s, was), redo: () => setMethod(s, id) });
}

/** The sample's steps, in order: { key, label, wf, needs } (needs: "reads" | "assembly"). */
export function stepDefs(s) {
  const defs = [];
  const both = s.short.length && s.long.length;
  if (s.short.length) defs.push({ key: "qc-short", label: both ? "Read QC · short" : "Read QC", wf: wfById("qc"), needs: "reads" });
  if (s.long.length) defs.push({ key: "qc-long", label: both ? "Read QC · long" : "Read QC", wf: wfById("qc"), needs: "reads" });
  const method = methodOf(s);
  if (method) defs.push({ key: "assemble", label: "Assembly", wf: wfById(method), needs: "reads" });
  if (both && (method === "flye" || method === "raven")) {
    defs.push({ key: "polish", label: "Polish", wf: wfById("polish"), needs: "assembly" });
  }
  defs.push(
    { key: "quality", label: "Quality", wf: wfById("quality"), needs: "assembly" },
    { key: "annotate", label: "Annotation", wf: wfById("annotate"), needs: "assembly" },
    { key: "amr", label: "Resistance & virulence", wf: wfById("amr"), needs: "assembly" },
    { key: "plasmids", label: "Plasmids", wf: wfById("plasmids"), needs: "assembly" },
  );
  return defs;
}

const slot = (s, key) => (key === "assemble" ? "assemble:" + methodOf(s) : key);

/** The step object for a sample's step (made on first use). */
export function getStep(s, key) {
  const def = stepDefs(s).find((d) => d.key === key);
  if (!def) return null;
  const k = slot(s, key);
  if (!s.steps[k]) {
    const step = createStep(def.wf, { fixedInputs: true });
    step.owner = { sample: s, key };
    // what the user types into this step is theirs: the pipeline's settings leave it alone
    step.touched = new Set();
    const mark = (e) => { if (e.isTrusted && e.target.id) step.touched.add(e.target.id); };
    step.root.addEventListener("input", mark, true);
    step.root.addEventListener("change", mark, true);
    s.steps[k] = step;
  }
  return s.steps[k];
}
/** The step object if it exists already (no side effects). */
export const peekStep = (s, key) => s.steps[slot(s, key)] || null;

// Files handed from one step to the next keep their identity while their source
// does, so a step can tell whether its input has changed.
const fileCache = new WeakMap(); // sample -> Map(key -> { blob, file })
function cachedFile(s, key, blob, name) {
  let m = fileCache.get(s);
  if (!m) fileCache.set(s, (m = new Map()));
  const c = m.get(key);
  if (c && c.blob === blob && c.file.name === name) return c.file;
  const file = new File([blob], name, { lastModified: 0 }); // (so a reload does not look like a change)
  m.set(key, { blob, file });
  return file;
}

const doneOk = (step) => step && step.state === "done" && step.ok;

/** The sample's reads of one kind: the cleaned reads if QC has run, else as added. */
function reads(s, kind) {
  const raw = s[kind];
  const qc = peekStep(s, "qc-" + kind);
  if (!doneOk(qc)) return raw;
  const cleaned = Object.keys(qc.outputs).filter((k) => k.endsWith(".qc.fastq.gz")).sort();
  if (cleaned.length !== raw.length) return raw;
  // under the original names (mate numbers at the end, as the assemblers expect)
  return cleaned.map((k) => cachedFile(s, "qc:" + k, qc.outputs[k], k.replace(/\.qc\.fastq\.gz$/, ".fastq.gz")));
}
export const usesCleanedReads = (s, kind) => reads(s, kind) !== s[kind];

/** The assembly produced by the Assembly step, if any. */
function assembled(s) {
  const st = peekStep(s, "assemble");
  if (!doneOk(st)) return null;
  const primary = st.wf.outputs.find((o) => o.primary);
  return st.outputs[outputName(primary, st.outputs)] || null; // (a name, or a suffix: ref-asm)
}

/** The sample's best assembly: polished, else assembled, else the one that was added. */
export function currentAssembly(s) {
  const pol = stepDefs(s).some((d) => d.key === "polish") ? peekStep(s, "polish") : null;
  const blob = (doneOk(pol) && pol.outputs["polished.fasta"]) || assembled(s) || s.assembly;
  if (!blob) return null;
  return cachedFile(s, "assembly", blob, s.name + ".fasta");
}
export function assemblySource(s) {
  const pol = stepDefs(s).some((d) => d.key === "polish") ? peekStep(s, "polish") : null;
  if (doneOk(pol) && pol.outputs["polished.fasta"]) return "polished";
  if (assembled(s)) return METHODS[methodOf(s)].label;
  return s.assembly ? "added" : "";
}

/** The files a step takes, or null if what it needs does not exist yet. */
export function inputsFor(s, key) {
  if (key === "qc-short") return s.short;
  if (key === "qc-long") return s.long;
  if (key === "assemble") {
    const m = methodOf(s);
    if (m === "hybrid") return [...reads(s, "short"), ...reads(s, "long")];
    if (m === "ref-asm") return s.reference ? [s.reference, ...reads(s, s.long.length ? "long" : "short")] : null;
    return reads(s, m === "short-asm" ? "short" : "long");
  }
  if (key === "polish") {
    const a = assembled(s);
    return a ? [cachedFile(s, "raw-assembly", a, s.name + ".fasta"), ...reads(s, "short")] : null;
  }
  const a = currentAssembly(s);
  return a ? [a] : null;
}

const sig = (files) => files.map((f) => `${f.name}:${f.size}:${f.lastModified}`).join("|");

/** What a step is waiting for ("" if its input exists). */
export function waitingOn(s, key) {
  if (inputsFor(s, key)) return "";
  if (key === "assemble" && methodOf(s) === "ref-asm") return "Needs a reference genome";
  return key === "polish" || s.short.length || s.long.length ? "Needs the assembly" : "Needs an assembly";
}

/** Give a step its current input (unless it is running). Resolves when the form is ready. */
export async function prepare(s, key) {
  const step = getStep(s, key);
  if (!step || step.state === "queued" || step.state === "running") return step;
  const files = inputsFor(s, key) || [];
  if (sig(files) !== sig(step.files)) await step.setFiles(files);
  else await step.settled;
  prefill(s, key, step);
  if (s.skipped[key] && !waitingOn(s, key) && !step.blocker()) delete s.skipped[key];
  return step;
}

/**
 * Put the settings of the sample's pipeline into a step's form, except what the user typed
 * there. A setting the pipeline no longer holds goes back to what the form had before.
 */
function applyPipeline(s, step) {
  if (step.state === "queued" || step.state === "running") return;
  const want = pipes.settingsFor(pipelineOf(s), step.wf.id);
  const was = (step.pipeWas ||= {});
  const field = (id) => step.root.querySelector("form #" + CSS.escape(id));
  const mine = (el) => step.touched?.has(el.id) || !!el.dataset.user;
  const read = (el) => (el.type === "checkbox" ? el.checked : el.value);
  const put = (el, v) => {
    if (el.type === "checkbox" ? el.checked === !!v : el.value === String(v)) return;
    if (el.type === "checkbox") el.checked = !!v; else el.value = String(v);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  };
  for (const id of Object.keys(was)) {
    if (id in want) continue;
    const el = field(id);
    if (el && !mine(el)) put(el, was[id]);
    delete was[id];
  }
  for (const [id, v] of Object.entries(want)) {
    const el = field(id);
    if (!el || el.type === "file" || mine(el)) continue;
    if (!(id in was)) was[id] = read(el);
    put(el, v);
  }
}

/** Carry what earlier steps found into a step's settings (only into empty fields). */
function prefill(s, key, step) {
  // the pipeline's settings first: what follows fills only what is empty or untouched
  applyPipeline(s, step);
  // settings that came with the sample (the example data's read type)
  const preset = s.presets?.[step.wf.id];
  if (preset && !step.presetDone) {
    for (const [id, v] of Object.entries(preset)) {
      const el = step.root.querySelector("#" + id);
      if (el) { el.value = v; step.touched?.add(id); } // (the sample's own: the pipeline leaves it)
    }
    step.presetDone = true;
  }
  if (key === "assemble" && step.wf.id === "ref-asm" && s.reference) {
    // (marked as chosen by the user, so the form's own guesses leave them alone)
    for (const [id, v] of [["ra-mode", "consensus"], ["ref-pick", s.reference.name], ["ra-name", s.name]]) {
      const el = step.root.querySelector("#" + id);
      if (!el) continue;
      if (el.value !== v) { el.value = v; el.dispatchEvent(new Event("change", { bubbles: true })); }
      el.dataset.user = "1";
    }
  }
  const sp = s.facts.species;
  if (key === "annotate" && sp && sp.name) {
    const [genus, ...rest] = sp.name.split(" ");
    const g = step.root.querySelector("#genus"), e = step.root.querySelector("#species");
    if (g && e && !g.value && !e.value) { g.value = genus; e.value = rest.join(" "); }
  }
  if (key === "qc-short" || key === "qc-long") {
    const t = step.root.querySelector("#qc-type");
    if (t && step.state === "idle") t.value = key === "qc-short" ? "short" : "long";
  }
}

/**
 * A finished step whose input has since changed (an earlier step was run again), or whose
 * pipeline now holds other settings for it than when it ran.
 */
export function isStale(s, key) {
  const step = peekStep(s, key);
  if (!step || step.state !== "done" || step.ranSig == null) return false;
  return sig(inputsFor(s, key) || []) !== step.ranSig || settingsStale(s, key);
}
/** Whether a finished step ran with other settings than its pipeline now holds. */
export function settingsStale(s, key) {
  const step = peekStep(s, key);
  if (!step?.ranUnder || step.state !== "done") return false;
  return pipes.settingsChanged(step.ranUnder.settings || {}, pipes.settingsFor(pipelineOf(s), step.wf.id), step.ranValues || {});
}

/** Status of a step for display. */
export function statusOf(s, key) {
  const step = peekStep(s, key);
  if (step && (step.state === "running" || step.state === "queued" || step.state === "failed")) return step.state;
  if (step && step.state === "done") return isStale(s, key) ? "stale" : "done";
  if (s.skipped[key]) return "skipped";
  return waitingOn(s, key) ? "waiting" : "ready";
}

// --- running ------------------------------------------------------------------------
/** Run one step now (queued behind whatever is running). */
export async function runStep(s, key) {
  const step = await prepare(s, key);
  const why = waitingOn(s, key) || step.blocker();
  if (why) { s.skipped[key] = why; changed(); return { ok: false, blocked: why }; }
  delete s.skipped[key];
  const r = await step.submit();
  if (r.blocked) { s.skipped[key] = r.blocked; changed(); }
  return r;
}

/**
 * Run every step of a sample that has not run (or is out of date), in order.
 * only: a Set of step keys to run (the guided start's ticked steps); the others are left as
 * they are, and a step chosen here runs even if the pipeline settings turn it off.
 */
export async function runPipeline(s, { only = null } = {}) {
  if (s.pipeline) return;
  s.pipeline = true;
  s.skipped = {};
  changed();
  try {
    // the list can change as steps finish (polish appears with the method), so re-read it
    const seen = new Set();
    for (;;) {
      const def = stepDefs(s).find((d) => !seen.has(d.key));
      if (!def || !samples.includes(s)) break;
      seen.add(def.key);
      if (only && !only.has(def.key)) continue;
      const st = statusOf(s, def.key);
      if (st === "done" || st === "queued" || st === "running") {
        if (st !== "done") await idle(peekStep(s, def.key));
        continue;
      }
      if (!only && isOff(s, def.key)) { s.skipped[def.key] = `Off in the pipeline "${pipelineOf(s).name}"`; changed(); continue; }
      const r = await runStep(s, def.key);
      if (r.cancelled || peekStep(s, def.key)?.stopped) break; // stopping a step stops the pipeline
    }
  } finally {
    s.pipeline = false;
    changed();
  }
}
function idle(step) {
  return new Promise((resolve) => {
    const off = onStepChange((x) => {
      if (x === step && step.state !== "queued" && step.state !== "running") { off(); resolve(); }
    });
  });
}

/** Steps a pipeline run would skip now, with the reason (e.g. a database to install). */
export async function pipelinePreview(s) {
  const out = [];
  for (const def of stepDefs(s)) {
    const st = statusOf(s, def.key);
    if (st === "done" || st === "running" || st === "queued" || isOff(s, def.key)) continue;
    const step = getStep(s, def.key);
    await step.settled;
    out.push({ ...def, blocked: !step.dataReady ? "needs its database" : "" });
  }
  return out;
}

// --- summaries ----------------------------------------------------------------------
const text = (blob) => (blob ? blob.text() : Promise.resolve(""));
const tsv = (t) => {
  const rows = t.split("\n").filter((l) => l && !l.startsWith("#")).map((l) => l.split("\t"));
  const head = rows.shift() || [];
  return rows.map((r) => Object.fromEntries(head.map((h, i) => [h, r[i] ?? ""])));
};

async function updateAssemblyFacts(s) {
  const a = currentAssembly(s);
  if (!a) { delete s.facts.assembly; changed(); return; }
  const lengths = [];
  let n = -1;
  for (const line of (await a.text()).split("\n")) {
    if (line.startsWith(">")) lengths[++n] = 0;
    else if (n >= 0) lengths[n] += line.trim().length;
  }
  s.facts.assembly = {
    contigs: lengths.length, total: lengths.reduce((x, y) => x + y, 0), n50: nx(lengths, 0.5),
    largest: Math.max(0, ...lengths), source: assemblySource(s),
    // (the largest pieces, longest first: what the samples page draws its ring from)
    sizes: lengths.slice().sort((x, y) => y - x).slice(0, 24),
  };
  changed();
}

async function updateFacts(s, key, step) {
  const out = step.outputs || {};
  const f = s.facts;
  f.notes ||= {};
  const v = step.root.querySelector("#verdict");
  f.notes[key] = step.ok ? (v?.textContent || "").trim() : "";
  if (!step.ok) { saveStep(s, key, step); return changed(); }
  try {
    if (key === "qc-short" || key === "qc-long") {
      if (out["species.csv"]) {
        const sum = summarizeSpecies(parseCsv(await text(out["species.csv"])));
        if (sum.top) {
          f.species = { name: sum.top.species, share: sum.share(sum.top.f), mixed: sum.flags.length > 0,
            flags: sum.flags.map((x) => `${x.what} ${x.pct.toFixed(0)}%`) };
        }
      }
    } else if (key === "assemble" || key === "polish") {
      await updateAssemblyFacts(s);
    } else if (key === "amr") {
      const rows = tsv(await text(out["amr-combined.tsv"]));
      const amr = rows.filter((r) => /resistance|AMR/i.test(r.Type || ""));
      const classes = [...new Set(amr.flatMap((r) => (r.Class || "").split("/")).filter(Boolean)
        .map((c) => c.toLowerCase()))].sort();
      f.amr = { genes: amr.length, classes, virulence: rows.filter((r) => /VIRULENCE/i.test(r.Type || "")).length };
    } else if (key === "quality") {
      const row = tsv(await text(out["quality.tsv"]))[0];
      if (row) {
        const num = (re) => { const k = Object.keys(row).find((h) => re.test(h)); return k ? Number(row[k]) : NaN; };
        f.quality = { completeness: num(/^completeness/i), contamination: num(/^contamination/i) };
      }
    } else if (key === "annotate") {
      const name = Object.keys(out).find((k) => k.endsWith(".txt"));
      if (name) {
        const a = parseBaktaSummary(await text(out[name])).annotation;
        f.annotation = { cds: Number(a.CDSs) || 0, rrna: Number(a.rRNAs) || 0, trna: Number(a.tRNAs) || 0 };
      }
    } else if (key === "plasmids") {
      const m = /(\d+|no|one|two|three)\s+plasmids?/i.exec(f.notes[key]);
      if (m) f.plasmids = { text: m[0] };
    }
  } catch (err) { console.warn("summary of", key, err); }
  saveStep(s, key, step);
  changed();
}

onStepChange((step) => {
  const o = step.owner;
  if (o) {
    if (step.state === "running" && !step.sigTaken) {
      step.ranSig = sig(step.files);
      step.sigTaken = true;
      // what it runs with, and under which pipeline (the form can change after)
      const p = pipelineOf(o.sample);
      step.ranValues = step.values();
      step.ranUnder = { id: p.id, name: p.name, settings: pipes.settingsFor(p, step.wf.id) };
    }
    if (step.state === "done" || step.state === "failed") {
      if (step.sigTaken) { step.sigTaken = false; recordRun(o.sample, o.key, step); updateFacts(o.sample, o.key, step); }
    }
  }
  changed();
});

// --- kept between visits ----------------------------------------------------------------
// Samples, their files and every finished step's results are stored in this browser
// (core/store.js) and put back when the page opens. Files over the size limit
// (store.keepMax()) are not kept: the sample then lists them as "dropped", to be added
// again. A sample set to keep a copy (setKeepFiles) keeps its own files whatever their
// size, so a project saved to a file carries them too.
/** Whether this file of the sample is kept in the project. */
export const isKept = (s, f) => !!s.keep || f.size <= store.keepMax();
/** The sample's own files: [{ name, size, kind, kept }], with those that were not kept. */
export function fileList(s) {
  const own = [...s.short.map((f) => [f, "short"]), ...s.long.map((f) => [f, "long"]),
    ...(s.assembly ? [[s.assembly, "assembly"]] : []), ...(s.reference ? [[s.reference, "reference"]] : [])];
  return [...own.map(([f, kind]) => ({ name: f.name, size: f.size, kind, kept: isKept(s, f) })),
    ...s.dropped.filter((d) => !own.some(([f]) => f.name === d.name)).map((d) => ({ ...d, kept: false }))];
}
/** What keeping a copy of this sample's files would add: { files, bytes }. */
export function keepCost(s) {
  const cap = store.keepMax();
  const big = [...s.short, ...s.long, ...(s.assembly ? [s.assembly] : []), ...(s.reference ? [s.reference] : [])].filter((f) => f.size > cap);
  return { files: big.length, bytes: big.reduce((a, f) => a + f.size, 0) };
}
/** Keep (or stop keeping) a copy of this sample's own files in the project. */
export async function setKeepFiles(s, on) {
  const was = !!s.keep;
  if (was === !!on) return;
  s.keep = !!on;
  await saveFiles(s);
  changed();
  undo.push({ label: on ? "keep a copy of the files" : "stop keeping a copy of the files",
    undo: () => setKeepFiles(s, was), redo: () => setKeepFiles(s, on) });
}
const fileRec = (s, f, kind) => ({ name: f.name, size: f.size, kind, kept: isKept(s, f) });

function saveMeta(s) {
  if (!samples.includes(s)) return;
  const files = [...s.short.map((f) => fileRec(s, f, "short")), ...s.long.map((f) => fileRec(s, f, "long")),
    ...(s.assembly ? [fileRec(s, s.assembly, "assembly")] : []),
    ...(s.reference ? [fileRec(s, s.reference, "reference")] : []),
    ...s.dropped.filter((d) => ![...s.short, ...s.long].some((f) => f.name === d.name))];
  const steps = {};
  const cap = store.keepMax();
  for (const [slotKey, st] of Object.entries(s.steps)) {
    if (st.state !== "done" || !st.outputs) continue;
    steps[slotKey] = { ok: st.ok, seconds: st.seconds, ranSig: st.ranSig ?? null, snap: st.snap ?? null,
      values: st.ranValues || st.values(), pipeline: st.ranUnder || null, outputs: Object.keys(st.outputs).filter((k) => st.outputs[k].size <= cap),
      // named here so a saved project can say what it could not carry
      tooBig: Object.keys(st.outputs).filter((k) => st.outputs[k].size > cap).map((k) => ({ name: k, size: st.outputs[k].size })) };
  }
  store.saveSample({ id: s.id, name: s.name, notes: s.notes || "", method: s.method, pipelineId: s.pipelineId || null, facts: s.facts, presets: s.presets || null, files, steps, keep: !!s.keep,
    checksums: s.checksums || {}, history: s.history || [], meta: s.meta || {}, curation: s.curation || null })
    .catch((err) => console.warn("workspace not saved:", err));
}
async function saveFiles(s) {
  try {
    await store.dropBlobs(`${s.id}:in:`);
    for (const [kind, list] of [["short", s.short], ["long", s.long], ["assembly", s.assembly ? [s.assembly] : []],
      ["reference", s.reference ? [s.reference] : []]]) {
      for (const f of list) if (isKept(s, f)) await store.putBlob(`${s.id}:in:${kind}:${f.name}`, f);
    }
  } catch (err) { console.warn("files not saved:", err); }
  hashFiles(s);
  saveMeta(s);
}
async function saveStep(s, key, step) {
  const slotKey = Object.keys(s.steps).find((k) => s.steps[k] === step);
  if (!slotKey || !samples.includes(s)) return;
  try {
    await store.dropBlobs(`${s.id}:out:${slotKey}:`);
    if (step.state === "done") {
      for (const [name, blob] of Object.entries(step.outputs || {})) {
        if (blob.size <= store.keepMax()) await store.putBlob(`${s.id}:out:${slotKey}:${name}`, blob);
      }
    }
  } catch (err) { console.warn("results not saved:", err); }
  saveMeta(s);
}

/** Put back the stored workspace (once, when the page opens). */
export async function restore() {
  let recs = [];
  try { recs = await store.loadSamples(); } catch (err) { console.warn("workspace not readable:", err); }
  for (const rec of recs) {
    try {
      nextId = Math.max(nextId, Number(rec.id) + 1);
      const s = { id: rec.id, name: rec.name, short: [], long: [], assembly: null, steps: {}, method: rec.method, pipelineId: rec.pipelineId || null,
        facts: rec.facts || {}, skipped: {}, pipeline: false, dropped: [], presets: rec.presets || undefined,
        notes: rec.notes || "", checksums: rec.checksums || {}, history: rec.history || [], meta: rec.meta || {}, curation: rec.curation || null,
        keep: !!rec.keep };
      for (const f of rec.files || []) {
        const blob = f.kept ? await store.getBlob(`${s.id}:in:${f.kind}:${f.name}`) : null;
        if (!blob) { s.dropped.push({ ...f, kept: false }); continue; }
        const file = blob instanceof File ? blob : new File([blob], f.name, { lastModified: 0 });
        if (f.kind === "assembly" || f.kind === "reference") s[f.kind] = file; else s[f.kind].push(file);
      }
      const stored = {}; // slot -> { rec, outputs }
      for (const [slotKey, r] of Object.entries(rec.steps || {})) {
        const outputs = {};
        for (const name of r.outputs) {
          const b = await store.getBlob(`${s.id}:out:${slotKey}:${name}`);
          if (b) outputs[name] = b;
        }
        stored[slotKey] = { r, outputs };
      }
      // reads that were not kept: keep at least the assembly they gave
      if (!s.short.length && !s.long.length && !s.assembly) {
        const asm = Object.entries(stored).find(([k]) => k.startsWith("assemble:"));
        const blob = stored.polish?.outputs["polished.fasta"]
          || (asm && Object.values(asm[1].outputs).find((b, i) => /\.fasta$/.test(Object.keys(asm[1].outputs)[i])));
        if (blob) s.assembly = new File([blob], s.name + ".fasta", { lastModified: 0 });
      }
      if (!s.short.length && !s.long.length && !s.assembly && !s.dropped.length) continue;
      samples.push(s);
      const revive = async (key) => {
        const hit = stored[slot(s, key)];
        if (!hit || !Object.keys(hit.outputs).length || s.steps[slot(s, key)]) return;
        const step = getStep(s, key);
        if (!step) return;
        await step.setFiles(inputsFor(s, key) || []);
        step.ranSig = hit.r.ranSig;
        await step.revive({ outputs: hit.outputs, ok: hit.r.ok, seconds: hit.r.seconds, snap: hit.r.snap, values: hit.r.values });
        step.ranValues = hit.r.values || null;
        step.ranUnder = hit.r.pipeline || null;
      };
      // the assemblies made with the other methods too, so switching back finds them
      const chosen = s.method;
      for (const m of methodsFor(s)) {
        if (m.id === methodOf(s) || !stored["assemble:" + m.id]) continue;
        s.method = m.id;
        try { await revive("assemble"); } finally { s.method = chosen; }
      }
      for (const def of stepDefs(s)) await revive(def.key);
    } catch (err) { console.warn("sample not restored:", rec.name, err); }
  }
  // (a sample stored before its assembly was summarised)
  for (const s of samples) if ((!s.facts.assembly || !s.facts.assembly.sizes) && currentAssembly(s)) updateAssemblyFacts(s).catch(() => {});
  for (const s of samples) hashFiles(s);
  carryPipelines();
  changed();
}

// --- a sample's files for a tool on its own page ------------------------------------------
/** What each tool takes from a sample: kinds in the order they are handed over. */
const TAKES = {
  qc: ["short", "long"], flye: ["long"], raven: ["long"], "short-asm": ["short"], hybrid: ["short", "long"],
  "ref-asm": ["short", "long", "assembly", "genbank"], polish: ["assembly", "short"], quality: ["assembly"],
  annotate: ["assembly"], amr: ["assembly"], plasmids: ["assembly"],
  variants: ["short", "long", "assembly", "genbank"], phylo: ["short", "assembly"], pangenome: ["gff3"],
  wga: ["assembly", "genbank"],
};
const KIND_LABEL = { short: "short reads", long: "long reads", assembly: "assembly", genbank: "annotated genome (GenBank)",
  gff3: "annotation (GFF3)" };
/** The kinds of file a tool takes, in the order it is handed them. */
export const takes = (wfId) => TAKES[wfId] || [];
/** The tools that take a file of any of these kinds. */
export const toolsTaking = (kinds) => Object.keys(TAKES).filter((id) => TAKES[id].some((k) => kinds.includes(k)));
/** A sample's files of one kind ([] if it has none), tagged with where they came from (core/results.js). */
export function filesOfKind(s, kind) {
  const tag = (files, stepKey) => tagOrigin(files, { sampleId: s.id, stepKey, kind });
  if (kind === "short" || kind === "long") return tag(s[kind].slice(), null);
  if (kind === "assembly") {
    const a = currentAssembly(s);
    const src = assemblySource(s);
    return a ? tag([a], src === "polished" ? "polish" : src && src !== "added" ? "assemble" : null) : [];
  }
  if (kind === "genbank") {
    const ann = peekStep(s, "annotate");
    const name = doneOk(ann) && Object.keys(ann.outputs).find((k) => k.endsWith(".gbff"));
    return name ? tag([cachedFile(s, "genbank", ann.outputs[name], s.name + ".gbff")], "annotate") : [];
  }
  if (kind === "gff3") {
    const ann = peekStep(s, "annotate");
    const name = doneOk(ann) && Object.keys(ann.outputs).find((k) => k.endsWith(".gff3"));
    return name ? tag([cachedFile(s, "gff3", ann.outputs[name], s.name + ".gff3")], "annotate") : [];
  }
  if (kind === "reference") return s.reference ? tag([s.reference], null) : [];
  if (kind === "added") return s.assembly ? tag([s.assembly], null) : [];
  return [];
}
const ALL_KINDS = ["short", "long", "assembly", "genbank", "gff3", "reference", "added"];
/** Which sample (and step) a file came from: { sampleId, stepKey, kind }, or null. */
export function originOf(f) {
  const o = taggedOrigin(f);
  if (o) return o;
  for (const s of samples) {
    for (const kind of ["short", "long", "reference", "added"]) if (filesOfKind(s, kind).includes(f)) return { sampleId: s.id, stepKey: null, kind };
  }
  return null;
}
/** A sample's file as a result named it ({ name, size, kind }), read from the sample again; null if it is not there now. */
export function fileFor(s, { name, size, kind }) {
  const list = kind ? filesOfKind(s, kind) : ALL_KINDS.flatMap((k) => filesOfKind(s, k));
  return list.find((f) => f.name === name && f.size === size) || (list.length === 1 && list[0].size === size ? list[0] : null);
}
/** The sample file with this name and size, for runs kept before results named their samples. */
export function matchOrigin({ name, size }) {
  for (const s of samples) {
    for (const kind of ALL_KINDS) {
      const f = filesOfKind(s, kind).find((x) => x.name === name && x.size === size);
      if (f) return taggedOrigin(f);
    }
  }
  return null;
}
/** What the samples can give a tool: [{ sample, kind, label, files }]. */
export function sourcesFor(wfId) {
  const out = [];
  for (const s of samples) {
    for (const kind of TAKES[wfId] || []) {
      const files = filesOfKind(s, kind);
      if (files.length) out.push({ sample: s, kind, label: KIND_LABEL[kind], files });
    }
  }
  return out;
}
/** The tools a sample can be opened in, with the files each would get. */
export function toolsFor(s) {
  const has = (k) => filesOfKind(s, k);
  const reads = has("short").length ? has("short") : has("long");
  const asm = has("assembly");
  const out = [];
  const add = (id, files) => { if (files.length) out.push({ id, files }); };
  add("variants", reads);
  add("ref-asm", reads);
  add("qc", reads);
  if (asm.length && has("short").length) add("polish", [...asm, ...has("short")]);
  for (const id of ["quality", "annotate", "amr", "plasmids"]) add(id, asm);
  return out;
}

/** The samples table as TSV. */
export function summaryTsv(list = samples) {
  const head = ["Sample", ...META_FIELDS.map((m) => m.label), "Species", "Assembly length", "Contigs", "N50", "Completeness", "Contamination",
    "AMR genes", "AMR classes", "CDS", "Notes"];
  const rows = list.map((s) => {
    const f = s.facts;
    return [s.name, ...META_FIELDS.map((m) => s.meta?.[m.id]), f.species?.name, f.assembly?.total, f.assembly?.contigs, f.assembly?.n50,
      f.quality?.completeness, f.quality?.contamination,
      f.amr?.genes, f.amr?.classes.join(", "), f.annotation?.cds, (s.notes || "").replace(/\s+/g, " ")].map((x) => (x == null || Number.isNaN(x) ? "" : x));
  });
  return [head, ...rows].map((r) => r.join("\t")).join("\n") + "\n";
}

/** Every result file of these samples, as zip entries: <sample>/<step>/<file>. */
export function exportEntries(list = samples) {
  const out = [{ path: "samples.tsv", blob: new Blob([summaryTsv(list)]) }];
  let amr = false;
  for (const s of list) {
    for (const def of stepDefs(s)) {
      const st = peekStep(s, def.key);
      if (st?.state !== "done" || !st.outputs) continue;
      if (def.key === "amr") amr = true;
      for (const [name, blob] of Object.entries(st.outputs)) out.push({ path: `${s.name}/${def.label.replace(" · ", " - ")}/${name}`, blob }); // plain folder names: some unzip tools choke on others
    }
  }
  if (amr) out.push({ path: "DATA-TERMS.txt", blob: new Blob([DATA_TERMS]) });
  return out;
}
const DATA_TERMS = `Terms of the reference data behind these results

Results in the "Resistance & virulence" folders may come from databases that are free
for academic and other non-commercial use only:

- VFDB (virulence factors), CC BY-NC 4.0. Commercial users: contact VFDB.
  https://www.mgc.ac.cn/VFs/main.htm
- E. coli virulence factors (ecoli_vf): built from VFDB data, same terms.
- CARD (resistance): free for research and academic use at academic, government and
  non-profit institutions; companies need a licence from McMaster University.
  https://card.mcmaster.ca/about

AMRFinderPlus (NCBI), ResFinder and the NCBI resistance gene set carry no such limit.
Which databases were searched is in each sample's amr-combined.tsv. Please cite the
databases you used; the full list is in the app under Help > Licences and references.
`;
/** The open project ({ id, name }) and the others. */
export const projects = store.projects;
