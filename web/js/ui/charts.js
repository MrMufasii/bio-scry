// Charts for the result pages: small, drawn from the result files, in the app's own
// colours (so they follow the light and dark themes). SVG for anything with axes,
// plain elements for bars with labels.
import { h } from "./dom.js";
import { formatBp } from "../lib/assembly.js";

const NS = "http://www.w3.org/2000/svg";
function el(tag, attrs = {}, text) {
  const e = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) if (v != null) e.setAttribute(k, v);
  if (text != null) e.textContent = text;
  return e;
}
const tip = (node, text) => { if (text) node.append(el("title", {}, text)); return node; };
export const shortBp = (n) => formatBp(Math.round(n)).join(" ");

/** Round tick values covering [0, max] (about n of them). */
export function ticks(max, n = 4) {
  if (!(max > 0)) return [0];
  const raw = max / n, p = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * p).find((x) => x >= raw);
  const out = [];
  for (let t = 0; t <= max * 1.0001; t += step) out.push(Number(t.toPrecision(12)));
  return out;
}

/**
 * The place a result page keeps its charts: one row of figures, made on first use and
 * emptied on each new result. `anchor` is the element they follow.
 */
export function chartsHost(root, anchor, id = "result-charts") {
  let host = root.querySelector("#" + id);
  if (!host) {
    host = h("div.result-charts", { id });
    anchor.after(host);
  }
  host.replaceChildren();
  host.hidden = false;
  return host;
}

/** One chart with its title and a line saying how to read it. */
export function figure(title, body, caption, cls = "") {
  const save = h("button.chart-save", { type: "button", title: "Save this chart as a figure for a paper", "aria-label": `Save ${title} as a figure`,
    onclick: () => saveChartFigure(fig, title, caption).catch((err) => import("./dom.js").then(({ toast }) => toast(String(err.message || err)))) }, "Save figure");
  const fig = h("figure.result-chart" + (cls ? "." + cls : ""), h("h4.sub-head", title, save), body, caption ? h("figcaption", caption) : null);
  return fig;
}

/** The chart in `fig` as a drawing: its own SVG, or the bars drawn again as SVG. */
function chartDrawing(fig, { barsSvg, splitSvg }) {
  const svg = fig.querySelector("svg.chart");
  if (svg) return svg;
  const colour = (node) => (node ? getComputedStyle(node).backgroundColor : null);
  const pc = (node, prop) => (node ? parseFloat(node.style[prop]) / 100 : null);
  const rows = [...fig.querySelectorAll(".bar-row, .gauge")];
  if (rows.length) {
    return barsSvg(rows.map((row) => {
      const bar = row.querySelector(".bar-track > i");
      const mark = row.querySelector(".bar-mark");
      const value = row.querySelector(".bar-value, .gauge-value");
      return {
        label: row.querySelector(".bar-label, .gauge-label")?.textContent || "",
        mono: !!row.querySelector(".bar-label.mono"),
        frac: pc(bar, "width") || 0, colour: colour(bar),
        mark: mark ? pc(mark, "left") : null,
        text: value?.textContent || "", valueColour: value ? getComputedStyle(value).color : null,
        note: row.querySelector(".bar-note")?.textContent || "",
      };
    }));
  }
  const parts = [...fig.querySelectorAll(".split-bar > i")];
  if (parts.length) {
    const keys = [...fig.querySelectorAll(".split-key > span")].map((k) => k.textContent.replace(/\s+/g, " ").trim());
    return splitSvg(parts.map((p, i) => ({ label: (p.title || "").split(":")[0], frac: pc(p, "width") || 0, colour: colour(p), key: keys[i] })));
  }
  return null;
}

