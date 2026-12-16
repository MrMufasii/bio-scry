// Saved results: every finished run of a tool on its own page, and of the core-genome
// tree on the Compare page, kept as a record of its own ("res:<uid>") with the project
// (core/store.js). A result knows what it was made from: the samples its inputs came
// from (by id, never a copy of their files), the loose files it was given, the tool, the
// settings and when it ran.
//
// What is stored: the record, the outputs (under "<base>:out:<name>"), and loose inputs
// small enough to keep (store.keepMax(), "<base>:in:<name>"). An input that came from a
// sample, or from another result, is a reference only: it is read from there again when
// needed. Listing results reads records only, never files.
//
// The part above the line "stored" is plain data and is tested in Node (core/test).
import * as store from "./store.js";
import * as undo from "./undo.js";

export const PREFIX = "res:";

// --- where a file came from ------------------------------------------------------------------
// The files handed over from a sample (the picker on a tool page, the Start page, "Open in
// tool") are tagged with their sample and step, so a run made from them names its samples.
const origins = new WeakMap(); // File -> { sampleId, stepKey, kind } or { resultId, outName }
/** Tag files with where they came from (returns the files). */
export function tagOrigin(files, origin) {
  for (const f of files || []) if (f && typeof f === "object") origins.set(f, origin);
  return files;
}
/** Where a file came from, or null. */
export const originOf = (f) => (f && typeof f === "object" && origins.get(f)) || null;

// --- names ------------------------------------------------------------------------------------
/** A new id: short, no colon (blob keys are "<id>:out:<name>"). */
export const newUid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
export const uidOf = (rec) => String(rec.id).slice(PREFIX.length);
/** The prefix the record's files are stored under (a result moved from an older version keeps its old one). */
export const baseOf = (rec) => rec.base || rec.id;
export const outKey = (rec, name) => `${baseOf(rec)}:out:${name}`;
export const inKey = (rec, name) => `${baseOf(rec)}:in:${name}`;

const stem = (name) => String(name).replace(/\.gz$/i, "").replace(/\.[^.]+$/, "");
const listed = (labels) => (labels.length <= 1 ? labels.join("") : labels.length <= 3 ? `${labels.slice(0, -1).join(", ")} and ${labels.at(-1)}`
  : `${labels[0]}, ${labels[1]} and ${labels.length - 2} more`);

/**
 * The name a result gets: the tool's name and what it was made from.
 * "Core-genome tree · 5 samples", "Compare genomes · mg1655, draft and 2 more", "Read QC · reads.fastq.gz".
 * `inputs`: [{ name, sampleId? }]; `sampleName(id)`: the sample's name, or null if it is gone.
 */
export function defaultName(toolName, inputs = [], sampleName = () => null) {
  const ids = [...new Set(inputs.filter((i) => i.sampleId).map((i) => i.sampleId))];
  const loose = inputs.filter((i) => !i.sampleId);
  if (!inputs.length) return toolName;
  if (!loose.length && ids.length >= 3) return `${toolName} · ${ids.length} samples`;
  const labels = [...ids.map((id) => sampleName(id) || "removed sample"),
    ...(loose.length === 1 && !ids.length ? [loose[0].name] : loose.map((i) => stem(i.name)))];
  return `${toolName} · ${listed([...new Set(labels)])}`;
}

/** A short date: "4 Dec, 14:05" (this year), "4 Dec 2025" (before); "earlier" when it is not known. */
export function shortDate(t, now = Date.now(), seconds = false) {
  if (!t) return "earlier";
  const d = new Date(t);
  const thisYear = d.getFullYear() === new Date(now).getFullYear();
  return thisYear || seconds ? d.toLocaleString("en-GB", { day: "numeric", month: "short", ...(thisYear ? {} : { year: "numeric" }),
    hour: "2-digit", minute: "2-digit", ...(seconds ? { second: "2-digit" } : {}) })
    : d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
}

/** The name to show: with the date when another result has the same name (to the second if need be). */
export function displayName(rec, all = [], now = Date.now()) {
  const twins = all.filter((r) => r !== rec && r.id !== rec.id && r.name === rec.name);
  if (!twins.length) return rec.name;
  const close = twins.some((r) => shortDate(r.when, now) === shortDate(rec.when, now));
  return `${rec.name} (${shortDate(rec.when, now, close && !!rec.when)})`;
}

