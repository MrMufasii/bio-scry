// The protein methods, checked against published numbers where there are any and
// against hand-worked values otherwise.
import test from "node:test";
import assert from "node:assert/strict";
import { proteinStats, mass, hydropathy, KD } from "../protein.js";
import { profile, eminiProfile, foldIndex, antigenicIndex, membraneSegments, signalPeptide,
  digest, cutSites, prositeToRegex, findPattern, helicalWheel, runsOver, mz,
  HOPP, CF_HELIX, CF_SHEET, EMINI_DELTA, instabilityIndex, pIBjellqvist, chargeBjellqvist } from "../protein-analysis.js";

const near = (a, b, eps) => assert.ok(Math.abs(a - b) < eps, `${a} is not within ${eps} of ${b}`);

// Human ubiquitin (UniProt P0CG48, residues 1-76). ExPASy ProtParam for this chain
// gives 8564.84 Da, pI 6.56, extinction 1490 (one tyrosine, no tryptophan, no cysteine).
const UBIQUITIN = "MQIFVKTLTGKTITLEVEPSDTIENVKAKIQDKEGIPPDQQRLIFAGKQLEDGRTLSDYNIQKESTLHLVLRLRGG";

test("ubiquitin matches the published mass, pI and extinction coefficient", () => {
  const s = proteinStats(UBIQUITIN);
  assert.equal(s.length, 76);
  near(s.mass, 8564.84, 0.2);                       // ProtParam: 8564.84
  near(s.monoisotopic, 8559.62, 0.5);               // one tyrosine, no tryptophan
  // pI depends on the pK values chosen. The app uses the EMBOSS iep set (lib/protein.js),
  // which puts ubiquitin at 7.31; ExPASy ProtParam prints 6.56 for the same chain because
  // it uses the Bjellqvist set. Both say the protein is near neutral.
  near(s.pI, 7.31, 0.02);
  assert.ok(s.pI > 6 && s.pI < 8, "ubiquitin is a near-neutral protein");
  assert.equal(s.extinction.reduced, 1490);         // 1 Tyr x 1490, no Trp
  assert.equal(s.counts.C, undefined);              // ubiquitin has no cysteine
  assert.ok(s.gravy < 0, `ubiquitin is a soluble protein, GRAVY was ${s.gravy}`);
});

test("a window profile is the same as the hydropathy already in the app", () => {
  const seq = "MQIFVKTLTGKTITLEVEPSDTIENVKAKIQDK";
  const a = profile(seq, KD, 9);
  const b = hydropathy(seq, 9);
  assert.equal(a.length, b.length);
  for (let i = 0; i < a.length; i++) { assert.equal(a[i].at, b[i].at); near(a[i].value, b[i].value, 1e-12); }
  // the centre is right for an even window too, and a window longer than the chain gives one point
  assert.equal(profile("ACDEFGH", KD, 4)[0].at, 3);
  assert.equal(profile("AAA", KD, 20).length, 1);
  assert.deepEqual(profile("", KD, 5), []);
});

test("the residue tables are complete and hold their published values", () => {
  for (const table of [HOPP, CF_HELIX, CF_SHEET, EMINI_DELTA]) {
    assert.equal(Object.keys(table).length, 20, "every table covers the twenty residues");
  }
  assert.equal(HOPP.R, 3.0);
  assert.equal(HOPP.W, -3.4);
  assert.equal(CF_HELIX.E, 1.51);                   // the strongest helix former
  assert.equal(CF_SHEET.V, 1.70);                   // the strongest sheet former
  near(profile("EEEEEE", CF_HELIX, 6)[0].value, 1.51, 1e-12);
  near(profile("VVVVV", CF_SHEET, 5)[0].value, 1.70, 1e-12);
});

test("Emini surface accessibility is the product over six residues", () => {
  const p = eminiProfile("KKKKKK", 6);
  assert.equal(p.length, 1);
  near(p[0].value, (0.97 / 0.37) ** 6, 1e-9);
  assert.equal(p[0].at, 3);
  // a buried-looking hexapeptide scores far below one
  near(eminiProfile("CCCCCC", 6)[0].value, (0.26 / 0.37) ** 6, 1e-9);
  assert.ok(eminiProfile("CCCCCC", 6)[0].value < 0.2);
});

