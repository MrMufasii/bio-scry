// What the workspace keeps between visits (IndexedDB, this browser only): each
// sample's description and the state of its steps in "samples", and files (the
// sample's own and the steps' results) in "blobs".
const DB = "benchtop-workspace";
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
  return all.sort((a, b) => Number(a.id) - Number(b.id));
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