/** Newest first (a result whose date is not known last). */
export const newestFirst = (list) => list.slice().sort((a, b) => (b.when || 0) - (a.when || 0) || String(b.id).localeCompare(String(a.id)));

/** The most recent result of these tools that finished well, or null. */
export function latest(list, tools) {
  const want = [].concat(tools);
  return newestFirst(list).find((r) => want.includes(r.tool) && r.ok !== false && (r.outputs || []).length) || null;
}

/** The results a sample is part of, newest first. */
export const usedIn = (list, sampleId) => newestFirst(list.filter((r) => (r.sampleIds || []).includes(String(sampleId))));

/** What a result was made from: [{ sampleId, name, removed }] then [{ file }] (loose files, by name). */
export function madeFrom(rec, sampleName = () => null) {
  const out = (rec.sampleIds || []).map((id) => { const n = sampleName(id); return { sampleId: id, name: n || "(removed sample)", removed: !n }; });
  for (const i of rec.inputs || []) if (!i.sampleId) out.push({ file: i.name });
  return out;
}

/**
 * The record of a finished run, and the files to store with it: { rec, blobs: [{ key, blob }] }.
 *   inputs   the files it ran on; origins[i] is where inputs[i] came from (or null)
 *   outputs  { name: Blob }; one over `keepMax` is named in tooBig, not stored
 */
export function makeRecord({ uid = newUid(), tool, toolName, when = Date.now(), inputs = [], origins: from = [], outputs = {},
  keepMax = Infinity, ok = true, seconds = 0, snap = null, values = {}, sampleName = () => null, name = null }) {
  const id = PREFIX + uid;
  const rec = { id, tool, toolName, when, name: "", sampleIds: [], inputs: [], outputs: [], tooBig: [], ok, seconds, snap, values, bytes: 0 };
  const blobs = [];
  inputs.forEach((f, i) => {
    const o = from[i] || null;
    if (o?.sampleId != null) {
      rec.inputs.push({ name: f.name, size: f.size, kept: false, sampleId: String(o.sampleId), stepKey: o.stepKey || null, kind: o.kind || null });
      if (!rec.sampleIds.includes(String(o.sampleId))) rec.sampleIds.push(String(o.sampleId));
    } else if (o?.resultId) {
      rec.inputs.push({ name: f.name, size: f.size, kept: false, resultId: o.resultId, outName: o.outName });
    } else {
      const kept = f.size <= keepMax;
      rec.inputs.push({ name: f.name, size: f.size, kept });
      if (kept) blobs.push({ key: `${id}:in:${f.name}`, blob: f });
    }
  });
  for (const [n, blob] of Object.entries(outputs || {})) {
    if (blob.size > keepMax) { rec.tooBig.push({ name: n, size: blob.size }); continue; }
    blobs.push({ key: `${id}:out:${n}`, blob });
    rec.outputs.push(n);
  }
  rec.bytes = blobs.reduce((a, b) => a + (b.blob.size || 0), 0);
  rec.name = name || defaultName(toolName, rec.inputs, sampleName);
  return { rec, blobs };
}

/**
 * A tool's last run as kept by an older version ("tool:<tool id>") as a result. Its files stay
 * where they are (base: the old id): nothing is copied. `match(input)` finds the sample an
 * input came from by its name and size ({ sampleId, stepKey, kind } or null).
 */
export function migrate(old, { uid = newUid(), toolName, match = () => null, sampleName = () => null, bytes = 0 }) {
  const tool = String(old.id).slice("tool:".length);
  const inputs = (old.inputs || []).map((i) => {
    const o = match(i);
    return o ? { ...i, sampleId: String(o.sampleId), stepKey: o.stepKey || null, kind: o.kind || null } : { ...i };
  });
  const sampleIds = [...new Set(inputs.filter((i) => i.sampleId).map((i) => i.sampleId))];
  return { id: PREFIX + uid, base: old.id, tool, toolName, when: old.when || null, name: defaultName(toolName, inputs, sampleName),
    sampleIds, inputs, outputs: old.outputs || [], tooBig: old.tooBig || [], ok: old.ok !== false, seconds: old.seconds || 0,
    snap: old.snap ?? null, values: old.values || {}, bytes, migrated: true };
}

