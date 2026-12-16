// Hand corrections to a sample's genome, kept as a small list of changes (the "overlay")
// and applied whenever the genome is read. The tool outputs are never rewritten: the
// overlay is stored with the sample (project.js, sample.curation) and travels with it.
// No DOM here: views/genome.js is the user side, and test/curation.test.mjs checks the maths.
//
// The overlay:
//   { v: 1,
//     contigs:  { <name in the annotation>: { length, name?, rc?, start?, role?, circular? } }
//               name: shown and exported under it; role: "chromosome" | "plasmid" | "exclude"
//               (left out of exports); start/rc: how the sequence is read (see below)
//     order:    [<names in the annotation>] or null: the order the contigs are shown in
//     features: { <key>: { at: { chr, start, end, type }, set: { ...fields }, deleted?, log: [...] } }
//               key: the feature's ID (else locus tag, else its place); at: where the feature
//               was when the edit was made (if the annotation is made again and the feature is
//               no longer there, the edit is "stale": kept and shown, never applied)
//     added:    [{ key: "new:<n>", chr, start, end, strand, type, gene, product, note, ..., log }]
//     next:     the number of the next added feature }
// Feature coordinates in the overlay are always on the sequence as the annotation has it
// (0-based, half-open; an added feature on a circular sequence may run past the end).
//
// Reading a contig: the base at position y (0-based) of the sequence as shown is base
//   x = (start + y) mod L      of the original, or, read on the other strand (rc),
//   x = (start - y) mod L      complemented.
// So start = 0, rc = false is the original. Reverse complementing what is shown and setting
// the origin are new (start, rc) pairs; features follow through toShown / toOriginal.

import { revcomp, translate } from "./seqtools.js";

export const VERSION = 1;
export const empty = () => ({ v: VERSION, contigs: {}, order: null, features: {}, added: [], next: 1 });
const LOG_MAX = 30;

/** The key an edit is filed under: the feature's ID, else its locus tag, else its place. */
export const featureKey = (f) => f._key || f.id || f.locusTag || `${f.chr}:${f.start}-${f.end}:${f.type || ""}`;

export const mod = (a, n) => ((a % n) + n) % n;

/** Whether the overlay changes anything. */
export function isEmpty(ov) {
  return !ov || (!Object.keys(ov.features || {}).length && !(ov.added || []).length && !Object.keys(ov.contigs || {}).length && !ov.order?.length);
}

/** { edited, added, deleted, reviewed, contigs, total } */
export function counts(ov) {
  const out = { edited: 0, added: 0, deleted: 0, reviewed: 0, contigs: 0, total: 0 };
  if (!ov) return out;
  for (const e of Object.values(ov.features || {})) {
    if (e.deleted) out.deleted++;
    else if (Object.keys(e.set || {}).some((k) => k !== "reviewed")) out.edited++;
    if (e.set?.reviewed) out.reviewed++;
  }
  out.added = (ov.added || []).length;
  for (const a of ov.added || []) if (a.reviewed) out.reviewed++;
  out.contigs = Object.keys(ov.contigs || {}).length + (ov.order?.length ? 1 : 0);
  out.total = out.edited + out.added + out.deleted + out.contigs + Object.values(ov.features || {}).filter((e) => !e.deleted && e.set?.reviewed && Object.keys(e.set).length === 1).length;
  return out;
}

// --- contig maths ------------------------------------------------------------------------------

/** How a contig is read: { start, rc } (start: the original base shown first). */
export const readingOf = (ov, name) => ({ start: ov?.contigs?.[name]?.start || 0, rc: !!ov?.contigs?.[name]?.rc });
const plain = (e) => !e || (!e.start && !e.rc);

/** A base of the original -> its place as shown. */
export function posToShown(L, e, x) { return plain(e) ? x : e.rc ? mod(e.start - x, L) : mod(x - e.start, L); }
/** A base as shown -> its place in the original. */
export function posToOriginal(L, e, y) { return plain(e) ? y : e.rc ? mod(e.start - y, L) : mod(y + e.start, L); }

const flip = (s) => (s === "+" ? "-" : s === "-" ? "+" : s);

