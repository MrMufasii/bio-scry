// Made-up sequences for the tests. mulberry32: a small generator with a long
// period, so a 40 kb "genome" holds no accidental repeats (an LCG's top bits do).
export function rng(seed = 1) {
  let x = seed >>> 0;
  return () => {
    x = (x + 0x6d2b79f5) >>> 0;
    let t = x;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
export function dna(n, seed = 1) {
  const r = rng(seed);
  let s = "";
  for (let i = 0; i < n; i++) s += "ACGT"[(r() * 4) | 0];
  return s;
}
/** `n` random substitutions, insertions and deletions. */
export function mutate(seq, n, seed = 1) {
  const r = rng(seed);
  const out = seq.split("");
  for (let i = 0; i < n; i++) {
    const at = (r() * out.length) | 0;
    const what = (r() * 3) | 0;
    if (what === 0) out[at] = "ACGT"[(r() * 4) | 0];
    else if (what === 1) out.splice(at, 1);
    else out.splice(at, 0, "ACGT"[(r() * 4) | 0]);
  }
  return out.join("");
}