async function saveChartFigure(fig, title, caption) {
  const [{ saveFigure }, builders, { inLightTheme }] = await Promise.all([import("./figure.js"), import("../lib/chart-figure.js"), import("../lib/svgexport.js")]);
  if (!inLightTheme(() => chartDrawing(fig, builders))) throw new Error("This chart cannot be saved as a figure.");
  const flat = (x) => (typeof x === "string" ? x : x?.textContent || "");
  saveFigure({
    key: "chart",
    name: String(title || "chart").toLowerCase().replace(/[^\w]+/g, "-").replace(/^-|-$/g, "") || "chart",
    title: String(title || ""),
    caption: flat(caption),
    render: () => chartDrawing(fig, builders),
  });
}

/**
 * Horizontal bars with a label and a value each.
 * items: [{ label, value, text?, note?, cls?, title?, mono? }]; `max` scales them (default: the largest).
 */
export function bars(items, { max = Math.max(1, ...items.map((i) => i.value)), mark = null } = {}) {
  return h("div.bars", items.map((it) => h("div.bar-row", { title: it.title || null },
    h("span.bar-label" + (it.mono ? ".mono" : ""), it.label),
    h("span.bar-track", h("i" + (it.cls ? "." + it.cls : ""), { style: `width:${Math.max(it.value > 0 ? 1 : 0, Math.min(100, (100 * it.value) / max)).toFixed(2)}%` }),
      mark != null ? h("b.bar-mark", { style: `left:${Math.min(100, (100 * mark) / max).toFixed(2)}%` }) : null),
    h("span.bar-value", it.text ?? it.value.toLocaleString()),
    it.note ? h("span.bar-note", it.note) : null)));
}

/** One bar split into named parts: [{ label, value, cls }]. */
export function split(parts, { format = (v) => v.toLocaleString() } = {}) {
  const total = parts.reduce((a, p) => a + p.value, 0) || 1;
  const shown = parts.filter((p) => p.value > 0);
  return h("div.split",
    h("div.split-bar", shown.map((p) => h("i." + p.cls, { style: `width:${((100 * p.value) / total).toFixed(2)}%`, title: `${p.label}: ${format(p.value)}` }))),
    h("div.split-key", shown.map((p) => h("span", h("i." + p.cls), `${p.label} `, h("b", format(p.value)), ` ${((100 * p.value) / total).toFixed(p.value / total < 0.1 ? 1 : 0)}%`))));
}

function frame({ W = 520, H = 230, L = 58, R = 14, T = 12, B = 40, xTicks, yTicks, xLabel, yLabel, label = "" }) {
  const svg = el("svg", { viewBox: `0 0 ${W} ${H}`, class: "chart", role: "img", "aria-label": label });
  const w = W - L - R, hh = H - T - B;
  for (const [f, text] of yTicks) {
    const y = T + hh * (1 - f);
    svg.append(el("line", { x1: L, x2: W - R, y1: y, y2: y, class: "grid" }), el("text", { x: L - 7, y: y + 4, "text-anchor": "end", class: "tick" }, text));
  }
  for (const [f, text] of xTicks) svg.append(el("text", { x: L + w * f, y: H - B + 16, "text-anchor": f > 0.97 ? "end" : "middle", class: "tick" }, text));
  if (xLabel) svg.append(el("text", { x: L + w / 2, y: H - 5, "text-anchor": "middle", class: "axis" }, xLabel));
  if (yLabel) svg.append(el("text", { x: 12, y: T + hh / 2, transform: `rotate(-90 12 ${T + hh / 2})`, "text-anchor": "middle", class: "axis" }, yLabel));
  return { svg, px: (f) => L + w * f, py: (f) => T + hh * (1 - f), L, R, T, B, W, H, w, h: hh };
}