/**
 * [start, end) on the original -> as shown: { start, end, strand }. end may pass L when the
 * stretch runs across the origin of a circular sequence (end - start is kept).
 */
export function toShown(L, e, start, end, strand = ".") {
  if (plain(e)) return { start, end, strand };
  const n = end - start;
  const s = e.rc ? mod(e.start - (end - 1), L) : mod(start - e.start, L);
  return { start: s, end: s + n, strand: e.rc ? flip(strand) : strand };
}
/** [start, end) as shown -> on the original (the same maths the other way). */
export function toOriginal(L, e, start, end, strand = ".") {
  if (plain(e)) return { start, end, strand };
  const n = end - start;
  const s = e.rc ? mod(e.start - (end - 1), L) : mod(start + e.start, L);
  return { start: s, end: s + n, strand: e.rc ? flip(strand) : strand };
}

/** The reading after turning what is shown round (its reverse complement). */
export function reversed(L, e) { return { start: posToOriginal(L, e, L - 1), rc: !(e && e.rc) }; }

/**
 * The reading that starts at position y as shown (0-based). With turn, the sequence is also
 * read on the other strand, starting at y: for a gene on the minus strand, give its last base
 * (end - 1), and it then starts the sequence on the plus strand.
 */
export function startingAt(L, e, y, turn = false) {
  const x = posToOriginal(L, e, y);
  return { start: x, rc: turn ? !(e && e.rc) : !!(e && e.rc) };
}

/** A contig's sequence as shown, from the original (whole, upper or lower case kept). */
export function shownSequence(seq, e) {
  if (plain(e)) return seq;
  const L = seq.length;
  if (!e.rc) return e.start ? seq.slice(e.start) + seq.slice(0, e.start) : seq;
  const cut = mod(e.start + 1, L);
  return revcomp(cut ? seq.slice(cut) + seq.slice(0, cut) : seq);
}

/**
 * The contigs as shown, in order: [{ orig, name, length, start, rc, role, circular, stale }].
 * contigs: [{ name, length, circular }] of the annotation. Edits to a contig that is gone or
 * has another length are stale: shown as such and not applied.
 */
export function shownContigs(contigs, ov) {
  const byName = new Map(contigs.map((c) => [c.name, c]));
  const order = (ov?.order || []).filter((n) => byName.has(n));
  const names = [...order, ...contigs.map((c) => c.name).filter((n) => !order.includes(n))];
  return names.map((n) => {
    const c = byName.get(n);
    const e = ov?.contigs?.[n];
    const ok = e && (e.length == null || e.length === c.length);
    return { orig: n, name: (ok && e.name) || n, length: c.length, start: ok ? e.start || 0 : 0, rc: ok ? !!e.rc : false,
      role: (ok && e.role) || "", circular: ok && e.circular != null ? !!e.circular : !!c.circular, edited: !!ok };
  });
}

/** Contig edits that no longer fit the genome: [{ name, why }]. */
export function staleContigs(contigs, ov) {
  const byName = new Map(contigs.map((c) => [c.name, c]));
  const out = [];
  for (const [n, e] of Object.entries(ov?.contigs || {})) {
    const c = byName.get(n);
    if (!c) out.push({ name: n, why: "This sequence is not in the genome any more." });
    else if (e.length != null && e.length !== c.length) out.push({ name: n, why: "This sequence has another length now." });
  }
  return out;
}

// --- features ----------------------------------------------------------------------------------

const atOf = (f) => ({ chr: f.chr, start: f.start, end: f.end, type: f.type || "" });
const sameAt = (a, f) => !!a && a.chr === f.chr && a.start === f.start && a.end === f.end && (a.type || "") === (f.type || "");

/** The fields an edit can change, and what they are called in the history. */
export const FIELDS = { gene: "name", locusTag: "locus tag", product: "product", note: "note", type: "type", strand: "strand",
  start: "start", end: "end", color: "colour", label: "label", reviewed: "reviewed" };

/**
 * The genome's features as shown, with the overlay applied.
 *   features  the annotation's top-level features (sources.js readFeatures), original places
 *   contigs   [{ name, length, circular }]
 * Returns { features, stale, byKey } where features are new objects (the originals are not
 * touched) on the contigs as shown, each with _key, _orig (the original, or null if added) and
 * cur: "" | "edited" | "added" | "deleted"; reviewed; stale: [{ key, edit, why }].
 * A feature across the origin of a circular contig is given as two pieces: the second has _tail.
 */
