// Designing a cloning experiment, as opposed to simulating one.
//
// lib/cloning.js answers "what comes out?": cut this, join that, amplify this. This module
// answers the questions asked before the bench: what primers do I order, will these four
// overhangs really go together in the right order, is there a site in my insert that has to
// go, which way round will the insert land, and what does the protocol look like.
//
// Everything here is plain functions over records and fragments, with the same shapes
// lib/cloning.js uses. Melting temperatures come from lib/tm.js (the published
// nearest-neighbour parameters), not from a rule of thumb.
//
// DOM-free: it runs on the page, in a worker and under Node (test/clonedesign.test.mjs).
import { revcomp } from "../browser/seqtools.js";
import { findSites, enzymeByName } from "../browser/enzymes.js";
import { sliceLen } from "./seqedit.js";
import { tm, growFrom, growTo, profile, clean } from "./tm.js";
import { BLUNT, endText, endsMatch, flip } from "./cloning.js";
import { codonsOf } from "./mutagenesis.js";
import { synonymous } from "./codon.js";

const COMP = { A: "T", C: "G", G: "C", T: "A" };

// ============================================================ overlap assembly (Gibson)
export const OVERLAP_DEFAULTS = {
  overlapTm: 60,        // the overlap itself has to melt at about this
  annealTm: 60,         // the part that sits on the template in the first rounds
  minOverlap: 15,
  maxOverlap: 40,
  minAnneal: 18,
  maxAnneal: 35,
};

/**
 * The primers that make a set of fragments assemble by overlap: Gibson, NEBuilder HiFi,
 * In-Fusion, SLIC. Each fragment is amplified with a pair whose 5' tails are the ends of
 * its neighbours, so the products share identical ends.
 *
 * `fragments` are records in the order they are to be joined. With `circular` the last one
 * is joined back to the first.
 *
 * @returns {{ pieces: object[], junctions: object[], warnings: string[] }}
 *   a piece is { name, forward, reverse, product }, and a primer is
 *   { seq, tail, anneal, annealTm, fullTm, length, gc, hairpin, selfDimer }
 */
export function overlapPrimers(fragments, opts = {}) {
  const o = { ...OVERLAP_DEFAULTS, ...opts };
  const circular = opts.circular !== false;
  if (fragments.length < 2) throw new Error("Overlap assembly needs at least two fragments.");
  const n = fragments.length;
  const seqs = fragments.map((f) => clean(f.seq));
  const warnings = [];

  // A junction's overlap straddles the join: so many bases from the end of the fragment
  // before, so many from the start of the one after. It is grown a base at a time from
  // each side until it melts at the temperature asked for, which keeps both primers short.
  // The left half becomes the 5' tail of the next fragment's forward primer, the right half
  // the 5' tail of this fragment's reverse primer, so the two products share the whole of it.
  const junctions = [];
  const last = circular ? n : n - 1;
  for (let i = 0; i < last; i++) {
    const j = (i + 1) % n;
    const junction = growJunction(seqs[i], seqs[j], o, opts);
    if (junction.tm < o.overlapTm) {
      warnings.push(`The overlap at ${fragments[i].name} → ${fragments[j].name} only reaches `
        + `${junction.tm.toFixed(1)} °C at ${junction.overlap.length} bases, below the ${o.overlapTm} °C asked for. `
        + "It is AT-rich; a different place to join would be hotter.");
    }
    junctions.push({ from: fragments[i].name, to: fragments[j].name, index: i, ...junction });
  }

  const pieces = fragments.map((frag, i) => {
    const seq = seqs[i];
    const before = circular ? junctions[(i - 1 + n) % n] : junctions[i - 1];
    const after = circular ? junctions[i] : junctions[i];
    // forward: the tail is the end of the fragment before, the anneal is the start of this one
    const fAnneal = growFrom(seq, 0, { target: o.annealTm, min: o.minAnneal, max: o.maxAnneal, ...opts })
      || { seq: seq.slice(0, Math.min(o.maxAnneal, seq.length)) };
    // reverse: reads the other strand, so the tail is the reverse complement of the start of
    // the fragment after this one
    const rGrown = growTo(seq, seq.length, { target: o.annealTm, min: o.minAnneal, max: o.maxAnneal, ...opts })
      || { seq: seq.slice(Math.max(0, seq.length - o.maxAnneal)) };
    const rAnneal = revcomp(rGrown.seq);
    const fTail = before ? before.left : "";
    // the tail of the reverse primer is the start of the next fragment, read the other way
    const rTail = after ? revcomp(after.right) : "";
    const forward = oligo(fTail, fAnneal.seq, opts);
    const reverse = oligo(rTail, rAnneal, opts);
    // the product carries both tails: the one on the forward primer at the 5' end, and the
    // reverse primer's tail at the other, written on the strand shown
    return { name: frag.name, forward, reverse, product: fTail + seq + (after ? after.right : "") };
  });

  // a junction that is only as good as another one in the same reaction
  for (let i = 0; i < junctions.length; i++) {
    for (let j = i + 1; j < junctions.length; j++) {
      const a = junctions[i].overlap;
      const b = junctions[j].overlap;
      const share = longestShared(a, b);
      if (share >= 12) {
        warnings.push(`The overlaps at ${junctions[i].from} → ${junctions[i].to} and `
          + `${junctions[j].from} → ${junctions[j].to} share a stretch of ${share} bases. `
          + "Fragments could swap places. Move one of the joins along.");
      }
    }
  }
  return { pieces, junctions, warnings };
}

