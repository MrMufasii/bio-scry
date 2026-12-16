// The project's sequence library: plasmids, primers, genes and proteins, the
// alignments made from them, and sets of Sanger traces. Samples (reads and
// assemblies) live in core/project.js; this is everything a person draws, edits or
// aligns by hand.
//
// Each kind is one record in the same store as the samples, told apart by its id:
// "seq:" a sequence, "aln:" an alignment, "trc:" a set of traces. A record holds
// what a list needs to show (name, size, folder, features); the letters themselves
// and any files are blobs beside it.
import * as store from "./store.js";
import { toGenbank, fromGenbank } from "../lib/seqio.js";
import * as undo from "./undo.js";

export const sequences = [];
export const alignments = [];
export const traceSets = [];

const listeners = new Set();
export function subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); }
let quiet = false;
export function changed() { if (!quiet) for (const fn of listeners) fn(); }

let counter = Date.now();
const newId = (prefix) => `${prefix}:${(counter++).toString(36)}`;
const now = () => new Date().toISOString();

const seqCache = new Map(); // id -> the letters, once read
const rowsCache = new Map(); // alignment id -> its rows

/** A sequence's letters (read from storage the first time). */
export async function lettersOf(rec) {
  if (seqCache.has(rec.id)) return seqCache.get(rec.id);
  const blob = await store.getBlob(`${rec.id}/seq`);
  const text = blob ? await blob.text() : "";
  seqCache.set(rec.id, text);
  return text;
}
/** A sequence record with its letters, ready to edit (lib/seqio.js shape). */
export async function fullSequence(rec) {
  return { ...rec, seq: await lettersOf(rec) };
}

const summary = (rec) => ({ id: rec.id, kind: "sequence", name: rec.name, type: rec.type || "dna",
  circular: !!rec.circular, description: rec.description || "", length: rec.length ?? (rec.seq || "").length,
  features: rec.features || [], folder: rec.folder || "", tags: rec.tags || [], origin: rec.origin || "",
  construction: rec.construction || null,
  created: rec.created || now(), modified: rec.modified || now() });

/** Add a sequence to the library. `rec` is a lib/seqio.js record. */
export async function addSequence(rec, { folder = "", origin = "", tags = [], construction = null } = {}) {
  const id = newId("seq");
  const letters = String(rec.seq || "").toUpperCase();
  const row = summary({ ...rec, id, length: letters.length, folder, origin, tags, construction: construction || rec.construction || null });
  seqCache.set(id, letters);
  await store.putBlob(`${id}/seq`, new Blob([letters], { type: "text/plain" }));
  await store.saveSample(row);
  sequences.push(row);
  changed();
  return row;
}

/**
 * Add several sequences as one step, which Undo takes back together: a designed set of
 * primers, or a product and the primers that make it. `label` is what Undo says it does.
 * Returns the rows added.
 */
export async function addSequences(list, { label = "add to the library", ...opts } = {}) {
  const rows = [];
  for (const rec of list) rows.push(await addSequence(rec, opts));
  if (!rows.length) return rows;
  let gone = false;
  const take = () => {
    for (const row of rows) {
      const i = sequences.indexOf(row);
      if (i >= 0) sequences.splice(i, 1);
      store.hide(row.id);
    }
    changed();
  };
  const back = () => {
    for (const row of rows) if (!sequences.includes(row)) { store.unhide(row.id); sequences.push(row); }
    changed();
  };
  undo.push({ label,
    undo: take,
    redo: back,
    drop: () => {
      if (gone) return;
      gone = true;
      for (const row of rows) {
        if (sequences.includes(row)) continue;
        store.drop(row.id).catch((err) => console.warn("not deleted:", err));
      }
    } });
  return rows;
}

