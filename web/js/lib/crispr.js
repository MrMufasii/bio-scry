// CRISPR guides: every protospacer next to a PAM, with the things that usually
// decide whether a guide is worth ordering, and a search for other places in the
// given sequences where the same guide could cut.
//
// What this does NOT do: predict cutting efficiency. There is no Doench or
// DeepCRISPR model here. The "fit" below is the plain set of rules people check by
// hand (GC share, no run of four Ts, a seed that is not repeated), and the off-target
// search is exact mismatch counting against the sequences you give it, not a
// genome-wide search. Say so wherever it is shown.

import { revcomp } from "../browser/seqtools.js";

/** IUPAC letters, as the set of bases each one stands for. */
const CODE = { A: "A", C: "C", G: "G", T: "T", U: "T", R: "AG", Y: "CT", S: "CG", W: "AT", K: "GT", M: "AC",
  B: "CGT", D: "AGT", H: "ACT", V: "ACG", N: "ACGT" };

export const NUCLEASES = {
  spcas9: { id: "spcas9", name: "SpCas9", pam: "NGG", pamSide: "3'", guide: 20, blunt: true, cutBefore: 3,
    note: "Cuts both strands 3 bp inside the protospacer, next to the PAM." },
  spcas9vqr: { id: "spcas9vqr", name: "SpCas9-VQR", pam: "NGA", pamSide: "3'", guide: 20, blunt: true, cutBefore: 3,
    note: "An SpCas9 variant that reads NGA." },
  sacas9: { id: "sacas9", name: "SaCas9", pam: "NNGRRT", pamSide: "3'", guide: 21, blunt: true, cutBefore: 3,
    note: "Smaller than SpCas9, so it fits in one AAV; it needs a longer PAM." },
  ascas12a: { id: "ascas12a", name: "AsCas12a (Cpf1)", pam: "TTTV", pamSide: "5'", guide: 23, blunt: false, cutBefore: 18,
    note: "Reads a T-rich PAM in front of the protospacer and leaves a 5' overhang." },
};

/** Does `text` match an IUPAC pattern of the same length? */
export function matchesPattern(text, pattern) {
  if (text.length !== pattern.length) return false;
  for (let i = 0; i < pattern.length; i++) {
    const set = CODE[pattern[i]];
    if (!set || !set.includes(text[i])) return false;
  }
  return true;
}

const clean = (s) => String(s).toUpperCase().replace(/[^A-Z]/g, "");
const gcShare = (s) => (s.match(/[GC]/g)?.length || 0) / Math.max(1, s.length);

/**
 * Every guide in `seq`.
 * A guide is `{ start, end, strand, spacer, pam, gc, cutAt, warnings, fit }`,
 * with start/end the protospacer on the given (forward) strand, 0-based half-open,
 * and cutAt the position the nuclease cuts in front of.
 */
export function findGuides(seq, { nuclease = "spcas9", strands = "both", circular = false, region = null } = {}) {
  const n = typeof nuclease === "string" ? NUCLEASES[nuclease] : nuclease;
  if (!n) throw new Error(`Unknown nuclease: ${nuclease}`);
  const forward = clean(seq);
  if (forward.length < n.guide + n.pam.length) return [];
  // on a circle the search runs past the origin, so a guide may cross it
  const extra = circular ? n.guide + n.pam.length : 0;
  const text = forward + forward.slice(0, extra);
  const out = [];
  const wanted = (start, end) => !region || (start >= region[0] && end <= region[1]);

  const scan = (strandText, strand) => {
    for (let i = 0; i + n.guide + n.pam.length <= strandText.length; i++) {
      const [spacer, pam] = n.pamSide === "3'"
        ? [strandText.slice(i, i + n.guide), strandText.slice(i + n.guide, i + n.guide + n.pam.length)]
        : [strandText.slice(i + n.pam.length, i + n.pam.length + n.guide), strandText.slice(i, i + n.pam.length)];
      if (!matchesPattern(pam, n.pam)) continue;
      // where the protospacer sits on the forward strand
      const offset = n.pamSide === "3'" ? i : i + n.pam.length;
      const from = strand === 1 ? offset : strandText.length - offset - n.guide;
      const start = from % forward.length;
      const end = start + n.guide;
      if (!circular && end > forward.length) continue;
      if (circular && from >= forward.length) continue; // the same guide, found again past the origin
      if (!wanted(start, Math.min(end, forward.length))) continue;
      const cutAt = n.pamSide === "3'"
        ? (strand === 1 ? start + n.guide - n.cutBefore : start + n.cutBefore)
        : (strand === 1 ? start + n.cutBefore : start + n.guide - n.cutBefore);
      out.push(guideFacts({ start, end, strand, spacer, pam, cutAt: ((cutAt % forward.length) + forward.length) % forward.length }, n));
    }
  };
  if (strands !== "reverse") scan(text, 1);
  if (strands !== "forward") scan(revcomp(text), -1);
  return out.sort((a, b) => a.start - b.start || a.strand - b.strand);
}

