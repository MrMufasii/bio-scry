// Reference databases kept in the browser's own storage (the origin private file
// system, OPFS): installed once, then read straight from disk on every run.
//
// A database is a directory of files plus a marker, stored at
// <OPFS>/databases/<name>/. It can be installed from
//   - a folder the user already has (e.g. Bakta's db-light, unpacked), or
//   - a mirror: <base>/manifest.json lists { files: [{ path, size }] }, each file
//     served at <base>/<path> (or <path>.gz / <path>.zst, then decompressed while
//     saving; zstd by the WebAssembly decoder in zstd.js).
// Works on the page and in workers (File objects from OPFS are disk-backed).

const ROOT = "databases";
const MARKER = ".installed.json";

async function rootDir() {
  const opfs = await navigator.storage.getDirectory();
  return opfs.getDirectoryHandle(ROOT, { create: true });
}

async function dirFor(name, create = false) {
  return (await rootDir()).getDirectoryHandle(name, { create });
}

async function subdir(dir, parts, create) {
  for (const p of parts) dir = await dir.getDirectoryHandle(p, { create });
  return dir;
}

/** Install marker ({ files, bytes, source, version?, date }) or null. */
export async function status(name) {
  try {
    const dir = await dirFor(name);
    const f = await (await dir.getFileHandle(MARKER)).getFile();
    return JSON.parse(await f.text());
  } catch {
    return null;
  }
}

/** All files of an installed database: Map(relative path -> File). */
export async function files(name) {
  const out = new Map();
  async function walk(dir, prefix) {
    for await (const [entry, handle] of dir.entries()) {
      if (entry === MARKER || entry.startsWith(".tmp-")) continue;
      if (handle.kind === "directory") await walk(handle, prefix + entry + "/");
      else out.set(prefix + entry, await handle.getFile());
    }
  }
  await walk(await dirFor(name), "");
  return out;
}

export async function remove(name) {
  await (await rootDir()).removeEntry(name, { recursive: true }).catch(() => {});
}

/** Free space the browser grants this site, in bytes (estimate). */
export async function quota() {
  const e = await navigator.storage.estimate();
  return { usage: e.usage || 0, quota: e.quota || 0 };
}

/** Ask the browser not to evict our storage under pressure (may be refused). */
export async function persist() {
  try { return await navigator.storage.persist(); } catch { return false; }
}

async function writeStream(dir, relPath, stream) {
  const parts = relPath.split("/");
  const parent = await subdir(dir, parts.slice(0, -1), true);
  const handle = await parent.getFileHandle(parts.at(-1), { create: true });
  const writable = await handle.createWritable();
  await stream.pipeTo(writable); // closes the writable when done
}

function counting(stream, onBytes) {
  return stream.pipeThrough(new TransformStream({
    transform(chunk, ctl) { onBytes(chunk.byteLength); ctl.enqueue(chunk); },
  }));
}

/**
 * Copy a folder the user picked (<input type=file webkitdirectory>) into storage.
 * `fileList` entries carry webkitRelativePath "db-light/bakta.db"; the top folder
 * name is dropped. `check(paths)` may throw to reject the wrong folder.
 */
export async function installFromFolder(name, fileList, { onProgress, check, version } = {}) {
  const items = [...fileList].map((f) => ({
    file: f,
    path: (f.webkitRelativePath || f.name).split("/").slice(1).join("/") || f.name,
  })).filter((x) => x.path && !x.path.split("/").some((p) => p.startsWith(".")));
  check?.(items.map((x) => x.path));
  const total = items.reduce((s, x) => s + x.file.size, 0);
  await remove(name);
  const dir = await dirFor(name, true);
  let done = 0;
  for (const { file, path } of items) {
    onProgress?.({ done, total, file: path });
    await writeStream(dir, path, counting(file.stream(), (n) => {
      done += n;
      onProgress?.({ done, total, file: path });
    }));
  }
  const marker = { files: items.length, bytes: total, source: "folder", version, date: new Date().toISOString() };
  await writeStream(dir, MARKER, new Blob([JSON.stringify(marker)]).stream());
  return marker;
}

/** Download a database from a mirror (see top of file) into storage. */
export async function installFromUrl(name, base, { onProgress, version } = {}) {
  base = base.replace(/\/$/, "");
  const manifest = await fetch(base + "/manifest.json").then((r) => {
    if (!r.ok) throw new Error(`Database mirror not available (${r.status})`);
    return r.json();
  });
  const total = manifest.files.reduce((s, f) => s + f.size, 0);
  await remove(name);
  const dir = await dirFor(name, true);
  let done = 0;
  for (const f of manifest.files) {
    const url = base + "/" + f.path.split("/").map(encodeURIComponent).join("/") +
      (f.gzip ? ".gz" : f.zstd ? ".zst" : "");
    const resp = await fetch(url);
    if (!resp.ok) throw new Error(`Download failed: ${f.path} (${resp.status})`);
    let body = resp.body;
    if (f.gzip) body = body.pipeThrough(new DecompressionStream("gzip"));
    if (f.zstd) body = body.pipeThrough(await (await import("./zstd.js")).zstdDecompressionStream());
    await writeStream(dir, f.path, counting(body, (n) => {
      done += n;
      onProgress?.({ done, total, file: f.path });
    }));
  }
  const marker = { files: manifest.files.length, bytes: total, source: base,
    version: version || manifest.version, date: new Date().toISOString() };
  await writeStream(dir, MARKER, new Blob([JSON.stringify(marker)]).stream());
  return marker;
}

/**
 * All files a workflow's data needs, by path relative to the data root: the
 * main database (under data.mount, if set) plus its extras (each { name, mount }), an extra's files placed
 * under its mount and replacing whatever the main database has there (e.g. a
 * newer AMRFinderPlus database at amrfinderplus-db/latest).
 */
export async function filesFor(data) {
  let all = await files(data.name);
  // a main database with its own mount (e.g. the AMR workflow's AMRFinderPlus database)
  if (data.mount) all = new Map([...all].map(([p, f]) => [data.mount.replace(/\/$/, "") + "/" + p, f]));
  for (const extra of data.extras || []) {
    const prefix = extra.mount.replace(/\/$/, "") + "/";
    for (const p of [...all.keys()]) if (p.startsWith(prefix)) all.delete(p);
    for (const [p, f] of await files(extra.name)) all.set(prefix + p, f);
  }
  return all;
}