/** Change a sequence: any of its details, and its letters and features together. */
export async function updateSequence(id, patch) {
  const row = sequences.find((s) => s.id === id);
  if (!row) return null;
  // a change of name, folder, tags or description can be undone here; the editor keeps
  // its own undo for the letters and features
  const DETAILS = ["name", "folder", "tags", "description"];
  if (patch.seq == null && Object.keys(patch).every((k) => DETAILS.includes(k))) {
    const was = Object.fromEntries(Object.keys(patch).map((k) => [k, row[k]]));
    if (Object.keys(patch).some((k) => JSON.stringify(was[k] ?? "") !== JSON.stringify(patch[k] ?? ""))) {
      undo.push({ label: "name" in patch ? "rename sequence" : "folder" in patch ? "move to a folder" : "edit sequence details",
        undo: () => updateSequence(id, was), redo: () => updateSequence(id, patch) });
    }
  }
  if (patch.seq != null) {
    const letters = String(patch.seq).toUpperCase();
    seqCache.set(id, letters);
    await store.putBlob(`${id}/seq`, new Blob([letters], { type: "text/plain" }));
    row.length = letters.length;
  }
  for (const k of ["name", "type", "circular", "description", "features", "folder", "tags", "origin", "construction"]) {
    if (patch[k] !== undefined) row[k] = patch[k];
  }
  row.modified = now();
  await store.saveSample(row);
  changed();
  return row;
}

/**
 * Take a record out of one of the lists. Its stored data stays, out of sight
 * (store.hide), until it leaves the undo stack: Undo puts the same row back.
 */
function removeUndoably(list, id, label) {
  const i = list.findIndex((s) => s.id === id);
  if (i < 0) return;
  const row = list[i];
  list.splice(i, 1);
  store.hide(id);
  changed();
  let gone = false;
  const out = () => { const k = list.indexOf(row); if (k >= 0) { list.splice(k, 1); store.hide(id); changed(); } };
  undo.push({ label,
    undo: () => { if (gone || list.includes(row)) return; store.unhide(id); list.splice(Math.min(i, list.length), 0, row); changed(); },
    redo: out,
    drop: () => { if (gone || list.includes(row)) return; gone = true; store.drop(id).catch((err) => console.warn("not deleted:", err)); } });
}

export async function removeSequence(id, label = "delete sequence") {
  seqCache.delete(id);
  removeUndoably(sequences, id, label);
}

/** A copy, with "copy" added to its name. */
export async function duplicateSequence(id, name = "") {
  const row = sequences.find((s) => s.id === id);
  if (!row) return null;
  const full = await fullSequence(row);
  return addSequence({ ...full, name: name || nextName(`${row.name} copy`) }, { folder: row.folder, origin: `copy of ${row.name}` });
}

/** A name not already in the library (adds 2, 3, ... when it is). */
export function nextName(base) {
  const taken = new Set(sequences.map((s) => s.name));
  if (!taken.has(base)) return base;
  for (let i = 2; ; i++) if (!taken.has(`${base} ${i}`)) return `${base} ${i}`;
}

/** The folders in use, with how many sequences are in each. */
export function folders() {
  const by = new Map();
  for (const s of sequences) by.set(s.folder || "", (by.get(s.folder || "") || 0) + 1);
  return [...by].map(([name, count]) => ({ name, count })).sort((a, b) => (a.name === "" ? -1 : b.name === "" ? 1 : a.name.localeCompare(b.name)));
}

/** Sequences whose name, description, folder, tags or feature names match every word typed. */
export function findSequences(query) {
  const words = String(query || "").toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return sequences.slice();
  return sequences.filter((s) => {
    const text = `${s.name} ${s.description} ${s.folder} ${(s.tags || []).join(" ")} ${s.type} ${s.circular ? "circular plasmid" : "linear"} ${(s.features || []).map((f) => `${f.name} ${f.type}`).join(" ")}`.toLowerCase();
    return words.every((w) => text.includes(w));
  });
}