export function applyOverlay(features, ov, contigs) {
  const shown = new Map(shownContigs(contigs, ov).map((c) => [c.orig, c]));
  const edits = ov?.features || {};
  const seen = new Set();
  const out = [], stale = [];
  const byKey = new Map();
  const place = (f, base) => {
    const c = shown.get(base.chr);
    if (!c) { out.push(f); return; }
    const p = toShown(c.length, c, base.start, base.end, base.strand);
    f.chr = c.name;
    f.start = p.start;
    f.end = Math.min(p.end, p.start + c.length);
    f.fullEnd = f.end;
    f.strand = p.strand;
    f.blocks = undefined;
    if (base.blocks?.length > 1) {
      // the parts of a spliced feature move with it (only when it does not wrap)
      const parts = base.blocks.map((b) => (Array.isArray(b) ? { start: b[0], end: b[1] } : b))
        .map((b) => toShown(c.length, c, b.start, b.end)).sort((a, b) => a.start - b.start);
      if (parts.every((b) => b.end <= c.length) && f.end <= c.length) f.blocks = parts;
    }
    f.wraps = f.end > c.length;
    f.contigLength = c.length;
    if (f.wraps) {
      const tail = { ...f, start: 0, end: f.end - c.length, _tail: true };
      f.end = c.length;
      tail.end = Math.min(tail.end, c.length);
      out.push(f, tail);
    } else out.push(f);
  };
  for (const f of features) {
    const key = featureKey(f);
    const e = edits[key];
    let use = e;
    if (e) {
      seen.add(key);
      if (!sameAt(e.at, f)) { stale.push({ key, edit: e, why: "The feature has moved or changed since it was edited." }); use = null; }
    }
    const set = use?.set || {};
    const g = { ...f, _key: key, _orig: f, cur: use ? (use.deleted ? "deleted" : Object.keys(set).some((k) => k !== "reviewed") ? "edited" : "") : "",
      reviewed: !!set.reviewed, log: use?.log || [] };
    for (const k of ["gene", "locusTag", "product", "note", "type", "color", "label"]) if (set[k] != null) g[k] = set[k];
    if (set.label != null) g.display = set.label;
    const base = { chr: f.chr, start: set.start ?? f.start, end: set.end ?? f.end, strand: set.strand ?? f.strand, blocks: set.start != null || set.end != null ? null : f.blocks };
    place(g, base);
    byKey.set(key, g);
  }
  for (const [key, e] of Object.entries(edits)) if (!seen.has(key)) stale.push({ key, edit: e, why: "The feature is not in the annotation any more." });
  for (const a of ov?.added || []) {
    const g = { chr: a.chr, start: a.start, end: a.end, strand: a.strand || ".", type: a.type || "CDS", name: a.gene || a.product || "",
      gene: a.gene || "", locusTag: a.locusTag || "", product: a.product || "", note: a.note || "", color: a.color || null, display: a.label || undefined,
      label: a.gene || a.locusTag || a.product || "new feature", id: a.key, attributes: {}, children: [],
      _key: a.key, _orig: null, cur: "added", reviewed: !!a.reviewed, log: a.log || [] };
    if (!shown.has(a.chr)) { stale.push({ key: a.key, edit: a, why: "The sequence it was on is not in the genome any more." }); continue; }
    place(g, a);
    byKey.set(a.key, g);
  }
  return { features: out, stale, byKey };
}

// --- edits (each returns a new overlay; the one given is left as it was) ------------------------------

const clone = (ov) => ({ ...empty(), ...(ov || {}), contigs: { ...(ov?.contigs || {}) }, features: { ...(ov?.features || {}) }, added: [...(ov?.added || [])] });
const stamp = (what) => ({ t: Date.now(), what });
const pushLog = (log, what) => [...(log || []), stamp(what)].slice(-LOG_MAX);

