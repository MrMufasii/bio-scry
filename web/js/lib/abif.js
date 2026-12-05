// Sanger traces: reading an ABIF file (.ab1, as Applied Biosystems instruments
// and most base callers write it) and trimming its ends by quality.
//
// An ABIF file is "ABIF", a version, then a directory of entries; each entry has a
// four-letter tag, a number, a type and either its data or where the data is. The
// tags used here:
//   DATA 9-12  the four analysed traces, in the channel order FWO_ gives
//   DATA 1-4   the raw traces (kept as `raw` when they are there)
//   PBAS 1/2   the base calls (2 is the edited one when an operator changed it)
//   PLOC 1/2   where in the trace each call sits
//   PCON 1/2   a quality value per call (phred-like, as the caller reported it)
//   FWO_       the base each channel carries, e.g. "GATC"
//   SMPL, MCHN, RUND, RUNT, DySN, LANE, SPAC   what the run was
// No DOM, so this runs on the page, in a worker and under Node.

const ROOT = 6;
const TAGS_TEXT = { SMPL: 1, MCHN: 1, DySN: 1, CTID: 1, CTNM: 1, RMdV: 1 };

/** The entries of an ABIF file: a Map from "TAG/number" to { type, size, count, at, inline }. */
function directory(view) {
  const tag = (o) => String.fromCharCode(view.getUint8(o), view.getUint8(o + 1), view.getUint8(o + 2), view.getUint8(o + 3));
  if (tag(0) !== "ABIF") throw new Error("This is not a Sanger trace file (.ab1).");
  // The root entry follows the four-byte magic and the two-byte version, at offset 6
  // (the rest of the 128-byte header is unused): how many entries the directory
  // holds is its numelements, and where it starts is its dataoffset.
  if (tag(ROOT) !== "tdir") throw new Error("This trace file has no directory.");
  const count = view.getInt32(ROOT + 12);
  const at = view.getInt32(ROOT + 20);
  if (count <= 0 || at <= 0 || at > view.byteLength) throw new Error("This trace file's directory is damaged.");
  const out = new Map();
  for (let i = 0; i < count; i++) {
    const o = at + i * 28;
    if (o + 28 > view.byteLength) break;
    // an entry: name(4) number(4) type(2) width(2) numelements(4) datasize(4)
    // dataoffset(4) datahandle(4); data of four bytes or fewer sits in the offset field
    const bytes = view.getInt32(o + 16);
    out.set(`${tag(o)}/${view.getInt32(o + 4)}`, { type: view.getInt16(o + 8), width: view.getInt16(o + 10),
      count: view.getInt32(o + 12), bytes, at: bytes <= 4 ? o + 20 : view.getInt32(o + 20) });
  }
  return out;
}

/** An entry's data as numbers, whether it was written as bytes or as characters
 * (instruments write the quality values PCON as characters). */
function readBytes(view, entry) {
  if (!entry) return null;
  const { count, at, bytes } = entry;
  if (at < 0 || at + bytes > view.byteLength) return null;
  const out = new Uint8Array(count);
  for (let i = 0; i < count; i++) out[i] = view.getUint8(at + i);
  return out;
}

function read(view, entry) {
  if (!entry) return null;
  const { type, count, at, bytes } = entry;
  if (at < 0 || at + bytes > view.byteLength) return null;
  const dec = new TextDecoder("latin1");
  switch (type) {
    case 2: return dec.decode(new Uint8Array(view.buffer, view.byteOffset + at, bytes)); // char
    case 18: return dec.decode(new Uint8Array(view.buffer, view.byteOffset + at + 1, Math.max(0, view.getUint8(at)))); // pString
    case 19: return dec.decode(new Uint8Array(view.buffer, view.byteOffset + at, Math.max(0, bytes - 1))); // cString
    case 1: { const a = new Uint8Array(count); for (let i = 0; i < count; i++) a[i] = view.getUint8(at + i); return a; }
    case 3: { const a = new Uint16Array(count); for (let i = 0; i < count; i++) a[i] = view.getUint16(at + i * 2); return a; }
    case 4: { const a = new Int16Array(count); for (let i = 0; i < count; i++) a[i] = view.getInt16(at + i * 2); return a; }
    case 5: { const a = new Int32Array(count); for (let i = 0; i < count; i++) a[i] = view.getInt32(at + i * 4); return a; }
    case 7: { const a = new Float32Array(count); for (let i = 0; i < count; i++) a[i] = view.getFloat32(at + i * 4); return a; }
    case 10: return `${view.getInt16(at)}-${String(view.getUint8(at + 2)).padStart(2, "0")}-${String(view.getUint8(at + 3)).padStart(2, "0")}`;
    case 11: return [view.getUint8(at), view.getUint8(at + 1), view.getUint8(at + 2)].map((n) => String(n).padStart(2, "0")).join(":");
    default: return null;
  }
}

/**
 * Read a trace file.
 * @param {ArrayBuffer|Uint8Array} buf
 * @returns {{ name, bases, quality, peaks, channels, order, length, run, raw }}
 *   `channels` is { A, C, G, T } of trace values (Int16Array, all the same length);
 *   `peaks[i]` is where call `i` sits in them; `quality[i]` is its quality value.
 */
