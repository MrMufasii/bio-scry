// What the workspace keeps between visits (IndexedDB, this browser only): each
// sample's description and the state of its steps in "samples", and files (the
// sample's own and the steps' results) in "blobs".
// Projects: each has its own database; the list and the open one are in localStorage.
const ls = {
  get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* private mode */ } },
};
const dbName = (id) => (id === "default" ? "bioscry-workspace" : "bioscry-workspace-" + id);
export const projects = {
  list() { const l = ls.get("bioscry.projects", null); return l?.length ? l : [{ id: "default", name: "My project" }]; },
  current() { const l = projects.list(); return l.find((p) => p.id === ls.get("bioscry.project", "default")) || l[0]; },
  create(name) {
    const p = { id: Date.now().toString(36), name };
    ls.set("bioscry.projects", [...projects.list(), p]);
    return p;
  },
  rename(id, name) { ls.set("bioscry.projects", projects.list().map((p) => (p.id === id ? { ...p, name } : p))); },
  /** True if a project with this id is in the list. */
  has(id) { return projects.list().some((p) => p.id === id); },
  /** Make `id` the project that opens (the page must be reloaded to show it). */
  open(id) { ls.set("bioscry.project", id); },
  /** Delete a project and everything stored for it. */
  remove(id) {
    const rest = projects.list().filter((p) => p.id !== id);
    ls.set("bioscry.projects", rest.length ? rest : [{ id: "default", name: "My project" }]);
    try {
      localStorage.removeItem("bioscry.settings." + id);
      localStorage.removeItem("bioscry.hidden." + id);
      for (const k of PREF_KEYS) localStorage.removeItem(`bioscry.${k}.${id}`);
    } catch { /* private mode */ }
    return new Promise((resolve) => {
      const r = indexedDB.deleteDatabase(dbName(id));
      r.onsuccess = r.onerror = r.onblocked = () => resolve();
    });
  },
  settings() { return ls.get("bioscry.settings." + projects.current().id, {}); },
  saveSettings(v) { ls.set("bioscry.settings." + projects.current().id, v); },
};
const DB = dbName(projects.current().id);
// What belongs to one project besides its database: the open tabs and the split, the
// genome documents' place and bookmarks, the pages last used, the variant list's view
// and the figure settings. They are saved with the project file so a colleague opens it as it was left.
export const PREF_KEYS = ["tabs", "genome", "recent", "vcmp", "figure"];
/** The small per-project settings kept outside the database. */
export function projectPrefs(id) {
  const out = {};
  for (const k of PREF_KEYS) { const v = ls.get(`bioscry.${k}.${id}`, null); if (v != null) out[k] = v; }
  return out;
}
/** Put those settings back (used when a project file is read). */
export function setProjectPrefs(id, prefs) {
  for (const k of PREF_KEYS) if (prefs && prefs[k] != null) ls.set(`bioscry.${k}.${id}`, prefs[k]);
}
/** Files larger than this are not kept unless the sample is set to keep a copy. */
export const KEEP_MAX = 512 << 20;
const KEEP_MIN = 64 << 20, KEEP_TOP = 32e9;
/** The size above which a file is not kept, as the user has set it. */
export function keepMax() {
  const v = Number(ls.get("bioscry.keepmax", KEEP_MAX));
  return Number.isFinite(v) && v > 0 ? Math.min(KEEP_TOP, Math.max(KEEP_MIN, v)) : KEEP_MAX;
}
/** Change that size (bytes). */
export function setKeepMax(bytes) { ls.set("bioscry.keepmax", Math.min(KEEP_TOP, Math.max(KEEP_MIN, Number(bytes) || KEEP_MAX))); }

// The lab's own pipelines (core/pipelines.js): kept in this browser for every project, like the
// size limit above, not in a project's database. (A project carries a copy of those it uses.)
let pipeCache = null;
export const pipelines = {
  /** Every saved pipeline, as stored. */
  list() { pipeCache ||= ls.get("bioscry.pipelines", []); return Array.isArray(pipeCache) ? pipeCache : []; },
  save(list) { pipeCache = list.slice(); ls.set("bioscry.pipelines", pipeCache); },
};
// (another tab of this browser changed them)
globalThis.addEventListener?.("storage", (e) => { if (e.key === "bioscry.pipelines") pipeCache = null; });

