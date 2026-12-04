// Mount an installed database (browser storage, see datastore.js) read-only into a
// Pyodide file system, as WORKERFS with read-ahead. Used by bakta-worker.js and by
// Bakta's helper Pythons (their split hmmsearch jobs read the HMM files at /db).
import * as datastore from "./datastore.js";

/**
 * Read-ahead for WORKERFS (files read from the browser's storage on demand).
 * WORKERFS reads each request with one synchronous Blob read; HMMER streams the
 * 1 GB Pfam database in small requests, so per-request cost dominated (minutes
 * instead of seconds). Cache one window per file: sequential reads grow it up to
 * 8 MB, random reads (SQLite pages) use 64 KB.
 */
export function addReadAhead(WORKERFS) {
  if (WORKERFS.stream_ops.read._readAhead) return;
  const MIN = 64 << 10;
  const MAX = 8 << 20;
  const read = WORKERFS.stream_ops.read;
  WORKERFS.stream_ops.read = function (stream, buffer, offset, length, position) {
    const node = stream.node;
    if (position >= node.size) return 0;
    const c = node.readAhead;
    if (c && position >= c.start && position + length <= c.start + c.data.length) {
      buffer.set(c.data.subarray(position - c.start, position - c.start + length), offset);
      return length;
    }
    if (length >= MAX) return read.call(this, stream, buffer, offset, length, position);
    const sequential = c && position >= c.start && position <= c.start + c.data.length;
    const win = Math.max(length, sequential ? Math.min(MAX, c.win * 2) : MIN);
    const end = Math.min(node.size, position + win);
    const data = new Uint8Array(WORKERFS.reader.readAsArrayBuffer(node.contents.slice(position, end)));
    node.readAhead = { start: position, data, win };
    const n = Math.min(length, data.length);
    buffer.set(data.subarray(0, n), offset);
    return n;
  };
  WORKERFS.stream_ops.read._readAhead = true;
}

/**
 * Mount the database `data` ({name, extras?}, as in a workflow's `data`) at `root`.
 * Returns the number of files, 0 if it is not installed.
 */
export async function mountData(FS, data, root) {
  const db = await datastore.filesFor(data);
  if (!db.size) return 0;
  addReadAhead(FS.filesystems.WORKERFS);
  FS.mkdirTree(root);
  FS.mount(FS.filesystems.WORKERFS, { blobs: [...db].map(([name, blob]) => ({ name, data: blob })) }, root);
  return db.size;
}
