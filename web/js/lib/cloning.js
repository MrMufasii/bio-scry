// Cloning simulation: cut a sequence with restriction enzymes, join the pieces,
// and the two assembly methods that work by sequence overlap (Gibson) or by Type
// IIS cutting (Golden Gate). Plain functions, no DOM, so they run on the page and
// under Node (test/cloning.test.mjs).
//
// A fragment is a linear sequence record (lib/seqio.js) plus its ends:
//   { ...rec, left, right }
// where an end is { overhang: "", kind: "blunt" | "5'" | "3'", enzyme: null }.
// A fragment's `seq` is its whole extent, the single-stranded overhang at each end
// included, written as the strand shown; `overhang` is those same bases, so the
// overhang at one end appears both in `seq` and in `overhang`. Two ends pair when
// their kinds agree and their overhang text is the same: the two single strands
// then lie on opposite strands over complementary bases. A join keeps one copy of
// the overhang, so the next fragment starts after it.
import { revcomp } from "../browser/seqtools.js";
import { ENZYMES, enzymeByName, findSites } from "../browser/enzymes.js";
import { sliceLen, concat, circularize, reverseComplement } from "./seqedit.js";

export const BLUNT = { overhang: "", kind: "blunt", enzyme: null };

/** The enzymes that cut outside their site (Type IIS), for Golden Gate. */
export const TYPE_IIS = ENZYMES.filter((e) => e.cut > e.length || e.cut < 0 || e.cutBottom > e.length || e.cutBottom < 0);

/**
 * Cut a record with the named enzymes.
 * @returns {{ fragments: object[], sites: object[] }} fragments in order along the
 *   molecule (a circular one starts at its first cut); `sites` as findSites gives them
 */
export function cut(rec, enzymeNames) {
  const enzymes = enzymeNames.map((n) => (typeof n === "string" ? enzymeByName(n) : n)).filter(Boolean);
  if (!enzymes.length) throw new Error("Choose at least one enzyme.");
  const len = rec.seq.length;
  const sites = findSites(rec.seq, enzymes, { circular: rec.circular });
  if (!sites.length) return { fragments: [], sites: [] };
  // Each cut leaves two ends. In the coordinates of the strand shown the cut is at
  // `at` on that strand and `d` bases further on the other one, so the overhang is
  // the bases between the two: 5' when the other strand is cut later, 3' when
  // earlier. `d` has the same sign whichever strand carries the recognition site.
  const cuts = sites.map((s) => {
    const e = enzymes.find((x) => x.name === s.enzyme);
    const d = e.cutBottom - e.cut;
    return { at: s.cut, d, enzyme: e.name, kind: d > 0 ? "5'" : d < 0 ? "3'" : "blunt", site: s };
  }).sort((a, b) => a.at - b.at);
  const fragments = [];
  const end = (c, piece, side) => (c
    ? { overhang: Math.abs(c.d) ? (side === "right" ? piece.seq.slice(piece.seq.length - Math.abs(c.d)) : piece.seq.slice(0, Math.abs(c.d))) : "",
      kind: c.kind, enzyme: c.enzyme }
    : { ...BLUNT });
  const push = (piece, before, after, i) => {
    fragments.push({ ...piece, name: `${rec.name || "fragment"} ${i + 1}`, left: end(before, piece, "left"), right: end(after, piece, "right") });
  };
  if (rec.circular) {
    for (let i = 0; i < cuts.length; i++) {
      const before = cuts[i];
      const after = cuts[(i + 1) % cuts.length];
      // bases from this cut to the next one going forward (all the way round when there is only one)
      const gap = (((after.at - before.at) % len) + len) % len || len;
      const from = before.at + Math.min(0, before.d);
      const size = gap + Math.max(0, after.d) - Math.min(0, before.d);
      push(sliceLen(rec, from, size), before, after, i);
    }
  } else {
    for (let i = 0; i <= cuts.length; i++) {
      const before = cuts[i - 1] || null;
      const after = cuts[i] || null;
      const from = Math.max(0, before ? before.at + Math.min(0, before.d) : 0);
      const to = Math.min(len, after ? after.at + Math.max(0, after.d) : len);
      if (to <= from) continue;
      push(sliceLen({ ...rec, circular: false }, from, to - from), before, after, i);
    }
  }
  return { fragments, sites };
}

/** True when two ends can be ligated (the overhangs pair, or both are blunt). */
export function endsMatch(a, b) {
  if (a.kind === "blunt" && b.kind === "blunt") return true;
  if (a.kind !== b.kind || !a.overhang || a.overhang.length !== b.overhang.length) return false;
  return a.overhang === b.overhang;
}

