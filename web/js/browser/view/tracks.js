// Tracks of the genome view. Each track draws itself for a viewport
//   v = { chr, start, end, bpp, width, len, theme, seq(start, end) → string | null, redraw() }
// (start/end in 0-based bp, bpp = bp per pixel) through the drawing interface of gfx.js,
// and answers hit(x, y, v) with what is under the pointer:
//   { region: { chr, start, end, name, strand }, lines: [text…], item }.

const nf = (n) => Math.round(n).toLocaleString("en-GB");

/** First index i in arr with key(arr[i]) >= x. */
function lowerBound(arr, x, key) {
  let lo = 0, hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (key(arr[mid]) < x) lo = mid + 1; else hi = mid;
  }
  return lo;
}

function niceStep(raw) {
  const p = Math.pow(10, Math.floor(Math.log10(Math.max(raw, 1e-9))));
  const m = raw / p;
  return (m <= 1 ? 1 : m <= 2 ? 2 : m <= 5 ? 5 : 10) * p;
}

/** A position for a ruler label, with the unit the step calls for. */
export function formatPos(p, step) {
  if (step >= 1e6) return (p / 1e6).toFixed(step >= 1e7 ? 0 : 1).replace(/\.0$/, "") + " Mb";
  if (step >= 1e5) return (p / 1e6).toFixed(1) + " Mb";
  if (step >= 1e3) return nf(p / 1e3) + " kb";
  return nf(p);
}

export function formatSpan(bp) {
  if (bp >= 1e6) return (bp / 1e6).toFixed(2) + " Mb";
  if (bp >= 1e4) return (bp / 1e3).toFixed(1) + " kb";
  return nf(bp) + " bp";
}

let nextId = 1;
class Track {
  constructor(cfg = {}) {
    this.id = "t" + nextId++;
    this._name = cfg.name || "";
    this.fixed = false;
    this.onrename = null;
  }
  get name() { return this._name; }
  set name(v) { this._name = String(v); this.onrename?.(); }
  measure() { return 30; }
  draw() {}
  hit() { return null; }
  wheel() { return false; }
  dispose() {}
}

// --- ruler ---------------------------------------------------------------------------------

export class RulerTrack extends Track {
  constructor() { super({ name: "" }); this.kind = "ruler"; this.type = "ruler"; this.fixed = true; }
  measure() { return 26; }
  draw(g, v) {
    const t = v.theme, h = 26;
    const step = niceStep(v.bpp * 110);
    const minor = step / (String(step / Math.pow(10, Math.floor(Math.log10(step)))).startsWith("2") ? 4 : 5);
    const px = (p) => (p - 0.5 - v.start) / v.bpp; // centre of 1-based base p
    if (minor >= 1 || step === 1) {
      const m = Math.max(1, minor);
      for (let p = Math.ceil(Math.max(1, v.start) / m) * m; p <= v.end + 1; p += m) {
        if (p > v.len) break;
        g.rect(Math.round(px(p)), h - 5, 1, 5, t.line2);
      }
    }
    for (let p = Math.max(step, Math.ceil(v.start / step) * step); p <= v.end + step; p += step) {
      if (p > v.len) break;
      const x = Math.round(px(p));
      g.rect(x, h - 10, 1, 10, t.ink3);
      g.text(formatPos(p, step), x + 4, 9, t.ink2, t.font);
    }
    g.rect(0, h - 1, v.width, 1, t.line);
  }
}

// --- sequence and translation ---------------------------------------------------------------

const CODONS = (() => {
  const b = "TCAG", aa = "FFLLSSSSYY**CC*WLLLLPPPPHHQQRRRRIIIMTTTTNNKKSSRRVVVVAAAADDEEGGGG";
  const m = {};
  let i = 0;
  for (const x of b) for (const y of b) for (const z of b) m[x + y + z] = aa[i++];
  return m;
})();
const COMP = { A: "T", C: "G", G: "C", T: "A", N: "N" };

export class SequenceTrack extends Track {
  constructor() {
    super({ name: "Sequence" });
    this.kind = "sequence"; this.type = "sequence"; this.fixed = true;
    this.translate = false;
  }
  get options() {
    return [{ label: this.translate ? "Hide translation" : "Show translation (6 frames)", run: () => { this.translate = !this.translate; } }];
  }
  measure() { return 18 + (this.translate ? 6 * 13 + 4 : 0); }
  draw(g, v) {
    const t = v.theme, ppb = 1 / v.bpp;
    if (ppb < 1) {
      g.text("Zoom in to see the sequence", v.width / 2, 9, t.ink3, t.font, "center");
      if (this.translate) g.text("Zoom in to see the translation", v.width / 2, 18 + 39, t.ink3, t.font, "center");
      return;
    }
    const s = Math.max(0, Math.floor(v.start) - 3), e = Math.min(v.len, Math.ceil(v.end) + 3);
    const seq = v.seq(s, e);
    if (!seq) { g.text("Reading the sequence…", v.width / 2, 9, t.ink3, t.font, "center"); return; }
    const letters = ppb >= 8;
    for (let i = 0; i < seq.length; i++) {
      const ch = seq[i].toUpperCase();
      const x = (s + i - v.start) * ppb;
      if (x + ppb < 0 || x > v.width) continue;
      const col = t.bases[ch] || t.bases.N;
      if (letters) g.text(ch, x + ppb / 2, 9, col, t.fontMono, "center");
      else g.rect(x, 3, Math.max(1, ppb - (ppb > 3 ? 1 : 0)), 12, col);
    }
    if (!this.translate) return;
    const up = seq.toUpperCase();
    for (let frame = 0; frame < 3; frame++) {
      for (const rev of [false, true]) {
        const y = 20 + (rev ? 3 + frame : frame) * 13 + (rev ? 2 : 0);
        // codons at absolute positions p with p % 3 === frame
        let p = s + ((frame - (s % 3)) + 3) % 3;
        for (; p + 3 <= e; p += 3) {
          const tri = up.slice(p - s, p - s + 3);
          const codon = rev ? COMP[tri[2]] + COMP[tri[1]] + COMP[tri[0]] : tri;
          const aa = CODONS[codon] || "X";
          const x = (p - v.start) * ppb, w = 3 * ppb;
          if (x + w < 0 || x > v.width) continue;
          const stop = aa === "*", met = aa === "M";
          const fill = stop ? t.bases.T : met ? t.bases.A : (Math.floor(p / 3) % 2 ? t.bg2 : t.line);
          g.rect(x, y, Math.max(1, w - (w > 4 ? 1 : 0)), 12, fill, stop || met ? 0.85 : 1);
          if (w >= 9) g.text(aa, x + w / 2, y + 6.5, stop || met ? "#fff" : t.ink2, t.fontSmall, "center");
        }
      }
    }
  }
  hit(x, y, v) {
    if (1 / v.bpp < 1) return null;
    const p = Math.floor(v.start + x * v.bpp);
    const seq = v.seq(p, p + 1);
    return seq ? { lines: [`${seq.toUpperCase()}  ${nf(p + 1)}`] } : null;
  }
}

