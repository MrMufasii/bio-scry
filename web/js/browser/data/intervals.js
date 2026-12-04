// An index over items with { start, end } (0-based, half-open) on one sequence:
// the items sorted by start, with an implicit balanced interval tree over them, so
// a region query costs O(log n + hits) however long some items are.
//
//   const index = buildIntervalIndex(items)   (items is not modified)
//   index.items                 the items sorted by start (ties keep their given order)
//   index.query(start, end)     items overlapping [start, end), in that order
//   index.count(start, end)     how many
//   index.next(pos)             the first item starting after pos, or null
//   index.prev(pos)             the last item starting before pos, or null
//
// An item of zero length (start === end) is found by a query that contains that point.

export function buildIntervalIndex(input) {
  const items = [...input].sort((a, b) => a.start - b.start);
  const n = items.length;
  const starts = new Float64Array(n);
  const ends = new Float64Array(n);
  const maxEnd = new Float64Array(n); // largest end in the subtree rooted at the middle of a range
  for (let i = 0; i < n; i++) { starts[i] = items[i].start; ends[i] = Math.max(items[i].end, items[i].start + 1); }
  const build = (lo, hi) => {
    if (lo >= hi) return -Infinity;
    const mid = (lo + hi) >> 1;
    const m = Math.max(ends[mid], build(lo, mid), build(mid + 1, hi));
    maxEnd[mid] = m;
    return m;
  };
  build(0, n);
  const walk = (lo, hi, s, e, fn) => {
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (maxEnd[mid] <= s) return; // everything here ends before the region
      walk(lo, mid, s, e, fn);
      if (starts[mid] >= e) return; // this and everything to its right start after it
      if (ends[mid] > s) fn(mid);
      lo = mid + 1;
    }
  };
  // the first index whose start is > pos
  const upper = (pos) => {
    let lo = 0, hi = n;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (starts[mid] <= pos) lo = mid + 1; else hi = mid; }
    return lo;
  };
  return {
    items,
    query(start, end) {
      const out = [];
      if (end > start) walk(0, n, start, end, (i) => out.push(items[i]));
      return out;
    },
    count(start, end) {
      let c = 0;
      if (end > start) walk(0, n, start, end, () => c++);
      return c;
    },
    next(pos) { const i = upper(pos); return i < n ? items[i] : null; },
    prev(pos) {
      let lo = 0, hi = n; // the first index whose start is >= pos
      while (lo < hi) { const mid = (lo + hi) >> 1; if (starts[mid] < pos) lo = mid + 1; else hi = mid; }
      return lo > 0 ? items[lo - 1] : null;
    },
  };
}
