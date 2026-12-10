// Tool files kept on disk instead of in memory, through the Origin Private File
// System (OPFS).
//
// A tool's files live in its WebAssembly filesystem, which is memory: a 4 GB BAM
// cost 4 GB of RAM, and it stayed there for as long as any later step might read
// it. Here a file that grows past a threshold moves to a real file in the
// browser's own storage and stays there, as it would natively.
//
// Writing uses a FileSystemSyncAccessHandle: synchronous, so a tool's write call
// (which arrives from WebAssembly with no chance to await) can be served on the
// spot. Those handles exist only in a worker, and the handle locks its file while
// it is open, so a file is *read* back the way the user's own input files already
// are (tools.js: lazyFile): through its Blob with FileReaderSync, which has no
// lock and lets every tool host read the same file at once.
//
// Everything here is best-effort. Where OPFS, synchronous access handles or
// FileReaderSync are missing - the page's own thread always, and any browser
// without them - ready() stays false and callers keep their in-memory path
// unchanged.
//
// Files are named "<random>-<n>" in one folder, so a name identifies a file
// across workers. They are removed when the engine is done with them
// (tools.js), and leftovers from a session that crashed are swept at page load.

const ON_PAGE = typeof document !== "undefined";
const ROOT = "scratch";
const SWEEP_AGE_MS = 6 * 3600 * 1000; // leftovers older than this are not in use

const tag = Math.random().toString(36).slice(2, 8);
let made = 0;
let dirP = null;
let probed = null;
let on = false;
let slotsWanted = 0;
const slots = []; // free { name, handle }
let topping = 0;
const blobs = new Map(); // name -> File (disk-backed; opened once per worker)

function root() {
  if (!dirP) {
    dirP = navigator.storage.getDirectory()
      .then((d) => d.getDirectoryHandle(ROOT, { create: true }));
    dirP.catch(() => { dirP = null; });
  }
  return dirP;
}

/** Can files live on disk here? (false until init() has said so). */
export function ready() {
  return on;
}

/**
 * Probe once: OPFS, a synchronous access handle and FileReaderSync, in a worker.
 * Resolves to whether files can live on disk.
 */
export function init(want = 0) {
  if (!probed) {
    probed = (async () => {
      if (ON_PAGE || typeof FileReaderSync !== "function" ||
          typeof navigator === "undefined" || typeof navigator.storage?.getDirectory !== "function") return false;
      const name = tag + "-probe";
      try {
        const dir = await root();
        const fh = await dir.getFileHandle(name, { create: true });
        if (typeof fh.createSyncAccessHandle !== "function") throw new Error("no sync access handles");
        const h = await fh.createSyncAccessHandle();
        h.write(Uint8Array.of(1, 2, 3), { at: 0 });
        h.flush();
        h.close();
        await dir.removeEntry(name).catch(() => {});
        on = true;
        return true;
      } catch (_) {
        try { (await root()).removeEntry(name).catch(() => {}); } catch (_2) { /* no OPFS */ }
        return false;
      }
    })();
  }
  return probed.then((ok) => {
    if (ok && want) reserve(want);
    return ok;
  });
}

/**
 * Keep `n` empty files open and ready, so that a tool's write - which cannot
 * wait - finds one the moment a file grows large enough to move to disk.
 */
export async function reserve(n) {
  slotsWanted = Math.max(slotsWanted, n);
  while (on && slots.length + topping < slotsWanted) {
    topping++;
    try {
      const dir = await root();
      const name = `${tag}-${++made}`;
      const fh = await dir.getFileHandle(name, { create: true });
      slots.push({ name, handle: await fh.createSyncAccessHandle() });
    } catch (_) {
      on = false; // (out of quota, or storage went away)
    } finally {
      topping--;
    }
  }
}

/** A file ready to be written, or null (the caller then stays in memory). */
export function take() {
  const slot = slots.pop() || null;
  if (slot) {
    try { slot.handle.truncate(0); } catch (_) { return null; }
  }
  if (on && slotsWanted) reserve(slotsWanted); // (topped up in the background)
  return slot;
}

/** Give back a slot nothing was written to. */
export function release(slot) {
  if (!slot) return;
  try { slot.handle.truncate(0); slots.push(slot); } catch (_) { /* gone */ }
}

/** Finish a file: its bytes are on disk and its name now stands for it. */
export function seal(slot) {
  try { slot.handle.flush(); } catch (_) { /* closed already */ }
  try { slot.handle.close(); } catch (_) { /* closed already */ }
}

/** The file behind a sealed name, to read from (disk-backed; not read into memory). */
export async function fileFor(name) {
  if (blobs.has(name)) return blobs.get(name);
  const file = await (await (await root()).getFileHandle(name)).getFile();
  blobs.set(name, file);
  return file;
}

/** Forget this worker's handle on a name (its File is reopened if it is needed again). */
export function forget(name) {
  blobs.delete(name);
}

/** Remove a file nothing refers to any more. */
export async function drop(name) {
  blobs.delete(name);
  try { await (await root()).removeEntry(name); } catch (_) { /* gone, or no OPFS */ }
}

/** Leftovers from a session that ended without clearing up. Safe on the page. */
export async function sweep() {
  if (typeof navigator === "undefined" || typeof navigator.storage?.getDirectory !== "function") return;
  try {
    const dir = await root();
    const old = Date.now() - SWEEP_AGE_MS;
    for await (const [name, handle] of dir.entries()) {
      if (handle.kind !== "file") continue;
      const f = await handle.getFile().catch(() => null);
      if (f && f.lastModified < old) await dir.removeEntry(name).catch(() => {});
    }
  } catch (_) { /* no OPFS here, or a file is in use */ }
}
