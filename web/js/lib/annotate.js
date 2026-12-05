// Putting names on a sequence someone has pasted in.
//
// Three ways, in order of how sure each one is:
//
//  1. Short elements with a fixed sequence — a T7 promoter, loxP, an operator. These are
//     found letter for letter, and a letter-for-letter match is not a guess.
//  2. Peptides with a fixed sequence — a His tag, a TEV site, an epitope. The DNA for one
//     of these is whatever codons the person who cloned it chose, so they are found in the
//     translation, in all six frames, and reported in DNA coordinates.
//  3. Features of sequences already in the library. If a plasmid here is annotated, the
//     same piece in a new one can take the same name. This is what makes the whole thing
//     useful for a lab's own vectors, and it is the only part that improves by itself.
//
// What this is not: a database of every feature in every commercial vector. Those sets
// are somebody's property and are not redistributed here. A found feature carries where
// it came from, so nothing in a map is anonymous.
//
// DOM-free: it runs on the page, in a worker and under Node (test/annotate.test.mjs).
import { revcomp, translate } from "../browser/seqtools.js";
import { search, exactMatches } from "./search.js";
import { DNA_MOTIFS, PEPTIDES } from "./features.js";

export const DEFAULTS = {
  motifs: true,        // the short fixed elements
  peptides: true,      // tags and protease sites, in the translation
  library: true,       // features of annotated sequences handed in
  minIdentity: 0.95,   // for a feature copied from the library
  minCoverage: 0.9,
  minLength: 40,       // a library feature shorter than this is not worth searching for
  maxFeatures: 400,
};

/**
 * Features for a sequence.
 * `sources.library` is `[{ name, seq, circular, features }]` — annotated sequences to take
 * names from. Nothing is written: the features are returned for the caller to accept.
 *
 * @returns {{ name, type, start, end, strand, colour?, note, from, identity }[]}
 */
export function annotate(rec, sources = {}, opts = {}) {
  const o = { ...DEFAULTS, ...opts };
  const seq = String(rec.seq || "").toUpperCase();
  if (!seq) return [];
  const subject = [{ id: "target", name: rec.name || "sequence", seq, circular: !!rec.circular }];
  const found = [];

  if (o.motifs) {
    for (const m of DNA_MOTIFS) {
      for (const hit of exactMatches(subject, m.seq, { max: 20 })) {
        found.push({ name: m.name, type: m.type, start: hit.start, end: hit.end, strand: hit.strand === "-" ? -1 : 1,
          colour: m.colour, note: m.note || "", from: "a known element", identity: 1, length: hit.length });
      }
    }
  }

  if (o.peptides) found.push(...peptideHits(seq, !!rec.circular));

  if (o.library) {
    for (const src of sources.library || []) {
      if (!src || src.seq === seq) continue;
      for (const f of src.features || []) {
        const piece = featureSeq(src, f);
        if (!piece || piece.length < o.minLength) continue;
        for (const hit of search(subject, piece, { minIdentity: o.minIdentity, minCoverage: o.minCoverage, maxHits: 6 })) {
          const strand = (hit.strand === "-" ? -1 : 1) * (f.strand === -1 ? -1 : 1);
          found.push({ name: f.name || f.type, type: f.type || "misc_feature", start: hit.start,
            end: hit.end, strand, colour: f.colour, note: f.q?.product || f.note || "",
            from: `${src.name}`, identity: hit.identity, length: hit.length });
        }
      }
    }
  }
  return tidy(found, seq.length).slice(0, o.maxFeatures);
}

/** The letters of a feature, the right way round, including one that crosses the origin. */
export function featureSeq(rec, f) {
  const seq = String(rec.seq || "");
  const start = Math.min(f.start, f.end);
  const end = Math.max(f.start, f.end);
  const text = f.start >= f.end && rec.circular ? seq.slice(f.start) + seq.slice(0, f.end) : seq.slice(start, end);
  return f.strand === -1 ? revcomp(text) : text;
}

/**
 * Tags and sites found in the translation.
 * Every frame of both strands is translated and the peptides looked for in the protein;
 * a hit comes back in the DNA's own coordinates, so it sits on the map where the codons are.
 */
export function peptideHits(seq, circular = false) {
  const out = [];
  const n = seq.length;
  const text = circular && n > 300 ? seq + seq.slice(0, 300) : seq;
  const rc = revcomp(text);
  for (const strand of [1, -1]) {
    const dna = strand === 1 ? text : rc;
    for (let frame = 0; frame < 3; frame++) {
      const protein = translate(dna.slice(frame));
      for (const p of PEPTIDES) {
        const needle = p.aa;
        for (let at = protein.indexOf(needle); at >= 0; at = protein.indexOf(needle, at + 1)) {
          const from = frame + at * 3;
          const to = from + needle.length * 3;
          if (to > dna.length) break;
          // back to the forward strand's coordinates
          const start = strand === 1 ? from : dna.length - to;
          if (start >= n) continue;
          out.push({ name: p.name, type: p.type || "CDS", start: start % n, end: (start % n) + (to - from),
            strand, colour: p.colour, note: p.note || `${needle} in frame ${strand === 1 ? "+" : "-"}${frame + 1}`,
            from: "a known peptide", identity: 1, length: to - from });
        }
      }
    }
  }
  return out;
}

/**
 * One feature per place. The same element found twice — by its own sequence and again
 * through a library plasmid that has it — is one feature, and the surer of the two wins.
 */
function tidy(found, n) {
  const rank = (f) => (f.from === "a known element" ? 3 : f.from === "a known peptide" ? 2 : 1);
  const out = [];
  for (const f of found.sort((a, b) => rank(b) - rank(a) || b.length - a.length || b.identity - a.identity)) {
    const same = out.find((x) => x.strand === f.strand && overlap(x, f, n) > 0.8 * Math.min(x.length, f.length));
    if (same) continue;
    out.push(f);
  }
  return out.sort((a, b) => a.start - b.start || b.length - a.length);
}

/** How many bases two features share, counting round the origin. */
function overlap(a, b, n) {
  const spans = (f) => (f.end <= n ? [[f.start, f.end]] : [[f.start, n], [0, f.end - n]]);
  let total = 0;
  for (const [as, ae] of spans(a)) for (const [bs, be] of spans(b)) total += Math.max(0, Math.min(ae, be) - Math.max(as, bs));
  return total;
}
