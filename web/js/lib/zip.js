// A .zip writer (stored, no compression: results are mostly compressed already or
// compress poorly). Files stay Blobs, so a large archive is not copied into memory.
const table = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
async function crc32(blob) {
  let c = 0xffffffff;
  for (let off = 0; off < blob.size; off += 8 << 20) {
    const buf = new Uint8Array(await blob.slice(off, off + (8 << 20)).arrayBuffer());
    for (let i = 0; i < buf.length; i++) c = table[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/** entries: [{ path, blob }] -> Blob of the archive. Total size must stay under 4 GB. */
export async function zip(entries, when = new Date()) {
  const enc = new TextEncoder();
  const time = (when.getHours() << 11) | (when.getMinutes() << 5) | (when.getSeconds() >> 1);
  const date = ((when.getFullYear() - 1980) << 9) | ((when.getMonth() + 1) << 5) | when.getDate();
  const parts = [];
  const central = [];
  let offset = 0;
  for (const { path, blob } of entries) {
    const name = enc.encode(path);
    const crc = await crc32(blob);
    const head = new DataView(new ArrayBuffer(30));
    head.setUint32(0, 0x04034b50, true);
    head.setUint16(4, 20, true);
    head.setUint16(6, 0x0800, true); // UTF-8 names
    head.setUint16(8, 0, true);
    head.setUint16(10, time, true);
    head.setUint16(12, date, true);
    head.setUint32(14, crc, true);
    head.setUint32(18, blob.size, true);
    head.setUint32(22, blob.size, true);
    head.setUint16(26, name.length, true);
    parts.push(head, name, blob);
    const cen = new DataView(new ArrayBuffer(46));
    cen.setUint32(0, 0x02014b50, true);
    cen.setUint16(4, 20, true);
    cen.setUint16(6, 20, true);
    cen.setUint16(8, 0x0800, true);
    cen.setUint16(12, time, true);
    cen.setUint16(14, date, true);
    cen.setUint32(16, crc, true);
    cen.setUint32(20, blob.size, true);
    cen.setUint32(24, blob.size, true);
    cen.setUint16(28, name.length, true);
    cen.setUint32(42, offset, true);
    central.push(cen, name);
    offset += 30 + name.length + blob.size;
  }
  if (offset >= 0xffffffff || entries.length > 0xffff) throw new Error("Too large for one .zip (4 GB). Export fewer samples at a time.");
  const size = central.reduce((n, p) => n + p.byteLength, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, entries.length, true);
  end.setUint16(10, entries.length, true);
  end.setUint32(12, size, true);
  end.setUint32(16, offset, true);
  return new Blob([...parts, ...central, end], { type: "application/zip" });
}

/**
 * The files in a .zip, as `[{ path, blob }]`: enough of a reader for the archives
 * people export from other software, and for this app's own. Stored and deflated
 * entries both work; anything else (encrypted, bzip2) is reported by name.
 *
 * It reads the central directory at the end rather than walking the stream, so an
 * entry whose size is only in its data descriptor is still found.
 */
export async function unzip(blob, { maxEntries = 4000 } = {}) {
  const tailSize = Math.min(blob.size, 66000);
  const tail = new DataView(await blob.slice(blob.size - tailSize).arrayBuffer());
  let end = -1;
  for (let i = tail.byteLength - 22; i >= 0; i--) if (tail.getUint32(i, true) === 0x06054b50) { end = i; break; }
  if (end < 0) throw new Error("That does not look like a .zip file.");
  const count = tail.getUint16(end + 10, true);
  let at = tail.getUint32(end + 16, true);              // where the central directory starts
  const base = blob.size - tailSize;
  const dir = at >= base ? tail : new DataView(await blob.slice(at, blob.size - tailSize + end).arrayBuffer());
  let p = at >= base ? at - base : 0;
  const dec = new TextDecoder();
  const out = [];
  const skipped = [];
  for (let i = 0; i < Math.min(count, maxEntries); i++) {
    if (p + 46 > dir.byteLength || dir.getUint32(p, true) !== 0x02014b50) break;
    const method = dir.getUint16(p + 10, true);
    const size = dir.getUint32(p + 20, true);
    const nameLen = dir.getUint16(p + 28, true);
    const extraLen = dir.getUint16(p + 30, true);
    const commentLen = dir.getUint16(p + 32, true);
    const start = dir.getUint32(p + 42, true);
    const path = dec.decode(new Uint8Array(dir.buffer, dir.byteOffset + p + 46, nameLen));
    p += 46 + nameLen + extraLen + commentLen;
    if (path.endsWith("/")) continue;
    // the local header says how long its own name and extra field are
    const local = new DataView(await blob.slice(start, start + 30).arrayBuffer());
    if (local.getUint32(0, true) !== 0x04034b50) { skipped.push(path); continue; }
    const from = start + 30 + local.getUint16(26, true) + local.getUint16(28, true);
    const piece = blob.slice(from, from + size);
    if (method === 0) out.push({ path, blob: piece });
    else if (method === 8) {
      try {
        out.push({ path, blob: await new Response(piece.stream().pipeThrough(new DecompressionStream("deflate-raw"))).blob() });
      } catch { skipped.push(path); }
    } else skipped.push(path);
  }
  return { files: out, skipped };
}
