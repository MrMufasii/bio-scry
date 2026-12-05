// Codon usage and rewriting. The table under test is the one built from E. coli
// K-12's own coding sequences, so the counts can be checked against what is known
// about that genome.
import test from "node:test";
import assert from "node:assert/strict";
import { adaptiveness, cai, optimise, backTranslate, synonymous, rareCodons, usageFrom, CODON_TABLES } from "../codon.js";
import { translate, revcomp, codonToAa } from "../../browser/seqtools.js";
import { rng, dna } from "./helpers.mjs";

const ecoli = CODON_TABLES.ecoli;
const w = adaptiveness(ecoli);

test("the table is a real count of a real genome", () => {
  assert.ok(ecoli.genes > 4000, `${ecoli.genes} genes`);
  assert.ok(ecoli.codons > 1e6);
  // the sense codons, less any the genome never uses
  assert.ok(Object.keys(ecoli.counts).length >= 61);
  const total = Object.values(ecoli.counts).reduce((a, b) => a + b, 0);
  const per1000 = (c) => (1000 * ecoli.counts[c]) / total;
  // E. coli's habits: CTG is its leucine, TTA and AGA are rare, AGG rarer still
  assert.ok(per1000("CTG") > 45, `CTG at ${per1000("CTG").toFixed(1)} per 1000`);
  assert.ok(per1000("TTA") < 20 && per1000("AGA") < 5 && per1000("AGG") < 3);
  assert.ok(per1000("CGT") > 15, "CGT is E. coli's arginine");
});

test("synonymous codons are grouped as the bacterial table says", () => {
  const groups = synonymous(11);
  assert.equal(groups.L.length, 6);
  assert.equal(groups.R.length, 6);
  assert.equal(groups.S.length, 6);
  assert.equal(groups.M.length, 1);
  assert.equal(groups.W.length, 1);
  assert.equal(groups["*"].length, 3);
  assert.equal(Object.values(groups).flat().length, 64);
});

test("adaptiveness puts the host's favourite codon at 1", () => {
  for (const [aa, list] of Object.entries(w.perAa)) {
    assert.equal(list[0].w, 1, `${aa}'s best codon should be 1`);
    for (const x of list) assert.ok(x.w >= 0 && x.w <= 1);
    const shares = list.reduce((a, x) => a + x.share, 0);
    assert.ok(Math.abs(shares - 1) < 1e-9, `${aa}'s shares add to ${shares}`);
  }
  assert.equal(w.perAa.L[0].codon, "CTG");
  assert.equal(w.w.M, undefined);
});

test("CAI is 1 for the favourite codons and lower for the rare ones", () => {
  const best = Object.fromEntries(Object.entries(w.perAa).map(([aa, list]) => [aa, list[0].codon]));
  const worst = Object.fromEntries(Object.entries(w.perAa).map(([aa, list]) => [aa, list[list.length - 1].codon]));
  const protein = "MKLAVRSTGDEFHIPQNYWC";
  const good = [...protein].map((aa) => best[aa]).join("");
  const bad = [...protein].map((aa) => worst[aa]).join("");
  assert.ok(Math.abs(cai(good, w) - 1) < 1e-9, `CAI of the best codons is ${cai(good, w)}`);
  // the floor is not near zero: an amino acid with two codons shares them roughly
  // evenly, so even its worst codon has a w of about a half
  assert.ok(cai(bad, w) < 0.45, `CAI of the worst codons is ${cai(bad, w)}`);
  assert.ok(cai(bad, w) < cai(good, w) / 2);
  assert.ok(cai(good, w) > cai(bad, w));
  // the stop, Met and Trp carry no choice and are left out
  assert.equal(cai("ATGTGGTAA", w), 0);
});

test("rare codons are found where they were put", () => {
  const seq = "ATG" + "CTG".repeat(5) + "AGG" + "CTG".repeat(5) + "TAA";
  const rare = rareCodons(seq, w);
  assert.equal(rare.length, 1);
  assert.equal(rare[0].codon, "AGG");
  assert.equal(rare[0].aa, "R");
  assert.equal(rare[0].at, 18);
});

test("optimising keeps the protein and raises CAI", () => {
  const protein = "MSKGEELFTGVVPILVELDGDVNGHKFSVSGEGEGDATYGKLTLKFICTTGKLPVPWPTLVTTFSYGVQCFSRYPDHMKQHDFFKSAMPEGYVQERTIFFKDDGNYKTRAEVKFEGDTLVNRIELKGIDFKEDGNILGHKLEYNYNSHNVYIMADKQKNGIKVNFKIRHNIEDGSVQLADHYQQNTPIGDGPVLLPDNHYLSTQSALSKDPNEKRDHMVLLEFVTAAGITHGMDELYK*";
  // a coding sequence for it, made with a deliberately poor codon choice
  const poor = backTranslate(protein.replace("*", ""), { counts: Object.fromEntries(Object.entries(ecoli.counts).map(([c, n]) => [c, 1 / (n + 1)])) }, { keepStart: false });
  const before = cai(poor.seq, w);
  const out = optimise(poor.seq, w);
  assert.equal(translate(out.seq, { table: 11 }), translate(poor.seq, { table: 11 }));
  assert.ok(out.caiAfter > before, `CAI went from ${before} to ${out.caiAfter}`);
  assert.ok(out.caiAfter > 0.75, `CAI after optimising is only ${out.caiAfter}`);
  assert.ok(out.changed > out.kept / 2, `${out.changed} codons changed of ${out.changed + out.kept}`);
  assert.equal(out.seq.length, poor.seq.length);
});