let dbp = null;
function db() {
  dbp ||= new Promise((resolve, reject) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => {
      r.result.createObjectStore("samples", { keyPath: "id" });
      r.result.createObjectStore("blobs");
    };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
  return dbp;
}
async function tx(stores, mode, fn) {
  const d = await db();
  return new Promise((resolve, reject) => {
    const t = d.transaction(stores, mode);
    let out;
    t.oncomplete = () => resolve(out);
    t.onerror = t.onabort = () => reject(t.error);
    out = fn(t);
  });
}
const req = (r) => new Promise((resolve, reject) => { r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });

// Records that are not samples share the store, told apart by their id's prefix:
// "res:" (a saved result, core/results.js), "tool:" (a tool's last run, as an older
// version kept it: moved to a result when the project opens), "seq:" (a sequence in the
// library), "aln:" (an alignment), "trc:" (a set of Sanger traces), "asm:" (a cloning plan).
export const OTHER = ["res:", "tool:", "seq:", "aln:", "trc:", "asm:"];
export const isOther = (id) => OTHER.some((p) => String(id).startsWith(p));
/** The records whose id starts with `prefix` ("seq:", "aln:", ...). */
export async function loadRecords(prefix) {
  await purgeHidden();
  const d = await db();
  return req(d.transaction("samples").objectStore("samples").getAll(IDBKeyRange.bound(prefix, prefix + "\uffff")));
}
export const dropRecord = (id) => tx(["samples", "blobs"], "readwrite", (t) => {
  t.objectStore("samples").delete(id);
  t.objectStore("blobs").delete(IDBKeyRange.bound(id + "/", id + "/\uffff"));
});
/** Delete a result and its files (stored under its id, or the older id it was moved from: rec.base). */
export async function dropResult(id) {
  const d = await db();
  const rec = await req(d.transaction("samples").objectStore("samples").get(id));
  await tx(["samples", "blobs"], "readwrite", (t) => {
    t.objectStore("samples").delete(id);
    for (const p of new Set([id, rec?.base].filter(Boolean))) t.objectStore("blobs").delete(IDBKeyRange.bound(p + ":", p + ":\uffff"));
  });
}
/** Put a record in place of another, in one go (the other's files are left as they are). */
export const replaceRecord = (oldId, rec) => tx(["samples"], "readwrite", (t) => {
  t.objectStore("samples").delete(oldId);
  t.objectStore("samples").put(rec);
});

/** Every stored sample record, oldest first. */
export async function loadSamples() {
  await purgeHidden();
  const d = await db();
  const all = await req(d.transaction("samples").objectStore("samples").getAll());
  return all.filter((r) => !isOther(r.id)).sort((a, b) => Number(a.id) - Number(b.id));
}
export const saveSample = (rec) => tx(["samples"], "readwrite", (t) => { t.objectStore("samples").put(rec); });
export const putBlob = (key, blob) => tx(["blobs"], "readwrite", (t) => { t.objectStore("blobs").put(blob, key); });
export async function getBlob(key) {
  const d = await db();
  return req(d.transaction("blobs").objectStore("blobs").get(key));
}
/** Remove one blob. */
export const dropBlob = (key) => tx(["blobs"], "readwrite", (t) => { t.objectStore("blobs").delete(key); });
/** Remove the blobs whose key starts with `prefix`. */
export const dropBlobs = (prefix) => tx(["blobs"], "readwrite", (t) => {
  t.objectStore("blobs").delete(IDBKeyRange.bound(prefix, prefix + "￿"));
});
// --- a whole project, for saving to a file and reading one back (core/archive.js) ---------
function openProjectDb(id) {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open(dbName(id), 1);
    r.onupgradeneeded = () => {
      r.result.createObjectStore("samples", { keyPath: "id" });
      r.result.createObjectStore("blobs");
    };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}
/** Everything stored for a project: its records, and each stored file's key and size. */
export async function dumpProject(id) {
  const d = await openProjectDb(id);
  try {
    // (leaving out what was removed but is still kept for Undo)
    const gone = hiddenOf(id);
    const all = await req(d.transaction("samples").objectStore("samples").getAll());
    // (a removed result's files may be under the older id it was moved from)
    const goneKeys = [...gone, ...all.filter((r) => gone.includes(r.id) && r.base).map((r) => r.base)];
    const kept = (key) => !goneKeys.some((x) => String(key).startsWith(x + ":") || String(key).startsWith(x + "/"));
    const records = all.filter((r) => !gone.includes(r.id));
    const keys = (await req(d.transaction("blobs").objectStore("blobs").getAllKeys())).filter(kept);
    const blobs = [];
    for (const key of keys) {
      const blob = await req(d.transaction("blobs").objectStore("blobs").get(key));
      if (blob) blobs.push({ key, blob });
    }
    return { records, blobs, settings: ls.get("bioscry.settings." + id, {}), prefs: projectPrefs(id) };
  } finally { d.close(); }
}
/** Fill a (new) project's storage from records and [{ key, blob }]. */
export async function loadProject(id, { records, blobs, settings, prefs }) {
  const d = await openProjectDb(id);
  try {
    const put = (name, fn) => new Promise((resolve, reject) => {
      const t = d.transaction([name], "readwrite");
      t.oncomplete = () => resolve();
      t.onerror = t.onabort = () => reject(t.error);
      fn(t.objectStore(name));
    });
    await put("samples", (os) => { for (const r of records) os.put(r); });
    for (const { key, blob } of blobs) await put("blobs", (os) => os.put(blob, key));
    if (settings) ls.set("bioscry.settings." + id, settings);
    if (prefs) setProjectPrefs(id, prefs);
  } finally { d.close(); }
}

export const dropSample = (id) => tx(["samples", "blobs"], "readwrite", (t) => {
  t.objectStore("samples").delete(id);
  t.objectStore("blobs").delete(IDBKeyRange.bound(id + ":", id + ":￿"));
});

// --- removed, but kept for a while so Undo can put it back (core/undo.js) -------------------
// A removed sample or library record stays stored, listed here, until drop() deletes
// it. Whatever is still listed when the project next opens is deleted then.
const hiddenKey = (pid) => "bioscry.hidden." + pid;
const hiddenOf = (pid) => ls.get(hiddenKey(pid), []);
/** Keep a removed sample or record in storage, out of sight. */
export function hide(id) {
  const pid = projects.current().id;
  const list = hiddenOf(pid);
  if (!list.includes(id)) ls.set(hiddenKey(pid), [...list, id]);
}
/** Put a hidden sample or record back in sight (Undo). */
export function unhide(id) {
  const pid = projects.current().id;
  ls.set(hiddenKey(pid), hiddenOf(pid).filter((x) => x !== id));
}
/** Delete a hidden sample or record for good. */
export async function drop(id) {
  await (String(id).startsWith("res:") ? dropResult(id) : isOther(id) ? dropRecord(id) : dropSample(id));
  unhide(id);
}
let purged = null;
function purgeHidden() {
  purged ||= (async () => {
    for (const id of hiddenOf(projects.current().id)) await drop(id).catch((err) => console.warn("not deleted:", id, err));
  })();
  return purged;
}
