// Changes to a sequence record that carry its features along: insert, delete,
// reverse-complement, a new origin, a piece cut out, pieces joined. Plain
// functions that return a new record (the one given is not changed); no DOM.
//
// Positions are 0-based, half-open. On a circular record a feature across the
// origin has start >= end (see lib/seqio.js).
import { revcomp } from "../browser/seqtools.js";

/** Bases a feature covers. */
export const featureLength = (f, length) => (f.end > f.start ? f.end - f.start : length - f.start + f.end);
const wraps = (f) => f.start >= f.end;
const touch = (rec, patch) => ({ ...rec, ...patch });

/** Insert `text` before position `pos`. A feature the insertion falls inside grows. */
export function insertAt(rec, pos, text) {
  const n = text.length;
  if (!n) return rec;
  const features = (rec.features || []).map((f) => {
    if (wraps(f)) {
      if (pos < f.end) return { ...f, start: f.start + n, end: f.end + n };
      if (pos <= f.start) return { ...f, start: f.start + n };
      return f;
    }
    if (pos <= f.start) return { ...f, start: f.start + n, end: f.end + n };
    if (pos < f.end) return { ...f, end: f.end + n };
    return f;
  });
  return touch(rec, { seq: rec.seq.slice(0, pos) + text + rec.seq.slice(pos), features });
}

/** Delete [start, end) (start < end). Features inside go; features across the cut shrink. */
export function deleteRange(rec, start, end) {
  if (end <= start) return rec;
  const n = end - start;
  const len = rec.seq.length - n;
  const at = (x) => (x <= start ? x : x >= end ? x - n : start);
  const features = [];
  for (const f of rec.features || []) {
    let s = at(f.start);
    let e = at(f.end);
    if (wraps(f)) {
      const tail = len - s; // what is left before the origin
      if (tail <= 0 && e <= 0) continue;
      if (tail <= 0) s = 0;
      else if (e <= 0) e = len;
      features.push({ ...f, start: s, end: e });
    } else if (e > s) features.push({ ...f, start: s, end: e });
  }
  return touch(rec, { seq: rec.seq.slice(0, start) + rec.seq.slice(end), features });
}

/**
 * Replace [start, end) with `text`.
 *
 * This is not a delete followed by an insert as far as the features are concerned:
 * a feature that covers exactly the piece being replaced is still that feature
 * afterwards. Rewriting a gene's codons, or typing over a selection, must not throw
 * the gene away. A feature wholly inside the replaced piece does go, and one that
 * only overlaps an edge keeps the part outside.
 */
export function replaceRange(rec, start, end, text) {
  if (end <= start) return insertAt(rec, start, text);
  const delta = text.length - (end - start);
  const seq = rec.seq.slice(0, start) + text + rec.seq.slice(end);
  if (!delta) return touch(rec, { seq });     // same length: nothing moves at all
  if ((rec.features || []).some(wraps)) return insertAt(deleteRange(rec, start, end), start, text);
  const left = (x) => (x <= start ? x : x >= end ? x + delta : start + text.length);
  const right = (x) => (x <= start ? x : x >= end ? x + delta : start);
  const features = [];
  for (const f of rec.features || []) {
    const s = left(f.start);
    const e = right(f.end);
    if (e > s) features.push({ ...f, start: s, end: e });
  }
  return touch(rec, { seq, features });
}

/** The other strand, read 5' to 3'; features change sides with it. */
export function reverseComplement(rec) {
  const len = rec.seq.length;
  const features = (rec.features || []).map((f) => ({ ...f, start: len - f.end, end: len - f.start, strand: -f.strand || 0 }))
    .map((f) => (f.end === 0 && f.start > 0 ? { ...f, end: len } : f))
    .sort((a, b) => a.start - b.start);
  return touch(rec, { seq: revcomp(rec.seq), features });
}