/** The same fragment read from the other strand: its ends swap and each is read anew. */
export const flip = (f) => {
  const r = reverseComplement(f);
  const other = (e) => ({ ...e, overhang: revcomp(e.overhang || "") });
  return { ...r, left: other(f.right), right: other(f.left) };
};

/**
 * Ligate fragments into one molecule.
 * The first fragment sets the direction; each next one is taken as given or
 * flipped, whichever end matches. With `circular`, the last end must match the
 * first. Returns the record, or throws with which join failed.
 */
export function ligate(fragments, { circular = true, name = "" } = {}) {
  if (!fragments.length) throw new Error("No fragments to join.");
  const chain = [fragments[0]];
  for (let i = 1; i < fragments.length; i++) {
    const prev = chain[chain.length - 1];
    const next = fragments[i];
    const flipped = flip(next);
    if (endsMatch(prev.right, next.left)) chain.push(next);
    else if (endsMatch(prev.right, flipped.left)) chain.push(flipped);
    else throw new Error(`${prev.name} and ${next.name} do not fit: ${endText(prev.right)} cannot join ${endText(next.left)}.`);
  }
  const last = chain[chain.length - 1];
  if (circular && !endsMatch(last.right, chain[0].left)) {
    throw new Error(`The ends do not close the circle: ${endText(last.right)} cannot join ${endText(chain[0].left)}.`);
  }
  // Each join is one copy of the overhang: it belongs to both fragments, so the
  // next piece starts after it.
  const pieces = chain.map((f, i) => ({ rec: f, skip: i === 0 ? 0 : f.left.overhang.length }));
  const joined = concat(pieces, { name: name || chain[0].name, circular: false });
  const out = circular ? circularize(joined, last.right.overhang.length) : joined;
  out.circular = circular;
  return out;
}
export const endText = (e) => (e.kind === "blunt" ? "a blunt end" : `a ${e.kind} ${e.overhang} overhang`);

/**
 * Gibson assembly (and any other method that joins by homology: NEBuilder, HiFi,
 * In-Fusion, SLIC). Fragments are joined where their ends share at least
 * `minOverlap` identical bases; a fragment may be flipped.
 * @returns {{ product: object, joins: { left: string, right: string, overlap: number }[] }}
 */
export function gibson(fragments, { minOverlap = 15, maxOverlap = 80, circular = true, name = "" } = {}) {
  if (fragments.length < 2) throw new Error("Gibson assembly needs at least two fragments.");
  const overlapOf = (a, b) => {
    const max = Math.min(maxOverlap, a.seq.length, b.seq.length);
    for (let n = max; n >= minOverlap; n--) if (a.seq.slice(a.seq.length - n) === b.seq.slice(0, n)) return n;
    return 0;
  };
  const chain = [fragments[0]];
  const rest = fragments.slice(1);
  const joins = [];
  while (rest.length) {
    const prev = chain[chain.length - 1];
    let found = -1;
    let piece = null;
    let n = 0;
    for (let i = 0; i < rest.length && !piece; i++) {
      for (const cand of [rest[i], flip(rest[i])]) {
        n = overlapOf(prev, cand);
        if (n) { found = i; piece = cand; break; }
      }
    }
    if (!piece) {
      throw new Error(`Nothing overlaps the end of ${prev.name} by ${minOverlap} bases or more. Check the primer tails, or lower the overlap.`);
    }
    rest.splice(found, 1);
    joins.push({ left: prev.name, right: piece.name, overlap: n });
    chain.push({ ...piece, left: { ...BLUNT }, right: { ...BLUNT }, _skip: n });
  }
  let overlap = 0;
  if (circular) {
    overlap = overlapOf(chain[chain.length - 1], chain[0]);
    if (!overlap) throw new Error(`The last fragment does not overlap the first by ${minOverlap} bases or more, so the product cannot close.`);
    joins.push({ left: chain[chain.length - 1].name, right: chain[0].name, overlap });
  }
  const product = concat(chain.map((f, i) => ({ rec: f, skip: i === 0 ? 0 : f._skip })), { name: name || "Gibson product", circular: false });
  const out = circular ? circularize(product, overlap) : product;
  out.circular = circular;
  return { product: out, joins };
}

/**
 * Golden Gate assembly: every part is cut with one Type IIS enzyme, the piece
 * between the two cuts is kept, and the pieces are joined by their four-base
 * overhangs into a circle. Parts are given as records (a plasmid or a linear
 * insert); the piece kept is the one that does not carry the enzyme's own sites.
 * @returns {{ product: object, pieces: object[] }}
 */