/**
 * The overlap at one join, grown from both sides until it is hot enough.
 * @returns {{ overlap, left, right, tm, length }} `left` comes off the end of the fragment
 *   before the join, `right` off the start of the one after; together they are the overlap.
 */
export function growJunction(before, after, o = OVERLAP_DEFAULTS, opts = {}) {
  const settings = { ...OVERLAP_DEFAULTS, ...o };
  let k = Math.ceil(settings.minOverlap / 2);
  let m = settings.minOverlap - k;
  k = Math.min(k, before.length);
  m = Math.min(m, after.length);
  const made = () => before.slice(before.length - k) + after.slice(0, m);
  let overlap = made();
  while (overlap.length < settings.maxOverlap && tm(overlap, opts) < settings.overlapTm) {
    // take from whichever side still has sequence, keeping the two halves even
    if (k <= m && k < before.length) k++;
    else if (m < after.length) m++;
    else if (k < before.length) k++;
    else break;
    overlap = made();
  }
  return { overlap, left: before.slice(before.length - k), right: after.slice(0, m),
    tm: tm(overlap, opts), length: overlap.length };
}

/** The longest stretch two short sequences have in common, either strand. */
function longestShared(a, b) {
  const one = (x, y) => {
    let best = 0;
    const row = new Array(y.length + 1).fill(0);
    for (let i = 1; i <= x.length; i++) {
      let prev = 0;
      for (let j = 1; j <= y.length; j++) {
        const here = row[j];
        row[j] = x[i - 1] === y[j - 1] ? prev + 1 : 0;
        if (row[j] > best) best = row[j];
        prev = here;
      }
    }
    return best;
  };
  return Math.max(one(a, b), one(a, revcomp(b)));
}

/** One primer, with its two melting temperatures: the anneal and the whole thing. */
export function oligo(tail, anneal, opts = {}) {
  const seq = clean(tail) + clean(anneal);
  const p = profile(seq, { anneal, ...opts });
  return { seq, tail: clean(tail), anneal: clean(anneal), annealTm: p.annealTm, fullTm: p.tm,
    length: seq.length, gc: p.gc, hairpin: p.hairpin, selfDimer: p.selfDimer, gcClamp: p.gcClamp };
}

