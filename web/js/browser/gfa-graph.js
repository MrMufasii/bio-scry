// Assembly graph view (GFA from Flye, Raven, SPAdes, Unicycler), drawn the way
// Bandage does: each segment is a chain of points whose length follows its
// length in bases, links join segment ends, and a force-directed layout runs
// per connected component; components are then packed largest first.
import { parseGfa } from "./formats.js";

const MAX_POINTS = 4000; // points in the whole layout (keeps it to a fraction of a second)

/** Lay out and draw a GFA on `canvas`; hover/click details go to `info`. */
export function drawGraph(canvas, text, info) {
  const g = parseGfa(text);
  const layout = layoutGraph(g);
  attachView(canvas, g, layout, info);
  return { segments: g.segments.length, links: g.links.length };
}

export function layoutGraph({ segments, links }) {
  const total = segments.reduce((n, s) => n + Math.max(1, s.length), 0) || 1;
  const bpPerPoint = Math.max(50, total / MAX_POINTS);
  const U = 10; // layout units per point spacing
  const xs = [];
  const ys = [];
  const springs = []; // [i, j, rest]
  const segPts = []; // segment -> [first point index, count]
  const comp = unionFind(segments.length);
  for (const l of links) comp.union(l.a, l.b);

  let seed = 12345;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  const box = Math.sqrt(Math.min(total / bpPerPoint, MAX_POINTS)) * U * 1.5;
  for (const s of segments) {
    // one point per bpPerPoint bases, so drawn length follows sequence length
    const n = 2 + Math.floor(s.length / bpPerPoint);
    const rest = U;
    const first = xs.length;
    // a smooth random walk: long segments start as loose squiggles
    let a = rnd() * Math.PI * 2;
    let x = (rnd() - 0.5) * box;
    let y = (rnd() - 0.5) * box;
    for (let k = 0; k < n; k++) {
      if (k) {
        a += (rnd() - 0.5) * 0.6;
        x += Math.cos(a) * rest;
        y += Math.sin(a) * rest;
        springs.push([first + k - 1, first + k, rest, 1]);
      }
      xs.push(x);
      ys.push(y);
    }
    segPts.push([first, n]);
  }
  const startOf = (seg, strand) => strand === "+" ? segPts[seg][0] : segPts[seg][0] + segPts[seg][1] - 1;
  const endOf = (seg, strand) => strand === "+" ? segPts[seg][0] + segPts[seg][1] - 1 : segPts[seg][0];
  for (const l of links) {
    const i = endOf(l.a, l.fromStrand);
    const j = startOf(l.b, l.toStrand === "+" ? "+" : "-");
    if (i !== j) springs.push([i, j, U * 1.5, 0.6]);
  }

  // Components (by segment) -> their points.
  const groups = new Map();
  segments.forEach((s, i) => {
    const r = comp.find(i);
    if (!groups.has(r)) groups.set(r, []);
    groups.get(r).push(i);
  });
  const pointComp = new Int32Array(xs.length);
  const comps = [...groups.values()].map((segs, ci) => {
    const pts = [];
    for (const s of segs) for (let k = 0; k < segPts[s][1]; k++) { pts.push(segPts[s][0] + k); pointComp[segPts[s][0] + k] = ci; }
    return { segs, pts };
  });

  const X = Float64Array.from(xs);
  const Y = Float64Array.from(ys);
  relax(X, Y, springs, pointComp, U, comps);

  // Pack components in rows, largest first.
  const boxes = comps.map((c) => {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const p of c.pts) { x0 = Math.min(x0, X[p]); y0 = Math.min(y0, Y[p]); x1 = Math.max(x1, X[p]); y1 = Math.max(y1, Y[p]); }
    return { c, x0, y0, w: x1 - x0 + 4 * U, h: y1 - y0 + 4 * U };
  }).sort((a, b) => b.c.pts.length - a.c.pts.length || b.w * b.h - a.w * a.h);
  const area = boxes.reduce((n, b) => n + b.w * b.h, 0);
  const rowW = Math.max(boxes[0]?.w || 0, Math.sqrt(area) * 1.6);
  let cx = 0, cy = 0, rowH = 0;
  for (const b of boxes) {
    if (cx > 0 && cx + b.w > rowW) { cx = 0; cy += rowH; rowH = 0; }
    const dx = cx - b.x0 + 2 * U;
    const dy = cy - b.y0 + 2 * U;
    for (const p of b.c.pts) { X[p] += dx; Y[p] += dy; }
    cx += b.w;
    rowH = Math.max(rowH, b.h);
  }
  return { X, Y, segPts, U };
}

