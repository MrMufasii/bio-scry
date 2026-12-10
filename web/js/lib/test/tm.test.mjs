// node --test web/js/lib/test/tm.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { NN, duplexEnergy, tm, deltaG, equivalentSodium, dimer, hairpin, profile,
  growTo, growFrom, expand, degeneracy, tmRange, gcPercent } from "../tm.js";

const near = (got, want, tol, what) =>
  assert.ok(Math.abs(got - want) <= tol, `${what}: got ${got.toFixed(3)}, wanted ${want} ± ${tol}`);

// --- the published parameter table ----------------------------------------------------
test("the nearest-neighbour table is the unified set, and its mirror steps agree", () => {
  // SantaLucia (1998) table 1. A step and the step read from the other strand are the
  // same stack, so the table must be symmetric under reverse complement.
  const rc = (s) => s.split("").reverse().map((b) => ({ A: "T", T: "A", G: "C", C: "G" }[b])).join("");
  for (const [step, [dH, dS]] of Object.entries(NN)) {
    assert.deepEqual(NN[rc(step)], [dH, dS], `${step} and ${rc(step)} are the same stack`);
  }
  assert.deepEqual(NN.CG, [-10.6, -27.2]);
  assert.deepEqual(NN.AA, [-7.9, -22.2]);
  assert.deepEqual(NN.TA, [-7.2, -21.3]);
});

test("CGTTGA: the worked example of the 1998 paper", () => {
  // Stacks CG + GT + TT + TG + GA, plus initiation with a terminal G·C and a terminal A·T.
  //   dH = -10.6 - 8.4 - 7.9 - 8.5 - 8.2 + 0.1 + 2.3 = -41.2 kcal/mol
  //   dS = -27.2 - 22.4 - 22.2 - 22.7 - 22.2 - 2.8 + 4.1 = -115.4 cal/(mol·K)
  const e = duplexEnergy("CGTTGA");
  near(e.dH, -41.2, 0.001, "enthalpy");
  near(e.dS, -115.4, 0.001, "entropy");
  assert.equal(e.symmetric, false);
  // dG°37 = dH - 310.15 dS/1000 = -5.4 kcal/mol, as the paper gives it
  near(deltaG("CGTTGA", { saltMono: 1000, saltDiv: 0, dntp: 0 }), -5.4, 0.1, "free energy at 1 M salt");
});

test("a self-complementary oligo pays the symmetry term", () => {
  const e = duplexEnergy("GAATTC");
  assert.equal(e.symmetric, true);
  // the same stacks without the symmetry term, worked by hand:
  // GA -8.2/-22.2, AA -7.9/-22.2, AT -7.2/-20.4, TT -7.9/-22.2, TC -8.2/-22.2
  // both ends are A·T? no: 5' G and 3' C, so two G·C initiations
  near(e.dH, -8.2 - 7.9 - 7.2 - 7.9 - 8.2 + 0.1 + 0.1, 0.001, "enthalpy");
  near(e.dS, -22.2 - 22.2 - 20.4 - 22.2 - 22.2 - 2.8 - 2.8 - 1.4, 0.001, "entropy, symmetry term included");
});

// --- melting temperatures -------------------------------------------------------------
test("melting temperatures of real primers come out where a lab expects them", () => {
  // M13 forward (-20), 17 nt, 53% GC; the usual quoted annealing range is the middle 50s.
  const m13f = tm("GTAAAACGACGGCCAGT");
  assert.ok(m13f > 50 && m13f < 62, `M13 forward Tm ${m13f.toFixed(1)} should be in the 50s`);
  // M13 reverse, 17 nt, 47% GC: cooler than the forward
  assert.ok(tm("CAGGAAACAGCTATGAC") < m13f);
  // a 20-mer at 50% GC sits around 60, which is what every design asks for
  const twenty = tm("ACGTACGTACGGCCTTAAGC");
  assert.ok(twenty > 52 && twenty < 66, `20-mer Tm ${twenty.toFixed(1)}`);
  // GC content raises it, length raises it
  assert.ok(tm("GCGCGCGCGCGCGCGCGCGC") > tm("ATATATATATATATATATAT"));
  assert.ok(tm("ACGTACGTACGGCCTTAAGCTT") > twenty);
});

