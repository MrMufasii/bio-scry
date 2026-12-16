// A project as one file (.bioscry): a plain .zip, uncompressed, holding project.json
// (the samples, their steps, the library, the saved results, the settings, the open tabs and
// what each result was made with) and every stored file. It moves a project to another
// browser or computer, and is a backup.
//
// What goes in is the user's choice (PARTS below): inputs, results, references and
// databases, intermediate files. Anything the browser never kept — a read file too large
// to store — cannot be put in: it is listed by name under "missing", in the manifest, in
// the dialog before saving and again when the file is read.
//
// Writing: the file is written straight to disk, entry by entry (lib/zipstream.js), so a
// project of any size costs a few megabytes of memory. Reading: the entries are slices of
// the file on disk, so nothing is copied into memory there either.
import * as store from "./store.js";
import { zip } from "../lib/zip.js";
import { writeZip } from "../lib/zipstream.js";
import { BRAND } from "./brand.js";
import * as pipes from "./pipelines.js";

const FORMAT = "bioscry-project";
const VERSION = 2;
const LIMIT = 3.9e9; // the .zip writer's ceiling is 4 GB

/** The parts of a project a person can leave out when saving it. */
export const PARTS = [
  { id: "inputs", label: "Input files", hint: "The reads and assemblies the samples were given, and the files given to a tool" },
  { id: "results", label: "Results", hint: "What every finished step and tool run produced" },
  { id: "refs", label: "Reference genomes and databases", hint: "Reference genomes added to a sample or used to compare variants" },
  { id: "extras", label: "Intermediate files", hint: "Logs and working files kept beside the results" },
];
/** What is ticked when nothing has been chosen before: everything, so the file shows what you saw. */
export const DEFAULT_INCLUDE = { inputs: true, results: true, refs: true, extras: true };
const EXTRA_RE = /\.(log|err|stderr|stdout)$/i;

/**
 * Which part a stored file belongs to. "core" is the project itself (the sequence
 * library, alignments, traces, cloning plans): always saved, never a choice.
 */
export function partOf(key) {
  const k = String(key);
  if (/^(seq|aln|trc|asm):/.test(k)) return "core";
  if (k.startsWith("vcmp:")) return /:(fa|gff)$/.test(k) ? "refs" : "results";
  const tool = /^(?:tool|res):[^:]*:(in|out):(.*)$/.exec(k);
  if (tool) return tool[1] === "in" ? "inputs" : EXTRA_RE.test(tool[2]) ? "extras" : "results";
  const m = /^[^:]+:(in|out):(.*)$/.exec(k);
  if (m) {
    if (m[1] === "in") return m[2].startsWith("reference:") ? "refs" : "inputs";
    return EXTRA_RE.test(m[2]) ? "extras" : "results";
  }
  return "core";
}
/** Whether a stored file is saved, given the ticked parts. */
export function isIncluded(key, include = DEFAULT_INCLUDE) {
  const part = partOf(key);
  return part === "core" || include[part] !== false;
}

const isSample = (rec) => !store.isOther(rec.id);
const isTool = (rec) => String(rec.id).startsWith("tool:");
const PREFIX_RES = "res:";
const isResult = (rec) => String(rec.id).startsWith(PREFIX_RES);

/**
 * What this project holds that was never kept in the browser, named file by file:
 * [{ what, where, name, size, why }].
 */
