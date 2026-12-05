// The gel is a drawing, so what is tested here is that it behaves like a gel:
// the order of the bands, the way they crowd at both ends, and the warnings.
import test from "node:test";
import assert from "node:assert/strict";
import { place, resolve, suggestPercent, lane, tooClose, LADDERS, RESOLVING, PERCENTAGES } from "../gel.js";

test("a bigger fragment always runs less far", () => {
  for (const p of PERCENTAGES) {
    let last = -Infinity;
    for (const size of [50000, 20000, 10000, 5000, 2000, 1000, 500, 200, 100, 50, 20]) {
      const at = place(size, p);
      assert.ok(at > last, `at ${p}%, ${size} bp sits at ${at}, not past the one before (${last})`);
      last = at;
    }
  }
});

test("no band is drawn in the well or past the dye front", () => {
  for (const p of PERCENTAGES) {
    for (const size of [1e7, 1e6, 100000, 10, 1]) {
      const at = place(size, p);
      assert.ok(at > 0 && at < 1, `${size} bp at ${p}% sits at ${at}`);
    }
  }
});

test("the resolving range is spread over most of the lane", () => {
  for (const r of RESOLVING) {
    const top = place(r.to, r.percent);
    const bottom = place(r.from, r.percent);
    assert.ok(bottom - top > 0.8, `${r.percent}% spreads its range over ${(bottom - top).toFixed(2)} of the lane`);
  }
});

test("fragments above and below the range crowd together", () => {
  // on a 1% gel, 20 kb and 40 kb are both a smear near the well
  assert.equal(resolve(20000, 40000, 1.0), "together");
  // but 2 kb and 4 kb are plain
  assert.equal(resolve(2000, 4000, 1.0), "clear");
  // and on a 2% gel, 100 and 200 bp are told apart where 1% cannot
  assert.equal(resolve(100, 200, 2.0), "clear");
  assert.notEqual(resolve(100, 200, 0.5), "clear");
});

test("the suggested percentage follows the sizes", () => {
  assert.ok(suggestPercent([20000, 9000, 6000]) <= 0.7, "big fragments want a thin gel");
  assert.ok(suggestPercent([150, 300, 450]) >= 1.5, "small fragments want a thick one");
  const middling = suggestPercent([3000, 1500, 800]);
  assert.ok(middling >= 0.7 && middling <= 1.5, `got ${middling}`);
  assert.ok(PERCENTAGES.includes(suggestPercent([1000])));
});

test("a lane groups fragments of the same size into one brighter band", () => {
  const bands = lane([{ size: 1000 }, { size: 1000 }, { size: 3000 }, { size: 500 }]);
  assert.equal(bands.length, 3);
  assert.deepEqual(bands.map((b) => b.size), [3000, 1000, 500]);
  const kb = bands.find((b) => b.size === 1000);
  assert.equal(kb.count, 2);
  assert.equal(kb.fragments.length, 2);
  // two kilobases of DNA in that band against three in the 3 kb band
  assert.ok(kb.intensity > bands.find((b) => b.size === 500).intensity);
  assert.ok(bands.every((b) => b.intensity > 0 && b.intensity <= 1));
});

test("a lane leaves out what is not a fragment", () => {
  assert.deepEqual(lane([{ size: 0 }, { size: -5 }, {}]), []);
});

test("bands that would run as one are reported", () => {
  const bands = lane([{ size: 3000 }, { size: 2950 }, { size: 500 }], { percent: 1 });
  const warn = tooClose(bands, 1);
  assert.equal(warn.length, 1);
  assert.equal(warn[0].a, 3000);
  assert.equal(warn[0].b, 2950);
  assert.equal(tooClose(lane([{ size: 3000 }, { size: 1000 }]), 1).length, 0);
});

test("the ladders are the ones people have", () => {
  for (const [id, l] of Object.entries(LADDERS)) {
    assert.ok(l.name, id);
    assert.deepEqual(l.sizes, [...l.sizes].sort((a, b) => b - a), `${id} is not in order`);
    for (const b of l.bright) assert.ok(l.sizes.includes(b), `${id}: ${b} is not one of its bands`);
  }
  assert.equal(LADDERS["1kb"].sizes[0], 10000);
  assert.equal(LADDERS["100bp"].sizes.at(-1), 100);
  assert.equal(LADDERS.lambda.sizes[0], 23130);   // the real HindIII fragment
  assert.deepEqual(LADDERS.none.sizes, []);
});