export function goldenGate(parts, { enzyme = "BsaI", circular = true, name = "" } = {}) {
  const e = typeof enzyme === "string" ? enzymeByName(enzyme) : enzyme;
  if (!e) throw new Error(`${enzyme} is not in the enzyme table.`);
  if (!TYPE_IIS.includes(e)) throw new Error(`${e.name} cuts inside its site, so it cannot be used for Golden Gate. Use BsaI, BsmBI, BbsI, SapI or another Type IIS enzyme.`);
  const pieces = [];
  for (const part of parts) {
    const { fragments, sites } = cut(part, [e]);
    if (sites.length !== 2) {
      const what = `${part.name || "A part"} has ${sites.length} ${e.name} site${sites.length === 1 ? "" : "s"}`;
      throw new Error(sites.length > 2
        ? `${what}: a part needs exactly two, one at each end of the piece to be joined. Remove the site inside it, or assemble with another enzyme.`
        : `${what}: two are needed to release a piece.`);
    }
    // the piece to keep is the one left without a site of the enzyme in it
    const keep = fragments.filter((f) => findSites(f.seq, [e], { circular: false }).length === 0);
    if (keep.length !== 1) {
      throw new Error(`${part.name || "A part"} releases ${keep.length} pieces without a ${e.name} site; it should release one. Check how many sites it has.`);
    }
    pieces.push({ ...keep[0], name: part.name || keep[0].name });
  }
  // order the pieces by their overhangs, starting from the first part given
  const chain = [pieces[0]];
  const rest = pieces.slice(1);
  while (rest.length) {
    const prev = chain[chain.length - 1];
    let at = -1;
    let piece = null;
    for (let i = 0; i < rest.length && !piece; i++) {
      for (const cand of [rest[i], flip(rest[i])]) if (endsMatch(prev.right, cand.left)) { at = i; piece = cand; break; }
    }
    if (!piece) throw new Error(`No part starts with ${endText(prev.right)} to follow ${prev.name}. Check the overhangs.`);
    rest.splice(at, 1);
    chain.push(piece);
  }
  const product = ligate(chain, { circular, name: name || "Golden Gate product" });
  return { product, pieces: chain };
}

/**
 * A PCR product from a template and two primers (the tails need not match the
 * template, so this is also how a Gibson fragment is made). Returns the product
 * as a fragment with blunt ends.
 */
export function pcr(rec, forward, reverse, { minAnneal = 15, name = "" } = {}) {
  const f = String(forward).replace(/\s+/g, "").toUpperCase();
  const r = String(reverse).replace(/\s+/g, "").toUpperCase();
  if (f.length < minAnneal || r.length < minAnneal) throw new Error(`Both primers need at least ${minAnneal} bases.`);
  const len = rec.seq.length;
  // a circular template is searched on two copies, so a product may cross the origin
  const ext = rec.circular ? rec.seq + rec.seq : rec.seq;
  // The longest 3' piece of the primer that binds; its site must be the only one
  // (on a circle the same site found twice, one length apart, is one site).
  const anneal = (primer, strand, which) => {
    for (let n = primer.length; n >= minAnneal; n--) {
      const tail = primer.slice(primer.length - n);
      const probe = strand === "+" ? tail : revcomp(tail);
      const hits = [];
      for (let at = ext.indexOf(probe); at >= 0; at = ext.indexOf(probe, at + 1)) hits.push(at);
      if (!hits.length) continue;
      const places = new Set(hits.map((at) => (rec.circular ? at % len : at)));
      if (places.size > 1) throw new Error(`The ${which} primer binds the template in ${places.size} places, so the product would not be one piece.`);
      return { hits, n, tail: primer.slice(0, primer.length - n) };
    }
    throw new Error(`The ${which} primer's last ${minAnneal} bases are not in the template, so it would not bind.`);
  };
  const a = anneal(f, "+", "forward");
  const b = anneal(r, "-", "reverse");
  const from = a.hits[0];
  const to = Math.min(...b.hits.filter((at) => at + b.n > from).map((at) => at + b.n));
  if (!Number.isFinite(to)) throw new Error("The primers face away from each other, so nothing would be amplified.");
  if (rec.circular && to - from > len) throw new Error("The primers face away from each other, so nothing would be amplified.");
  const middle = sliceLen(rec, from, to - from);
  const seq = a.tail + middle.seq + revcomp(b.tail);
  const features = middle.features.map((x) => ({ ...x, start: x.start + a.tail.length, end: x.end + a.tail.length }));
  return { name: name || `${rec.name || "template"} PCR product`, type: "dna", description: "", seq, circular: false, features,
    left: { ...BLUNT }, right: { ...BLUNT } };
}