// ========================================================= Golden Gate / MoClo overhangs
/** Four-base overhangs that are better not used: they ligate to themselves. */
export const palindromic = (s) => s.length > 0 && revcomp(s) === s;

/**
 * How well a set of overhangs will sort itself out in one reaction.
 * Mis-ligation in Golden Gate comes from overhangs that look like one another, and from
 * overhangs that are their own reverse complement. Everything flagged here is a reason a
 * four-part assembly comes back with the parts in the wrong order.
 *
 * @param {{name: string, overhang: string}[]} list the junctions of the assembly
 * @returns {{ problems: object[], score: number, ok: boolean }}
 *   `score` is the fraction of pairs that differ in more than one base.
 */
export function overhangFidelity(list) {
  const problems = [];
  const clean4 = list.map((x) => ({ ...x, overhang: String(x.overhang || "").toUpperCase() }));
  const lengths = new Set(clean4.map((x) => x.overhang.length));
  if (lengths.size > 1) problems.push({ kind: "length", text: "The overhangs are not all the same length, so they cannot all pair." });
  for (const x of clean4) {
    if (palindromic(x.overhang)) {
      problems.push({ kind: "palindrome", a: x.name,
        text: `${x.name}: ${x.overhang} is its own reverse complement, so two copies of this end ligate to each other.` });
    }
    const gc = (x.overhang.match(/[GC]/g) || []).length;
    if (x.overhang.length === 4 && (gc === 0 || gc === 4)) {
      problems.push({ kind: "composition", a: x.name,
        text: `${x.name}: ${x.overhang} is all ${gc ? "G and C" : "A and T"}. Mixed overhangs ligate more cleanly.` });
    }
  }
  let pairs = 0;
  let good = 0;
  for (let i = 0; i < clean4.length; i++) {
    for (let j = i + 1; j < clean4.length; j++) {
      const a = clean4[i];
      const b = clean4[j];
      pairs++;
      const rcB = revcomp(b.overhang);
      if (a.overhang === b.overhang) {
        problems.push({ kind: "same", a: a.name, b: b.name,
          text: `${a.name} and ${b.name} both end in ${a.overhang}. The parts will go in either order.` });
        continue;
      }
      if (a.overhang === rcB) {
        problems.push({ kind: "revcomp", a: a.name, b: b.name,
          text: `${a.name} (${a.overhang}) is the reverse complement of ${b.name} (${b.overhang}), so either part can take either place.` });
        continue;
      }
      const d = Math.min(differences(a.overhang, b.overhang), differences(a.overhang, rcB));
      if (d === 1) {
        problems.push({ kind: "near", a: a.name, b: b.name,
          text: `${a.name} (${a.overhang}) and ${b.name} (${b.overhang}) differ in one base. A ligase will sometimes join the wrong pair; change one of them.` });
        continue;
      }
      good++;
    }
  }
  return { problems, score: pairs ? good / pairs : 1, ok: problems.length === 0 };
}

const differences = (a, b) => {
  if (a.length !== b.length) return Math.max(a.length, b.length);
  let d = 0;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) d++;
  return d;
};

/**
 * Sites of a Type IIS enzyme inside a part, and how to be rid of each one.
 * A site inside a part is cut along with the two that release it, so the part falls apart.
 * Removing it is "domestication": one base is changed, silently when the site sits in a
 * coding sequence, so the protein does not change.
 *
 * @param {object} rec the part
 * @param {string} enzyme the assembly enzyme
 * @param {{ keepOut?: object[] }} opts `keepOut` are the two sites meant to be there
 * @returns {{ internal: object[], suggestions: object[] }}
 */