// --- alignments --------------------------------------------------------------------------
/** Store an alignment: rows of { name, seq } (aligned, with gaps). */
export async function addAlignment({ name, rows, kind = "dna", method = "", note = "" }) {
  const id = newId("aln");
  const fasta = rows.map((r) => `>${r.name}\n${(r.seq.match(/.{1,70}/g) || []).join("\n")}\n`).join("");
  const row = { id, kind: "alignment", name, type: kind, method, note, rows: rows.length,
    columns: Math.max(0, ...rows.map((r) => r.seq.length)), names: rows.map((r) => r.name), created: now(), modified: now() };
  rowsCache.set(id, rows);
  await store.putBlob(`${id}/aln.fasta`, new Blob([fasta], { type: "text/plain" }));
  await store.saveSample(row);
  alignments.push(row);
  changed();
  return row;
}
/** An alignment's rows. */
export async function rowsOf(rec) {
  if (rowsCache.has(rec.id)) return rowsCache.get(rec.id);
  const blob = await store.getBlob(`${rec.id}/aln.fasta`);
  const rows = [];
  if (blob) {
    for (const part of (await blob.text()).split(">").slice(1)) {
      const nl = part.indexOf("\n");
      rows.push({ name: part.slice(0, nl).trim(), seq: part.slice(nl + 1).replace(/\s+/g, "").toUpperCase() });
    }
  }
  rowsCache.set(rec.id, rows);
  return rows;
}
export async function removeAlignment(id) {
  rowsCache.delete(id);
  removeUndoably(alignments, id, "delete alignment");
}

// --- Sanger traces -----------------------------------------------------------------------
/** Keep a set of trace files (.ab1) together, as one sequencing run of a sample. */
export async function addTraces(files, { name = "", reference = null } = {}) {
  const id = newId("trc");
  const list = [];
  for (const f of files) {
    await store.putBlob(`${id}/${f.name}`, f);
    list.push({ name: f.name, size: f.size });
  }
  const row = { id, kind: "traces", name: name || (files.length === 1 ? files[0].name.replace(/\.ab1$/i, "") : `${files.length} traces`),
    files: list, reference, created: now(), modified: now() };
  await store.saveSample(row);
  traceSets.push(row);
  changed();
  return row;
}
export const traceFile = (rec, name) => store.getBlob(`${rec.id}/${name}`);
export async function updateTraces(id, patch) {
  const row = traceSets.find((t) => t.id === id);
  if (!row) return null;
  if (Object.keys(patch).length === 1 && "name" in patch && patch.name !== row.name) {
    const was = row.name;
    undo.push({ label: "rename traces", undo: () => updateTraces(id, { name: was }), redo: () => updateTraces(id, patch) });
  }
  Object.assign(row, patch, { modified: now() });
  await store.saveSample(row);
  changed();
  return row;
}
export async function removeTraces(id) {
  removeUndoably(traceSets, id, "delete traces");
}

// --- loading and export ------------------------------------------------------------------
export async function restore() {
  quiet = true;
  try {
    const [seqs, alns, trcs] = await Promise.all([store.loadRecords("seq:"), store.loadRecords("aln:"), store.loadRecords("trc:")]);
    const by = (a, b) => String(a.created || "").localeCompare(String(b.created || "")) || String(a.id).localeCompare(String(b.id));
    sequences.push(...seqs.sort(by));
    alignments.push(...alns.sort(by));
    traceSets.push(...trcs.sort(by));
  } finally { quiet = false; }
  changed();
}

/** The library as entries for a .zip (core/project.js exports samples the same way). */
export async function exportEntries() {
  const out = [];
  for (const s of sequences) {
    const full = await fullSequence(s);
    const dir = s.folder ? `Library/${s.folder.replace(/[/\\]+/g, "-")}` : "Library";
    out.push({ path: `${dir}/${safe(s.name)}.gb`, blob: new Blob([toGenbank(full)], { type: "text/plain" }) });
  }
  for (const a of alignments) {
    const blob = await store.getBlob(`${a.id}/aln.fasta`);
    if (blob) out.push({ path: `Library/Alignments/${safe(a.name)}.fasta`, blob });
  }
  for (const t of traceSets) {
    for (const f of t.files) {
      const blob = await store.getBlob(`${t.id}/${f.name}`);
      if (blob) out.push({ path: `Library/Traces/${safe(t.name)}/${f.name}`, blob });
    }
  }
  return out;
}
const safe = (name) => String(name || "unnamed").replace(/[^\w.() -]+/g, "_").slice(0, 80);

/** Read GenBank or FASTA text into the library, returning the rows added. */
export async function importGenbankText(text, { folder = "", origin = "" } = {}) {
  const recs = fromGenbank(text);
  const added = [];
  for (const r of recs) added.push(await addSequence({ ...r, name: nextName(r.name) }, { folder, origin }));
  return added;
}
