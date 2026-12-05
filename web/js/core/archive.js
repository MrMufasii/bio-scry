// A project as one file (.bioscry): a plain .zip, uncompressed, holding project.json
// (the samples, their steps, settings, checksums and run record) and every stored
// file. It moves a project to another browser or computer, and is a backup.
import * as store from "./store.js";
import { zip } from "../lib/zip.js";

const FORMAT = "bioscry-project";
const LIMIT = 3.9e9; // the .zip writer's ceiling is 4 GB
const isRead = (key) => /^[^:]+:in:(short|long):/.test(String(key));

/** What saving this project would hold: { bytes, reads, files }. */
export async function measure(id) {
  const { blobs } = await store.dumpProject(id);
  return { files: blobs.length, bytes: blobs.reduce((a, b) => a + b.blob.size, 0), reads: blobs.filter((b) => isRead(b.key)).reduce((a, b) => a + b.blob.size, 0) };
}

/**
 * The project as a .bioscry Blob. Reads are left out when the whole would pass the
 * size limit (or with reads: false): the samples keep their results and list the
 * read files as "to add again".
 * Returns { blob, samples, withoutReads }.
 */
export async function exportProject(p, { reads = true } = {}) {
  const { records, blobs, settings } = await store.dumpProject(p.id);
  const total = blobs.reduce((a, b) => a + b.blob.size, 0);
  const withoutReads = !reads || total > LIMIT;
  const kept = withoutReads ? blobs.filter((b) => !isRead(b.key)) : blobs;
  if (kept.reduce((a, b) => a + b.blob.size, 0) > LIMIT) throw new Error("This project's results are over 4 GB: too large for one file. Export the samples' results as .zip in parts instead.");
  const manifest = { format: FORMAT, version: 1, name: p.name, exported: new Date().toISOString(), origin: "bioscry.app", settings, records,
    files: kept.map((b, i) => ({ key: b.key, path: `files/${String(i + 1).padStart(5, "0")}`, size: b.blob.size, name: b.blob.name || null, modified: b.blob.lastModified ?? null, type: b.blob.type || "" })),
    omitted: blobs.filter((b) => !kept.includes(b)).map((b) => ({ key: b.key, size: b.blob.size })) };
  const entries = [{ path: "project.json", blob: new Blob([JSON.stringify(manifest, null, 1)], { type: "application/json" }) },
    ...kept.map((b, i) => ({ path: manifest.files[i].path, blob: b.blob }))];
  const blob = await zip(entries);
  return { blob: new Blob([blob], { type: "application/x-bioscry" }), samples: records.filter((r) => !String(r.id).startsWith("tool:")).length, withoutReads };
}

/** The entries of an uncompressed .zip, as slices of the file (nothing is copied into memory). */
async function storedEntries(file) {
  const tailSize = Math.min(file.size, 65557);
  const tail = new DataView(await file.slice(file.size - tailSize).arrayBuffer());
  let at = -1;
  for (let i = tail.byteLength - 22; i >= 0; i--) if (tail.getUint32(i, true) === 0x06054b50) { at = i; break; }
  if (at < 0) throw new Error("This is not a Bio-Scry project file.");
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
    if (method !== 0) throw new Error("This file was not saved by Bio-Scry (it is a compressed .zip).");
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

/** What a project file holds, without loading it: { name, exported, samples, bytes, omitted }. */
export async function inspect(file) {
  const entries = await storedEntries(file);
  const json = entries.get("project.json");
  if (!json) throw new Error("This is not a Bio-Scry project file.");
  const manifest = JSON.parse(await json.text());
  if (manifest.format !== FORMAT) throw new Error("This is not a Bio-Scry project file.");
  if (manifest.version > 1) throw new Error("This project file was saved by a newer Bio-Scry. Reload the page to update, then try again.");
  return { manifest, entries, name: manifest.name, exported: manifest.exported, samples: manifest.records.filter((r) => !String(r.id).startsWith("tool:")).length,
    bytes: manifest.files.reduce((a, f) => a + f.size, 0), omitted: manifest.omitted?.length || 0 };
}

/** Make a new project from a project file. Returns { id, name, samples }. */
export async function importProject(file, name) {
  const info = await inspect(file);
  const taken = new Set(store.projects.list().map((p) => p.name));
  let title = (name || info.name || "Imported project").trim();
  for (let i = 2; taken.has(title); i++) title = `${name || info.name} (${i})`;
  const p = store.projects.create(title);
  try {
    const blobs = [];
    for (const f of info.manifest.files) {
      const slice = info.entries.get(f.path);
      if (!slice || slice.size !== f.size) throw new Error("The project file is incomplete: " + f.path + " is missing.");
      blobs.push({ key: f.key, blob: f.name ? new File([slice], f.name, { lastModified: f.modified || 0, type: f.type || "" }) : f.type ? new Blob([slice], { type: f.type }) : slice });
    }
    await store.loadProject(p.id, { records: info.manifest.records, blobs, settings: info.manifest.settings });
  } catch (err) {
    await store.projects.remove(p.id);
    throw err;
  }
  return { id: p.id, name: title, samples: info.samples };
}
