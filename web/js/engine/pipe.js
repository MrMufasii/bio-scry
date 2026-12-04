// Blocking pipes between tool instances on different threads (tool hosts), as a
// shell's pipes are between processes: `bwa mem | samclip | samtools sort` runs
// its stages at the same time, each reading what the one before writes.
//
// A pipe is a SharedArrayBuffer: a header and a ring of bytes. The writer blocks
// (Atomics.wait) while the ring is full, the reader while it is empty; closing
// the write end is end-of-file for the reader. When the reader has gone (it
// exited, or failed) further writes are discarded, as a process killed by
// SIGPIPE writes nothing more.
//
// Header (Int32): 0 bytes written, 1 bytes read (both modulo 2^32), 2 writer
// closed, 3 reader closed, 4 writer sequence (bumped on every write and on
// close: the reader waits on it), 5 reader sequence (the same for the writer).

const HEADER = 32;
export const PIPE_BYTES = 8 << 20; // a power of two

export function createPipe(size = PIPE_BYTES) {
  return new SharedArrayBuffer(HEADER + size);
}

function parts(sab) {
  const d = new Uint8Array(sab, HEADER);
  return { h: new Int32Array(sab, 0, 8), d, mask: d.length - 1 };
}

export class PipeWriter {
  constructor(sab) {
    Object.assign(this, parts(sab));
    this.discarded = 0;
  }
  /** Write all of `src` (blocking while the pipe is full). False: the reader has gone. */
  write(src) {
    const { h, d, mask } = this;
    const size = mask + 1;
    let off = 0;
    while (off < src.length) {
      if (Atomics.load(h, 3)) { this.discarded += src.length - off; return false; }
      const seq = Atomics.load(h, 5);
      const w = Atomics.load(h, 0);
      const space = size - ((w - Atomics.load(h, 1)) | 0);
      if (space <= 0) { Atomics.wait(h, 5, seq); continue; }
      const pos = w & mask;
      const n = Math.min(space, src.length - off, size - pos);
      d.set(src.subarray(off, off + n), pos);
      Atomics.store(h, 0, (w + n) | 0);
      Atomics.add(h, 4, 1);
      Atomics.notify(h, 4);
      off += n;
    }
    return true;
  }
  close() {
    if (Atomics.exchange(this.h, 2, 1)) return;
    Atomics.add(this.h, 4, 1);
    Atomics.notify(this.h, 4);
  }
}

export class PipeReader {
  constructor(sab) {
    Object.assign(this, parts(sab));
  }
  /** Read into `dst` (blocking while the pipe is empty). Returns the byte count, 0 at end of file. */
  read(dst) {
    const { h, d, mask } = this;
    if (!dst.length) return 0;
    for (;;) {
      const seq = Atomics.load(h, 4);
      const closed = Atomics.load(h, 2); // before the count: a writer closes after its last write
      const r = Atomics.load(h, 1);
      const avail = (Atomics.load(h, 0) - r) | 0;
      if (avail > 0) {
        const pos = r & mask;
        const n = Math.min(avail, dst.length, mask + 1 - pos);
        dst.set(d.subarray(pos, pos + n));
        Atomics.store(h, 1, (r + n) | 0);
        Atomics.add(h, 5, 1);
        Atomics.notify(h, 5);
        return n;
      }
      if (closed) return 0;
      Atomics.wait(h, 4, seq);
    }
  }
  close() {
    if (Atomics.exchange(this.h, 3, 1)) return;
    Atomics.add(this.h, 5, 1);
    Atomics.notify(this.h, 5);
  }
}

/** Close both ends (a stage failed: nobody waits on it forever). */
export function breakPipe(sab) {
  new PipeWriter(sab).close();
  new PipeReader(sab).close();
}