/** Force-directed relaxation: springs along segments and links, short-range repulsion (grid). */
function relax(X, Y, springs, pointComp, U, comps) {
  const n = X.length;
  const iters = 220;
  const R = U * 3; // repulsion range
  const FX = new Float64Array(n);
  const FY = new Float64Array(n);
  let size = 1;
  while (size < 2 * n) size <<= 1;
  const mask = size - 1;
  const counts = new Int32Array(size + 1);
  const fill = new Int32Array(size);
  const order = new Int32Array(n);
  const gxs = new Int32Array(n);
  const gys = new Int32Array(n);
  // Components start apart from each other only after packing, so repulsion is
  // limited to points of the same component.
  for (let it = 0; it < iters; it++) {
    const temp = U * 2 * (1 - it / iters) + U * 0.05;
    FX.fill(0);
    FY.fill(0);
    for (const [i, j, rest, k] of springs) {
      const dx = X[j] - X[i], dy = Y[j] - Y[i];
      const d = Math.hypot(dx, dy) || 1e-6;
      const f = k * (d - rest) / d * 0.5;
      FX[i] += dx * f; FY[i] += dy * f;
      FX[j] -= dx * f; FY[j] -= dy * f;
    }
    // Grid buckets in flat arrays (counting sort by a hash of cell and component).
    const cellOf = (gx, gy, c) => (Math.imul(gx, 73856093) ^ Math.imul(gy, 19349663) ^ Math.imul(c, 83492791)) & mask;
    counts.fill(0);
    for (let i = 0; i < n; i++) {
      gxs[i] = Math.floor(X[i] / R);
      gys[i] = Math.floor(Y[i] / R);
      counts[cellOf(gxs[i], gys[i], pointComp[i]) + 1]++;
    }
    for (let b = 1; b <= mask + 1; b++) counts[b] += counts[b - 1];
    fill.set(counts.subarray(0, mask + 1));
    for (let i = 0; i < n; i++) order[fill[cellOf(gxs[i], gys[i], pointComp[i])]++] = i;
    for (let i = 0; i < n; i++) {
      const gx = gxs[i], gy = gys[i], c = pointComp[i];
      for (let ox = -1; ox <= 1; ox++) for (let oy = -1; oy <= 1; oy++) {
        const b = cellOf(gx + ox, gy + oy, c);
        for (let q = counts[b], qe = counts[b + 1]; q < qe; q++) {
          const j = order[q];
          if (j <= i || pointComp[j] !== c) continue;
          const dx = X[j] - X[i], dy = Y[j] - Y[i];
          const d2 = dx * dx + dy * dy;
          if (d2 > R * R) continue;
          const d = Math.sqrt(d2) || 1e-3;
          const f = (U * U) / (d2 + 1) * (1 - d / R) / d;
          FX[i] -= dx * f; FY[i] -= dy * f;
          FX[j] += dx * f; FY[j] += dy * f;
        }
      }
    }
    // weak pull of each component to its centre keeps loose pieces together
    for (const c of comps) {
      let mx = 0, my = 0;
      for (const p of c.pts) { mx += X[p]; my += Y[p]; }
      mx /= c.pts.length; my /= c.pts.length;
      for (const p of c.pts) { FX[p] += (mx - X[p]) * 0.002; FY[p] += (my - Y[p]) * 0.002; }
    }
    for (let i = 0; i < n; i++) {
      const f = Math.hypot(FX[i], FY[i]);
      if (!f) continue;
      const s = Math.min(f, temp) / f;
      X[i] += FX[i] * s;
      Y[i] += FY[i] * s;
    }
  }
}

function unionFind(n) {
  const p = Int32Array.from({ length: n }, (_, i) => i);
  const find = (x) => { while (p[x] !== x) { p[x] = p[p[x]]; x = p[x]; } return x; };
  return { find, union: (a, b) => { p[find(a)] = find(b); } };
}

const fmtLen = (n) => n >= 1e6 ? (n / 1e6).toFixed(2) + " Mb" : n >= 1e3 ? (n / 1e3).toFixed(1) + " kb" : n + " bp";

