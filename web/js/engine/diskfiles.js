// The disk file layer inside a tool's WebAssembly filesystem (diskfs.js holds
// the storage itself).
//
// Three things happen here:
//
// 1. A file a tool writes that grows past `diskMin()` moves to a real file in
//    the browser's storage and keeps growing there (spill). Its MEMFS node then
//    holds no bytes at all, so the tool's peak is its own working set, not its
//    output. This covers a tool's temporary files as well as the ones it is
//    asked for: anything it writes in its own filesystem.
// 2. When the run ends, such a file leaves as a reference ({ __disk, size })
//    instead of a byte array, so no copy of it is ever made (takeRef).
// 3. A reference handed to another tool, or back to a driver, becomes a
//    read-only file whose bytes are read as they are asked for (adopt), the way
//    the user's own large input files already are.
//
// The same reader serves plain input Files (lazyNode), so inputs and
// disk-backed files read through one piece of code.
//
// STATUS (10 Dec 2026, docs/native-parity-audit.md): 1 is not connected.
// Nothing calls startDisk, patchFS or spill, so no tool writes to disk yet and
// 2 and 3 never see a reference. Connecting it needs: startDisk in tool-host.js,
// patchFS per instance with the spill check in its write (not in
// expandFileStorage: MEMFS writes into node.contents right after it), takeRef
// before ownedBytes/fileView/sharedView read a node, and every page consumer of
// res.changed (raven, snippy, phylo, qc, refasm, mafft, browser-tools) taking a
// reference. Until then the switch below stays off.

import * as disk from "./diskfs.js";

/** A file reference that stands for bytes on disk. */
export function isRef(d) {
  return !!d && typeof d === "object" && typeof d.__disk === "string";
}

/** Size of a file entry, whether it is bytes or a reference. */
export function sizeOf(d) {
  return isRef(d) ? d.size : (d?.length || 0);
}

// The switch. OFF by default (10 Dec 2026): the spill side (patchFS, spill,
// takeRef) is not connected to the tool hosts yet and has never run end to end,
// so the engine keeps the in-memory path it had before this file. It is turned
// on only by ?disk=1 on the page or localStorage "bio.diskFiles" = "1"; tool
// hosts get it from their own URL (tools.js: newHost adds ?disk=1), because a
// worker's location is its script's, not the page's. Anything missing (OPFS,
// sync access handles, FileReaderSync, localStorage) leaves it off.
// ?diskmin=<MB> moves the spill threshold, for measuring.
const params = new URLSearchParams(globalThis.location?.search || "");
function switchedOn() {
  if (params.get("disk") === "1") return true;
  if (params.get("disk") === "0") return false;
  try { return globalThis.localStorage?.getItem("bio.diskFiles") === "1"; } catch (_) { return false; }
}
const DISK_OFF = !switchedOn();
const MIN = Math.max(1 << 20, Number(params.get("diskmin") || 0) * (1 << 20) || (64 << 20));
export function diskMin() {
  return MIN;
}
export function diskOff() {
  return DISK_OFF;
}
/** Is the switch on (the layer may still be unavailable here: see diskReady). */
export function diskOn() {
  return !DISK_OFF;
}

/** Start the disk layer for this worker (memoised); resolves to whether it is there. */
export function startDisk(slots = 4) {
  if (DISK_OFF) return Promise.resolve(false);
  return disk.init(slots);
}
export function diskReady() {
  return !DISK_OFF && disk.ready();
}

// --- reading --------------------------------------------------------------

const LAZY_BLOCK = 1 << 20; // the most read ahead at a time
const LAZY_SEEK = 64 << 10; // the first read at a new place
const LAZY_HELD = 16 << 20; // per file: 16 MB at most

/**
 * Place `file` at `path` as a file whose bytes are read on demand, never held
 * whole. Reads that carry on where the last one ended read ahead, doubling up to
 * LAZY_BLOCK; one somewhere else (an index lookup, one record of a database)
 * reads LAZY_SEEK, as the system's page cache does.
 *
 * With `writable`, a write reads the file in and the node becomes an ordinary
 * one (rare: a tool changing a file it was handed). Without it, writing fails,
 * as it did for input files before.
 */
