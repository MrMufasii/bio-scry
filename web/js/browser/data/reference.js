// The reference sequence, read at random from a local FASTA Blob through a .fai
// (given, or built with formats.faidx by reading the file once). No DOM, no
// dependencies beyond the browser's formats.js / seqtools.js.
//
//   const ref = await openReference(source, opts?)
//     source: a FASTA Blob/File (plain; gzip and bgzip are inflated into memory
//             first), a GenBank Blob/File (converted once to FASTA in memory), or a
//             string of FASTA text (e.g. the ##FASTA part of a GFF3: set.fasta of
//             features.js)
//     opts:   { fai: Blob | string   a samtools .fai for this very file (ignored
//                                     for compressed and GenBank input),
//               name                  the file name when source has none (decides
//                                     GenBank or FASTA; the content decides otherwise),
//               blockSize = 262144, cacheBlocks = 64   the cache of file blocks }
//
//   ref.contigs       [{ name, length }] in file order
//   ref.length(chr)   length, or undefined when there is no such sequence
//   await ref.seq(chr, start, end) -> string, upper case, of [start, end) (0-based,
//                     half-open; clipped to the sequence; "" when empty). Reads
//                     only the file blocks that hold the range and keeps them in an
//                     LRU cache; a range over 4 blocks is read in one piece instead.
//   ref.fai           the .fai text (to save next to the FASTA), or null when the
//                     file could not be indexed
//   ref.inMemory      true when every sequence is held in memory: a FASTA whose
//                     lines are of uneven length (as samtools faidx refuses), which
//                     is read whole once instead
//   ref.gff           for a GenBank source, its features as GFF3 text (give it to
//                     parseFeatures(text, "gff3")); else null
//   ref.close()       drops the caches

import { faidx, genbankToFastaGff, kindOf } from "../formats.js";
import { parseFasta } from "../seqtools.js";
import { readWhole } from "./bgzf.js";

const latin1 = new TextDecoder("latin1");

function parseFai(text) {
  const rows = [];
  for (const line of text.split("\n")) {
    const c = line.split("\t");
    if (c.length < 5) continue;
    rows.push({ name: c[0], length: Number(c[1]), offset: Number(c[2]), linebases: Number(c[3]), linewidth: Number(c[4]) });
  }
  return rows;
}

export async function openReference(source, opts = {}) {
  let blob = typeof source === "string" ? new Blob([source]) : source;
  const name = opts.name ?? (typeof source === "string" ? "" : source.name) ?? "";
  let faiText = null;
  let gff = null;
  let derived = typeof source === "string";
  const head = new Uint8Array(await blob.slice(0, 64).arrayBuffer());
  if (head[0] === 0x1f && head[1] === 0x8b) {
    blob = new Blob([await readWhole(blob)]);
    derived = true;
  }
  const start = latin1.decode(new Uint8Array(await blob.slice(0, 64).arrayBuffer()));
  if (kindOf(name.replace(/\.(gz|bgz)$/i, "")) === "genbank" || /^LOCUS\s/.test(start)) {
    const conv = genbankToFastaGff(await blob.text());
    if (!conv.fasta) throw new Error("no sequence records (LOCUS ... ORIGIN) found in this GenBank file");
    blob = new Blob([conv.fasta]);
    gff = conv.gff;
    derived = true;
  } else if (!/^\s*>/.test(start)) {
    throw new Error("not a FASTA file (it does not start with a '>' header line)");
  }
  if (opts.fai && !derived) faiText = typeof opts.fai === "string" ? opts.fai : await opts.fai.text();

  let rows = faiText ? parseFai(faiText) : null;
  // an index whose sequences do not fit in the file is some other file's
  const lastByte = (r) => (r.length > 0 && r.linebases > 0 ? r.offset + Math.floor((r.length - 1) / r.linebases) * r.linewidth + ((r.length - 1) % r.linebases) + 1 : r.offset);
  if (rows && (!rows.length || rows.some((r) => !(r.offset >= 0) || !(r.length >= 0) || lastByte(r) > blob.size))) rows = null;
  let memory = null;
  if (!rows) {
    const built = await faidx(blob);
    if (built.fai) { faiText = built.fai; rows = parseFai(built.fai); }
    else {
      // lines of uneven length: no index possible, the sequences are kept in memory
      faiText = null;
      memory = new Map();
      rows = [];
      for (const r of parseFasta(await blob.text())) {
        if (memory.has(r.name)) continue;
        memory.set(r.name, r.seq);
        rows.push({ name: r.name, length: r.seq.length });
      }
      if (!rows.length) throw new Error(`no sequences found in the FASTA file (${built.reason})`);
    }
  }
  const byName = new Map();
  for (const r of rows) if (!byName.has(r.name)) byName.set(r.name, r);

  const blockSize = opts.blockSize || 262144;
  const maxBlocks = opts.cacheBlocks || 64;
  const cache = new Map(); // block number -> Promise<Uint8Array>
  const block = (i) => {
    let p = cache.get(i);
    if (p) { cache.delete(i); cache.set(i, p); return p; }
    p = blob.slice(i * blockSize, (i + 1) * blockSize).arrayBuffer().then((b) => new Uint8Array(b));
    cache.set(i, p);
    if (cache.size > maxBlocks) cache.delete(cache.keys().next().value);
    return p;
  };
  const bytes = async (from, to) => {
    const b0 = Math.floor(from / blockSize);
    const b1 = Math.floor((to - 1) / blockSize);
    if (b1 - b0 >= 4) return new Uint8Array(await blob.slice(from, to).arrayBuffer());
    if (b0 === b1) return (await block(b0)).subarray(from - b0 * blockSize, to - b0 * blockSize);
    const out = new Uint8Array(to - from);
    const parts = await Promise.all(Array.from({ length: b1 - b0 + 1 }, (_, k) => block(b0 + k)));
    for (let k = 0; k < parts.length; k++) {
      const base = (b0 + k) * blockSize;
      const a = Math.max(from, base), e = Math.min(to, base + parts[k].length);
      if (e > a) out.set(parts[k].subarray(a - base, e - base), a - from);
    }
    return out;
  };

  return {
    contigs: rows.filter((r) => byName.get(r.name) === r).map((r) => ({ name: r.name, length: r.length })),
    fai: faiText,
    inMemory: !!memory,
    gff,
    length: (chr) => byName.get(chr)?.length,
    async seq(chr, start, end) {
      const r = byName.get(chr);
      if (!r) throw new Error(`no sequence named "${chr}" in the reference`);
      start = Math.max(0, Math.floor(start));
      end = Math.min(r.length, Math.floor(end));
      if (!(end > start)) return "";
      if (memory) return memory.get(chr).slice(start, end);
      const lb = r.linebases, lw = r.linewidth;
      const from = r.offset + Math.floor(start / lb) * lw + (start % lb);
      const to = r.offset + Math.floor((end - 1) / lb) * lw + ((end - 1) % lb) + 1;
      const raw = await bytes(from, to);
      const out = new Uint8Array(end - start);
      let o = 0;
      for (let i = 0; i < raw.length; i++) { const c = raw[i]; if (c > 32) out[o++] = c >= 97 && c <= 122 ? c - 32 : c; }
      if (o !== out.length) throw new Error(`the FASTA index does not match the file (sequence ${chr}): rebuild the .fai`);
      return latin1.decode(out);
    },
    close() { cache.clear(); memory?.clear(); },
  };
}