// --- features --------------------------------------------------------------------------------

const ROW = 18, BODY = 13, PAD = 5;

function featureColour(f, theme, fallback) {
  if (f.color) return f.color;
  if (fallback) return fallback;
  const type = f.type || "";
  if (type === "CDS" || type === "gene" || type === "mRNA") return theme.feature.CDS;
  if (type === "tRNA" || type === "tmRNA") return theme.feature.tRNA;
  if (type === "rRNA") return theme.feature.rRNA;
  if (/RNA/i.test(type)) return theme.feature.ncRNA;
  if (/regulat|promoter|terminator|RBS|ribosome|riboswitch|sig_peptide|oriC|oriT|origin/i.test(type)) return theme.feature.regulatory;
  if (/mobile|transpos|repeat|CRISPR|insertion/i.test(type)) return theme.feature.mobile;
  return theme.feature.other;
}

const labelOf = (f) => f.display || f.gene || f.name || f.locusTag || f.id || "";
// hand corrections (curation.js): a bar under the feature says what was done to it
const MARKS = { edited: "#d97706", added: "#059669", reviewed: "#0e7490" };

export class FeatureTrack extends Track {
  /** cfg: { name, features: [{ chr, start, end, strand, type, name, gene, locusTag, product, blocks?, color?, attributes? }], color?, maxLanes? } */
  constructor(cfg) {
    super(cfg);
    this.kind = "features"; this.type = "annotation";
    this.color = cfg.color || null;
    this.maxLanes = cfg.maxLanes || 4;
    this.searchable = cfg.searchable !== false;
    this.byChr = new Map();
    this.count = 0;
    this.selected = null;
    this.setFeatures(cfg.features || []);
  }
  setFeatures(features) {
    const groups = new Map();
    for (const f of features) {
      if (!(f.end > f.start)) continue;
      const raw = f.blocks || f.exons;
      if (raw?.length && !Array.isArray(raw[0])) f.blocks = raw.map((b) => [b.start, b.end]);
      let a = groups.get(f.chr);
      if (!a) groups.set(f.chr, a = []);
      a.push(f);
    }
    this.byChr.clear();
    this.count = 0;
    for (const [chr, all] of groups) {
      all.sort((a, b) => a.start - b.start || b.end - a.end);
      const stranded = all.some((f) => f.strand === "-") && all.some((f) => f.strand !== "-");
      const groupsOf = stranded ? [all.filter((f) => f.strand !== "-"), all.filter((f) => f.strand === "-")] : [all];
      const lanes = [];
      for (const group of groupsOf) {
        const mine = [];
        for (const f of group) {
          let lane = mine.find((l) => l.end <= f.start);
          if (!lane) {
            if (mine.length < this.maxLanes) { lane = { items: [], end: 0, maxLen: 0 }; mine.push(lane); }
            else lane = mine.reduce((a, b) => (a.end <= b.end ? a : b));
          }
          lane.items.push(f);
          lane.end = Math.max(lane.end, f.end);
          lane.maxLen = Math.max(lane.maxLen, f.end - f.start);
        }
        lanes.push(...mine);
      }
      lanes.forEach((l, i) => { for (const f of l.items) f._lane = i; });
      this.byChr.set(chr, { lanes, all });
      this.count += all.length;
    }
  }
  measure(v) {
    const n = this.byChr.get(v.chr)?.lanes.length || 1;
    return PAD * 2 + n * ROW - (ROW - BODY);
  }
  /** The kinds of feature in view and their colours, for a figure's legend: [{ label, colour }]. */
  legendIn(v) {
    const data = this.byChr.get(v.chr);
    if (!data) return [];
    const seen = new Map();
    for (const f of data.all) {
      if (f.start >= v.end) break;
      if (f.end <= v.start || this.color || f.color) continue;
      const type = f.type || "";
      const label = type === "CDS" || type === "gene" || type === "mRNA" ? "Genes"
        : type === "tRNA" || type === "tmRNA" ? "tRNA" : type === "rRNA" ? "rRNA" : /RNA/i.test(type) ? "Other RNA"
          : featureColour(f, v.theme) === v.theme.feature.regulatory ? "Regulatory" : featureColour(f, v.theme) === v.theme.feature.mobile ? "Mobile elements" : "Other";
      if (!seen.has(label)) seen.set(label, featureColour(f, v.theme));
    }
    return [...seen].map(([label, colour]) => ({ label, colour }));
  }
  draw(g, v) {
    const t = v.theme, data = this.byChr.get(v.chr);
    if (!data) { g.text("Nothing on this sequence", v.width / 2, this.measure(v) / 2, t.ink3, t.font, "center"); return; }
    const ppb = 1 / v.bpp;
    data.lanes.forEach((lane, li) => {
      const y = PAD + li * ROW;
      const items = lane.items;
      let i = lowerBound(items, v.start - lane.maxLen, (f) => f.start);
      let lastPx = -1e9;
      for (; i < items.length; i++) {
        const f = items[i];
        if (f.start >= v.end) break;
        // (a feature whose end is being dragged is drawn where it is being dragged to)
        const at = this.preview && this.preview.item === f ? this.preview : f;
        if (at.end <= v.start && f.end <= v.start) continue;
        const rx1 = (at.start - v.start) * ppb, rx2 = (at.end - v.start) * ppb;
        const x1 = Math.max(-12, rx1), x2 = Math.min(v.width + 12, rx2);
        const w = x2 - x1;
        if (w < 1.5) { // below a pixel: one column per pixel is enough
          const col = Math.floor(x1);
          if (col === lastPx) continue;
          lastPx = col;
          g.rect(col, y, 1, BODY, featureColour(f, t, this.color), 0.9);
          continue;
        }
        const fill = featureColour(f, t, this.color);
        const sel = f === this.selected;
        const gone = f.cur === "deleted";
        if (gone) g.rect(x1, y + BODY / 2 - 0.5, w, 1, t.ink3);
        if (f.blocks?.length > 1) {
          g.rect(x1, y + BODY / 2 - 0.5, w, 1, fill);
          for (const [bs, be] of f.blocks) {
            const b1 = Math.max(-12, (bs - v.start) * ppb), b2 = Math.min(v.width + 12, (be - v.start) * ppb);
            if (b2 > b1) g.rect(b1, y, Math.max(1, b2 - b1), BODY, fill, 0.92);
          }
        } else if (w >= 7 && (f.strand === "+" || f.strand === "-")) {
          const head = Math.min(6, w / 2);
          const pts = f.strand === "+"
            ? [x1, y, x2 - head, y, x2, y + BODY / 2, x2 - head, y + BODY, x1, y + BODY]
            : [x1 + head, y, x2, y, x2, y + BODY, x1 + head, y + BODY, x1, y + BODY / 2];
          // the point is only drawn where the feature really ends in view
          if ((f.strand === "+" && rx2 > v.width + 12) || (f.strand === "-" && rx1 < -12)) g.rect(x1, y, w, BODY, fill, gone ? 0.25 : 0.92);
          else g.poly(pts, fill, null, gone ? 0.25 : 0.92);
        } else {
          g.rect(x1, y, Math.max(1, w - (w > 3 ? 0.5 : 0)), BODY, fill, gone ? 0.25 : 0.92);
        }
        if (gone) g.rect(x1, y + BODY / 2 - 0.5, w, 1.2, t.ink2);
        if (f.reviewed || MARKS[f.cur]) {
          const rw = f.reviewed && MARKS[f.cur] ? Math.min(8, w / 2) : w;
          if (f.reviewed) g.rect(x1, y + BODY + 1, rw, 2, MARKS.reviewed);
          if (MARKS[f.cur]) g.rect(x1 + (f.reviewed ? rw : 0), y + BODY + 1, w - (f.reviewed ? rw : 0), 2, MARKS[f.cur]);
        }
        if (sel) g.frame(x1 - 1, y - 2, w + 2, BODY + 4, t.ink, 1.5);
        if (sel && this.editable && w >= 12) {
          // the ends can be dragged: a grip at each
          g.rect(x1 - 1, y - 2, 3, BODY + 4, t.accent);
          g.rect(x2 - 2, y - 2, 3, BODY + 4, t.accent);
        }
        if (w < 14) continue;
        const label = labelOf(f);
        if (f._tw != null && f._twOf !== label) { f._tw = null; }
        f._twOf = label;
        if (!label) continue;
        const tw = f._tw ??= g.measure(label, t.fontBold);
        const vx1 = Math.max(0, x1), vx2 = Math.min(v.width, x2);
        if (vx2 - vx1 >= tw + 12) {
          g.text(label, (vx1 + vx2) / 2, y + BODY / 2 + 0.5, "#fff", t.fontBold, "center");
        } else if (rx2 < v.width) {
          const next = items[i + 1];
          const room = (next ? (next.start - v.start) * ppb : v.width) - rx2;
          if (room >= tw + 10) g.text(label, rx2 + 4, y + BODY / 2 + 0.5, t.ink2, t.font);
        }
      }
    });
  }
  /** The end of the picked feature under x, y ("start" or "end"), when its ends can be dragged. */
  grip(x, y, v) {
    const f = this.selected;
    if (!this.editable || !f || f.chr !== v.chr || f._lane == null || f.cur === "deleted") return null;
    const top = PAD + f._lane * ROW;
    if (y < top - 3 || y > top + BODY + 3) return null;
    const x1 = (f.start - v.start) / v.bpp, x2 = (f.end - v.start) / v.bpp;
    if (x2 - x1 < 12) return null;
    if (Math.abs(x - x1) <= 5) return "start";
    if (Math.abs(x - x2) <= 5) return "end";
    return null;
  }
  hit(x, y, v) {
    const data = this.byChr.get(v.chr);
    if (!data) return null;
    const li = Math.floor((y - PAD + 2) / ROW);
    const lane = data.lanes[li];
    if (!lane) return null;
    const bp = v.start + x * v.bpp, tol = 2 * v.bpp;
    let best = null;
    for (let i = lowerBound(lane.items, bp - lane.maxLen - tol, (f) => f.start); i < lane.items.length; i++) {
      const f = lane.items[i];
      if (f.start > bp + tol) break;
      if (f.end >= bp - tol && (!best || f.end - f.start < best.end - best.start)) best = f;
    }
    if (!best) return null;
    return { item: best, track: this, region: { chr: best.chr, start: best.start, end: best.end, name: labelOf(best), strand: best.strand }, lines: describeFeature(best) };
  }
  /** Features whose name, gene, locus tag or product match, best first. */
  search(q, limit = 12) {
    const s = q.trim().toLowerCase();
    if (!s || !this.searchable) return [];
    const found = [];
    for (const { all } of this.byChr.values()) {
      for (const f of all) {
        let score = 0;
        for (const [text, weight] of [[f.gene, 4], [f.name, 4], [f.locusTag, 3], [f.id, 2], [f.product, 1]]) {
          if (!text) continue;
          const tx = String(text).toLowerCase();
          const sc = tx === s ? 100 : tx.startsWith(s) ? 50 : tx.includes(s) ? 10 : 0;
          if (sc) score = Math.max(score, sc + weight);
        }
        if (score) found.push({ score, f });
      }
    }
    found.sort((a, b) => b.score - a.score || a.f.start - b.f.start);
    return found.slice(0, limit).map(({ f }) => ({ feature: f, track: this, label: labelOf(f), detail: f.product || f.type || "", region: { chr: f.chr, start: f.start, end: f.end, name: labelOf(f), strand: f.strand } }));
  }
}