export function internalSites(rec, enzyme, { expected = 2 } = {}) {
  const e = typeof enzyme === "string" ? enzymeByName(enzyme) : enzyme;
  if (!e) throw new Error(`${enzyme} is not in the enzyme table.`);
  const all = findSites(rec.seq, [e], { circular: !!rec.circular });
  // the two sites that release the part are the outermost ones; anything else is internal
  const sorted = all.slice().sort((a, b) => a.start - b.start);
  const internal = all.length > expected ? sorted.slice(1, sorted.length - 1) : [];
  const suggestions = internal.map((site) => domesticationFor(rec, site, e));
  return { all, internal, suggestions };
}

/**
 * One way to break a recognition site: which base to change, to what, and whether the
 * protein stays the same.
 */
export function domesticationFor(rec, site, enzyme) {
  const seq = clean(rec.seq);
  const start = site.start;
  const end = site.end ?? site.start + enzyme.length;
  const cds = (rec.features || []).filter((f) => /CDS/i.test(f.type || "") && covers(f, start, end, seq.length));
  // inside a coding sequence: look for a synonymous change at every base of the site
  for (const f of cds) {
    const codons = codonsOf({ ...rec, seq }, { start: Math.min(f.start, f.end), end: Math.max(f.start, f.end), strand: f.strand === -1 ? -1 : 1 });
    const groups = synonymous(11);
    for (const codon of codons) {
      if (codon.end <= start || codon.start >= end) continue;
      const aa = codon.aa;
      for (const alt of groups[aa] || []) {
        if (alt === codon.codon) continue;
        const written = codon.strand === -1 ? revcomp(alt) : alt;
        const next = seq.slice(0, codon.start) + written + seq.slice(codon.start + 3);
        if (!findSites(next.slice(Math.max(0, start - 10), end + 10), [enzyme], { circular: false }).length) {
          const changed = [];
          for (let i = 0; i < 3; i++) if (seq[codon.start + i] !== written[i]) changed.push(codon.start + i);
          return { at: codon.start, was: codon.codon, becomes: alt, silent: true, feature: f.name || f.type,
            seq: next, changed,
            text: `Change codon ${codon.index + 1} of ${f.name || "the coding sequence"} from ${codon.codon} to ${alt}. `
              + `It still codes for ${aa === "*" ? "stop" : aa}, and the ${enzyme.name} site is gone.` };
        }
      }
    }
  }
  // outside a coding sequence: change the middle base of the site to whatever breaks it
  const at = start + Math.floor((end - start) / 2);
  for (const base of "ACGT") {
    if (base === seq[at]) continue;
    const next = seq.slice(0, at) + base + seq.slice(at + 1);
    if (!findSites(next.slice(Math.max(0, start - 10), end + 10), [enzyme], { circular: false }).length) {
      return { at, was: seq[at], becomes: base, silent: false, feature: "",
        seq: next, changed: [at],
        text: `Change base ${at + 1} from ${seq[at]} to ${base}. It is not in a coding sequence here, `
          + `so check what else sits there before you order it.` };
    }
  }
  return { at: start, silent: false, seq: null, changed: [],
    text: `No single base change breaks this ${enzyme.name} site. Assemble with another Type IIS enzyme.` };
}

const covers = (f, start, end, n) => {
  const a = Math.min(f.start, f.end);
  const b = Math.max(f.start, f.end);
  return f.start < f.end ? start >= a && end <= b : start >= f.start || end <= f.end;
};

// ================================================================== ends at the bench
/**
 * Make an end blunt.
 * A 5' overhang is filled in (Klenow or T4 polymerase with dNTPs), which keeps every base.
 * A 3' overhang is chewed back (T4 polymerase without them), which loses the overhang.
 * @returns {{ fragment, note }}
 */