export function missingOf(records, keys = null) {
  const have = keys && new Set(keys.map(String));
  const out = [];
  for (const rec of records) {
    if (isSample(rec)) {
      for (const f of rec.files || []) {
        if (f.kept === false) out.push({ what: "input", where: rec.name, name: f.name, size: f.size || 0, why: "too large to keep in the browser" });
        else if (have && !have.has(`${rec.id}:in:${f.kind}:${f.name}`)) out.push({ what: "input", where: rec.name, name: f.name, size: f.size || 0, why: "not in this browser's storage any more" });
      }
      for (const [slot, st] of Object.entries(rec.steps || {})) {
        for (const f of st.tooBig || []) out.push({ what: "result", where: `${rec.name} · ${slot.split(":")[0]}`, name: f.name, size: f.size || 0, why: "too large to keep in the browser" });
      }
    } else if (isTool(rec) || isResult(rec)) {
      const where = isResult(rec) ? rec.name || rec.tool : rec.id.slice(5);
      for (const f of rec.inputs || []) {
        // (an input that came from a sample or another result is not a copy: it is there)
        if (f.kept === false && !f.sampleId && !f.resultId) out.push({ what: "input", where, name: f.name, size: f.size || 0, why: "too large to keep in the browser" });
      }
      for (const f of rec.tooBig || []) out.push({ what: "result", where, name: f.name, size: f.size || 0, why: "too large to keep in the browser" });
    }
  }
  return out;
}

/** What each result was made with, for the manifest. `programs(wfId, settings)` is optional. */
export function toolsOf(records, programs = null) {
  const out = [];
  const ask = (wf, values) => { try { return programs?.(wf, values) || []; } catch { return []; } };
  for (const rec of records) {
    if (isSample(rec)) {
      const hist = rec.history || [];
      for (const [slot, st] of Object.entries(rec.steps || {})) {
        const key = slot.split(":")[0];
        const last = hist.filter((h) => h.key === key).at(-1) || null;
        const wf = slot.startsWith("assemble:") ? slot.slice("assemble:".length) : last?.wf || key;
        out.push({ where: rec.name, step: last?.label || key, wf, at: last?.at || null,
          seconds: st.seconds ?? last?.seconds ?? null, ok: !!st.ok, settings: st.values || null, programs: ask(wf, st.values) });
      }
    } else if (isTool(rec)) {
      const wf = rec.id.slice(5);
      out.push({ where: wf, step: "tool page", wf, at: null, seconds: rec.seconds ?? null, ok: !!rec.ok, settings: rec.values || null, programs: ask(wf, rec.values) });
    } else if (isResult(rec)) {
      const wf = rec.tool === "compare" ? "phylo" : rec.tool;
      out.push({ where: rec.name, step: "result", wf, at: rec.when || null, seconds: rec.seconds ?? null, ok: rec.ok !== false, settings: rec.values || null, programs: ask(wf, rec.values) });
    }
  }
  return out;
}

/**
 * Everything stored for a project, its pipelines brought up to date: a copy it carries of a
 * pipeline kept in this browser is the pipeline as it is now.
 */
async function dumpOf(id) {
  const dump = await store.dumpProject(id);
  return { ...dump, settings: freshCarried(dump.settings, store.pipelines.list()) };
}
/** The project settings with each carried copy replaced by the library's version of it. */
export function freshCarried(settings, library) {
  if (!settings?.pipelines?.length) return settings || {};
  return { ...settings, pipelines: settings.pipelines.map((p) => (p.local ? p : pipes.copyOf(library.find((x) => x.id === p.id) || p))) };
}

/**
 * The pipelines a project file carries, taken into this browser (core/pipelines.js adopt), and
 * its settings and records pointing at them under the ids they have here. `withLocal`: the
 * file's own pipelines too, and each sample given the file's default pipeline by name (when the
 * samples join another project, whose default is its own).
 * Returns { settings, records, added: [names] }.
 */