export function describeFeature(f) {
  const len = f.end - f.start;
  const lines = [];
  const title = [f.gene || f.name, f.locusTag && f.locusTag !== (f.gene || f.name) ? f.locusTag : ""].filter(Boolean).join(" · ");
  if (title) lines.push(title);
  if (f.product) lines.push(f.product);
  lines.push(`${f.type || "feature"} · ${nf(f.start + 1)}–${nf(f.end)}${f.strand === "+" || f.strand === "-" ? ` (${f.strand})` : ""} · ${nf(len)} bp${f.type === "CDS" && len % 3 === 0 ? ` · ${nf(len / 3 - 1)} aa` : ""}`);
  if (f.note) lines.push(f.note);
  return lines;
}

// --- signal (GC content, skew, wiggle) -------------------------------------------------------

export class SignalTrack extends Track {
  /** cfg: { name, features: [{ chr, start, end, value }], color, altColor?, height?, graphType?: "bar" | "line" } */
  constructor(cfg) {
    super(cfg);
    this.kind = "signal"; this.type = "wig";
    this.color = cfg.color || null;
    this.altColor = cfg.altColor || null;
    this.height = cfg.height || 60;
    this.line = cfg.graphType === "line" || cfg.graphType === "points";
    this.byChr = new Map();
    for (const p of cfg.features || []) {
      let a = this.byChr.get(p.chr);
      if (!a) this.byChr.set(p.chr, a = []);
      a.push(p);
    }
    for (const [chr, a] of this.byChr) {
      a.sort((x, y) => x.start - y.start);
      let min = Infinity, max = -Infinity, maxLen = 0;
      for (const p of a) { if (p.value < min) min = p.value; if (p.value > max) max = p.value; maxLen = Math.max(maxLen, p.end - p.start); }
      this.byChr.set(chr, { points: a, min, max, maxLen });
    }
  }
  measure() { return this.height; }
  draw(g, v) {
    const t = v.theme, d = this.byChr.get(v.chr), h = this.height;
    if (!d) { g.text("Nothing on this sequence", v.width / 2, h / 2, t.ink3, t.font, "center"); return; }
    const color = this.color || t.accent, alt = this.altColor || color;
    const pts = d.points;
    const n = Math.max(1, Math.ceil(v.width));
    const sum = new Float64Array(n), cnt = new Uint32Array(n);
    for (let i = lowerBound(pts, v.start - d.maxLen, (p) => p.start); i < pts.length; i++) {
      const p = pts[i];
      if (p.start >= v.end) break;
      const a = Math.max(0, Math.floor((p.start - v.start) / v.bpp)), b = Math.min(n - 1, Math.floor((p.end - 1 - v.start) / v.bpp));
      for (let x = a; x <= b; x++) { sum[x] += p.value; cnt[x]++; }
    }
    // the scale follows what is in view, so local ups and downs show at any zoom
    let lo = Infinity, hi = -Infinity;
    for (let x = 0; x < n; x++) if (cnt[x]) { const val = sum[x] / cnt[x]; if (val < lo) lo = val; if (val > hi) hi = val; }
    if (!(hi >= lo)) { lo = d.min; hi = d.max; }
    if (lo < 0 && hi > 0) { const m = Math.max(-lo, hi); if (!this.line) { lo = -m; hi = m; } }
    else { const pad = (hi - lo) * 0.15 || Math.abs(hi) * 0.05 || 1; if (lo >= 0) lo = Math.max(0, lo - pad); else hi = Math.min(0, hi + pad); }
    if (hi === lo) hi = lo + 1;
    const top = 6, bottom = h - 6;
    const yOf = (val) => bottom - ((val - lo) / (hi - lo)) * (bottom - top);
    const base = lo < 0 && hi > 0 ? yOf(0) : lo < 0 ? top : bottom;
    if (base !== bottom) g.rect(0, Math.round(base), v.width, 1, t.line);
    if (this.line) {
      const path = [];
      for (let x = 0; x < n; x++) if (cnt[x]) path.push(x + 0.5, yOf(sum[x] / cnt[x]));
      if (path.length >= 4) g.polyline(path, color, 1.5);
    } else {
      for (let x = 0; x < n; x++) {
        if (!cnt[x]) continue;
        const val = sum[x] / cnt[x], y = yOf(val);
        if (y <= base) g.rect(x, y, 1, Math.max(1, base - y), val < 0 ? alt : color);
        else g.rect(x, base, 1, Math.max(1, y - base), alt);
      }
    }
    const fmt = (x) => (Math.abs(x) >= 100 ? x.toFixed(0) : Math.abs(x) >= 1 ? x.toFixed(1) : x.toFixed(3));
    g.text(fmt(hi), 4, 8, t.ink3, t.fontSmall);
    g.text(fmt(lo), 4, h - 7, t.ink3, t.fontSmall);
  }
  hit(x, y, v) {
    const d = this.byChr.get(v.chr);
    if (!d) return null;
    const bp = v.start + x * v.bpp;
    const i = lowerBound(d.points, bp, (p) => p.end);
    const p = d.points[i];
    if (!p || p.start > bp + v.bpp) return null;
    return { lines: [`${this.name}: ${Number(p.value.toPrecision(4))}`, `${nf(p.start + 1)}–${nf(p.end)}`] };
  }
}