/** The checks people make by eye, as warnings and a 0-1 fit. */
function guideFacts(g, n) {
  const gc = gcShare(g.spacer);
  const warnings = [];
  if (/T{4}/.test(g.spacer)) warnings.push("a run of four Ts stops transcription from a U6 promoter");
  if (gc < 0.3) warnings.push("less than 30% GC: it may bind weakly");
  if (gc > 0.8) warnings.push("more than 80% GC: it may bind elsewhere too");
  if (/(.)\1{4,}/.test(g.spacer)) warnings.push("five or more of the same base in a row");
  let fit = 1;
  if (gc < 0.4 || gc > 0.7) fit -= 0.2;
  if (gc < 0.3 || gc > 0.8) fit -= 0.2;
  if (/T{4}/.test(g.spacer)) fit -= 0.4;
  if (/(.)\1{4,}/.test(g.spacer)) fit -= 0.2;
  return { ...g, nuclease: n.id, gc, warnings, fit: Math.max(0, Math.round(fit * 100) / 100) };
}

/**
 * Where else this guide could cut in the given sequences.
 * `targets` is `[{ name, seq, circular }]`. A hit is a PAM with a protospacer that
 * differs from the guide in at most `maxMismatch` places; `seed` counts the
 * mismatches in the 12 bases next to the PAM, where they matter most.
 */
export function offTargets(spacer, targets, { nuclease = "spcas9", maxMismatch = 3, seedLength = 12, limit = 200 } = {}) {
  const n = typeof nuclease === "string" ? NUCLEASES[nuclease] : nuclease;
  const want = clean(spacer).slice(0, n.guide);
  const hits = [];
  for (const t of targets) {
    for (const g of findGuides(t.seq, { nuclease: n, circular: t.circular })) {
      const mm = mismatches(want, g.spacer);
      if (mm.length > maxMismatch) continue;
      // the seed is the end next to the PAM
      const seed = mm.filter((i) => (n.pamSide === "3'" ? i >= want.length - seedLength : i < seedLength)).length;
      hits.push({ name: t.name, start: g.start, end: g.end, strand: g.strand, spacer: g.spacer, pam: g.pam,
        mismatches: mm.length, seed, at: mm });
      if (hits.length >= limit) return hits.sort(byRisk);
    }
  }
  return hits.sort(byRisk);
}
const byRisk = (a, b) => a.mismatches - b.mismatches || a.seed - b.seed;

/** The places where two equal-length strings differ. */
export function mismatches(a, b) {
  const out = [];
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) out.push(i);
  return out;
}

/** The guide as it is ordered: the spacer, and the oligos for a U6 cassette. */
export function guideOligos(spacer, { overhangs = ["CACCG", "AAAC"] } = {}) {
  const s = clean(spacer);
  const body = s.startsWith("G") ? s : "G" + s;
  return { spacer: s, top: overhangs[0].slice(0, -1) + body, bottom: overhangs[1] + revcomp(body) + "C",
    note: "For BbsI-cut lentiCRISPRv2 or pX330. A guide that does not start with G gets one, which U6 needs." };
}