export function takePipelines({ settings = {}, records = [] }, { from, withLocal = false, library = store.pipelines.list(), save = (l) => store.pipelines.save(l) } = {}) {
  const migrated = pipes.migrate(settings || {}).settings;
  const { library: lib, map, added } = pipes.adopt(library, migrated.pipelines || [], { from, withLocal });
  if (added.length) save(lib);
  const to = (id) => (id && map[id]) || id || null;
  const fileDefault = migrated.pipeline && migrated.pipeline !== pipes.DEFAULT_ID ? to(migrated.pipeline) : null;
  const out = { ...migrated };
  if (out.pipeline) out.pipeline = to(out.pipeline);
  if (out.pipelines) {
    out.pipelines = out.pipelines.map((p) => (map[p.id] && !p.local ? { ...pipes.copyOf(lib.find((x) => x.id === map[p.id])) } : p));
  }
  const recs = records.map((r) => {
    if (store.isOther(r.id)) return r;
    const own = to(r.pipelineId);
    const id = own || (withLocal ? fileDefault : null);
    return id === (r.pipelineId || null) ? r : { ...r, pipelineId: id };
  });
  return { settings: out, records: recs, added };
}

/** What saving this project would hold, part by part: for the dialog before it is written. */
export async function plan(id) {
  const dump = await dumpOf(id);
  const size = (f) => (f.blob?.size || 0);
  const parts = PARTS.map((p) => {
    const mine = dump.blobs.filter((b) => partOf(b.key) === p.id);
    return { ...p, files: mine.length, bytes: mine.reduce((a, b) => a + size(b), 0) };
  });
  const core = dump.blobs.filter((b) => partOf(b.key) === "core");
  return { dump, parts, core: { files: core.length, bytes: core.reduce((a, b) => a + size(b), 0) },
    samples: dump.records.filter(isSample).length,
    missing: missingOf(dump.records, dump.blobs.map((b) => b.key)) };
}

/** The bytes of the chosen parts (project.json is small beside them). */
export const sizeOf = (plan, include) => plan.core.bytes + plan.parts.filter((p) => include[p.id] !== false).reduce((a, p) => a + p.bytes, 0);
export const LIMIT_BYTES = LIMIT;

/**
 * The manifest and the entries to write, from a dump of the project's storage.
 * Nothing is read here: the entries hold the stored files as they are.
 */
export function pack(dump, { name, include = DEFAULT_INCLUDE, programs = null, app = {} } = {}) {
  const kept = dump.blobs.filter((b) => isIncluded(b.key, include));
  const left = dump.blobs.filter((b) => !isIncluded(b.key, include));
  const bytes = kept.reduce((a, b) => a + b.blob.size, 0);
  if (bytes > LIMIT) throw new Error("This is over 4 GB: too large for one file. Leave a part out, or export the results as .zip in parts instead.");
  const files = kept.map((b, i) => ({ key: b.key, part: partOf(b.key), path: `files/${String(i + 1).padStart(5, "0")}`,
    size: b.blob.size, name: b.blob.name || null, modified: b.blob.lastModified ?? null, type: b.blob.type || "" }));
  const manifest = {
    format: FORMAT, version: VERSION, name, exported: new Date().toISOString(), origin: BRAND.site || BRAND.name,
    app: { name: BRAND.name, version: app.version || null, agent: app.agent || null },
    include: Object.fromEntries(PARTS.map((p) => [p.id, include[p.id] !== false])),
    parts: PARTS.map((p) => {
      const mine = files.filter((f) => f.part === p.id);
      return { id: p.id, label: p.label, included: include[p.id] !== false, files: mine.length, bytes: mine.reduce((a, f) => a + f.size, 0) };
    }),
    totals: { files: files.length, bytes, samples: dump.records.filter(isSample).length },
    settings: dump.settings || {}, prefs: dump.prefs || {}, records: dump.records,
    tools: toolsOf(dump.records, programs),
    files,
    excluded: left.map((b) => ({ key: b.key, part: partOf(b.key), size: b.blob.size })),
    missing: missingOf(dump.records, dump.blobs.map((b) => b.key)),
  };
  const entries = [{ path: "project.json", blob: new Blob([JSON.stringify(manifest, null, 1)], { type: "application/json" }) },
    ...kept.map((b, i) => ({ path: files[i].path, blob: b.blob }))];
  return { manifest, entries, bytes };
}