export function parseAbif(buf, name = "") {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const dir = directory(view);
  const get = (key) => read(view, dir.get(key));
  const order = (get("FWO_/1") || "GATC").toUpperCase();
  const channels = {};
  for (let i = 0; i < 4; i++) {
    const data = get(`DATA/${9 + i}`);
    if (data) channels[order[i] || "ACGT"[i]] = data;
  }
  if (!Object.keys(channels).length) throw new Error("This trace file holds no analysed trace data.");
  const bases = String(get("PBAS/2") || get("PBAS/1") || "").toUpperCase().replace(/[^A-Z]/g, "N");
  if (!bases) throw new Error("This trace file holds no base calls.");
  const peaksRaw = get("PLOC/2") || get("PLOC/1");
  const peaks = peaksRaw ? Uint32Array.from(peaksRaw, (x) => Math.max(0, x)) : null;
  let quality = readBytes(view, dir.get("PCON/2") || dir.get("PCON/1"));
  if (quality && quality.length < bases.length) {
    const full = new Uint8Array(bases.length);
    full.set(quality);
    quality = full;
  }
  // old instruments wrote the field but no values; say so rather than call it quality 0
  if (quality && !quality.some((q) => q > 0)) quality = null;
  const raw = {};
  for (let i = 0; i < 4; i++) {
    const data = get(`DATA/${1 + i}`);
    if (data) raw[order[i] || "ACGT"[i]] = data;
  }
  const run = {};
  for (const [tag, n] of Object.entries({ SMPL: 1, MCHN: 1, DySN: 1, RUND: 1, RUNT: 1, LANE: 1, SPAC: 1 })) {
    const v = get(`${tag}/${n}`);
    if (v != null && !(v instanceof Object && !(v instanceof Float32Array) && !v.length)) run[tag] = v?.length === 1 && v[0] !== undefined ? v[0] : v;
  }
  const traceLength = Math.max(...Object.values(channels).map((c) => c.length));
  return { name: (TAGS_TEXT.SMPL && String(run.SMPL || "").trim()) || name.replace(/\.ab1$/i, "") || "trace",
    bases, quality, peaks, channels, order, length: bases.length, traceLength, run,
    raw: Object.keys(raw).length ? raw : null };
}

/**
 * The good stretch of a trace, by Mott's algorithm (as phred and Biopython do it):
 * each call scores `cutoff` minus its error probability, and the stretch with the
 * highest total is kept. Returns { start, end } (0-based, half-open) over the calls.
 */
export function mottTrim(quality, { cutoff = 0.05, minLength = 20 } = {}) {
  const n = quality?.length || 0;
  if (!n) return { start: 0, end: 0 };
  if (n <= minLength) return { start: 0, end: n };
  let sum = 0;
  let best = 0;
  let from = 0;
  let out = { start: 0, end: 0 };
  for (let i = 0; i < n; i++) {
    sum += cutoff - 10 ** (quality[i] / -10);
    if (sum <= 0) { sum = 0; from = i + 1; continue; }
    if (sum > best) { best = sum; out = { start: from, end: i + 1 }; }
  }
  if (out.end - out.start < minLength) return { start: 0, end: 0 };
  return out;
}

/**
 * The good stretch of a trace that carries no quality values (some older
 * instruments): the longest run whose windows hold no more than `maxN` calls the
 * caller could not make.
 */
export function trimByCalls(bases, { window = 20, maxN = 3 } = {}) {
  const n = bases.length;
  if (n <= window) return { start: 0, end: n };
  const ok = new Uint8Array(n);
  let bad = 0;
  for (let i = 0; i < n; i++) {
    if (bases[i] === "N") bad++;
    if (i >= window && bases[i - window] === "N") bad--;
    if (i >= window - 1) ok[i - Math.floor(window / 2)] = bad <= maxN ? 1 : 0;
  }
  let best = { start: 0, end: 0 };
  let from = -1;
  for (let i = 0; i <= n; i++) {
    if (i < n && ok[i]) { if (from < 0) from = i; continue; }
    if (from >= 0 && i - from > best.end - best.start) best = { start: from, end: i };
    from = -1;
  }
  return best;
}

/** Where to trim a trace: by quality when it has any, else by its base calls. */
export const trimTrace = (trace, opts = {}) =>
  (trace.quality ? mottTrim(trace.quality, opts) : trimByCalls(trace.bases, opts));

/** Mean quality over a range of calls. */
export function meanQuality(quality, start = 0, end = quality?.length || 0) {
  if (!quality || end <= start) return 0;
  let sum = 0;
  for (let i = start; i < end; i++) sum += quality[i];
  return sum / (end - start);
}

/**
 * The trace's own view of a call: the height of each channel at its peak, and
 * whether a second channel is nearly as high (two bases at one position).
 */
export function callHeights(trace, i, { secondary = 0.3 } = {}) {
  const at = trace.peaks?.[i];
  if (at == null) return null;
  const heights = {};
  for (const [base, data] of Object.entries(trace.channels)) heights[base] = data[Math.min(data.length - 1, at)] || 0;
  const sorted = Object.entries(heights).sort((a, b) => b[1] - a[1]);
  const [top, second] = sorted;
  return { heights, top: top[0], height: top[1],
    second: second && top[1] > 0 && second[1] / top[1] >= secondary ? second[0] : null,
    ratio: second && top[1] > 0 ? second[1] / top[1] : 0 };
}

/** A trace as a FASTQ record, trimmed if `trim` is given. */
export function toFastq(trace, { start = 0, end = trace.length } = {}) {
  const seq = trace.bases.slice(start, end);
  const qual = Array.from({ length: seq.length }, (_, i) => String.fromCharCode(33 + Math.min(62, trace.quality?.[start + i] ?? 0))).join("");
  return `@${trace.name}\n${seq}\n+\n${qual}\n`;
}

/** A trace as a FASTA record. */
export const traceToFasta = (trace, { start = 0, end = trace.length } = {}) =>
  `>${trace.name}\n${(trace.bases.slice(start, end).match(/.{1,70}/g) || []).join("\n")}\n`;