test("FoldIndex separates a charged chain from a hydrophobic one", () => {
  const charged = foldIndex("E".repeat(60), 51)[0].value;
  const greasy = foldIndex("I".repeat(60), 51)[0].value;
  assert.ok(charged < 0, `a poly-glutamate run should look disordered, got ${charged}`);
  assert.ok(greasy > 0, `a poly-isoleucine run should look folded, got ${greasy}`);
  // the published constants, worked through by hand for poly-alanine
  const hyd = (KD.A + 4.5) / 9;
  near(foldIndex("A".repeat(30), 21)[0].value, 2.785 * hyd - 0 - 1.151, 1e-9);
});

test("the membrane rule finds a long greasy stretch and not a soluble chain", () => {
  const seq = "KKKKKKKKKK" + "LVIAFLVIAFLVIAFLVIAFLVIAF" + "KKKKKKKKKK";
  const seg = membraneSegments(seq);
  assert.equal(seg.length, 1);
  assert.ok(seg[0].start > 10 && seg[0].end < 36, `segment ${seg[0].start}-${seg[0].end} is not in the greasy block`);
  assert.deepEqual(membraneSegments(UBIQUITIN), []);
});

test("the signal-peptide rule needs a charged start, a greasy core and a small -3/-1 pair", () => {
  // a textbook signal: positive n-region, long h-region, Ala-x-Ala cut
  const signal = "MKKTAIAIAVALAGFATVAQAAPKDNTWYTGAKLGWSQYHDTGFI";
  const hit = signalPeptide(signal);
  assert.equal(hit.found, true);
  assert.ok(hit.cleavage >= 18 && hit.cleavage <= 26, `cut called at ${hit.cleavage}`);
  assert.equal(signalPeptide(UBIQUITIN).found, false);
  assert.equal(signalPeptide("MKK").found, false);
  assert.ok(signalPeptide(UBIQUITIN).reasons.length > 0);
});

test("trypsin cuts after K and R but not before proline", () => {
  assert.deepEqual(cutSites("AKAAKPAARA", "trypsin"), [2, 9]);   // K5 is followed by P, R8 by A... check below
  // spelled out: A K A A K P A A R A -> cut after K2 and after R9
  const peptides = digest("AKAAKPAARA", { enzyme: "trypsin" });
  assert.deepEqual(peptides.map((p) => p.seq), ["AK", "AAKPAAR", "A"]);
  assert.deepEqual(peptides.map((p) => [p.start, p.end]), [[1, 2], [3, 9], [10, 10]]);
});

test("a complete ubiquitin digest and its missed cleavages", () => {
  const complete = digest(UBIQUITIN, { enzyme: "trypsin" });
  const sites = cutSites(UBIQUITIN, "trypsin");
  assert.equal(complete.length, sites.length + 1);
  assert.equal(complete[0].seq, "MQIFVK");          // the first tryptic peptide of ubiquitin
  assert.equal(complete.at(-1).seq, "GG");          // the C-terminal glycine pair
  // every peptide joins back into the whole chain, and the masses add up with water
  assert.equal(complete.map((p) => p.seq).join(""), UBIQUITIN);
  const sum = complete.reduce((a, p) => a + p.mass, 0) - 18.01528 * (complete.length - 1);
  near(sum, mass(UBIQUITIN), 1e-6);
  // one missed cleavage adds the joins between neighbours
  const missed = digest(UBIQUITIN, { enzyme: "trypsin", missed: 1 });
  assert.equal(missed.length, complete.length * 2 - 1);
  assert.ok(missed.some((p) => p.seq === "MQIFVKTLTGK"));
  // length limits are applied after the digest
  assert.ok(digest(UBIQUITIN, { enzyme: "trypsin", minLength: 6 }).every((p) => p.length >= 6));
});

test("the other proteases follow their stated rules", () => {
  assert.deepEqual(digest("AAMAAMPA", { enzyme: "cnbr" }).map((p) => p.seq), ["AAM", "AAM", "PA"]);
  assert.deepEqual(digest("AKARA", { enzyme: "lysc" }).map((p) => p.seq), ["AK", "ARA"]);
  assert.deepEqual(digest("AEADA", { enzyme: "gluc" }).map((p) => p.seq), ["AE", "ADA"]);
  assert.deepEqual(digest("AEADA", { enzyme: "gluc-phosphate" }).map((p) => p.seq), ["AE", "AD", "A"]);
  assert.deepEqual(digest("AFAWPA", { enzyme: "chymotrypsin" }).map((p) => p.seq), ["AF", "AWPA"]);
  assert.deepEqual(digest("AADAA", { enzyme: "aspn" }).map((p) => p.seq), ["AA", "DAA"]);
  assert.deepEqual(digest("", { enzyme: "trypsin" }), []);
});