test("the sequences to avoid are kept out, on both strands", () => {
  const protein = "MGAATTCRGAATTCKLVEFSSGGAATTCPQ";
  const plain = backTranslate(protein, w, { avoid: [] });
  const sites = ["GAATTC", "GGATCC", "CTGCAG"];
  const out = optimise(plain.seq, w, { avoid: sites });
  assert.equal(translate(out.seq, { table: 11 }), translate(plain.seq, { table: 11 }));
  for (const s of sites) {
    assert.ok(!out.seq.includes(s), `${s} is still there`);
    assert.ok(!out.seq.includes(revcomp(s)), `${s} is still there on the other strand`);
  }
  // one the protein itself forces: EcoRI's site codes for EF, so NNN GAA TTC NNN can be
  // dodged, but a sequence that must hold "CTGCAG" (Leu-Gln) can also be dodged; check
  // the rewriter says so if it cannot
  const forced = optimise("ATGTGGTGGTGGTGA", w, { avoid: ["TGGTGG"] });
  assert.ok(forced.notes.length > 0, "the rewriter should say when a rule cannot be met");
  assert.equal(translate(forced.seq, { table: 11 }), "MWWW*");
});

test("runs of one base and runaway GC are held back", () => {
  const protein = "MQNTLVRSDEFGHIKMQNTLVRSDEFGHIKMQNTLVRSDEFGHIK";
  const seq = backTranslate(protein, w, { maxRun: 4, gcMax: 0.65, gcWindow: 30 });
  assert.equal(seq.notes.length, 0, `the rules could not be met: ${JSON.stringify(seq.notes)}`);
  assert.ok(!/(.)\1{4,}/.test(seq.seq), `a run of five in ${seq.seq}`);
  for (let i = 0; i + 30 <= seq.seq.length; i++) {
    const gc = (seq.seq.slice(i, i + 30).match(/[GC]/g)?.length || 0) / 30;
    assert.ok(gc <= 0.65 + 1e-9, `GC of ${gc} over bases ${i}-${i + 30}`);
  }
  assert.equal(translate(seq.seq, { table: 11 }), protein);

  // Some proteins cannot be written inside the rules: lysine has only AAA and AAG,
  // so a run of them always leaves five As at a join. The rewriter should say so
  // rather than quietly giving up on the rest of the sequence.
  const hard = backTranslate("MKKKKKKKKKK", w, { maxRun: 4 });
  assert.ok(hard.notes.length > 0, "the rewriter should say the run limit could not be met");
  assert.equal(translate(hard.seq, { table: 11 }), "MKKKKKKKKKK");
  // and it should still do as well as it can: AAG where AAA would be worse
  assert.ok(!/A{7}/.test(hard.seq), `it gave up entirely: ${hard.seq}`);
});

test("the start codon and the stop are left alone unless asked", () => {
  // TTA is leucine's rarest codon in E. coli, so the rewriter would drop it if it
  // were allowed to touch the first codon
  const seq = "TTA" + "CTA".repeat(4) + "TAG";
  const kept = optimise(seq, w);
  assert.ok(kept.seq.startsWith("TTA"), "the start codon changed");
  assert.ok(kept.seq.endsWith("TAG"), "the stop changed");
  const all = optimise(seq, w, { keepStart: false });
  assert.ok(all.seq.startsWith("CTG"), `with keepStart off the start should be optimised too, got ${all.seq.slice(0, 3)}`);
  assert.ok(all.seq.endsWith("TAG"), "the stop still stays");
});

test("a sequence of the wrong length is refused", () => {
  assert.throws(() => optimise("ATGCC", w), /multiple of three/);
});

test("a table can be counted from your own sequences", () => {
  const made = [];
  for (let i = 0; i < 20; i++) made.push("ATG" + "CTG".repeat(30) + "TAA");
  const own = usageFrom(made);
  assert.equal(own.genes, 20);
  assert.equal(own.counts.CTG, 600);
  assert.equal(own.counts.TAA, undefined, "the stop at the end is not counted");
  const ownW = adaptiveness(own);
  assert.equal(ownW.perAa.L[0].codon, "CTG");
  assert.ok(Math.abs(cai("CTGCTGCTG", ownW) - 1) < 1e-9);
  // too short, or not a multiple of three
  assert.equal(usageFrom(["ATGCTG", "ATGCTGA"]).genes, 0);
});

test("back translation gives the protein back", () => {
  const protein = [..."ACDEFGHIKLMNPQRSTVWY"].flatMap((a) => [a, a]).join("");
  const out = backTranslate(protein, w);
  assert.equal(translate(out.seq, { table: 11 }), protein);
  assert.equal(out.seq.length, protein.length * 3);
  assert.throws(() => backTranslate("MZZ", w), /not an amino acid/);
  // every codon it picks really codes for that residue
  for (let i = 0; i < out.seq.length; i += 3) assert.equal(codonToAa(out.seq.slice(i, i + 3), 11), protein[i / 3]);
});

test("random coding sequences keep their protein through optimising", () => {
  const r = rng(99);
  for (let k = 0; k < 20; k++) {
    let seq = "ATG";
    while (seq.length < 300) {
      const c = dna(3, r);
      if (codonToAa(c, 11) === "*") continue;
      seq += c;
    }
    seq += "TAA";
    const out = optimise(seq, w, { avoid: ["GAATTC", "GGATCC"] });
    assert.equal(translate(out.seq, { table: 11 }), translate(seq, { table: 11 }));
    assert.ok(out.caiAfter >= cai(seq, w) - 1e-9, `CAI fell: ${cai(seq, w)} to ${out.caiAfter}`);
  }
});