test("salt, magnesium and oligo concentration move the melting temperature the right way", () => {
  const seq = "ACGTACGTACGGCCTTAAGC";
  assert.ok(tm(seq, { saltMono: 200 }) > tm(seq, { saltMono: 50 }), "more sodium, higher Tm");
  assert.ok(tm(seq, { saltDiv: 3 }) > tm(seq, { saltDiv: 1.5 }), "more magnesium, higher Tm");
  assert.ok(tm(seq, { dntp: 1.5, saltDiv: 1.5 }) < tm(seq, { dntp: 0.2, saltDiv: 1.5 }),
    "dNTPs take up magnesium, so they lower it");
  assert.ok(tm(seq, { dnaConc: 500 }) > tm(seq, { dnaConc: 50 }), "more oligo, higher Tm");
  // von Ahsen: 1.5 mM magnesium with 0.6 mM dNTPs is worth 120·sqrt(0.9) ≈ 114 mM sodium
  near(1000 * equivalentSodium({ saltMono: 50, saltDiv: 1.5, dntp: 0.6 }), 50 + 120 * Math.sqrt(0.9), 0.001, "equivalent sodium");
});

// --- structures -------------------------------------------------------------------------
test("a self-dimer is found and drawn", () => {
  // a palindromic oligo pairs with itself over its whole length
  const d = dimer("GGGGCCCC");
  assert.ok(d.dG < -5, `a perfect palindrome should be very stable, got ${d.dG.toFixed(2)}`);
  assert.equal(d.pairs, 8);
  assert.ok(d.threePrime, "the structure reaches both 3' ends");
  const lines = d.drawing.split("\n");
  assert.equal(lines.length, 3);
  assert.ok(lines[1].includes("||||||||"), d.drawing);
  // an oligo with no complementarity has none
  assert.ok(dimer("AAAAAAAAAAAA").dG > -2);
});

test("a cross-dimer between two different primers", () => {
  const a = "AAAAAAGGGGCCCCAAAAAA";
  const b = "TTTTTTGGGGCCCCTTTTTT";
  const d = dimer(a, b);
  assert.ok(d.dG < -8, `these two share a GGGGCCCC, got ${d.dG.toFixed(2)}`);
  assert.ok(d.drawing.includes("5'-"));
});

test("a hairpin is found and drawn", () => {
  // stem GGGCC / GGCCC round a loop of four
  const h = hairpin("GGGCCTTTTGGCCC");
  assert.ok(h.stem >= 5, `stem ${h.stem}`);
  assert.equal(h.loop, 4);
  assert.ok(h.dG < 0, `a five-pair GC stem should fold, got ${h.dG.toFixed(2)}`);
  assert.ok(h.drawing.includes("|"), h.drawing);
  assert.equal(hairpin("AAAAAAAAAAAAAAAA").dG, 0, "a poly-A oligo folds into nothing");
});

// --- growing a piece to a temperature ---------------------------------------------------
test("growTo and growFrom stop at the first piece hot enough", () => {
  const text = "ACGTACGTACGGCCTTAAGCTTAACCGGTTACGT";
  const back = growTo(text, 30, { target: 55, min: 12, max: 40 });
  assert.ok(back, "a piece should reach 55");
  assert.equal(back.end, 30);
  assert.ok(back.tm >= 55, `${back.tm.toFixed(1)}`);
  // one base shorter is not hot enough: the piece really is the shortest that works
  assert.ok(tm(text.slice(back.start + 1, 30)) < 55);
  const fwd = growFrom(text, 2, { target: 55, min: 12, max: 40 });
  assert.equal(fwd.start, 2);
  assert.ok(fwd.tm >= 55);
  // asking for an impossible temperature gives nothing rather than a bad answer
  assert.equal(growTo("ATATATATATATATAT", 16, { target: 75, min: 10, max: 16 }), null);
});

// --- degenerate oligos --------------------------------------------------------------------
test("degenerate oligos are counted, spelled out and given a range", () => {
  assert.equal(degeneracy("ACGTN"), 4);
  assert.equal(degeneracy("RYSW"), 16);
  const e = expand("ARG");
  assert.deepEqual(e.list, ["AAG", "AGG"]);
  assert.equal(e.total, 2);
  const r = tmRange("ACGTACGTACGGCCTTAARC");
  assert.ok(r.max > r.min, "an ambiguous base gives a range");
  assert.equal(r.members, 2);
  near(gcPercent("GGCC"), 100, 0.001, "GC");
  near(gcPercent("ATAT"), 0, 0.001, "GC");
});

test("profile puts it all together, tail and all", () => {
  const anneal = "ACGTACGTACGGCCTTAAGC";
  const p = profile("GGATCC" + anneal, { anneal });
  assert.equal(p.tail, "GGATCC");
  assert.ok(p.tm > p.annealTm, "the whole oligo is hotter than the part that anneals first");
  assert.equal(p.length, 26);
  assert.ok(p.hairpin && p.selfDimer, "structures are checked");
  const d = profile("ACRTACGTACGGCCTTAAGC");
  assert.equal(d.degenerate, true);
  assert.ok(d.tmMax >= d.tmMin);
});