// --- variants --------------------------------------------------------------------------------

/** Text lines for a variant record (vcf.js), with its predicted effect when the VCF carries one. */
export function describeVariant(r) {
  const alts = (r.alts || []).join(",");
  const short = (s) => (s.length > 24 ? s.slice(0, 21) + "…" : s);
  const lines = [`${short(r.ref)} → ${short(alts)}  ·  ${r.type || "variant"} at ${nf(r.pos + 1)}`];
  const eff = variantEffect(r);
  if (eff) {
    lines.push([eff.gene, eff.effect].filter(Boolean).join(" · "));
    if (eff.hgvsP || eff.hgvsC) lines.push([eff.hgvsP, eff.hgvsC].filter(Boolean).join("  "));
    if (eff.product) lines.push(eff.product);
  }
  const bits = [];
  if (r.qual != null && Number.isFinite(+r.qual)) bits.push(`QUAL ${Math.round(+r.qual)}`);
  const gt = r.genotype || {}, info = r.info || {};
  const dp = gt.dp ?? info.DP;
  if (dp != null) bits.push(`depth ${dp}`);
  if (gt.ao && gt.ro != null) bits.push(`${[].concat(gt.ao).join(",")} reads with the change, ${gt.ro} without`);
  else if (gt.af) bits.push(`in ${[].concat(gt.af).map((x) => Math.round(x * 100) + " %").join(", ")} of reads`);
  if (r.filter && r.filter !== "PASS" && r.filter !== ".") bits.push(String(r.filter));
  if (bits.length) lines.push(bits.join(" · "));
  return lines;
}