export function bluntEnd(fragment, side, { method = "fill" } = {}) {
  const end = side === "left" ? fragment.left : fragment.right;
  if (end.kind === "blunt") return { fragment, note: `${side === "left" ? "The left" : "The right"} end is already blunt.` };
  const n = end.overhang.length;
  if (end.kind === "5'" && method === "fill") {
    const next = { ...fragment, [side]: { ...BLUNT } };
    return { fragment: next, note: `Fill in the ${n}-base 5' overhang with Klenow and dNTPs. The ${end.overhang} stays in the product.` };
  }
  // chew the overhang off: the fragment loses those bases
  const from = side === "left" ? n : 0;
  const size = fragment.seq.length - n;
  if (size <= 0) throw new Error("Blunting would leave nothing of this fragment.");
  const cutDown = sliceLen({ ...fragment, circular: false }, from, size);
  const next = { ...fragment, ...cutDown, left: side === "left" ? { ...BLUNT } : fragment.left,
    right: side === "right" ? { ...BLUNT } : fragment.right };
  return { fragment: next,
    note: end.kind === "3'"
      ? `Chew the ${n}-base 3' overhang back with T4 DNA polymerase. Those ${n} bases are lost.`
      : `Trim the ${n}-base 5' overhang with mung bean nuclease. Those ${n} bases are lost.` };
}

/** Both ends blunt, with the notes that go in the protocol. */
export function bluntBoth(fragment, opts = {}) {
  const a = bluntEnd(fragment, "left", opts);
  const b = bluntEnd(a.fragment, "right", opts);
  return { fragment: b.fragment, notes: [a.note, b.note] };
}

/**
 * A fragment with a single 3' A at each end, as Taq leaves a PCR product, or with a 3' T,
 * as a T-vector has. This is what TA cloning (and TOPO TA, which is the same ends with the
 * ligation already done for you) joins.
 */
export function taEnds(fragment, { base = "A" } = {}) {
  const b = base.toUpperCase() === "T" ? "T" : "A";
  const other = COMP[b];
  const seq = other + clean(fragment.seq) + b;
  const features = (fragment.features || []).map((f) => ({ ...f, start: f.start + 1, end: f.end + 1 }));
  return { ...fragment, seq, features, circular: false,
    left: { overhang: other, kind: "3'", enzyme: null },
    right: { overhang: b, kind: "3'", enzyme: null } };
}

/**
 * Which way round an insert can go into a vector, and whether the vector can close on
 * itself without one.
 * @returns {{ forward: boolean, reverse: boolean, directional: boolean, selfLigation: boolean, text: string }}
 */
export function orientations(vector, insert) {
  const fits = (piece) => endsMatch(vector.right, piece.left) && endsMatch(piece.right, vector.left);
  const forward = fits(insert);
  const reverse = fits(flip(insert));
  const selfLigation = endsMatch(vector.right, vector.left);
  const directional = forward !== reverse;
  const text = !forward && !reverse
    ? `The insert does not fit: the vector offers ${endText(vector.right)} and ${endText(vector.left)}.`
    : directional
      ? `Directional: the insert can only go in ${forward ? "as it is" : "the other way round"}, because its two ends are different.`
      : "The insert goes in either way round, so half the colonies will have it backwards. Screen them, or cut with two different enzymes.";
  return { forward, reverse, directional, selfLigation, text };
}

/** Whether a cut vector will close on itself, and what to do about it. */
export function dephosphorylationNote(vector) {
  if (endsMatch(vector.right, vector.left)) {
    return "The vector's two ends fit each other, so it will close on itself and give a background of empty plasmid. "
      + "Treat the cut vector with a phosphatase (rSAP or CIP) before the ligation, and keep the insert phosphorylated.";
  }
  return "The vector's two ends do not fit each other, so it cannot close without the insert. No phosphatase is needed.";
}

// =========================================================================== protocols
/**
 * The steps of an experiment, in the order they are done, as plain lines.
 * `plan` is `{ method, parts, enzymes, product, junctions, notes }`.
 */