/** A circular record written from another base: old position `pos` becomes position 0. */
export function setOrigin(rec, pos) {
  const len = rec.seq.length;
  if (!len || !rec.circular) return rec;
  pos = ((pos % len) + len) % len;
  if (!pos) return rec;
  const features = (rec.features || []).map((f) => {
    const n = featureLength(f, len);
    const start = (f.start - pos + len) % len;
    const end = start + n;
    return { ...f, start, end: end > len ? end - len : end };
  }).sort((a, b) => a.start - b.start);
  return touch(rec, { seq: rec.seq.slice(pos) + rec.seq.slice(0, pos), features });
}

/**
 * The piece [start, end) as a linear record with the features that lie wholly
 * inside it. On a circular record start >= end takes the piece across the origin
 * (start === end: the whole circle, opened at start).
 */
export function slice(rec, start, end) {
  const len = rec.seq.length;
  const across = rec.circular && start >= end;
  const size = across ? len - start + end : end - start;
  const seq = across ? rec.seq.slice(start) + rec.seq.slice(0, end) : rec.seq.slice(start, end);
  const features = [];
  for (const f of rec.features || []) {
    const n = featureLength(f, len);
    for (const s of rec.circular ? [f.start, f.start + len] : [f.start]) {
      if (s >= start && s + n <= start + size) { features.push({ ...f, start: s - start, end: s - start + n }); break; }
    }
  }
  return { ...rec, seq, circular: false, features };
}

/**
 * `size` bases from `start` as a linear record, with the features that lie wholly
 * inside. On a circular record it reads on past the origin, as many times round as
 * `size` asks for (a molecule cut once is longer than itself by its overhang).
 */
export function sliceLen(rec, start, size) {
  const len = rec.seq.length;
  if (!len || size <= 0) return { ...rec, seq: "", circular: false, features: [] };
  const s = rec.circular ? ((start % len) + len) % len : Math.max(0, start);
  const seq = rec.circular ? rec.seq.repeat(Math.ceil((s + size) / len)).slice(s, s + size) : rec.seq.slice(s, s + size);
  const features = [];
  for (const f of rec.features || []) {
    const n = featureLength(f, len);
    const places = rec.circular ? [f.start, f.start + len, f.start + 2 * len] : [f.start];
    for (const at of places) {
      if (at >= s && at + n <= s + size) { features.push({ ...f, start: at - s, end: at - s + n }); break; }
    }
  }
  features.sort((a, b) => a.start - b.start);
  return { ...rec, seq, circular: false, features };
}

/** Records joined end to end (pieces: [{ rec, skip }] drops `skip` leading bases of a piece). */
export function concat(pieces, { name = "", circular = false } = {}) {
  let seq = "";
  const features = [];
  for (const { rec, skip = 0 } of pieces) {
    const base = seq.length - skip;
    for (const f of rec.features || []) {
      if (f.start < skip && skip > 0) continue; // it began in the bases shared with the piece before
      features.push({ ...f, start: f.start + base, end: f.end + base });
    }
    seq += rec.seq.slice(skip);
  }
  const first = pieces[0]?.rec || {};
  return { name: name || first.name || "product", type: first.type || "dna", seq, circular, description: "", features };
}

/** Close a linear record into a circle, dropping `overlap` bases at its end that repeat its start. */
export function circularize(rec, overlap = 0) {
  const len = rec.seq.length - overlap;
  const features = (rec.features || []).filter((f) => f.start < len).map((f) => (f.end > len ? { ...f, end: f.end - len } : f));
  return { ...rec, seq: rec.seq.slice(0, len), circular: true, features };
}

// --- undo ----------------------------------------------------------------------------------
/** A stack of record states for undo and redo (structural sharing keeps it small). */
export function history(first, limit = 200) {
  let past = [];
  let future = [];
  let now = first;
  return {
    get now() { return now; },
    push(next, label = "") { if (next === now) return; past.push({ rec: now, label }); if (past.length > limit) past.shift(); future = []; now = next; },
    undo() { const p = past.pop(); if (!p) return null; future.push({ rec: now, label: p.label }); now = p.rec; return p.label; },
    redo() { const f = future.pop(); if (!f) return null; past.push({ rec: now, label: f.label }); now = f.rec; return f.label; },
    get canUndo() { return past.length > 0; },
    get canRedo() { return future.length > 0; },
    reset(rec) { past = []; future = []; now = rec; },
  };
}
