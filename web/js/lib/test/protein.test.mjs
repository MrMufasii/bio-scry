// Protein statistics: the numbers that can be worked out by hand are checked
// against hand-worked values, and the rest for the properties they must have.
import test from "node:test";
import assert from "node:assert/strict";
import { proteinStats, mass, extinction, gravy, aliphaticIndex, isoelectricPoint, chargeAt, hydropathy, KD }
  from "../protein.js";

const near = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} is not within ${eps} of ${b}`);

test("mass is the residues plus one water", () => {
  near(mass(""), 18.01528);
  near(mass("A"), 18.01528 + 71.0788);
  near(mass("AG"), 18.01528 + 71.0788 + 57.0519);
  // monoisotopic is lighter than average for the same chain
  assert.ok(mass("ACDEFGHIK", { monoisotopic: true }) < mass("ACDEFGHIK"));
});

test("extinction at 280 nm counts tryptophan, tyrosine and cystines", () => {
  assert.deepEqual(extinction("WY").reduced, 5500 + 1490);
  assert.equal(extinction("WY").cystines, 6990);
  assert.equal(extinction("WYCC").cystines, 6990 + 125);
  assert.equal(extinction("WYCCC").cystines, 6990 + 125); // an odd cysteine makes no bridge
  assert.equal(extinction("AAA").hasAromatics, false);
});

test("GRAVY and the aliphatic index follow their tables", () => {
  near(gravy("AI"), (KD.A + KD.I) / 2);
  near(gravy("RRR"), -4.5);
  // one of each of A, V, I, L: 25 mole % each
  near(aliphaticIndex("AVIL"), 25 + 2.9 * 25 + 3.9 * (25 + 25), 1e-9);
  assert.equal(gravy(""), 0);
});

test("the isoelectric point is where the charge crosses zero", () => {
  const basic = isoelectricPoint("KKKKKKKKKK");
  const acidic = isoelectricPoint("DDDDDDDDDD");
  assert.ok(basic > 10, `poly-lysine should be basic, got ${basic}`);
  assert.ok(acidic < 4.5, `poly-aspartate should be acidic, got ${acidic}`);
  // the pI is rounded to two decimals, so the charge there is near zero, not zero
  for (const p of ["KKKKKKKKKK", "DDDDDDDDDD", "ACDEFGHIKLMNPQRSTVWY", "MGSSHHHHHHSSGLVPRGSH"]) {
    near(chargeAt(p, isoelectricPoint(p)), 0, 0.05);
  }
  // adding a lysine never lowers the pI
  let last = 0;
  for (let i = 0; i < 6; i++) {
    const pi = isoelectricPoint("ACDEFGHILMNPQRSTVWY" + "K".repeat(i));
    assert.ok(pi >= last - 1e-9, `pI fell when a lysine was added: ${pi} after ${last}`);
    last = pi;
  }
});

test("the charge falls as the pH rises", () => {
  let last = Infinity;
  for (let ph = 1; ph <= 13; ph += 0.5) {
    const q = chargeAt("ACDEFGHIKLMNPQRSTVWY", ph);
    assert.ok(q < last, `charge rose from ${last} to ${q} at pH ${ph}`);
    last = q;
  }
});

test("hydropathy is a mean over a window, centred", () => {
  const seq = "IIIIIRRRRRIIIII";
  const plot = hydropathy(seq, 5);
  assert.equal(plot.length, seq.length - 4);
  near(plot[0].value, KD.I);
  assert.equal(plot[0].at, 3);           // the middle of bases 1-5
  const middle = plot.find((p) => p.at === 8);
  near(middle.value, KD.R);
  // a window longer than the sequence gives one point
  assert.equal(hydropathy("AAA", 9).length, 1);
  assert.deepEqual(hydropathy("", 5), []);
});

test("proteinStats puts it together", () => {
  const s = proteinStats("MGSSHHHHHHSSGLVPRGSHMASMTGGQQMGRGS*");
  assert.equal(s.length, 34);            // the stop and what follows are dropped
  assert.equal(s.other, 0);
  assert.equal(s.counts.H, 7);
  assert.ok(s.pI > 7, `a His tag should be basic, got ${s.pI}`);
  assert.equal(s.extinction.reduced, 0); // no W or Y in this tag
  near(s.mass, mass("MGSSHHHHHHSSGLVPRGSHMASMTGGQQMGRGS"));
  assert.equal(s.positive, s.counts.R + (s.counts.K || 0));
  // an unknown letter is counted apart
  assert.equal(proteinStats("AAXAA").other, 1);
});