/** { gene, effect, hgvsC, hgvsP, product } from an ANN (snpEff layout) or BCSQ field, or null. */
export function variantEffect(r) {
  if (r.effect && typeof r.effect === "object") return r.effect;
  const info = r.info || {};
  const first = (x) => String(Array.isArray(x) ? x[0] : x).split(",")[0];
  if (info.ANN) {
    const p = first(info.ANN).split("|");
    return { effect: (p[1] || "").replace(/_/g, " ").replace(/&/g, ", "), gene: p[3] || p[4] || "", hgvsC: p[9] || "", hgvsP: p[10] || "", product: "" };
  }
  if (info.BCSQ) {
    const p = first(info.BCSQ).split("|");
    return { effect: (p[0] || "").replace(/_/g, " "), gene: p[1] || "", hgvsP: p[5] || "", hgvsC: p[6] || "", product: "" };
  }
  return null;
}

export class VariantTrack extends Track {
  /** cfg: { name, records: [{ chr, pos, end, ref, alts, type, qual, info, … }] } */
  constructor(cfg) {
    super(cfg);
    this.kind = "variants"; this.type = "variant";
    this.byChr = new Map();
    this.count = 0;
    this.selected = null;
    for (const r of cfg.records || []) {
      let a = this.byChr.get(r.chr);
      if (!a) this.byChr.set(r.chr, a = []);
      a.push(r);
      this.count++;
    }
    for (const a of this.byChr.values()) a.sort((x, y) => x.pos - y.pos);
  }
  measure() { return 34; }
  draw(g, v) {
    const t = v.theme, recs = this.byChr.get(v.chr), ppb = 1 / v.bpp;
    if (!recs) { g.text("No variants on this sequence", v.width / 2, 17, t.ink3, t.font, "center"); return; }
    let last = -1e9;
    for (let i = lowerBound(recs, v.start - 2000, (r) => r.pos); i < recs.length; i++) {
      const r = recs[i];
      if (r.pos >= v.end) break;
      const end = r.end ?? r.pos + (r.ref?.length || 1);
      if (end <= v.start) continue;
      const x1 = (r.pos - v.start) * ppb, w = Math.max(2, (end - r.pos) * ppb);
      const col = t.variant[r.type] || t.variant.complex;
      if (w <= 2) {
        const px = Math.round(x1);
        if (px === last) continue;
        last = px;
        g.rect(px, 8, 2, 18, col);
      } else {
        g.rect(x1, 8, Math.max(2, w - 1), 18, col, 0.92);
        const alt = (r.alts || [])[0] || "";
        if (alt && g.measure(alt, t.fontMono) + 4 <= w) g.text(alt, x1 + w / 2, 17.5, "#fff", t.fontMono, "center");
      }
      if (r === this.selected) g.frame(x1 - 2, 5, Math.max(2, w) + 3, 24, t.ink, 1.5);
    }
  }
  hit(x, y, v) {
    const recs = this.byChr.get(v.chr);
    if (!recs) return null;
    const bp = v.start + x * v.bpp, tol = 3 * v.bpp;
    let best = null, bestD = Infinity;
    for (let i = lowerBound(recs, bp - 2000, (r) => r.pos); i < recs.length; i++) {
      const r = recs[i];
      if (r.pos > bp + tol) break;
      const end = r.end ?? r.pos + (r.ref?.length || 1);
      if (end < bp - tol) continue;
      const d = Math.abs((r.pos + end) / 2 - bp);
      if (d < bestD) { best = r; bestD = d; }
    }
    if (!best) return null;
    const end = best.end ?? best.pos + (best.ref?.length || 1);
    const eff = variantEffect(best);
    return { item: best, track: this, region: { chr: best.chr, start: best.pos, end, name: eff?.gene ? `${eff.gene} ${eff.hgvsP || ""}`.trim() : `${best.ref}>${(best.alts || []).join(",")}` }, lines: describeVariant(best) };
  }
}

// --- alignments ------------------------------------------------------------------------------

const COV_H = 46, READS_MAX_SPAN = 60000, PILEUP_MAX_SPAN = 12000, MAX_READS = 4000, READS_H = 300;
const BASE_CODE = "ACGTN";