/** Words for a change of fields, for the history and the Undo menu. */
export function describeChange(patch, f) {
  const keys = Object.keys(patch);
  if (keys.length === 1) {
    const k = keys[0], v = patch[k];
    if (k === "gene") return v ? `renamed to ${v}` : "name cleared";
    if (k === "reviewed") return v ? "marked as reviewed" : "review mark taken off";
    if (k === "start" || k === "end") return `an end moved: now ${((k === "end" ? v : f?.end) - (k === "start" ? v : f?.start)).toLocaleString("en-GB")} bp`;
    if (k === "strand") return `strand set to ${v}`;
    if (k === "color") return v ? "colour set" : "colour cleared";
    return `${FIELDS[k] || k} set${v ? ` to ${String(v).slice(0, 60)}` : " to nothing"}`;
  }
  if (keys.every((k) => k === "start" || k === "end")) return `ends moved: now ${((patch.end ?? f?.end) - (patch.start ?? f?.start)).toLocaleString("en-GB")} bp`;
  return `${keys.map((k) => FIELDS[k] || k).join(", ")} changed`;
}

/**
 * Change fields of a feature: f is the original feature (an annotation feature, or an added one
 * by its key). patch holds the fields in the original's terms (start, end, strand on the
 * annotation's sequence). A field set back to the original's value is dropped from the edit.
 */
export function editFeature(ov, f, patch, what = describeChange(patch, f)) {
  const next = clone(ov);
  const key = featureKey(f);
  const ai = next.added.findIndex((a) => a.key === key);
  if (ai >= 0) {
    next.added[ai] = { ...next.added[ai], ...patch, log: pushLog(next.added[ai].log, what) };
    return next;
  }
  const was = next.features[key];
  const set = { ...(was?.set || {}) };
  for (const [k, v] of Object.entries(patch)) {
    const orig = k === "reviewed" ? false : k === "label" || k === "color" ? null : f[k];
    if (v === orig || ((v === "" || v == null || v === false) && (orig === "" || orig == null || orig === false))) delete set[k];
    else set[k] = v;
  }
  const entry = { at: was?.at || atOf(f), set, log: pushLog(was?.log, what) };
  if (was?.deleted) entry.deleted = true;
  if (!Object.keys(set).length && !entry.deleted) delete next.features[key];
  else next.features[key] = entry;
  return next;
}

/** Take a feature out (an added one goes; an annotated one is marked removed). */
export function deleteFeature(ov, f) {
  const next = clone(ov);
  const key = featureKey(f);
  if (next.added.some((a) => a.key === key)) { next.added = next.added.filter((a) => a.key !== key); return next; }
  const was = next.features[key];
  next.features[key] = { at: was?.at || atOf(f), set: { ...(was?.set || {}) }, deleted: true, log: pushLog(was?.log, "removed") };
  return next;
}
/** Put a removed feature back (its other edits stay). */
export function restoreFeature(ov, f) {
  const next = clone(ov);
  const key = featureKey(f);
  const was = next.features[key];
  if (!was) return next;
  const entry = { ...was, log: pushLog(was.log, "put back") };
  delete entry.deleted;
  if (!Object.keys(entry.set || {}).length) delete next.features[key]; else next.features[key] = entry;
  return next;
}
/** Undo every edit of one feature (an added feature goes). */
export function revertFeature(ov, key) {
  const next = clone(ov);
  delete next.features[key];
  next.added = next.added.filter((a) => a.key !== key);
  return next;
}
/** Forget edits by key (stale ones the user has looked at), and contig edits by name. */
export function dropEdits(ov, keys = [], contigNames = []) {
  const next = clone(ov);
  for (const k of keys) { delete next.features[k]; next.added = next.added.filter((a) => a.key !== k); }
  for (const n of contigNames) delete next.contigs[n];
  return next;
}

/** A new feature on the annotation's sequence. Returns { ov, key }. */
export function addFeature(ov, a) {
  const next = clone(ov);
  const key = `new:${next.next || 1}`;
  next.next = (next.next || 1) + 1;
  const rec = { key, chr: a.chr, start: a.start, end: a.end, strand: a.strand || "+", type: a.type || "CDS" };
  for (const k of ["gene", "locusTag", "product", "note", "color", "label"]) if (a[k]) rec[k] = a[k];
  rec.log = [stamp(a.from ? `added from ${a.from}` : "added")];
  next.added.push(rec);
  return { ov: next, key };
}