function attachView(canvas, g, L, info) {
  const { X, Y, segPts, U } = L;
  const css = getComputedStyle(canvas);
  const colors = {
    seg: css.getPropertyValue("--graph-seg").trim() || "#e0592a",
    hot: css.getPropertyValue("--graph-hot").trim() || "#1d1b16",
    text: css.getPropertyValue("--graph-text").trim() || "#4a463d",
  };
  // Depth relative to the median depth: thicker = deeper (repeats, plasmids).
  const depths = g.segments.map((s) => s.depth).filter((d) => d != null && d > 0).sort((a, b) => a - b);
  const median = depths.length ? depths[depths.length >> 1] : null;
  let view = { s: 1, x: 0, y: 0 };
  let hover = -1;
  let selected = -1;

  function fit() {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (let i = 0; i < X.length; i++) { x0 = Math.min(x0, X[i]); y0 = Math.min(y0, Y[i]); x1 = Math.max(x1, X[i]); y1 = Math.max(y1, Y[i]); }
    const w = canvas.clientWidth, h = canvas.clientHeight;
    const s = Math.min(w / (x1 - x0 + 2 * U), h / (y1 - y0 + 2 * U));
    view = { s, x: (w - (x1 - x0) * s) / 2 - x0 * s, y: (h - (y1 - y0) * s) / 2 - y0 * s };
  }
  function draw() {
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth, h = canvas.clientHeight;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    const ctx = canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    const px = (i) => X[i] * view.s + view.x;
    const py = (i) => Y[i] * view.s + view.y;
    const base = Math.max(2.5, Math.min(12, U * 0.6 * view.s));
    // links: thin lines between segment ends
    ctx.strokeStyle = colors.text;
    ctx.globalAlpha = 0.5;
    ctx.lineWidth = Math.max(0.6, base * 0.25);
    ctx.beginPath();
    for (const l of g.links) {
      const [fa, na] = segPts[l.a];
      const [fb, nb] = segPts[l.b];
      const i = l.fromStrand === "+" ? fa + na - 1 : fa;
      const j = l.toStrand === "+" ? fb : fb + nb - 1;
      ctx.moveTo(px(i), py(i));
      ctx.lineTo(px(j), py(j));
    }
    ctx.stroke();
    ctx.globalAlpha = 1;
    g.segments.forEach((s, si) => {
      const [f, n] = segPts[si];
      const rel = median && s.depth ? Math.min(3, Math.max(0.6, Math.sqrt(s.depth / median))) : 1;
      ctx.strokeStyle = si === hover || si === selected ? colors.hot : colors.seg;
      ctx.lineWidth = base * rel;
      ctx.beginPath();
      ctx.moveTo(px(f), py(f));
      for (let k = 1; k < n; k++) ctx.lineTo(px(f + k), py(f + k));
      ctx.stroke();
    });
    // names of long segments, or of all when there are few
    ctx.fillStyle = colors.text;
    ctx.font = "12px ui-monospace, Menlo, monospace";
    const few = g.segments.length <= 60;
    g.segments.forEach((s, si) => {
      if (!few && s.length < 50000 && si !== hover && si !== selected) return;
      const [f, n] = segPts[si];
      const m = f + (n >> 1);
      ctx.fillText(s.name, px(m) + 6, py(m) - 6);
    });
  }
  function hit(mx, my) {
    let best = -1, bd = 12 * 12;
    for (let si = 0; si < segPts.length; si++) {
      const [f, n] = segPts[si];
      for (let k = 0; k < n; k++) {
        const dx = X[f + k] * view.s + view.x - mx, dy = Y[f + k] * view.s + view.y - my;
        const d = dx * dx + dy * dy;
        if (d < bd) { bd = d; best = si; }
      }
    }
    return best;
  }
  function describe(si) {
    if (!info) return;
    if (si < 0) {
      info.textContent = `${g.segments.length.toLocaleString()} segments, ${g.links.length.toLocaleString()} links. ` +
        "Drag to move, scroll to zoom, double-click to fit. Thicker segments have higher depth.";
      return;
    }
    const s = g.segments[si];
    const deg = g.links.filter((l) => l.a === si || l.b === si).length;
    info.textContent = `${s.name}: ${fmtLen(s.length)}` + (s.depth != null ? `, depth ${Number(s.depth.toFixed(1))}` : "") +
      `, ${deg} link${deg === 1 ? "" : "s"}`;
  }

  // Replace a previous graph's handlers by cloning the canvas.
  const fresh = canvas.cloneNode(false);
  canvas.replaceWith(fresh);
  canvas = fresh;
  let drag = null;
  canvas.addEventListener("pointerdown", (e) => { drag = { x: e.clientX, y: e.clientY, vx: view.x, vy: view.y, moved: false }; canvas.setPointerCapture(e.pointerId); });
  canvas.addEventListener("pointermove", (e) => {
    const r = canvas.getBoundingClientRect();
    if (drag) {
      view.x = drag.vx + e.clientX - drag.x;
      view.y = drag.vy + e.clientY - drag.y;
      drag.moved ||= Math.abs(e.clientX - drag.x) + Math.abs(e.clientY - drag.y) > 3;
      draw();
      return;
    }
    const h = hit(e.clientX - r.left, e.clientY - r.top);
    if (h !== hover) { hover = h; describe(h >= 0 ? h : selected); draw(); }
  });
  canvas.addEventListener("pointerup", (e) => {
    const r = canvas.getBoundingClientRect();
    if (drag && !drag.moved) { selected = hit(e.clientX - r.left, e.clientY - r.top); describe(selected); draw(); }
    drag = null;
  });
  canvas.addEventListener("wheel", (e) => {
    e.preventDefault();
    const r = canvas.getBoundingClientRect();
    const mx = e.clientX - r.left, my = e.clientY - r.top;
    const k = Math.exp(-e.deltaY * 0.0015);
    view.x = mx - (mx - view.x) * k;
    view.y = my - (my - view.y) * k;
    view.s *= k;
    draw();
  }, { passive: false });
  canvas.addEventListener("dblclick", () => { fit(); draw(); });
  new ResizeObserver(() => { if (canvas.clientWidth) { fit(); draw(); } }).observe(canvas);
  describe(-1);
  if (canvas.clientWidth) { fit(); draw(); }
}