export class AlignmentTrack extends Track {
  /**
   * cfg: { name, source } where source is what data/bam.js openBam() returns:
   *   coverage(chr, start, end, bins) → { depth }, pileup(chr, start, end) → per-base counts,
   *   reads(chr, start, end, { maxReads, signal }) → records.
   */
  constructor(cfg) {
    super(cfg);
    this.kind = "alignments"; this.type = "alignment";
    this.src = cfg.source;
    this.cov = null; this.covBusy = false;
    this.reads = null; this.readsBusy = null;
    this.scroll = 0;
    this.profiling = new Set();
    this.error = "";
    this.note = cfg.note || "";
  }
  dispose() { this.readsBusy?.abort(); try { this.src.close?.(); } catch { /* closed */ } }
  showsReads(v) { return v.end - v.start <= READS_MAX_SPAN; }
  rowH(v) { return 1 / v.bpp >= 8 ? 13 : 1 / v.bpp >= 0.02 ? 9 : 6; }
  measure(v) {
    if (!this.showsReads(v)) return COV_H + 26;
    const rows = this.reads?.rows.length || 0;
    return COV_H + 8 + Math.max(60, Math.min(READS_H, rows * this.rowH(v) + 6));
  }

  want(v) {
    const span = v.end - v.start;
    // with a ready-made index the first coverage is an estimate; the exact depth of the
    // sequence is worked out once behind it and takes its place
    if (this.src.hasProfile && this.src.buildProfile && !this.src.hasProfile(v.chr) && !this.profiling.has(v.chr)) {
      this.profiling.add(v.chr);
      const chr = v.chr;
      this.src.buildProfile(chr).then(() => { if (this.cov && this.cov.chr === chr && !this.cov.exact) this.cov = null; v.redraw(); }, (e) => console.warn(e));
    }
    const c = this.cov;
    const exact = span <= PILEUP_MAX_SPAN;
    const covOk = c && c.chr === v.chr && c.start <= Math.max(0, v.start) && c.end >= Math.min(v.len, v.end) &&
      (exact ? c.exact : c.exact || c.bpPerBin <= v.bpp * 2.5);
    if (!covOk && !this.covBusy) {
      const s = Math.max(0, Math.floor(v.start - span)), e = Math.min(v.len, Math.ceil(v.end + span));
      this.covBusy = true;
      const done = (cov) => { this.cov = cov; this.error = ""; };
      const job = exact
        ? this.src.pileup(v.chr, s, e).then((p) => done(fromPileup(v.chr, s, e, p)))
        : this.src.coverage(v.chr, s, e, Math.max(16, Math.min(e - s, Math.round(v.width * 3)))).then((r) => {
          const depth = r.depth || r;
          done({ chr: v.chr, start: s, end: e, exact: false, depth, bpPerBin: (e - s) / depth.length });
        });
      job.catch((err) => { this.error = String(err.message || err); console.warn(err); })
        .finally(() => { this.covBusy = false; v.redraw(); });
    }
    if (!this.showsReads(v)) { this.reads = null; return; }
    const r = this.reads;
    const readsOk = r && r.chr === v.chr && r.start <= Math.max(0, v.start) && r.end >= Math.min(v.len, v.end) && r.end - r.start <= span * 6 + 2000;
    if (!readsOk && !this.readsBusy) {
      const s = Math.max(0, Math.floor(v.start - span * 0.75)), e = Math.min(v.len, Math.ceil(v.end + span * 0.75));
      const ctl = this.readsBusy = new AbortController();
      this.src.reads(v.chr, s, e, { maxReads: MAX_READS, signal: ctl.signal }).then((list) => {
        const records = Array.isArray(list) ? list : list.records || list.reads || [];
        this.reads = { chr: v.chr, start: s, end: e, rows: packRows(records, Math.max(1, Math.round(v.bpp * 3))), n: records.length,
          sampled: !!(list.downsampled || list.sampled || records.downsampled) };
        this.error = "";
      }).catch((err) => { if (err?.name !== "AbortError") { this.error = String(err.message || err); console.warn(err); } })
        .finally(() => { if (this.readsBusy === ctl) this.readsBusy = null; v.redraw(); });
    }
  }

  draw(g, v) {
    const t = v.theme;
    this.want(v);
    const h = this.measure(v);
    this.drawCoverage(g, v);
    g.rect(0, COV_H + 3, v.width, 1, t.line);
    if (this.error) { g.text(this.error, v.width / 2, COV_H + 18, t.ink3, t.font, "center"); return; }
    if (!this.showsReads(v)) {
      g.text(`Zoom in to under ${formatSpan(READS_MAX_SPAN)} to see the reads`, v.width / 2, COV_H + 16, t.ink3, t.font, "center");
      return;
    }
    const r = this.reads;
    if (!r || r.chr !== v.chr) { g.text("Reading alignments…", v.width / 2, COV_H + 22, t.ink3, t.font, "center"); return; }
    const top = COV_H + 8, areaH = h - top;
    const rowH = this.rowH(v);
    const maxScroll = Math.max(0, r.rows.length * rowH + 6 - areaH);
    this.scroll = Math.min(this.scroll, maxScroll);
    g.clip(0, top, v.width, areaH, () => this.drawReads(g, v, r, rowH, areaH));
    if (!r.n) g.text("No reads here", v.width / 2, top + 20, t.ink3, t.font, "center");
    if (maxScroll > 0) { // a slim scroll thumb
      const th = Math.max(18, areaH * areaH / (r.rows.length * rowH + 6));
      g.rect(v.width - 4, top + (areaH - th) * (this.scroll / maxScroll), 3, th, t.ink3, 0.5);
    }
    if (r.sampled) g.text(`showing ${nf(r.n)} of the reads here`, v.width - 10, top + 8, t.ink3, t.fontSmall, "right");
  }