/** Change how a contig is shown: { name, rc, start, role, circular } (null clears one). */
export function editContig(ov, contig, patch) {
  const next = clone(ov);
  const e = { ...(next.contigs[contig.name] || {}), length: contig.length };
  for (const [k, v] of Object.entries(patch)) {
    if (v == null || v === "" || v === false || (k === "start" && v === 0) || (k === "name" && v === contig.name) || (k === "circular" && v === !!contig.circular)) delete e[k];
    else e[k] = v;
  }
  if (Object.keys(e).length === 1) delete next.contigs[contig.name]; else next.contigs[contig.name] = e;
  return next;
}
/** Show the contigs in this order (names in the annotation; null: as in the file). */
export function setOrder(ov, names, original) {
  const next = clone(ov);
  next.order = names && original && names.join("\n") === original.join("\n") ? null : names;
  return next;
}

// --- writing the curated genome ------------------------------------------------------------------

const enc = (v) => String(v).replace(/%/g, "%25").replace(/;/g, "%3B").replace(/=/g, "%3D").replace(/&/g, "%26").replace(/,/g, "%2C")
  .replace(/\t/g, "%09").replace(/\n/g, "%0A").replace(/\r/g, "%0D");
const dec = (v) => { try { return decodeURIComponent(v); } catch { return v; } };

function readAttrs(col) {
  const out = [];
  for (const kv of col.trim().split(";")) {
    if (!kv) continue;
    const eq = kv.indexOf("=");
    if (eq > 0) out.push([kv.slice(0, eq).trim(), kv.slice(eq + 1).trim()]);
  }
  return out;
}
const getA = (attrs, k) => { const a = attrs.find((x) => x[0] === k); return a ? dec(a[1]) : null; };
function setA(attrs, k, v) {
  const i = attrs.findIndex((x) => x[0] === k);
  if (v == null || v === "") { if (i >= 0) attrs.splice(i, 1); return; }
  if (i >= 0) attrs[i] = [k, enc(v)]; else attrs.push([k, enc(v)]);
}

/**
 * The curated GFF3, as a list of text parts (one per contig, so nothing is joined into one
 * large string). gffText: the original GFF3; features: its top-level features (readFeatures);
 * contigs: [{ name, length, circular }]; fasta: optional async (shownContig) => sequence, to
 * write a ##FASTA section. Removed features and contigs marked "exclude" are left out.
 */