test("a singly charged peptide ion is the mass plus a proton", () => {
  near(mz(1000, 1), 1001.00727646688, 1e-9);
  near(mz(1000, 2), (1000 + 2 * 1.00727646688) / 2, 1e-9);
});

test("PROSITE patterns become regular expressions", () => {
  assert.ok(prositeToRegex("N-{P}-[ST]-{P}"));
  const hits = findPattern("AANKSAANPSAANKSP", "N-{P}-[ST]-{P}");
  assert.deepEqual(hits.map((h) => [h.start, h.seq]), [[3, "NKSA"]]);   // the second N is before P, the third is followed by P
  // repeat counts, anchors and overlapping matches
  assert.deepEqual(findPattern("ASGGDAA", "[ST]-x(2)-[DE]").map((h) => [h.start, h.seq]), [[2, "SGGD"]]);
  assert.deepEqual(findPattern("MAAAA", "<M-x(2)").map((h) => h.start), [1]);
  assert.deepEqual(findPattern("AMAAA", "<M-x(2)"), []);
  assert.deepEqual(findPattern("AAAGG", "G-G>").map((h) => h.start), [4]);
  assert.deepEqual(findPattern("AAAA", "A-A").map((h) => h.start), [1, 2, 3]);
  assert.equal(prositeToRegex("N-[ST"), null);
  assert.equal(prositeToRegex("N-$-T"), null);
  assert.equal(prositeToRegex(""), null);
});

test("the antigenic index is a weighted mix in 0..1", () => {
  const list = antigenicIndex(UBIQUITIN, 7);
  assert.ok(list.length > 60);
  for (const p of list) assert.ok(p.value >= 0 && p.value <= 1, `value ${p.value} out of range`);
  assert.deepEqual(antigenicIndex("", 7), []);
});

test("the helical wheel turns 100 degrees a residue and measures the moment", () => {
  const w = helicalWheel("AAAAAAAAAAAAAAAAAA");
  assert.equal(w.points.length, 18);
  near(w.points[1].angle, (100 * Math.PI) / 180, 1e-12);
  // a chain of one residue type has its whole moment from the uneven angles only
  assert.ok(w.moment < 0.5);
  // one face greasy, the other charged: a large moment
  const amphipathic = "LKKLLKLLKKLLKLLKKL";
  assert.ok(helicalWheel(amphipathic).moment > helicalWheel("LLLLLLLLLLLLLLLLLL").moment);
});

test("runs over a cut-off are found with their ends", () => {
  const list = [1, 1, 5, 5, 5, 1, 1].map((v, i) => ({ at: i + 1, value: v }));
  assert.deepEqual(runsOver(list, 3, 3), [{ start: 3, end: 5 }]);
  assert.deepEqual(runsOver(list, 3, 4), []);
  assert.deepEqual(runsOver(list, 3, 2, { below: true }), [{ start: 1, end: 2 }, { start: 6, end: 7 }]);
});

// Hen egg-white lysozyme, mature chain (UniProt P00698, residues 19-147). ExPASy
// ProtParam: 14313.14 Da, pI 9.32, extinction 37470 / 37970, instability 16.09,
// GRAVY -0.472, aliphatic index 65.12.
const LYSOZYME = "KVFGRCELAAAMKRHGLDNYRGYSLGNWVCAAKFESNFNTQATNRNTDGSTDYGILQINSRWWCNDGRTPGSRNLCNIPCSALLSSDITASVNCAKKIVSDGNGMNAWVAWRNRCKGTDVQAWIRGCRL";

test("lysozyme and ubiquitin match ProtParam's pI and instability index", () => {
  near(pIBjellqvist(LYSOZYME), 9.32, 0.01);
  near(pIBjellqvist(UBIQUITIN), 6.56, 0.01);
  near(chargeBjellqvist(UBIQUITIN, pIBjellqvist(UBIQUITIN)), 0, 1e-6);
  near(instabilityIndex(LYSOZYME), 16.09, 0.01);
  near(instabilityIndex(UBIQUITIN), 36.06, 0.01);
  const s = proteinStats(LYSOZYME);
  near(s.mass, 14313.14, 0.05);
  assert.equal(s.extinction.reduced, 37470);
  assert.equal(s.extinction.cystines, 37970);
  near(s.gravy, -0.472, 0.001);
  near(s.aliphatic, 65.12, 0.01);
});