// --- stored ----------------------------------------------------------------------------------------
/** The project's results, in no particular order (see newestFirst). Records only. */
export const list = [];
export const get = (id) => list.find((r) => r.id === id || uidOf(r) === id) || null;

const listeners = new Set();
/** Called (no arguments) when a result is added, renamed or removed. */
export function subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); }
function changed() { for (const fn of listeners) { try { fn(); } catch (err) { console.warn(err); } } }

/**
 * Read the project's results (records only), first turning an older version's tool runs into
 * results. `toolName(id)`, `match(input)` and `sampleName(id)` name them.
 */
export async function load({ toolName = (id) => id, match = () => null, sampleName = () => null } = {}) {
  try {
    for (const old of await store.loadRecords("tool:")) {
      let bytes = 0;
      for (const n of old.outputs || []) bytes += (await store.getBlob(`${old.id}:out:${n}`))?.size || 0;
      for (const i of old.inputs || []) if (i.kept) bytes += (await store.getBlob(`${old.id}:in:${i.name}`))?.size || 0;
      const rec = migrate(old, { toolName: toolName(String(old.id).slice(5)), match, sampleName, bytes });
      await store.replaceRecord(old.id, rec); // (the old record goes; its files stay, under rec.base)
    }
  } catch (err) { console.warn("older tool runs not moved to results:", err); }
  let recs = [];
  try { recs = await store.loadRecords(PREFIX); } catch (err) { console.warn("results not read:", err); }
  list.splice(0, list.length, ...recs);
  changed();
  return list;
}

/**
 * Keep a finished run as a result. Takes what makeRecord takes. The record is in the list at
 * once (so its tab can open); `done` resolves when its files are stored. If they cannot be
 * (no room left), it is taken out again and `done` rejects.
 */
export function add(args) {
  const { rec, blobs } = makeRecord({ keepMax: store.keepMax(), ...args });
  list.push(rec);
  changed();
  const done = (async () => {
    try {
      for (const b of blobs) await store.putBlob(b.key, b.blob);
      await store.saveSample(rec);
    } catch (err) {
      const i = list.indexOf(rec);
      if (i >= 0) list.splice(i, 1);
      changed();
      await store.dropResult(rec.id).catch(() => {});
      throw err;
    }
    return rec;
  })();
  return { rec, done };
}

/** The stored files of a result's outputs: { name: Blob } (the ones that were kept). */
export async function outputsOf(rec) {
  const out = {};
  for (const n of rec.outputs || []) {
    const b = await store.getBlob(outKey(rec, n));
    if (b) out[n] = b;
  }
  return out;
}

/** Rename a result (undoable). */
export function rename(rec, name) {
  name = String(name || "").trim();
  if (!name || name === rec.name || !list.includes(rec)) return;
  const was = rec.name;
  const put = (n) => { rec.name = n; store.saveSample(rec).catch((err) => console.warn("result not saved:", err)); changed(); };
  put(name);
  undo.push({ label: "rename result", undo: () => put(was), redo: () => put(name) });
}

/**
 * Remove results (undoable). Until the undo entry is gone their files stay stored, out of
 * sight (store.hide); then, or when the project next opens, they are deleted.
 */
export function remove(recs) {
  recs = recs.filter((r) => list.includes(r));
  if (!recs.length) return null;
  let gone = false;
  const take = () => {
    for (const r of recs) { store.hide(r.id); const i = list.indexOf(r); if (i >= 0) list.splice(i, 1); }
    changed();
  };
  // (recorded before it is done: an undone delete of the same result, dropped from the redo
  // list by this new entry, must still see it in the list and leave its files alone)
  const entry = undo.push({
    label: recs.length === 1 ? "delete result" : `delete ${recs.length} results`,
    undo: () => { for (const r of recs) { store.unhide(r.id); if (!list.includes(r)) list.push(r); } changed(); },
    redo: take,
    drop: () => {
      if (gone || recs.some((r) => list.includes(r))) return;
      gone = true;
      for (const r of recs) store.drop(r.id).catch((err) => console.warn("result not deleted:", err));
    },
  });
  take();
  return entry;
}