export function lazyNode(FS, path, file, { writable = false } = {}) {
  const node = FS.mknod(path, writable ? 0o100644 : 0o100444, 0);
  node.contents = null;
  node.usedBytes = file.size; // (MEMFS reports the size and seeks from this)
  const reader = new FileReaderSync();
  const slice = (start, end) => new Uint8Array(reader.readAsArrayBuffer(file.slice(start, end)));
  let extents = []; // { start, data }, least recently used first
  let held = 0;
  let nextStart = -1, nextSize = LAZY_SEEK;
  const extentAt = (pos) => {
    for (let i = extents.length - 1; i >= 0; i--) {
      const x = extents[i];
      if (pos >= x.start && pos < x.start + x.data.length) {
        if (i !== extents.length - 1) { extents.splice(i, 1); extents.push(x); }
        return x;
      }
    }
    const start = pos - (pos % LAZY_SEEK);
    const size = start === nextStart ? Math.min(LAZY_BLOCK, nextSize * 2) : LAZY_SEEK;
    let end = Math.min(file.size, start + size);
    for (const x of extents) if (x.start > start && x.start < end) end = x.start; // (extents never overlap)
    const x = { start, data: slice(start, end) };
    nextStart = end; nextSize = size;
    extents.push(x);
    held += x.data.length;
    while (held > LAZY_HELD && extents.length > 1) held -= extents.shift().data.length;
    return x;
  };
  const memfs = node.stream_ops;
  const materialise = () => {
    node.contents = slice(0, file.size);
    node.usedBytes = file.size;
    node.diskRef = null;
    extents = [];
    held = 0;
  };
  node.stream_ops = {
    ...memfs,
    read(stream, buffer, offset, length, position) {
      if (node.contents) return memfs.read(stream, buffer, offset, length, position);
      position = Number(position);
      const end = Math.min(file.size, position + Number(length));
      if (end <= position) return 0;
      const dst = new Uint8Array(buffer.buffer, buffer.byteOffset + Number(offset), end - position);
      if (end - position >= 4 * LAZY_BLOCK) { dst.set(slice(position, end)); return end - position; }
      for (let pos = position; pos < end;) {
        const { start, data } = extentAt(pos);
        const n = Math.min(end, start + data.length) - pos;
        dst.set(data.subarray(pos - start, pos - start + n), pos - position);
        pos += n;
      }
      return end - position;
    },
    write(stream, ...rest) {
      if (!writable) throw new FS.ErrnoError(2);
      if (!node.contents) materialise();
      return memfs.write(stream, ...rest);
    },
    mmap(stream, ...rest) { // rare: give the file its bytes, then map them as MEMFS does
      if (!node.contents) materialise();
      return memfs.mmap(stream, ...rest);
    },
  };
  return node;
}

/** Place a file that lives on disk at `path`, read as the tool asks for it. */
export function adopt(FS, path, ref, file) {
  const node = lazyNode(FS, path, file, { writable: true });
  node.diskRef = ref;
  return node;
}

// --- writing --------------------------------------------------------------

// Bytes handed to a synchronous access handle are copied through this buffer
// first: a tool's own buffer is a view of its (shared) WebAssembly memory, and
// not every browser takes one of those. A copy of a few MB at a time costs
// about as much as a memcpy and nothing in memory.
const STAGE = 4 << 20;
let stage = null;
function staging(n) {
  if (!stage || stage.length < n) stage = new Uint8Array(Math.max(n, STAGE));
  return stage;
}

function writeAt(handle, src, at) {
  for (let n = 0; n < src.length;) {
    const len = Math.min(src.length - n, STAGE);
    const buf = staging(len);
    buf.set(src.subarray(n, n + len));
    const wrote = handle.write(buf.subarray(0, len), { at: at + n });
    if (!(wrote > 0)) throw new Error("could not write to the browser's storage");
    n += wrote;
  }
}

/**
 * Move a file this tool is writing out of memory and onto disk. Returns false
 * where that can't be done (no storage, no free file); the file then grows in
 * memory as before.
 */
export function spill(node, freeArray) {
  if (!diskReady() || node.lent || node.cowShared || node.diskRef || node.spill) return false;
  const slot = disk.take();
  if (!slot) return false;
  try {
    const n = node.usedBytes || 0;
    if (n) writeAt(slot.handle, node.contents.subarray(0, n), 0);
    const old = node.contents;
    node.contents = null;
    node.spill = { slot, cache: null, cacheAt: -1 };
    freeArray?.(old);
    return true;
  } catch (_) {
    disk.release(slot);
    return false;
  }
}

function diskWrite(node, buffer, offset, length, position) {
  if (!length) return 0;
  node.mtime = node.ctime = Date.now();
  writeAt(node.spill.slot.handle, buffer.subarray(offset, offset + length), position);
  node.usedBytes = Math.max(node.usedBytes, position + length);
  node.spill.cacheAt = -1;
  return length;
}