export function protocol(plan) {
  const steps = [];
  const parts = plan.parts || [];
  const names = parts.map((p) => p.name).filter(Boolean);
  if (plan.method === "restriction") {
    steps.push(`Cut ${names.join(" and ") || "each part"} with ${(plan.enzymes || []).join(" and ")}. One hour at the enzymes' temperature, in a buffer both are happy in.`);
    steps.push("Run each digest on a gel and cut out the piece you want. The gel below shows what to expect.");
    if (plan.notes?.dephosphorylate) steps.push(plan.notes.dephosphorylate);
    for (const note of plan.notes?.blunting || []) steps.push(note);
    steps.push("Ligate: about three times as many ends of insert as of vector, T4 DNA ligase, an hour at room temperature or overnight in the cold.");
    steps.push("Transform, plate on the right antibiotic, and check colonies by colony PCR or by cutting miniprep DNA.");
  } else if (plan.method === "gibson") {
    steps.push(`Amplify each fragment with the primers below. Their 5' tails are what make the ends match, so they are not optional.`);
    steps.push("Check each product on a gel, then clean it up (a column is enough) and measure it.");
    steps.push(`Mix the fragments in roughly equal numbers of molecules, 0.02 to 0.5 pmol each, with the assembly master mix. Fifteen minutes to an hour at 50 °C.`);
    steps.push("Transform 2 µl of the reaction. Expect most colonies to be right; check a few by cutting or by sequencing across each junction.");
  } else if (plan.method === "golden") {
    steps.push(`Make sure every part has exactly two ${plan.enzyme || "Type IIS"} sites facing inwards and none inside. Any site inside has to be changed first.`);
    steps.push(`One tube: the parts in roughly equal numbers of molecules, ${plan.enzyme || "the enzyme"} and T4 DNA ligase together with ATP.`);
    steps.push("Cycle between 37 °C (cutting) and 16 °C (ligating), thirty times, then 60 °C for five minutes to finish off the enzyme.");
    steps.push("Transform. The assembly is directional, so a colony that lost the dropout marker almost always has the right construct.");
  } else if (plan.method === "pcr") {
    steps.push("Set up the reaction with a high-fidelity polymerase; the annealing temperature is about three degrees below the lower of the two primer annealing temperatures given below.");
    steps.push("Run a gel to see that there is one band of the size below, then clean up the product.");
  } else if (plan.method === "ta") {
    steps.push("Amplify with Taq (not a proofreading polymerase: the A at the 3' end is what the vector's T pairs with).");
    steps.push("Ligate straight into the T-vector, 5 to 15 minutes at room temperature for a TOPO vector, or an hour with T4 ligase for a plain one.");
    steps.push("The insert goes in either way round, so check the orientation of the colonies you pick.");
  }
  if (plan.product) {
    steps.push(`Confirm the product: ${plan.product.circular ? "a circle" : "a linear piece"} of ${plan.product.seq.length.toLocaleString("en")} bases.`);
  }
  return steps;
}

// ============================================================================= lineage
/**
 * What was made from what. Kept on the product so a construct can say where it came from
 * years later. Plain data: no DOM, no ids beyond the names given.
 */
export function lineage({ method, parents = [], enzymes = [], primers = [], note = "" }) {
  return { method, parents: parents.map((p) => ({ name: p.name, length: (p.seq || "").length, circular: !!p.circular })),
    enzymes: enzymes.slice(), primers: primers.map((p) => ({ name: p.name || "", seq: p.seq || String(p) })),
    note, made: new Date().toISOString() };
}

/** The lineage as the lines of a diagram: parents above, the product below. */
export function lineageLines(entry) {
  if (!entry) return [];
  const out = entry.parents.map((p) => `${p.name}  (${p.length.toLocaleString("en")} bp, ${p.circular ? "circular" : "linear"})`);
  const how = [entry.method, entry.enzymes.length ? `with ${entry.enzymes.join(" + ")}` : "",
    entry.primers.length ? `using ${entry.primers.length} primer${entry.primers.length === 1 ? "" : "s"}` : ""]
    .filter(Boolean).join(" ");
  return [...out, `└─ ${how}`];
}
