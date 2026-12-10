// A .zip written straight out, entry by entry (stored, no compression, as lib/zip.js
// writes it). Each file is read in small pieces and handed to the sink as it goes, so a
// project of any size is written with a few megabytes of memory.
//
// The sink is anything with write(bytes): a FileSystemWritableFileStream from the file
// the user picked, or an array in the tests. Sizes and checksums follow the data (the
// "data descriptor" of the .zip format), so nothing has to be read twice.
const table = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const step = (c, buf) => {
  for (let i = 0; i < buf.length; i++) c = table[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return c;
};
const MAX = 0xffffffff; // the format's ceiling without zip64: 4 GB

const bytesOf = (dv) => new Uint8Array(dv.buffer);

/**
 * Write entries ([{ path, blob }]) as one .zip. `onBytes(written)` is called as it goes.
 * Throws before writing anything if the total would pass 4 GB.
 */
export async function writeZip(sink, entries, { when = new Date(), onBytes = null } = {}) {
  const total = entries.reduce((a, e) => a + e.blob.size + e.path.length * 3 + 46 + 30 + 16, 0);
  if (total >= MAX || entries.length > 0xffff) throw new Error("Too large for one file (4 GB). Leave a part out, or save fewer samples at a time.");
  const enc = new TextEncoder();
  const time = (when.getHours() << 11) | (when.getMinutes() << 5) | (when.getSeconds() >> 1);
  const date = ((when.getFullYear() - 1980) << 9) | ((when.getMonth() + 1) << 5) | when.getDate();
  const central = [];
  let at = 0;
  const put = async (buf) => { await sink.write(buf); at += buf.length; onBytes?.(at); };
  for (const { path, blob } of entries) {
    const start = at;
    const name = enc.encode(path);
    const head = new DataView(new ArrayBuffer(30));
    head.setUint32(0, 0x04034b50, true);
    head.setUint16(4, 20, true);
    head.setUint16(6, 0x0808, true); // UTF-8 names, sizes follow the data
    head.setUint16(10, time, true);
    head.setUint16(12, date, true);
    head.setUint16(26, name.length, true);
    await put(bytesOf(head));
    await put(name);
    let crc = 0xffffffff, size = 0;
    const reader = blob.stream().getReader();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
      crc = step(crc, chunk);
      size += chunk.length;
      await put(chunk);
    }
    crc = (crc ^ 0xffffffff) >>> 0;
    const desc = new DataView(new ArrayBuffer(16));
    desc.setUint32(0, 0x08074b50, true);
    desc.setUint32(4, crc, true);
    desc.setUint32(8, size, true);
    desc.setUint32(12, size, true);
    await put(bytesOf(desc));
    if (at > MAX) throw new Error("Too large for one file (4 GB).");
    const cen = new DataView(new ArrayBuffer(46));
    cen.setUint32(0, 0x02014b50, true);
    cen.setUint16(4, 20, true);
    cen.setUint16(6, 20, true);
    cen.setUint16(8, 0x0808, true);
    cen.setUint16(12, time, true);
    cen.setUint16(14, date, true);
    cen.setUint32(16, crc, true);
    cen.setUint32(20, size, true);
    cen.setUint32(24, size, true);
    cen.setUint16(28, name.length, true);
    cen.setUint32(42, start, true);
    central.push(bytesOf(cen), name);
  }
  const dirAt = at;
  for (const part of central) await put(part);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, entries.length, true);
  end.setUint16(10, entries.length, true);
  end.setUint32(12, at - dirAt, true);
  end.setUint32(16, dirAt, true);
  await put(bytesOf(end));
  return at;
}