const READ_CACHE = 1 << 20;
function diskRead(node, buffer, offset, length, position) {
  const sp = node.spill;
  const end = Math.min(node.usedBytes, position + length);
  if (end <= position) return 0;
  const want = end - position;
  const dst = buffer.subarray(offset, offset + want);
  if (want >= READ_CACHE) { // a large read goes straight through
    let n = 0;
    while (n < want) {
      const len = Math.min(want - n, STAGE);
      const buf = staging(len);
      const got = sp.slot.handle.read(buf.subarray(0, len), { at: position + n });
      if (!(got > 0)) break;
      dst.set(buf.subarray(0, got), n);
      n += got;
    }
    return n;
  }
  // small reads (a tool reading its own output back record by record) come from
  // a cached block, so they cost one read per megabyte rather than one each
  if (sp.cacheAt < 0 || position < sp.cacheAt || end > sp.cacheAt + (sp.cache?.length || 0)) {
    const start = position - (position % READ_CACHE);
    const size = Math.min(READ_CACHE, node.usedBytes - start);
    const block = new Uint8Array(size);
    const got = sp.slot.handle.read(block, { at: start });
    if (!(got > 0)) return 0;
    sp.cache = got === size ? block : block.subarray(0, got);
    sp.cacheAt = start;
    if (end > sp.cacheAt + sp.cache.length) { // across the block's end: read it plainly
      let n = 0;
      while (n < want) {
        const len = Math.min(want - n, STAGE);
        const buf = staging(len);
        const g = sp.slot.handle.read(buf.subarray(0, len), { at: position + n });
        if (!(g > 0)) break;
        dst.set(buf.subarray(0, g), n);
        n += g;
      }
      return n;
    }
  }
  dst.set(sp.cache.subarray(position - sp.cacheAt, position - sp.cacheAt + want));
  return want;
}

/** Read a spilled file back into memory (for mmap, which needs the bytes). */
function unspill(node) {
  const n = node.usedBytes;
  const bytes = new Uint8Array(n);
  for (let o = 0; o < n;) {
    const got = node.spill.slot.handle.read(bytes.subarray(o, Math.min(n, o + STAGE)), { at: o });
    if (!(got > 0)) break;
    o += got;
  }
  disk.release(node.spill.slot);
  node.spill = null;
  node.contents = bytes;
  node.usedBytes = n;
}

/**
 * Make this tool instance's filesystem able to hold files on disk: its file
 * calls check for a spilled file first, and truncation goes to the real file.
 * One patched operations object serves every file in the instance, so files
 * already open see it too.
 */
export function patchFS(FS) {
  const MEMFS = FS.root.mount.type;
  const ops = MEMFS.stream_ops;
  if (ops.__disk) return;
  const { read, write, mmap } = ops;
  ops.read = (stream, buffer, offset, length, position) =>
    (stream.node.spill ? diskRead(stream.node, buffer, Number(offset), Number(length), Number(position))
      : read(stream, buffer, offset, length, position));
  ops.write = (stream, buffer, offset, length, position, canOwn) =>
    (stream.node.spill ? diskWrite(stream.node, buffer, Number(offset), Number(length), Number(position))
      : write(stream, buffer, offset, length, position, canOwn));
  ops.mmap = (stream, ...rest) => {
    if (stream.node.spill) unspill(stream.node);
    return mmap(stream, ...rest);
  };
  ops.__disk = true;
  const resize = MEMFS.resizeFileStorage;
  MEMFS.resizeFileStorage = (node, newSize) => {
    if (!node.spill) return resize(node, newSize);
    if (node.usedBytes === newSize) return;
    node.spill.slot.handle.truncate(newSize); // (grows with zeros, as a file does)
    node.usedBytes = newSize;
    node.spill.cacheAt = -1;
  };
  const asArray = MEMFS.getFileDataAsTypedArray;
  MEMFS.getFileDataAsTypedArray = (node) => {
    if (node.spill) unspill(node);
    return asArray(node);
  };
}

/**
 * The file at `path` as a reference to bytes on disk, or null when it is an
 * ordinary file in memory. A file this instance spilled is finished here (its
 * handle closed), so that other workers can read it; the instance keeps nothing.
 */
export function takeRef(FS, path) {
  let node;
  try { node = FS.lookupPath(path, { follow: true }).node; } catch (_) { return null; }
  if (node.diskRef) return node.diskRef;
  if (!node.spill) return null;
  const { slot } = node.spill;
  disk.seal(slot);
  const ref = { __disk: slot.name, size: node.usedBytes };
  node.spill = null;
  node.contents = null;
  node.diskRef = ref;
  return ref;
}

/** Every disk file named by these entries, opened for reading (name -> File). */
export async function openRefs(refs) {
  const names = [...new Set(refs.filter(isRef).map((r) => r.__disk))];
  const out = new Map();
  await Promise.all(names.map(async (n) => out.set(n, await disk.fileFor(n))));
  return out;
}

/** Remove a disk file nothing refers to any more. */
export function dropRef(ref) {
  if (isRef(ref)) disk.drop(ref.__disk);
}

export { sweep } from "./diskfs.js";
