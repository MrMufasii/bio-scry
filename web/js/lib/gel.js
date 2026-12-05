// A simulated agarose gel: where fragments of a given size would sit in a lane.
//
// What this is: a drawing that answers "would these bands be told apart?" and
// "which band is which?". The distances come from a fit of the usual relationship
// between fragment size and mobility, not from a model of your gel: buffer, voltage,
// run time, dye and the shape of the comb all move the bands about. Read the band
// order and the gaps between bands, not the millimetres.
//
// Mobility against log10(size) is close to a straight line over the range an agarose
// percentage resolves, and flattens at both ends: very large fragments pile up near
// the well and very small ones run off together at the front. That is what `place`
// below does, with the resolving range taken from the percentage.

/** The ladders people actually have in the freezer. Sizes in bp, largest first. */
export const LADDERS = {
  "1kb": { name: "1 kb ladder", sizes: [10000, 8000, 6000, 5000, 4000, 3000, 2000, 1500, 1000, 500],
    bright: [3000, 1000] },
  "1kbplus": { name: "1 kb Plus ladder", sizes: [10000, 8000, 6000, 5000, 4000, 3500, 3000, 2500, 2000, 1500, 1000, 850, 650, 500, 400, 300, 200, 100],
    bright: [3000, 1000, 500] },
  "100bp": { name: "100 bp ladder", sizes: [1517, 1200, 1000, 900, 800, 700, 600, 517, 500, 400, 300, 200, 100],
    bright: [1517, 500] },
  lambda: { name: "Lambda DNA / HindIII", sizes: [23130, 9416, 6557, 4361, 2322, 2027, 564, 125], bright: [23130, 4361] },
  none: { name: "No ladder", sizes: [], bright: [] },
};

/**
 * The range of fragment sizes an agarose percentage separates, in bp.
 * These are the ranges printed in every catalogue and protocol book.
 */
export const RESOLVING = [
  { percent: 0.5, from: 1000, to: 30000 },
  { percent: 0.7, from: 800, to: 12000 },
  { percent: 1.0, from: 500, to: 10000 },
  { percent: 1.2, from: 400, to: 7000 },
  { percent: 1.5, from: 200, to: 3000 },
  { percent: 2.0, from: 50, to: 2000 },
];

export const PERCENTAGES = RESOLVING.map((r) => r.percent);

const rangeFor = (percent) => RESOLVING.reduce((best, r) =>
  (Math.abs(r.percent - percent) < Math.abs(best.percent - percent) ? r : best), RESOLVING[0]);

/**
 * Where a fragment of `size` bp sits in the lane, as a fraction from the well (0)
 * to the dye front (1).
 *
 * Inside the resolving range the distance follows log10(size) and the whole range is
 * spread over most of the lane. Outside it the band is pushed towards the well or the
 * front and the gaps close up, which is what a real gel does.
 */
export function place(size, percent = 1.0) {
  const r = rangeFor(percent);
  if (!(size > 0)) return 1;
  const top = 0.06;        // a band never sits in the well itself
  const bottom = 0.94;     // nor past the dye front
  const lo = Math.log10(r.from);
  const hi = Math.log10(r.to);
  const x = Math.log10(size);
  // Outside the range the band creeps towards the well or the front without ever
  // reaching either, so two over-range fragments still differ a little, as they do
  // on a real gel where a long run eventually tells 20 kb from 40 kb.
  const fold = Math.log10(4);
  if (x >= hi) return 0.02 + (top - 0.02) * Math.exp(-(x - hi) / fold);
  if (x <= lo) return 0.99 - (0.99 - bottom) * Math.exp(-(lo - x) / fold);
  // in range: large at the top, small at the bottom
  return top + ((hi - x) / (hi - lo)) * (bottom - top);
}

/** How clearly two bands would be told apart: "clear", "close" or "together". */
export function resolve(a, b, percent = 1.0) {
  const gap = Math.abs(place(a, percent) - place(b, percent));
  if (gap >= 0.035) return "clear";
  if (gap >= 0.012) return "close";
  return "together";
}

/** The percentage that spreads these sizes best: the one resolving the most pairs. */
export function suggestPercent(sizes) {
  const list = [...new Set(sizes.filter((s) => s > 0))].sort((a, b) => b - a);
  if (list.length < 2) return list[0] > 8000 ? 0.7 : list[0] > 1000 ? 1.0 : 2.0;
  let best = PERCENTAGES[0];
  let bestScore = -Infinity;
  for (const p of PERCENTAGES) {
    let score = 0;
    for (let i = 0; i + 1 < list.length; i++) {
      const how = resolve(list[i], list[i + 1], p);
      score += how === "clear" ? 2 : how === "close" ? 1 : 0;
    }
    // bands that run off the bottom or stick at the well are worth nothing
    for (const s of list) {
      const at = place(s, p);
      if (at > 0.93 || at < 0.055) score -= 1.5;
    }
    if (score > bestScore) { bestScore = score; best = p; }
  }
  return best;
}

/**
 * Bands of one lane, in drawing order.
 * `fragments` is `[{ size, label, start, end }]`; fragments of the same size are drawn
 * as one brighter band, as they would be on a gel.
 * @returns {{ size, at, count, intensity, fragments }[]}
 */
export function lane(fragments, { percent = 1.0 } = {}) {
  const by = new Map();
  for (const f of fragments) {
    if (!(f.size > 0)) continue;
    const key = f.size;
    if (!by.has(key)) by.set(key, []);
    by.get(key).push(f);
  }
  const total = [...by.entries()].reduce((a, [size, list]) => a + size * list.length, 0) || 1;
  return [...by.entries()]
    .map(([size, list]) => ({
      size, at: place(size, percent), count: list.length, fragments: list,
      // a band holds its share of the DNA, so a long fragment stains more strongly
      intensity: Math.min(1, 0.25 + 1.6 * ((size * list.length) / total)),
    }))
    .sort((a, b) => b.size - a.size);
}

/** Bands that would run as one: the pairs someone has to be warned about. */
export function tooClose(bands, percent = 1.0) {
  const out = [];
  for (let i = 0; i + 1 < bands.length; i++) {
    const how = resolve(bands[i].size, bands[i + 1].size, percent);
    if (how !== "clear") out.push({ a: bands[i].size, b: bands[i + 1].size, how });
  }
  return out;
}