/** Length reached as contigs are added, longest first, with the N50 point marked. */
export function cumulativeChart(lengths) {
  const sorted = [...lengths].sort((a, b) => b - a);
  const total = sorted.reduce((a, b) => a + b, 0), n = sorted.length;
  const yt = ticks(total, 4), top = Math.max(total, yt.at(-1));
  const xt = ticks(n, 5).filter((t) => Number.isInteger(t));
  const f = frame({ xTicks: xt.map((t) => [t / n, String(t)]), yTicks: yt.map((t) => [t / top, t ? shortBp(t) : "0"]), xLabel: "Contigs, longest first", label: "Cumulative assembly length" });
  let cum = 0, d = `M${f.px(0)},${f.py(0)}`, n50 = null;
  sorted.forEach((len, i) => {
    cum += len;
    d += ` L${f.px((i + 1) / n).toFixed(1)},${f.py(cum / top).toFixed(1)}`;
    if (!n50 && cum >= total / 2) n50 = { i: i + 1, len, cum };
  });
  if (n50) {
    const x = f.px(n50.i / n), y = f.py(total / 2 / top);
    f.svg.append(el("line", { x1: f.L, x2: x, y1: y, y2: y, class: "guide" }), el("line", { x1: x, x2: x, y1: y, y2: f.py(0), class: "guide" }),
      el("text", { x: Math.min(f.W - f.R, x + 8), y: y + 14, class: "tick strong" }, `N50 ${shortBp(n50.len)} · L50 ${n50.i}`));
  }
  f.svg.append(el("path", { d, class: "line s1" }));
  return f.svg;
}

/**
 * Points on two axes; x can be logarithmic. points: [{ x, y, title, cls }].
 * Used for depth against length, where plasmids and contaminants stand apart.
 */
export function scatter(points, { xLabel, yLabel, logX = false, xFmt = String, yFmt = String, label = "" } = {}) {
  const xs = points.map((p) => p.x), ys = points.map((p) => p.y);
  const yt = ticks(Math.max(...ys), 4), yTop = Math.max(Math.max(...ys), yt.at(-1)) || 1;
  let fx, xTicks;
  if (logX) {
    const lo = Math.floor(Math.log10(Math.max(1, Math.min(...xs)))), hi = Math.max(lo + 1, Math.ceil(Math.log10(Math.max(...xs))));
    fx = (v) => (Math.log10(Math.max(1, v)) - lo) / (hi - lo);
    xTicks = Array.from({ length: hi - lo + 1 }, (_, i) => [i / (hi - lo), xFmt(10 ** (lo + i))]);
  } else {
    const xt = ticks(Math.max(...xs), 5), top = Math.max(Math.max(...xs), xt.at(-1)) || 1;
    fx = (v) => v / top;
    xTicks = xt.map((t) => [t / top, xFmt(t)]);
  }
  const f = frame({ xTicks, yTicks: yt.map((t) => [t / yTop, yFmt(t)]), xLabel, yLabel, label });
  for (const p of points) f.svg.append(tip(el("circle", { cx: f.px(fx(p.x)).toFixed(1), cy: f.py(p.y / yTop).toFixed(1), r: 4, class: "pt " + (p.cls || "") }), p.title));
  return f.svg;
}

/** Counts in equal bins: values -> bars. `range` [lo, hi]; values above hi go in the last bin. */
export function histogram(values, { bins = 30, range, xLabel, yLabel = "", xFmt = String, label = "" } = {}) {
  const [lo, hi] = range || [Math.min(...values), Math.max(...values)];
  const counts = new Array(bins).fill(0);
  for (const v of values) counts[Math.max(0, Math.min(bins - 1, Math.floor(((v - lo) / (hi - lo || 1)) * bins)))]++;
  const yt = ticks(Math.max(...counts), 4), top = Math.max(Math.max(...counts), yt.at(-1)) || 1;
  const xt = ticks(hi - lo, 5);
  const f = frame({ xTicks: xt.map((t) => [t / (hi - lo || 1), xFmt(lo + t)]), yTicks: yt.map((t) => [t / top, t.toLocaleString()]), xLabel, yLabel, label });
  const bw = f.w / bins;
  counts.forEach((c, i) => {
    if (!c) return;
    const from = lo + ((hi - lo) * i) / bins, to = lo + ((hi - lo) * (i + 1)) / bins;
    f.svg.append(tip(el("rect", { x: (f.L + i * bw + 0.5).toFixed(1), y: f.py(c / top).toFixed(1), width: Math.max(1, bw - 1).toFixed(1), height: (f.py(0) - f.py(c / top)).toFixed(1), class: "s1" }),
      `${xFmt(Math.round(from))} to ${xFmt(Math.round(to))}${i === bins - 1 ? " and above" : ""}: ${c.toLocaleString()}`));
  });
  return f.svg;
}

