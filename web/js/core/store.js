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
  /** Make `id` the project that opens (the page must be reloaded to show it). */
  open(id) { ls.set("bioscry.project", id); },
  /** Delete a project and everything stored for it. */
  remove(id) {
    const rest = projects.list().filter((p) => p.id !== id);
    ls.set("bioscry.projects", rest.length ? rest : [{ id: "default", name: "My project" }]);
    try { localStorage.removeItem("bioscry.settings." + id); localStorage.removeItem("bioscry.tabs." + id); } catch { /* private mode */ }
    return new Promise((resolve) => {
      const r = indexedDB.deleteDatabase(dbName(id));
      r.onsuccess = r.onerror = r.onblocked = () => resolve();
    });
  },
  settings() { return ls.get("bioscry.settings." + projects.current().id, {}); },
  saveSettings(v) { ls.set("bioscry.settings." + projects.current().id, v); },
};
const DB = dbName(projects.current().id);
/** Files larger than this are not kept (reads; they can be added again). */
export const KEEP_MAX = 512 << 20;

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

/** Every stored sample record, oldest first. */
export async function loadSamples() {
  const d = await db();
  const all = await req(d.transaction("samples").objectStore("samples").getAll());
  return all.filter((r) => !String(r.id).startsWith("tool:")).sort((a, b) => Number(a.id) - Number(b.id));
}
/** The last run of each tool on its own page (records with id "tool:<tool id>"). */
export async function loadTools() {
  const d = await db();
  const all = await req(d.transaction("samples").objectStore("samples").getAll());
  return all.filter((r) => String(r.id).startsWith("tool:"));
}
export const saveSample = (rec) => tx(["samples"], "readwrite", (t) => { t.objectStore("samples").put(rec); });
export const putBlob = (key, blob) => tx(["blobs"], "readwrite", (t) => { t.objectStore("blobs").put(blob, key); });
export async function getBlob(key) {
  const d = await db();
  return req(d.transaction("blobs").objectStore("blobs").get(key));
}
/** Remove the blobs whose key starts with `prefix`. */
export const dropBlobs = (prefix) => tx(["blobs"], "readwrite", (t) => {
  t.objectStore("blobs").delete(IDBKeyRange.bound(prefix, prefix + "￿"));
});
export const dropSample = (id) => tx(["samples", "blobs"], "readwrite", (t) => {
  t.objectStore("samples").delete(id);
  t.objectStore("blobs").delete(IDBKeyRange.bound(id + ":", id + ":￿"));
});