  drawCoverage(g, v) {
    const t = v.theme, c = this.cov;
    if (!c || c.chr !== v.chr) { g.text(this.covBusy ? "Reading coverage…" : "", v.width / 2, COV_H / 2, t.ink3, t.font, "center"); return; }
    const n = Math.ceil(v.width);
    const bins = c.depth.length, perBin = (c.end - c.start) / bins;
    const col = new Float32Array(n);
    let max = 0;
    for (let x = 0; x < n; x++) {
      const b0 = (v.start + x * v.bpp - c.start) / perBin, b1 = (v.start + (x + 1) * v.bpp - c.start) / perBin;
      const i0 = Math.max(0, Math.floor(b0)), i1 = Math.min(bins - 1, Math.max(i0, Math.ceil(b1) - 1));
      if (i0 >= bins || b1 <= 0) continue;
      let m = 0;
      for (let i = i0; i <= i1; i++) if (c.depth[i] > m) m = c.depth[i];
      col[x] = m;
      if (m > max) max = m;
    }
    const scale = niceStep(Math.max(1, max));
    const top = 4, bottom = COV_H;
    const yOf = (d) => bottom - Math.min(1, d / scale) * (bottom - top);
    const ppb = 1 / v.bpp;
    if (c.exact && ppb >= 1) {
      // one bar per base, split by allele where reads disagree with the reference
      const s = Math.max(c.start, Math.floor(v.start)), e = Math.min(c.end, Math.ceil(v.end));
      const ref = v.seq(s, e);
      for (let p = s; p < e; p++) {
        const i = p - c.start, d = c.depth[i];
        if (!d) continue;
        const x = (p - v.start) * ppb, w = Math.max(1, ppb - (ppb > 3 ? 1 : 0));
        const refBase = ref ? ref[p - s].toUpperCase() : "";
        const counts = [c.A[i], c.C[i], c.G[i], c.T[i]];
        const refIdx = "ACGT".indexOf(refBase);
        const other = refIdx >= 0 ? d - counts[refIdx] - (c.del ? c.del[i] : 0) : 0;
        if (refIdx < 0 || other < Math.max(2, d * 0.15)) { g.rect(x, yOf(d), w, bottom - yOf(d), t.coverage); continue; }
        let y = bottom;
        for (let k = 0; k < 4; k++) {
          if (!counts[k]) continue;
          const hh = (counts[k] / scale) * (bottom - top);
          y -= hh;
          g.rect(x, y, w, hh, k === refIdx ? t.coverage : t.bases["ACGT"[k]]);
        }
      }
    } else {
      for (let x = 0; x < n; x++) if (col[x]) g.rect(x, yOf(col[x]), 1, bottom - yOf(col[x]), t.coverage);
    }
    g.text(`${nf(scale)}×`, 4, 9, t.ink3, t.fontSmall);
  }

  drawReads(g, v, r, rowH, areaH) {
    const t = v.theme, ppb = 1 / v.bpp;
    const body = rowH - (rowH > 6 ? 2 : 1);
    // small differences are drawn once they are wide enough to mean something:
    // every base from 1 px per base, long indels earlier, mismatches from 10 bp per px
    const detail = v.bpp <= 40, fine = ppb >= 0.5, showMm = ppb >= 0.1;
    const letters = ppb >= 8;
    const first = Math.max(0, Math.floor((this.scroll - 3) / rowH)), lastRow = Math.min(r.rows.length - 1, Math.ceil((this.scroll + areaH) / rowH));
    for (let ri = first; ri <= lastRow; ri++) {
      const row = r.rows[ri];
      const y = 3 + ri * rowH - this.scroll;
      let i = lowerBound(row, v.start, (a) => a.end);
      for (; i < row.length; i++) {
        const a = row[i];
        if (a.start >= v.end) break;
        const x1 = Math.max(-8, (a.start - v.start) * ppb), x2 = Math.min(v.width + 8, (a.end - v.start) * ppb);
        const w = Math.max(1, x2 - x1);
        const reverse = (a.flag & 16) !== 0;
        const fill = a.mapq === 0 ? t.read.weak : reverse ? t.read.rev : t.read.fwd;
        if (w >= 8 && rowH >= 9) {
          const head = Math.min(4, w / 2);
          g.poly(reverse
            ? [x1 + head, y, x2, y, x2, y + body, x1 + head, y + body, x1, y + body / 2]
            : [x1, y, x2 - head, y, x2, y + body / 2, x2 - head, y + body, x1, y + body], fill);
        } else g.rect(x1, y, w, body, fill);
        if (a === this.selected) g.frame(x1 - 1, y - 1, w + 2, body + 2, t.ink, 1);
        if (!detail) continue;
        const d = readDetail(a, v);
        for (let k = 0; k < d.dels.length; k += 2) {
          const dx1 = (d.dels[k] - v.start) * ppb, dx2 = (d.dels[k + 1] - v.start) * ppb;
          if (dx2 < 0 || dx1 > v.width || (!fine && dx2 - dx1 < 1.5)) continue;
          g.rect(dx1, y, Math.max(1, dx2 - dx1), body, t.bg);
          g.rect(dx1, y + body / 2 - 0.5, Math.max(1, dx2 - dx1), 1, t.read.del);
        }
        if (d.mm && showMm) {
          for (let k = 0; k < d.mm.length; k += 2) {
            const mx = (d.mm[k] - v.start) * ppb;
            if (mx + ppb < 0 || mx > v.width) continue;
            const ch = BASE_CODE[d.mm[k + 1]];
            const mw = Math.max(1, ppb - (ppb > 3 ? 1 : 0));
            g.rect(mx, y, mw, body, t.bases[ch]);
            if (letters) g.text(ch, mx + ppb / 2, y + body / 2 + 0.5, "#fff", t.fontSmall, "center");
          }
        }
        for (let k = 0; k < d.ins.length; k += 2) {
          const ix = (d.ins[k] - v.start) * ppb;
          if (ix < -2 || ix > v.width + 2 || (!fine && d.ins[k + 1] * ppb < 1.5)) continue;
          g.rect(ix - 1, y - 1, 2, body + 2, t.read.ins);
          if (letters && d.ins[k + 1] > 1) g.text(String(d.ins[k + 1]), ix + 3, y + body / 2 + 0.5, t.read.ins, t.fontSmall);
        }
      }
    }
  }