/** The file name a project is saved under. */
export const fileNameFor = (name) => String(name || "project").replace(/[^\w.-]+/g, "_") + "." + BRAND.ext;

/**
 * Write the project to a file the user picks, one entry at a time. Falls back to a plain
 * download where the browser has no file picker (Firefox, Safari).
 * Returns { manifest, bytes, how: "file" | "download", name }.
 */
export async function save(p, { include = DEFAULT_INCLUDE, programs = null, app = {}, onProgress = null, dump = null } = {}) {
  const data = dump || (await dumpOf(p.id));
  const { manifest, entries, bytes } = pack(data, { name: p.name, include, programs, app });
  const name = fileNameFor(p.name);
  let handle = null;
  if (globalThis.showSaveFilePicker) {
    try {
      handle = await showSaveFilePicker({ suggestedName: name,
        types: [{ description: "Project file", accept: { "application/x-bioscry": ["." + BRAND.ext] } }] });
    } catch (err) {
      if (err?.name === "AbortError") return null; // the user closed the picker
      handle = null; // no picker here after all: fall back to a download
    }
  }
  if (handle) {
    const writable = await handle.createWritable();
    try {
      await writeZip(writable, entries, { onBytes: (n) => onProgress?.(n, bytes) });
      await writable.close();
    } catch (err) {
      try { await writable.abort(); } catch { /* already gone */ }
      throw err;
    }
    return { manifest, bytes, how: "file", name: handle.name || name };
  }
  const blob = new Blob([await zip(entries)], { type: "application/x-bioscry" });
  return { manifest, bytes, how: "download", name, blob };
}

/** The entries of an uncompressed .zip, as slices of the file (nothing is copied into memory). */
async function storedEntries(file) {
  const tailSize = Math.min(file.size, 65557);
  const tail = new DataView(await file.slice(file.size - tailSize).arrayBuffer());
  let at = -1;
  for (let i = tail.byteLength - 22; i >= 0; i--) if (tail.getUint32(i, true) === 0x06054b50) { at = i; break; }
  if (at < 0) throw new Error("This is not a project file.");
  const count = tail.getUint16(at + 10, true), size = tail.getUint32(at + 12, true), offset = tail.getUint32(at + 16, true);
  const cd = new DataView(await file.slice(offset, offset + size).arrayBuffer());
  const dec = new TextDecoder();
  const out = new Map();
  let p = 0;
  for (let i = 0; i < count; i++) {
    if (cd.getUint32(p, true) !== 0x02014b50) throw new Error("The project file is damaged.");
    const method = cd.getUint16(p + 10, true), bytes = cd.getUint32(p + 24, true);
    const n = cd.getUint16(p + 28, true), extra = cd.getUint16(p + 30, true), comment = cd.getUint16(p + 32, true), local = cd.getUint32(p + 42, true);
    const name = dec.decode(new Uint8Array(cd.buffer, p + 46, n));
    if (method !== 0) throw new Error("This is a compressed .zip, not a project file.");
    out.set(name, { local, bytes });
    p += 46 + n + extra + comment;
  }
  for (const [name, e] of out) {
    const head = new DataView(await file.slice(e.local, e.local + 30).arrayBuffer());
    const start = e.local + 30 + head.getUint16(26, true) + head.getUint16(28, true);
    out.set(name, file.slice(start, start + e.bytes));
  }
  return out;
}

/**
 * What a project file holds, without loading it, and what it does not:
 * { manifest, entries, name, exported, samples, bytes, missing, left, damaged }.
 * `missing`: never kept when it was saved. `left`: left out by choice.
 * `damaged`: listed in the manifest but not in the file.
 */
