// Python bytecode made ahead of time, for the Pythons of pyenv.js. Its own module
// (not pyenv.js) so that the page (pool.js) can fetch packs without loading Pyodide.
const ROOT = new URL("../../", import.meta.url).href; // web/

/**
 * Python compiles every module it imports, at every start: Pyodide writes no
 * bytecode cache (sys.dont_write_bytecode), and it would be gone with the worker
 * anyway. About 1 s for numpy, pandas and Biopython alone, again in every helper.
 * Bytecode made ahead of time (tools/web/pyc-pack.mjs, from stage.sh: X.pyc.pack
 * beside a package zip X.zip, holding the driver's own modules and those of the
 * Pyodide packages it imports) is read from here instead: the tree
 * sys.pycache_prefix names (/pyc/<folder of the .py>/<name>.cpython-314.pyc).
 * Each .pyc carries the hash of its source (checked-hash, PEP 552): Python uses
 * it only while the source beside it is the same, else compiles the source as
 * before, so the code that runs is the same either way. The pack stays a Blob
 * (WORKERFS): a file is read when imported, nothing is copied into this
 * worker's memory beforehand. A Blob passed to another worker is the same data,
 * not a copy (pool.js gives its helpers one).
 * Pack: uint32 (little-endian) length of a JSON index [[path, size], ...], the
 * index, then the files' bytes in its order. No pack (404): nothing changes.
 * @returns {Promise<Blob[]>}
 */
export async function bytecodePacks(packages) {
  const packs = await Promise.all(packages.map(async (p) => {
    try {
      const r = await fetch(ROOT + p.url.replace(/\.zip$/, ".pyc.pack"));
      return r.ok ? await r.blob() : null;
    } catch { return null; }
  }));
  return packs.filter(Boolean);
}

/** The files of bytecode packs, for WORKERFS: [{ name, data: Blob }]. */
export async function packFiles(packs) {
  const all = await Promise.all(packs.map(async (blob) => {
    try {
      const n = new DataView(await blob.slice(0, 4).arrayBuffer()).getUint32(0, true);
      let at = 4 + n;
      return JSON.parse(await blob.slice(4, at).text()).map(([name, size]) => {
        const data = blob.slice(at, at + size);
        at += size;
        return { name, data };
      });
    } catch { return []; } // (a broken pack: Python compiles as before)
  }));
  const seen = new Set(); // (the first pack's copy of a file: one node per path)
  return all.flat().filter((f) => !seen.has(f.name) && seen.add(f.name));
}