export async function curatedGff3(gffText, ov, features, contigs, { fasta = null, width = 60 } = {}) {
  const shown = shownContigs(contigs, ov).filter((c) => c.role !== "exclude");
  const shownBy = new Map(shown.map((c) => [c.orig, c]));
  const { byKey } = applyOverlay(features, ov, contigs);
  // which top-level feature each line belongs to: by ID, through Parent
  const keyOfId = new Map();
  const origOf = new Map(); // key -> original top-level feature
  for (const f of features) {
    const k = featureKey(f);
    origOf.set(k, f);
    const walk = (x) => { if (x.id) keyOfId.set(x.id, k); for (const c of x.children || []) walk(c); };
    walk(f);
  }
  const head = [];
  const perChr = new Map(shown.map((c) => [c.orig, []]));
  let pos = 0, n = 0, inBody = false;
  while (pos < gffText.length) {
    let nl = gffText.indexOf("\n", pos);
    if (nl < 0) nl = gffText.length;
    const raw = gffText.slice(pos, nl);
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    pos = nl + 1;
    if (line.startsWith("##FASTA") || line.startsWith(">")) break;
    if (!line) continue;
    if (line[0] === "#") {
      if (!inBody && !line.startsWith("##sequence-region") && !line.startsWith("##gff-version")) head.push(line);
      continue;
    }
    inBody = true;
    const c = line.split("\t");
    if (c.length < 9) continue;
    if (c[2] === "region" || c[2] === "source" || c[2] === "chromosome") continue;
    const sc = shownBy.get(c[0]);
    if (!sc) continue;
    const attrs = readAttrs(c[8]);
    const id = getA(attrs, "ID"), parent = getA(attrs, "Parent");
    let s = Number(c[3]) - 1, e = Number(c[4]), strand = c[6];
    let key = (id && keyOfId.get(id)) || (parent && keyOfId.get(parent.split(",")[0])) || null;
    if (!key) key = featureKey({ chr: c[0], start: s, end: e, type: c[2] });
    const g = byKey.get(key);
    const f0 = origOf.get(key);
    if (g && f0 && g.cur === "deleted") continue;
    if (g && f0 && g.cur === "edited") {
      const set = ov.features[key].set;
      if (set.start != null && s === f0.start) s = set.start;
      else if (set.start != null) s = Math.max(0, s + set.start - f0.start);
      if (set.end != null && e === f0.end) e = set.end;
      else if (set.end != null) e = e + set.end - f0.end;
      if (e <= s) continue;
      if (set.strand != null) strand = set.strand;
      if (set.type != null && c[2] === f0.type) c[2] = set.type;
      const isMain = c[2] === (set.type ?? f0.type) || id === f0.id;
      // Name follows what it was taken from (Bakta: the product; others: the gene)
      const oldName = getA(attrs, "Name");
      if (set.gene != null && (getA(attrs, "gene") != null || isMain)) setA(attrs, "gene", set.gene);
      if (set.gene != null && oldName != null && f0.gene && oldName === f0.gene) setA(attrs, "Name", set.gene || g.product || oldName);
      if (set.locusTag != null && (getA(attrs, "locus_tag") != null || isMain)) setA(attrs, "locus_tag", set.locusTag);
      if (set.locusTag != null && oldName != null && f0.locusTag && oldName === f0.locusTag && oldName !== f0.gene) setA(attrs, "Name", set.locusTag || oldName);
      if (set.product != null && (getA(attrs, "product") != null || isMain)) setA(attrs, "product", set.product);
      if (set.product != null && oldName != null && f0.product && oldName === f0.product && oldName !== f0.gene) setA(attrs, "Name", set.product || oldName);
      if (set.note != null && isMain) setA(attrs, "Note", set.note);
    }
    const p = toShown(sc.length, sc, s, e, strand);
    c[0] = sc.name;
    c[3] = String(p.start + 1);
    c[4] = String(p.end);
    c[6] = p.strand;
    c[8] = attrs.map(([k, v]) => `${k}=${v}`).join(";");
    perChr.get(sc.orig).push({ s: p.start, n: n++, text: c.join("\t") });
  }
  // the features added by hand, as one line each (as Bakta writes its genes)
  for (const a of ov?.added || []) {
    const sc = shownBy.get(a.chr);
    if (!sc) continue;
    const p = toShown(sc.length, sc, a.start, a.end, a.strand || "+");
    const attrs = [];
    const id = a.locusTag || a.key.replace(/^new:/, "added_");
    setA(attrs, "ID", id);
    setA(attrs, "Name", a.gene || a.product || id);
    setA(attrs, "locus_tag", a.locusTag);
    setA(attrs, "gene", a.gene);
    setA(attrs, "product", a.product);
    setA(attrs, "Note", a.note);
    const phase = a.type === "CDS" ? "0" : ".";
    perChr.get(sc.orig).push({ s: p.start, n: n++, text: [sc.name, "manual", a.type || "CDS", p.start + 1, p.end, ".", p.strand || "+", phase, attrs.map(([k, v]) => `${k}=${v}`).join(";")].join("\t") });
  }
  const n0 = counts(ov);
  head.push(`# Corrected by hand: ${n0.edited} edited, ${n0.added} added, ${n0.deleted} removed, ${n0.contigs} sequence changes`);
  const parts = ["##gff-version 3\n" + head.join("\n") + "\n"];
  parts.push(shown.map((c) => `##sequence-region ${c.name} 1 ${c.length}\n`).join(""));
  for (const c of shown) {
    const rows = perChr.get(c.orig).sort((a, b) => a.s - b.s || a.n - b.n);
    const region = `${c.name}\tcurated\tregion\t1\t${c.length}\t.\t+\t.\tID=${enc(c.name)};Name=${enc(c.name)}${c.circular ? ";Is_circular=true" : ""}${c.role === "plasmid" ? ";plasmid-name=" + enc(c.name) : ""}\n`;
    parts.push(region + rows.map((r) => r.text + "\n").join(""));
  }
  if (fasta) {
    parts.push("##FASTA\n");
    for (const c of shown) parts.push(fastaRecord(c.name, await fasta(c), width));
  }
  return parts;
}