export async function inspect(file) {
  const entries = await storedEntries(file);
  const json = entries.get("project.json");
  if (!json) throw new Error("This is not a project file.");
  let manifest;
  try { manifest = JSON.parse(await json.text()); } catch { throw new Error("The project file is damaged: its list of contents cannot be read."); }
  if (manifest.format !== FORMAT) throw new Error("This is not a project file.");
  if (!Array.isArray(manifest.records) || !Array.isArray(manifest.files)) throw new Error("The project file is damaged: its list of contents is incomplete.");
  if (manifest.version > VERSION) throw new Error("This project file was saved by a newer version. Reload the page to update, then try again.");
  const damaged = manifest.files.filter((f) => { const e = entries.get(f.path); return !e || e.size !== f.size; })
    .map((f) => ({ key: f.key, name: f.name || f.key, size: f.size }));
  const left = manifest.version >= 2 ? (manifest.excluded || []) : (manifest.omitted || []).map((o) => ({ ...o, part: partOf(o.key) }));
  return { manifest, entries, name: manifest.name, exported: manifest.exported,
    samples: manifest.totals?.samples ?? manifest.records.filter(isSample).length,
    bytes: manifest.files.reduce((a, f) => a + f.size, 0),
    missing: manifest.missing || missingOf(manifest.records, manifest.files.map((f) => f.key)),
    left, damaged, tools: manifest.tools || [] };
}

/** The stored files of a project file, as [{ key, blob }] (slices, not copies). */
export function storedFiles(info) {
  const out = [];
  for (const f of info.manifest.files) {
    const slice = info.entries.get(f.path);
    if (!slice || slice.size !== f.size) continue; // reported as damaged by inspect()
    out.push({ key: f.key, blob: f.name ? new File([slice], f.name, { lastModified: f.modified || 0, type: f.type || "" })
      : f.type ? new Blob([slice], { type: f.type }) : slice });
  }
  return out;
}

/** A project name not already in use. */
function freeName(want) {
  const taken = new Set(store.projects.list().map((p) => p.name));
  let title = (want || "Imported project").trim() || "Imported project";
  for (let i = 2; taken.has(title); i++) title = `${want} (${i})`;
  return title;
}

/**
 * Read a project file into a new project of its own. Nothing that is already here is
 * touched. Returns { id, name, samples, missing, left, damaged }.
 */
export async function importProject(file, name) {
  const info = await inspect(file);
  const title = freeName(name || info.name);
  const p = store.projects.create(title);
  try {
    // its pipelines: those not known here are added to this browser's; one known under the same id with other contents is kept beside it
    const { settings, records, added } = takePipelines({ settings: info.manifest.settings, records: info.manifest.records }, { from: title });
    info.pipelines = added;
    await store.loadProject(p.id, { records, blobs: storedFiles(info),
      settings, prefs: info.manifest.prefs });
  } catch (err) {
    await store.projects.remove(p.id);
    throw err;
  }
  return { id: p.id, name: title, samples: info.samples, missing: info.missing, left: info.left, damaged: info.damaged, pipelines: info.pipelines || [] };
}

/**
 * Add a project file's samples and library to a project that is already here, giving them
 * new ids so nothing of the project's own is overwritten. The open tabs, the settings and
 * a tool's last run (an older file's) stay as they are; what was left as it was is listed
 * in `kept`. Saved results come along, pointing at their samples' new ids.
 * Returns { id, samples, renamed, kept, missing, left, damaged }.
 */
export async function mergeInto(id, file) {
  const info = await inspect(file);
  const here = await store.dumpProject(id);
  const took = takePipelines({ settings: info.manifest.settings, records: info.manifest.records }, { from: info.name || "the file", withLocal: true });
  const { records, blobs, kept } = remapForMerge({ records: took.records, blobs: storedFiles(info) },
    { ids: here.records.map((r) => String(r.id)), keys: here.blobs.map((b) => String(b.key)) });
  // the files first, then the records that show them: if it stops half way (no room left),
  // the project looks as it did, with no sample pointing at files that are not there
  try { await store.loadProject(id, { records: [], blobs }); } catch (err) {
    for (const b of blobs) await store.dropBlob(b.key).catch(() => {});
    throw err;
  }
  await store.loadProject(id, { records, blobs: [] });
  return { id, samples: records.filter(isSample).length, kept, missing: info.missing, left: info.left, damaged: info.damaged, pipelines: took.added };
}