/**
 * Events along one or several sequences laid end to end: a bar per window.
 * sequences: [{ name, length }]; events: [{ seq, pos, cls? }] (cls "hi" marks the ones drawn in the accent colour).
 */
export function alongGenome(sequences, events, { windows = 160, yLabel = "", label = "" } = {}) {
  const total = sequences.reduce((a, s) => a + s.length, 0) || 1;
  const offset = new Map();
  let o = 0;
  for (const s of sequences) { offset.set(s.name, o); o += s.length; }
  const all = new Array(windows).fill(0), hi = new Array(windows).fill(0);
  for (const e of events) {
    const i = Math.min(windows - 1, Math.floor((((offset.get(e.seq) || 0) + e.pos) / total) * windows));
    all[i]++;
    if (e.cls === "hi") hi[i]++;
  }
  const max = Math.max(1, ...all);
  const yt = ticks(max, 3).filter((t) => Number.isInteger(t)), top = Math.max(max, yt.at(-1));
  const xt = ticks(total, 6);
  const f = frame({ W: 1040, H: 190, xTicks: xt.filter((t) => t <= total).map((t) => [t / total, t ? shortBp(t) : "0"]), yTicks: yt.map((t) => [t / top, String(t)]),
    xLabel: sequences.length > 1 ? `Position (${sequences.length} sequences end to end)` : `Position on ${sequences[0]?.name || "the reference"}`, yLabel, label });
  const bw = f.w / windows, win = total / windows;
  if (sequences.length > 1 && sequences.length <= 16) {
    for (const s of sequences.slice(1)) { const x = f.px(offset.get(s.name) / total); f.svg.append(el("line", { x1: x, x2: x, y1: f.T, y2: f.py(0) + 4, class: "guide" })); }
  }
  all.forEach((c, i) => {
    if (!c) return;
    const x = (f.L + i * bw + 0.5).toFixed(1), wd = Math.max(1, bw - 1).toFixed(1);
    f.svg.append(tip(el("rect", { x, y: f.py(c / top).toFixed(1), width: wd, height: (f.py(0) - f.py(c / top)).toFixed(1), class: "s0" }),
      `${shortBp(i * win)} to ${shortBp((i + 1) * win)}: ${c}`));
    if (hi[i]) f.svg.append(el("rect", { x, y: f.py(hi[i] / top).toFixed(1), width: wd, height: (f.py(0) - f.py(hi[i] / top)).toFixed(1), class: "s1", "pointer-events": "none" }));
  });
  return f.svg;
}

/** A value on a scale with the line it should be over (or under). */
export function gauge(label, value, { max = 100, limit, want = "above", unit = "%" } = {}) {
  const ok = want === "above" ? value >= limit : value <= limit;
  return h("div.gauge", { "data-ok": String(ok) },
    h("span.gauge-label", label),
    h("span.bar-track", h("i", { style: `width:${Math.max(0.5, Math.min(100, (100 * value) / max)).toFixed(2)}%` }),
      limit != null ? h("b.bar-mark", { style: `left:${((100 * limit) / max).toFixed(2)}%`, title: `${want === "above" ? "at least" : "at most"} ${limit}${unit}` }) : null),
    h("span.gauge-value", value.toLocaleString(undefined, { maximumFractionDigits: 2 }) + unit),
    limit != null ? h("span.bar-note", `${want === "above" ? "wanted: over" : "wanted: under"} ${limit}${unit}`) : null);
}