/** One FASTA record, wrapped. */
export function fastaRecord(header, seq, width = 60) {
  const lines = [">" + header];
  for (let i = 0; i < seq.length; i += width) lines.push(seq.slice(i, i + width));
  return lines.join("\n") + "\n";
}

/** The header of a contig in the curated FASTA. */
export function fastaHeader(c) {
  return `${c.name}${c.circular ? " [topology=circular]" : ""}${c.role === "plasmid" ? " [location=plasmid]" : c.role === "chromosome" ? " [location=chromosome]" : ""}`;
}

/**
 * The curated FASTA as parts, one per contig. seqOf: async (shownContig) => sequence as shown.
 * { all: true } keeps contigs marked "exclude" (the browser shows them).
 */
export async function curatedFasta(ov, contigs, seqOf, { all = false, width = 60 } = {}) {
  const parts = [];
  for (const c of shownContigs(contigs, ov)) {
    if (!all && c.role === "exclude") continue;
    parts.push(fastaRecord(fastaHeader(c), await seqOf(c), width));
  }
  return parts;
}

// GenBank ---------------------------------------------------------------------------------------
const Q = " ".repeat(21);
function qualifier(name, value, quoted = true) {
  const text = quoted ? `/${name}="${String(value).replace(/"/g, "'")}"` : `/${name}=${value}`;
  const out = [];
  let rest = text;
  while (rest.length > 58) {
    let cut = rest.lastIndexOf(" ", 58);
    if (cut < 20) cut = 58;
    out.push(Q + rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^ /, "");
  }
  out.push(Q + rest);
  return out.join("\n") + "\n";
}
function locationText(f, L) {
  const parts = f.blocks?.length > 1 ? f.blocks.map((b) => [b.start, b.end]) : f.wraps || f.end > L ? [[f.start, L], [0, f.end - L]] : [[f.start, f.end]];
  const r = (a, b) => (b - a === 1 ? `${a + 1}` : `${a + 1}..${b}`);
  const body = parts.length > 1 ? `join(${parts.map(([a, b]) => r(a, b)).join(",")})` : r(parts[0][0], parts[0][1]);
  return f.strand === "-" ? `complement(${body})` : body;
}
function featureLine(key, loc) {
  const head = "     " + key.padEnd(16);
  if (loc.length <= 58) return head + loc + "\n";
  const out = [];
  let rest = loc;
  while (rest.length > 58) {
    let cut = rest.lastIndexOf(",", 57) + 1;
    if (cut < 1) cut = 58;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  out.push(rest);
  return head + out.join("\n" + Q) + "\n";
}
const GENE_TYPES = new Set(["CDS", "tRNA", "rRNA", "tmRNA", "ncRNA"]);
const QUAL_SKIP = new Set(["ID", "Name", "Parent", "gene", "locus_tag", "product", "Note", "Is_circular", "Dbxref", "inference"]);

/**
 * The curated GenBank, as parts (one per contig). features: the annotation's features
 * (readFeatures); seqOf: async (shownContig) => sequence as shown; when: the LOCUS date.
 */
export async function curatedGenbank(ov, features, contigs, seqOf, { when = new Date(), organism = "" } = {}) {
  const { features: shown } = applyOverlay(features, ov, contigs);
  const date = when.toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" }).replace(/ /g, "-").toUpperCase().replace("SEPT", "SEP");
  const parts = [];
  for (const c of shownContigs(contigs, ov)) {
    if (c.role === "exclude") continue;
    const seq = await seqOf(c);
    const L = seq.length;
    const lines = [];
    lines.push(`LOCUS       ${c.name.slice(0, 28).padEnd(28)} ${String(L).padStart(9)} bp    DNA     ${c.circular ? "circular" : "linear  "} BCT ${date}\n`);
    lines.push(`DEFINITION  ${organism ? organism + " " : ""}${c.name}${c.role === "plasmid" ? ", plasmid" : c.role === "chromosome" ? ", chromosome" : ""}.\n`);
    lines.push(`ACCESSION   ${c.name.slice(0, 40)}\nVERSION     ${c.name.slice(0, 40)}\nKEYWORDS    .\nSOURCE      ${organism || "."}\n  ORGANISM  ${organism || "."}\n`);
    lines.push("FEATURES             Location/Qualifiers\n");
    lines.push(featureLine("source", `1..${L}`));
    lines.push(qualifier("mol_type", "genomic DNA"));
    if (organism) lines.push(qualifier("organism", organism));
    if (c.role === "plasmid") lines.push(qualifier("plasmid", c.name));
    const mine = shown.filter((f) => f.chr === c.name && !f._tail && f.cur !== "deleted").sort((a, b) => a.start - b.start);
    for (const f of mine) {
      const full = { ...f, end: f.fullEnd ?? f.end };
      const loc = locationText(full, L);
      const type0 = f.type === "gene" && f._orig?.children?.length ? f._orig.children[0].type : f.type || "misc_feature";
      // (GenBank feature keys are 15 letters at most: other kinds go in as misc_feature)
      const type = type0 === "regulatory_region" ? "regulatory" : type0.length > 15 ? "misc_feature" : type0;
      if (GENE_TYPES.has(type) && f.locusTag) {
        lines.push(featureLine("gene", loc));
        if (f.gene) lines.push(qualifier("gene", f.gene));
        if (f.locusTag) lines.push(qualifier("locus_tag", f.locusTag));
      }
      lines.push(featureLine(type.slice(0, 15), loc));
      if (f.gene) lines.push(qualifier("gene", f.gene));
      if (f.locusTag) lines.push(qualifier("locus_tag", f.locusTag));
      const attrs = f.attributes || {};
      for (const x of String(attrs.inference || "").split(",").filter(Boolean)) lines.push(qualifier("inference", x));
      if (type === "CDS") {
        lines.push(qualifier("codon_start", 1, false));
        lines.push(qualifier("transl_table", 11, false));
      }
      if (f.product) lines.push(qualifier("product", f.product));
      if (f.note) lines.push(qualifier("note", f.note));
      if (type !== type0 && type0 !== "regulatory_region") lines.push(qualifier("note", `type: ${type0}`));
      for (const x of String(attrs.Dbxref || "").split(",").filter(Boolean)) lines.push(qualifier("db_xref", x));
      if (type === "CDS") {
        const dna = full.end > L ? seq.slice(full.start) + seq.slice(0, full.end - L) : seq.slice(full.start, full.end);
        const prot = translate(full.strand === "-" ? revcomp(dna) : dna, { cds: true }).replace(/\*$/, "");
        if (prot && !prot.includes("*")) lines.push(qualifier("translation", prot));
      }
      for (const [k, v] of Object.entries(attrs)) {
        if (QUAL_SKIP.has(k) || v == null || v === "" || !/^[a-z_]+$/.test(k)) continue;
        lines.push(qualifier(k, Array.isArray(v) ? v.join(",") : v));
      }
    }
    lines.push("ORIGIN\n");
    const low = seq.toLowerCase();
    for (let i = 0; i < L; i += 60) {
      let row = String(i + 1).padStart(9);
      for (let j = i; j < Math.min(L, i + 60); j += 10) row += " " + low.slice(j, Math.min(j + 10, L));
      lines.push(row + "\n");
    }
    lines.push("//\n");
    parts.push(lines.join(""));
  }
  return parts;
}

/** Which contigs the GFF3 marks circular (region rows with Is_circular=true). */
export function circularInGff(gffText) {
  const out = new Set();
  const stop = gffText.indexOf("\n##FASTA");
  const re = /^(\S+)\t[^\t]*\tregion\t[^\n]*Is_circular=true/gm;
  for (let m; (m = re.exec(gffText)) && (stop < 0 || m.index < stop);) out.add(m[1]);
  return out;
}
/** Which contigs a FASTA's headers mark circular ([topology=circular], circular=true). */
export function circularInFasta(head) {
  const out = new Set();
  for (const m of head.matchAll(/^>(\S+)[^\n]*(?:\[topology=circular\]|circular=true|\bcircular\b)/gim)) out.add(m[1]);
  return out;
}