/**
 * New ids for what comes out of a project file, so that adding it to a project that is
 * already here overwrites nothing of its own. `here` is { ids, keys } of that project.
 * Returns { records, blobs, kept } ("kept": what was left as it was, in words).
 */
export function remapForMerge({ records: incoming, blobs: files }, here) {
  const hereIds = new Set(here.ids || []);
  const hereKeys = new Set(here.keys || []);
  let next = Math.max(0, ...(here.ids || []).filter((x) => !store.isOther(x)).map((x) => Number(x) || 0)) + 1;
  let mint = Date.now();
  const map = new Map(); // old id -> new id
  const records = [];
  const kept = [];
  const results = [];
  for (const rec of incoming) {
    const old = String(rec.id);
    if (isResult(rec)) { results.push(rec); continue; } // (below, once the samples have their new ids)
    if (isTool(rec)) { if (hereIds.has(old)) { kept.push(`the last run of ${old.slice(5)}`); continue; } records.push(rec); continue; }
    if (isSample(rec)) {
      const to = String(next++);
      map.set(old, to);
      records.push({ ...rec, id: to, name: rec.name });
      continue;
    }
    if (!hereIds.has(old)) { records.push(rec); continue; }
    const to = `${old.split(":")[0]}:${(mint++).toString(36)}`;
    map.set(old, to);
    records.push({ ...rec, id: to });
  }
  // a result: a new id if its own is taken, its files under that id, its samples' new ids
  const rebase = new Map(); // the prefix its files are under -> the new one
  const resId = new Map();
  for (const rec of results) {
    const old = String(rec.id);
    const to = hereIds.has(old) ? `res:${(mint++).toString(36)}` : old;
    resId.set(old, to);
    rebase.set(String(rec.base || old), to);
  }
  for (const rec of results) {
    const sid = (x) => (x == null ? x : map.get(String(x)) || String(x));
    const { base, ...rest } = rec;
    records.push({ ...rest, id: resId.get(String(rec.id)), sampleIds: (rec.sampleIds || []).map(sid),
      inputs: (rec.inputs || []).map((i) => ({ ...i, ...(i.sampleId != null ? { sampleId: sid(i.sampleId) } : {}),
        ...(i.resultId ? { resultId: resId.get(String(i.resultId)) || i.resultId } : {}) })) });
  }
  const blobs = [];
  for (const b of files) {
    const key = String(b.key);
    if (key.startsWith("vcmp:")) {
      if (hereKeys.has(key)) { if (key === "vcmp:index") kept.push("the list of compared variants"); continue; }
      blobs.push(b);
      continue;
    }
    const owned = key.split(":").slice(0, 2).join(":");
    if (rebase.has(owned)) { blobs.push({ key: rebase.get(owned) + key.slice(owned.length), blob: b.blob }); continue; }
    if (key.startsWith("tool:")) { if (hereIds.has(owned)) continue; blobs.push(b); continue; }
    // "<sample id>:in:…" or "<library id>/…" (a library id holds a colon of its own)
    const lib = /^((?:seq|aln|trc|asm):[^/]+)\//.exec(key);
    const owner = lib ? lib[1] : key.slice(0, key.indexOf(":"));
    const to = map.get(owner);
    blobs.push(to ? { key: to + key.slice(owner.length), blob: b.blob } : b);
  }
  return { records, blobs, kept };
}

/** What saving this project would hold: { bytes, files } (kept for the samples page). */
export async function measure(id) {
  const { blobs } = await store.dumpProject(id);
  return { files: blobs.length, bytes: blobs.reduce((a, b) => a + b.blob.size, 0) };
}