/** A record as a fragment with blunt ends (a linear insert given as a sequence). */
export const asFragment = (rec) => ({ ...rec, circular: false, left: { ...BLUNT }, right: { ...BLUNT } });

/**
 * A PCR product when the primers do not match the template exactly.
 *
 * `pcr` above wants the 3' part of each primer to be in the template letter for letter,
 * which is the right thing for a design. A primer that is being used on a template it was
 * not designed for — one allele against another, a degenerate primer, a mutagenesis primer
 * — binds anyway, as long as its last few bases are right, and the product carries the
 * primer's bases, not the template's. That is what this does.
 *
 * Mismatches are weighted towards the 3' end: a primer with a mismatch in its last
 * `exact3` bases is not taken as binding at all, and the rest are counted.
 *
 * @returns {{ ...record, left, right, forwardSite, reverseSite }}
 */
export function pcrMismatch(rec, forward, reverse, { mismatches = 3, exact3 = 3, minAnneal = 15, name = "" } = {}) {
  const f = String(forward).replace(/\s+/g, "").toUpperCase();
  const r = String(reverse).replace(/\s+/g, "").toUpperCase();
  if (f.length < minAnneal || r.length < minAnneal) throw new Error(`Both primers need at least ${minAnneal} bases.`);
  const len = rec.seq.length;
  const ext = (rec.circular ? rec.seq + rec.seq : rec.seq).toUpperCase();
  const best = (primer, strand, which) => {
    // the longest 3' piece that could anneal, then the place it fits with fewest mismatches
    const hits = [];
    for (let n = Math.min(primer.length, 40); n >= minAnneal; n--) {
      const tail = primer.slice(primer.length - n);
      const probe = strand === "+" ? tail : revcomp(tail);
      for (let at = 0; at + n <= ext.length; at++) {
        const d = countMismatches(probe, ext, at, strand === "+" ? exact3 : -exact3);
        if (d >= 0 && d <= mismatches) hits.push({ at, n, d, tailLen: primer.length - n });
      }
      if (hits.length) break;
    }
    if (!hits.length) throw new Error(`The ${which} primer does not bind the template, even allowing ${mismatches} mismatches.`);
    hits.sort((a, b) => a.d - b.d || a.at - b.at);
    const top = hits.filter((h) => h.d === hits[0].d);
    const places = new Set(top.map((h) => (rec.circular ? h.at % len : h.at)));
    return { ...top[0], places: places.size };
  };
  const a = best(f, "+", "forward");
  const b = best(r, "-", "reverse");
  const from = a.at;
  const to = b.at + b.n;
  if (to <= from) throw new Error("The primers face away from each other, so nothing would be amplified.");
  if (rec.circular && to - from > len) throw new Error("The primers face away from each other, so nothing would be amplified.");
  const middle = sliceLen(rec, from, to - from);
  // the primers' own bases win over the template's: that is what ends up in the product
  const body = f + middle.seq.slice(a.n, middle.seq.length - b.n) + revcomp(r);
  const shift = f.length - a.n;        // the 5' tail of the forward primer
  const features = middle.features.map((x) => ({ ...x, start: x.start + shift, end: x.end + shift }));
  return { name: name || `${rec.name || "template"} PCR product`, type: "dna", description: "", seq: body,
    circular: false, features, left: { ...BLUNT }, right: { ...BLUNT },
    forwardMismatches: a.d, reverseMismatches: b.d, forwardSites: a.places, reverseSites: b.places,
    forwardSite: { start: from, end: from + a.n }, reverseSite: { start: to - b.n, end: to } };
}

/**
 * Mismatches between a probe and the text at `at`, or -1 when the end that matters is wrong.
 * A positive `exact` guards the probe's own 3' end (the right of it); a negative one guards
 * the left, which is where a reverse primer's 3' end lands once it has been flipped.
 */
function countMismatches(probe, text, at, exact) {
  const guard = Math.abs(exact);
  let d = 0;
  for (let i = 0; i < probe.length; i++) {
    if (probe[i] === text[at + i]) continue;
    const nearEnd = exact >= 0 ? i >= probe.length - guard : i < guard;
    if (nearEnd) return -1;
    d++;
  }
  return d;
}