  wheel(dy, y, v) {
    const r = this.reads;
    if (!r || !this.showsReads(v)) return false;
    const areaH = this.measure(v) - COV_H - 8;
    const maxScroll = Math.max(0, r.rows.length * this.rowH(v) + 6 - areaH);
    if (!maxScroll) return false;
    const next = Math.max(0, Math.min(maxScroll, this.scroll + dy));
    if (next === this.scroll) return false;
    this.scroll = next;
    return true;
  }

  hit(x, y, v) {
    const bp = v.start + x * v.bpp;
    if (y <= COV_H + 3) {
      const c = this.cov;
      if (!c || c.chr !== v.chr || bp < c.start || bp >= c.end) return null;
      const i = Math.min(c.depth.length - 1, Math.floor((bp - c.start) / ((c.end - c.start) / c.depth.length)));
      const lines = [`depth ${nf(c.depth[i])}× at ${nf(Math.floor(bp) + 1)}`];
      if (c.exact && c.depth[i]) {
        lines.push(["A", "C", "G", "T"].map((b) => `${b} ${c[b][i]}`).join("  ") + (c.del?.[i] ? `  del ${c.del[i]}` : "") + (c.ins?.[i] ? `  ins ${c.ins[i]}` : ""));
      }
      return { lines };
    }
    const r = this.reads;
    if (!r || !this.showsReads(v)) return null;
    const rowH = this.rowH(v);
    const row = r.rows[Math.floor((y - COV_H - 8 - 3 + this.scroll) / rowH)];
    if (!row) return null;
    const a = row[lowerBound(row, bp, (q) => q.end)];
    if (!a || a.start > bp) return null;
    const flags = [];
    if (a.flag & 256) flags.push("secondary");
    if (a.flag & 2048) flags.push("supplementary");
    if (a.flag & 1024) flags.push("duplicate");
    if (a.flag & 1) flags.push(a.flag & 2 ? "properly paired" : "paired");
    const nm = a.NM ?? a.tags?.NM;
    return {
      item: a, track: this,
      lines: [a.name, `${nf(a.start + 1)}–${nf(a.end)} (${a.flag & 16 ? "−" : "+"}) · ${nf(a.end - a.start)} bp on the reference`,
        `MAPQ ${a.mapq}${nm != null ? ` · ${nm} edits` : ""}${flags.length ? " · " + flags.join(", ") : ""}`, cigarSummary(a.cigar)],
    };
  }
}

function fromPileup(chr, s, e, p) {
  const n = e - s;
  const get = (...names) => { for (const k of names) if (p[k]) return p[k]; return new Uint32Array(n); };
  const A = get("A", "a"), C = get("C", "c"), G = get("G", "g"), T = get("T", "t"), N = get("N", "n");
  const del = get("del", "deletion", "D"), ins = get("ins", "insertion", "I");
  let depth = p.depth;
  if (!depth) {
    depth = new Uint32Array(n);
    for (let i = 0; i < n; i++) depth[i] = A[i] + C[i] + G[i] + T[i] + N[i] + del[i];
  }
  return { chr, start: s, end: e, exact: true, depth, bpPerBin: 1, A, C, G, T, del, ins };
}

function packRows(records, gap) {
  const sorted = [...records].sort((a, b) => a.start - b.start);
  const rows = [], ends = [];
  for (const a of sorted) {
    let placed = false;
    const limit = Math.min(ends.length, 400);
    for (let i = 0; i < limit; i++) {
      if (ends[i] + gap <= a.start) { rows[i].push(a); ends[i] = a.end; placed = true; break; }
    }
    if (!placed) { rows.push([a]); ends.push(a.end); }
  }
  return rows;
}

const OPS = "MIDNSHP=X";
function cigarSummary(cigar) {
  if (!cigar?.length) return "";
  if (typeof cigar === "string") return cigar.length > 60 ? cigar.slice(0, 57) + "…" : cigar;
  const parts = [];
  for (let i = 0; i < cigar.length && parts.length < 9; i++) parts.push((cigar[i] >>> 4) + OPS[cigar[i] & 15]);
  return parts.join("") + (cigar.length > 9 ? "…" : "");
}

/** Deletions, insertions and (with the reference loaded) mismatches of a read, worked out once. */
function readDetail(a, v) {
  let d = a._d;
  if (d && (d.mm || !d.wantMm)) return d;
  const dels = [], ins = [];
  const cigar = a.cigar || [];
  const seq = typeof a.seq === "function" ? a.seq() : a.seq;
  const ref = seq && seq !== "*" ? v.seq(a.start, a.end) : null;
  const mm = ref ? [] : null;
  let rp = a.start, qp = 0;
  for (let i = 0; i < cigar.length; i++) {
    const op = cigar[i] & 15, len = cigar[i] >>> 4;
    if (op === 0 || op === 7 || op === 8) {
      if (mm && op !== 7) {
        for (let k = 0; k < len; k++) {
          const q = seq.charCodeAt(qp + k) & 0xdf, r = ref.charCodeAt(rp - a.start + k) & 0xdf;
          if (q !== r && q !== 78 /* N */) mm.push(rp + k, q === 65 ? 0 : q === 67 ? 1 : q === 71 ? 2 : q === 84 ? 3 : 4);
        }
      }
      rp += len; qp += len;
    } else if (op === 1) { ins.push(rp, len); qp += len; }
    else if (op === 2 || op === 3) { dels.push(rp, rp + len); rp += len; }
    else if (op === 4) qp += len;
  }
  d = a._d = { dels, ins, mm, wantMm: !!(seq && seq !== "*") };
  return d;
}
