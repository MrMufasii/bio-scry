// The genome view: a canvas genome browser written for this app.
//
//   const view = new GenomeView(element);
//   view.setReference({ name, contigs: [{ name, length }], seq(chr, start, end) → Promise<string> });
//   view.addTrack({ type: "features" | "signal" | "variants" | "alignments", name, … });   (see tracks.js)
//   view.locus() → { chr, start, end }      view.goTo({ chr, start, end })      view.search("dnaK")
//   view.on("locus" | "select" | "tracks" | "pick" | "menu", fn)      view.saveSvg(name)      view.savePng(name)
//   view.selectItem(track, item, region)      view.order(names)
//
// Navigation: drag to pan, pinch or Ctrl/⌘ + wheel to zoom at the pointer, a sideways
// wheel pans, double-click zooms in (Shift: out), drag on the ruler (or Shift + drag
// anywhere) selects a range, arrow keys pan, + and − zoom, 0 shows the whole sequence,
// [ and ] step to the previous and next variant.
// Coordinates are 0-based half-open inside, 1-based inclusive in everything shown.
import { CanvasG, SvgG, readTheme } from "./gfx.js";
import { RulerTrack, SequenceTrack, FeatureTrack, SignalTrack, VariantTrack, AlignmentTrack, formatSpan, describeFeature } from "./tracks.js";

const GUTTER = 128, GUTTER_NARROW = 92;   // the track names' column; the narrow one on a phone
const MAX_PX_PER_BP = 18;
const nf = (n) => Math.round(n).toLocaleString("en-GB");

function el(tag, props, ...kids) {
  const [name, ...cls] = tag.split(".");
  const n = document.createElement(name || "div");
  if (cls.length) n.className = cls.join(" ");
  for (const [k, v] of Object.entries(props || {})) {
    if (k === "text") n.textContent = v;
    else if (k.startsWith("on")) n.addEventListener(k.slice(2), v);
    else if (v === true) n.setAttribute(k, "");
    else if (v !== false && v != null) n.setAttribute(k, v);
  }
  n.append(...kids.filter((k) => k != null));
  return n;
}

const TYPES = { features: FeatureTrack, annotation: FeatureTrack, signal: SignalTrack, wig: SignalTrack, variants: VariantTrack, variant: VariantTrack, alignments: AlignmentTrack, alignment: AlignmentTrack };

export class GenomeView {
  constructor(root) {
    this.root = root;
    this.ref = null;
    this.contigs = [];
    this.chr = "";
    this.len = 1;
    this.start = 0;
    this.bpp = 1;
    this.w = 0;
    this.gutter = GUTTER;
    this.sel = null;
    this._all = [];
    this._seq = new Map();
    this._handlers = new Map();
    this._raf = 0;
    this._anim = 0;
    this._drag = null;
    this._matches = [];
    this._build();
    this.theme = readTheme(root);
    this._ro = new ResizeObserver(() => this._resize());
    this._ro.observe(this.lanes);
    this._mo = new MutationObserver(() => { this.theme = readTheme(root); this.invalidate(); });
    this._mo.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  }

  // --- public --------------------------------------------------------------------------------

  on(event, fn) {
    if (!this._handlers.has(event)) this._handlers.set(event, []);
    this._handlers.get(event).push(fn);
  }
  _emit(event, ...args) {
    for (const fn of this._handlers.get(event) || []) { try { fn(...args); } catch (e) { console.warn(e); } }
  }

  /** A new reference: every track is dropped. */
  setReference(ref) {
    for (const t of [...this._all]) this._unmount(t);
    this.ref = ref;
    this.contigs = ref.contigs;
    this._seq.clear();
    this.sel = null;
    this.contigSelect.replaceChildren(...this.contigs.map((c) => el("option", { value: c.name, text: `${c.name}  (${formatSpan(c.length)})` })));
    this.contigSelect.hidden = this.contigs.length < 2;
    this._mount(new RulerTrack());
    this._mount(new SequenceTrack());
    this._setChr(this.contigs[0]?.name || "");
    this.fit(false);
    this._emit("tracks");
  }

  /** Tracks that were added (not the ruler or the sequence), top to bottom. */
  get tracks() { return this._all.filter((t) => !t.fixed); }

  addTrack(cfg) {
    const Type = TYPES[cfg.type];
    if (!Type) throw new Error(`no such track type: ${cfg.type}`);
    const t = new Type(cfg);
    this._mount(t);
    this.invalidate();
    this._emit("tracks");
    return t;
  }
  removeTrack(t) {
    if (!t || !this._all.includes(t)) return;
    this._unmount(t);
    this.invalidate();
    this._emit("tracks");
  }
  removeTrackByName(name) {
    for (const t of this.tracks.filter((x) => x.name === name)) this.removeTrack(t);
  }

  locus() {
    if (!this.ref || !this.w) return null;
    return { chr: this.chr, start: Math.max(0, Math.floor(this.start)), end: Math.min(this.len, Math.ceil(this.start + this.w * this.bpp)) };
  }

  /** Show a region. opts.animate (default true): glide there when it is on the sequence in view. */
  goTo(r, opts = {}) {
    if (!this.ref) return;
    const c = this.contigs.find((x) => x.name === r.chr) || this.contigs.find((x) => x.name === this.chr);
    if (!c) return;
    const same = c.name === this.chr;
    if (!same) this._setChr(c.name);
    const w = this.w || 800;
    const span = Math.max(r.end - r.start, w / MAX_PX_PER_BP);
    const bpp = span / w;
    const start = (r.start + r.end) / 2 - span / 2;
    if (same && opts.animate !== false && this.w) this._animate(start, bpp);
    else { cancelAnimationFrame(this._anim); this.start = start; this.bpp = bpp; this._clamp(); this.invalidate(); }
  }

  /** The whole sequence in view. */
  fit(animate = true) { this.goTo({ chr: this.chr, start: 0, end: this.len }, { animate }); }

  zoomBy(factor, anchorX = this.w / 2) {
    const bp = this.start + anchorX * this.bpp;
    cancelAnimationFrame(this._anim);
    this.bpp *= factor;
    this._clampBpp();
    this.start = bp - anchorX * this.bpp;
    this._clamp();
    this.invalidate();
  }

  /**
   * Go to "contig:1,000-2,000", "contig", "1000-2000", a position, or a feature by name,
   * gene, locus tag or product. Returns the feature matches (empty for a position).
   */
  async search(q) {
    const loc = this._parseLocus(q);
    if (loc) { this.goTo(loc); return []; }
    const matches = this.findFeatures(q);
    if (matches.length) this._pick(matches[0]);
    return matches;
  }

  findFeatures(q, limit = 12) {
    const out = [];
    for (const t of this._all) if (t.search) out.push(...t.search(q, limit));
    return out.slice(0, limit);
  }

  /** Centre the next (dir 1) or previous (dir -1) variant of the variant tracks, keeping the zoom. */
  stepVariant(dir) {
    const centre = this.start + (this.w * this.bpp) / 2;
    let best = null, bestTrack = null;
    for (const t of this._all) {
      if (t.kind !== "variants") continue;
      for (const r of t.byChr.get(this.chr) || []) {
        const d = (r.pos + 0.5 - centre) * dir;
        if (d > this.bpp * 2 && (!best || d < (best.pos + 0.5 - centre) * dir)) { best = r; bestTrack = t; }
      }
    }
    if (!best) return false;
    for (const t of this._all) t.selected = null;
    bestTrack.selected = best;
    const span = Math.min(this.w * this.bpp, 400);
    this.goTo({ chr: this.chr, start: best.pos + 0.5 - span / 2, end: best.pos + 0.5 + span / 2 });
    return true;
  }

  select(region) {
    this.sel = region ? { ...region } : null;
    this._overlay();
    this._drawOverview(window.devicePixelRatio || 1);
  }

  /** Mark a feature or variant of a track as the one picked (from a list beside the view); no event. */
  selectItem(track, item, region = null) {
    for (const t of this._all) t.selected = null;
    if (track && this._all.includes(track)) track.selected = item;
    if (region) this.sel = { ...region };
    this._overlay();
    this.invalidate();
  }

  /** Put the tracks named in `names` in that order, at the top; the rest keep theirs below. */
  order(names) {
    const rank = new Map(names.map((n, i) => [n, i]));
    const fixed = this._all.filter((t) => t.fixed);
    const rest = this._all.filter((t) => !t.fixed);
    const at = (t) => (rank.has(t.name) ? rank.get(t.name) : names.length + rest.indexOf(t));
    rest.sort((a, b) => at(a) - at(b));
    this._all = [...fixed, ...rest];
    for (const t of rest) this.lanes.insertBefore(t.el, this.cursor);
    this.invalidate();
  }

  svg() {
    const g = new SvgG();
    const size = this._paint(g);
    return g.document(size.width, size.height, this.theme.bg);
  }
  /**
   * The tracks as a picture for "Save figure", in the colours of the theme in force now
   * (the dialog switches to the light one first). Returns { svg, perPx, left, legend }.
   */
  figure() {
    const was = this.theme;
    this.theme = readTheme(this.root);
    try {
      const g = new SvgG();
      const size = this._paint(g);
      const v = this._viewport();
      const legend = [];
      for (const t of this._all) for (const it of t.legendIn?.(v) || []) if (!legend.some((x) => x.label === it.label)) legend.push(it);
      return { svg: g.document(size.width, size.height, this.theme.bg), perPx: this.bpp, left: this.gutter, legend };
    } finally { this.theme = was; }
  }
  saveSvg(name = "genome-browser.svg") { download(new Blob([this.svg()], { type: "image/svg+xml" }), name); }
  async savePng(name = "genome-browser.png") {
    const scale = 2;
    const canvas = document.createElement("canvas");
    const probe = new SvgG();
    const size = this._paint(probe);
    canvas.width = size.width * scale; canvas.height = size.height * scale;
    const ctx = canvas.getContext("2d");
    ctx.scale(scale, scale);
    ctx.fillStyle = this.theme.bg;
    ctx.fillRect(0, 0, size.width, size.height);
    this._paint(new CanvasG(ctx));
    const blob = await new Promise((r) => canvas.toBlob(r, "image/png"));
    download(blob, name);
  }

  destroy() {
    cancelAnimationFrame(this._raf); cancelAnimationFrame(this._anim);
    this._ro.disconnect(); this._mo.disconnect();
    removeEventListener("scroll", this._onScroll, true);
    for (const t of [...this._all]) this._unmount(t);
    this.root.replaceChildren();
    this.root.classList.remove("gv");
  }

  invalidate() {
    if (!this._raf) this._raf = requestAnimationFrame(() => this._render());
  }

  // --- DOM -----------------------------------------------------------------------------------

  _build() {
    const r = this.root;
    r.classList.add("gv");
    r.tabIndex = 0;
    this.contigSelect = el("select.gv-contig", { "aria-label": "Sequence", onchange: () => { this._setChr(this.contigSelect.value); this.fit(false); } });
    this.locusInput = el("input.gv-locus", { type: "text", spellcheck: "false", autocomplete: "off", "aria-label": "Position or gene", placeholder: "Position or gene name" });
    this.matchList = el("div.gv-matches", { hidden: true, role: "listbox" });
    this.spanLabel = el("span.gv-span");
    this.slider = el("input.gv-slider", { type: "range", min: "0", max: "1000", step: "1", "aria-label": "Zoom" });
    this.readout = el("span.gv-readout");
    const btn = (label, title, fn) => el("button.gv-btn", { type: "button", title, "aria-label": title, text: label, onclick: fn });
    this.bar = el("div.gv-bar", null,
      this.contigSelect,
      el("div.gv-locus-wrap", null, this.locusInput, this.matchList),
      this.spanLabel,
      el("div.gv-zoom", null,
        btn("−", "Zoom out (−)", () => this._zoomStep(2)),
        this.slider,
        btn("+", "Zoom in (+)", () => this._zoomStep(0.5)),
        btn("Fit", "Show the whole sequence (0)", () => this.fit()),
        btn("?", "Mouse and keys", (e) => this._help(e.currentTarget))),
      this.readout);
    this.overview = el("canvas.gv-overview", { "aria-hidden": "true" });
    this.lanes = el("div.gv-tracks");
    this.cursor = el("div.gv-cursor", { hidden: true });
    this.selBox = el("div.gv-sel", { hidden: true });
    this.lanes.append(this.cursor, this.selBox);
    this.tip = el("div.gv-tip", { hidden: true });
    this.pop = el("div.gv-pop", { hidden: true });
    r.append(this.bar, el("div.gv-overview-row", null, el("div.gv-gutter"), this.overview), this.lanes, this.tip, this.pop);

    this.slider.addEventListener("input", () => {
      const [lo, hi] = this._bppRange();
      const bpp = Math.exp(Math.log(hi) + (Math.log(lo) - Math.log(hi)) * (this.slider.value / 1000));
      this.zoomBy(bpp / this.bpp);
    });
    this.locusInput.addEventListener("keydown", (e) => this._locusKey(e));
    this.locusInput.addEventListener("input", () => this._suggest());
    this.locusInput.addEventListener("focus", () => this.locusInput.select());
    this.locusInput.addEventListener("blur", () => setTimeout(() => { this.matchList.hidden = true; }, 150));

    this.lanes.addEventListener("pointerdown", (e) => this._down(e));
    this.lanes.addEventListener("pointermove", (e) => { if (!this._drag) this._hover(e); });
    this.lanes.addEventListener("pointerleave", () => { if (!this._drag) this._unhover(); });
    this.lanes.addEventListener("dblclick", (e) => this._dbl(e));
    this.lanes.addEventListener("contextmenu", (e) => this._context(e));
    this.lanes.addEventListener("wheel", (e) => this._wheel(e), { passive: false });
    this.overview.addEventListener("pointerdown", (e) => this._overviewDown(e));
    r.addEventListener("keydown", (e) => this._key(e));
    this._onScroll = () => { this._closePop(); this.tip.hidden = true; };
    addEventListener("scroll", this._onScroll, true);
    document.addEventListener("pointerdown", (e) => { if (!this.pop.hidden && !this.pop.contains(e.target) && !this.lanes.contains(e.target) && !e.target.closest?.(".gv-btn, .gv-menu")) this._closePop(); });
  }

  _mount(t) {
    const canvas = el("canvas");
    const name = el("span.gv-name", { text: t.name, title: t.name });
    const gutter = el("div.gv-gutter", null, name);
    t.onrename = () => { name.textContent = t.name; name.title = t.name; };
    const options = () => [...(t.options || []), ...(t.fixed ? [] : [{ label: "Remove track", run: () => this.removeTrack(t) }])];
    if (options().length) {
      gutter.append(el("button.gv-menu", { type: "button", title: "Track options", "aria-label": `Options for ${t.name || "track"}`, text: "⋯",
        onclick: (e) => this._menu(e.currentTarget, options()) }));
    }
    if (!t.fixed) gutter.addEventListener("pointerdown", (e) => this._reorder(e, t));
    const lane = el("div.gv-lane", null, canvas);
    t.el = el(`div.gv-track.gv-${t.kind}`, null, gutter, lane);
    t.canvas = canvas;
    t.ctx = canvas.getContext("2d");
    t.g = new CanvasG(t.ctx);
    t.h = 0;
    this.lanes.insertBefore(t.el, this.cursor);
    this._all.push(t);
  }
  _unmount(t) {
    t.dispose();
    t.el?.remove();
    this._all = this._all.filter((x) => x !== t);
  }

  _menu(anchor, items) {
    this._closePop();
    const box = this.pop;
    box.replaceChildren(...items.map((it) => el("button.gv-pop-item", { type: "button", text: it.label, onclick: () => { this._closePop(); it.run(); this.invalidate(); } })));
    box.className = "gv-pop gv-pop-menu";
    this._place(box, anchor.getBoundingClientRect().right, anchor.getBoundingClientRect().bottom);
  }
  _help(anchor) {
    const rows = [["Drag", "move along the sequence"], ["Pinch, or Ctrl / ⌘ + wheel", "zoom at the pointer"], ["Sideways wheel, ← →", "move"],
      ["Double-click", "zoom in (Shift: out); on a gene, show all of it"], ["Drag on the ruler, or Shift + drag", "select a range for the tools"],
      ["Click", "details of a gene, variant or read"], ["Drag an end of a picked gene", "move it, where genes can be corrected (Alt: single bases)"], ["+  −  0", "zoom in, zoom out, whole sequence"], ["[  ]", "previous, next variant"],
      ["/", "type a position or a gene name"], ["Esc", "clear the selection"]];
    this.pop.className = "gv-pop gv-pop-card";
    this.pop.replaceChildren(el("dl.gv-keys", null, ...rows.flatMap(([k, what]) => [el("dt", { text: k }), el("dd", { text: what })])));
    const b = anchor.getBoundingClientRect();
    this._place(this.pop, b.left, b.bottom);
  }
  _place(box, clientX, clientY) {
    box.hidden = false;
    // fixed to the window, so a card is never cut off by the panel the view sits in
    const bw = box.offsetWidth, bh = box.offsetHeight;
    let x = clientX + 8, y = clientY + 10;
    if (x + bw > innerWidth - 6) x = Math.max(6, clientX - bw - 8);
    if (y + bh > innerHeight - 6) y = Math.max(6, clientY - bh - 10);
    box.style.left = x + "px";
    box.style.top = y + "px";
  }
  _closePop() { this.pop.hidden = true; }

  _reorder(e, t) {
    if (e.button !== 0 || e.target.closest("button")) return;
    const y0 = e.clientY;
    let moved = false;
    const move = (ev) => {
      if (Math.abs(ev.clientY - y0) < 5 && !moved) return;
      moved = true;
      t.el.classList.add("dragging");
      const others = this._all.filter((x) => x !== t && !x.fixed);
      let before = null;
      for (const o of others) {
        const b = o.el.getBoundingClientRect();
        if (ev.clientY < b.top + b.height / 2) { before = o; break; }
      }
      this.lanes.insertBefore(t.el, before ? before.el : this.cursor);
    };
    const up = () => {
      removeEventListener("pointermove", move); removeEventListener("pointerup", up);
      t.el.classList.remove("dragging");
      if (!moved) return;
      const order = [...this.lanes.querySelectorAll(".gv-track")];
      this._all.sort((a, b) => order.indexOf(a.el) - order.indexOf(b.el));
      this._emit("tracks");
    };
    addEventListener("pointermove", move); addEventListener("pointerup", up);
  }

  // --- geometry ------------------------------------------------------------------------------

  _setChr(name) {
    const c = this.contigs.find((x) => x.name === name);
    this.chr = c ? c.name : "";
    this.len = c ? c.length : 1;
    this.contigSelect.value = this.chr;
    for (const t of this._all) { t.selected = null; if ("scroll" in t) t.scroll = 0; }
    this._closePop();
  }
  _bppRange() {
    const w = this.w || 800;
    const lo = 1 / MAX_PX_PER_BP;
    return [lo, Math.max(lo, this.len / w)];
  }
  _clampBpp() {
    const [lo, hi] = this._bppRange();
    this.bpp = Math.min(hi, Math.max(lo, this.bpp));
  }
  _clamp() {
    this._clampBpp();
    const span = (this.w || 800) * this.bpp;
    if (span >= this.len) this.start = (this.len - span) / 2;
    else this.start = Math.min(this.len - span, Math.max(0, this.start));
  }
  _resize() {
    const gutter = this.lanes.clientWidth < 560 ? GUTTER_NARROW : GUTTER;
    if (gutter !== this.gutter) { this.gutter = gutter; this.root.style.setProperty("--gv-gutter", gutter + "px"); }
    const w = this.lanes.clientWidth - gutter;
    if (w <= 0 || w === this.w) return;
    const centre = this.start + (this.w * this.bpp) / 2;
    const first = !this.w;
    this.w = w;
    // positions asked for before the view had a size were worked out for 800 px
    if (first) { const span = 800 * this.bpp; this.bpp = span / w; } else this.start = centre - (w * this.bpp) / 2;
    this._clamp();
    this.invalidate();
  }
  _animate(start, bpp) {
    cancelAnimationFrame(this._anim);
    const [lo, hi] = this._bppRange();
    bpp = Math.min(hi, Math.max(lo, bpp));
    const from = { c: this.start + (this.w * this.bpp) / 2, z: Math.log(this.bpp) };
    const to = { c: start + (this.w * bpp) / 2, z: Math.log(bpp) };
    const t0 = performance.now(), dur = 260;
    const step = (now) => {
      const k = Math.min(1, (now - t0) / dur);
      const e = k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2;
      this.bpp = Math.exp(from.z + (to.z - from.z) * e);
      this.start = from.c + (to.c - from.c) * e - (this.w * this.bpp) / 2;
      this._clamp();
      this.invalidate();
      if (k < 1) this._anim = requestAnimationFrame(step);
    };
    this._anim = requestAnimationFrame(step);
  }
  _zoomStep(factor) {
    const span = this.w * this.bpp * factor;
    const c = this.start + (this.w * this.bpp) / 2;
    this._animate(c - span / 2, this.bpp * factor);
  }

  /** The sequence of [start, end) of the contig in view if it is in memory; otherwise null, and it is fetched. */
  _seqSync(start, end) {
    const chr = this.chr;
    const s = this._seq.get(chr);
    if (typeof s === "string") return s.slice(Math.max(0, start), Math.min(this.len, end));
    if (!s && this.ref) {
      const p = Promise.resolve(this.ref.seq(chr, 0, this.len)).then((str) => { this._seq.set(chr, str); this.invalidate(); },
        (e) => { console.warn(e); this._seq.delete(chr); });
      this._seq.set(chr, p);
    }
    return null;
  }

  _viewport(width = this.w) {
    return {
      chr: this.chr, start: this.start, end: this.start + width * this.bpp, bpp: this.bpp, width, len: this.len, theme: this.theme,
      seq: (s, e) => this._seqSync(s, e), redraw: () => this.invalidate(),
    };
  }

  // --- drawing -------------------------------------------------------------------------------

  _render() {
    this._raf = 0;
    if (!this.ref || this.w <= 0) return;
    const dpr = window.devicePixelRatio || 1;
    const v = this._viewport();
    for (const t of this._all) {
      const h = Math.round(t.measure(v));
      const cw = Math.round(this.w * dpr), ch = Math.round(h * dpr);
      if (t.canvas.width !== cw || t.canvas.height !== ch) {
        t.canvas.width = cw; t.canvas.height = ch;
        t.canvas.style.width = this.w + "px"; t.canvas.style.height = h + "px";
      }
      t.h = h;
      t.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      t.ctx.clearRect(0, 0, this.w, h);
      try { t.draw(t.g, v); } catch (e) { console.warn(e); }
    }
    this._drawOverview(dpr);
    this._overlay();
    const loc = this.locus();
    if (document.activeElement !== this.locusInput) this.locusInput.value = `${this.chr}:${nf(loc.start + 1)}-${nf(loc.end)}`;
    this.spanLabel.textContent = formatSpan(loc.end - loc.start);
    const [lo, hi] = this._bppRange();
    if (document.activeElement !== this.slider) this.slider.value = hi > lo ? String(Math.round(1000 * (Math.log(hi) - Math.log(this.bpp)) / (Math.log(hi) - Math.log(lo)))) : "0";
    clearTimeout(this._locusTimer);
    this._locusTimer = setTimeout(() => this._emit("locus", this.locus()), 70);
  }

  _drawOverview(dpr) {
    const c = this.overview, w = this.w, h = 16;
    if (c.width !== Math.round(w * dpr)) { c.width = Math.round(w * dpr); c.height = Math.round(h * dpr); c.style.width = w + "px"; c.style.height = h + "px"; }
    const ctx = c.getContext("2d"), t = this.theme;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = t.line;
    ctx.fillRect(0, 6, w, 4);
    const x1 = Math.max(0, (this.start / this.len) * w), x2 = Math.min(w, ((this.start + w * this.bpp) / this.len) * w);
    const bw = Math.max(4, x2 - x1), bx = Math.min(w - bw, Math.max(0, (x1 + x2) / 2 - bw / 2));
    ctx.fillStyle = t.accent;
    ctx.globalAlpha = 0.25; ctx.fillRect(bx, 1, bw, 14); ctx.globalAlpha = 1;
    ctx.strokeStyle = t.accent; ctx.lineWidth = 1.5;
    ctx.strokeRect(bx + 0.75, 1.75, bw - 1.5, 12.5);
    if (this.sel && this.sel.chr === this.chr) {
      ctx.fillStyle = t.ink;
      ctx.fillRect((this.sel.start / this.len) * w, 5, Math.max(2, ((this.sel.end - this.sel.start) / this.len) * w), 6);
    }
  }

  _overlay() {
    const s = this.sel;
    if (!s || s.chr !== this.chr || !this.w) { this.selBox.hidden = true; return; }
    const x1 = Math.max(0, (s.start - this.start) / this.bpp), x2 = Math.min(this.w, (s.end - this.start) / this.bpp);
    if (x2 <= 0 || x1 >= this.w) { this.selBox.hidden = true; return; }
    this.selBox.hidden = false;
    this.selBox.style.left = this.gutter + x1 + "px";
    this.selBox.style.width = Math.max(1, x2 - x1) + "px";
  }

  /** Paint every track with its name, for a picture. Returns { width, height }. */
  _paint(g) {
    const t = this.theme, v = this._viewport();
    const width = this.gutter + this.w;
    let y = 4;
    for (const tr of this._all) {
      const h = Math.round(tr.measure(v));
      if (tr.name) g.text(tr.name.length > 20 ? tr.name.slice(0, 19) + "…" : tr.name, 8, y + Math.min(h / 2, 14), t.ink2, t.font);
      g.clip(this.gutter, y, this.w, h, () => tr.draw(g, v));
      y += h;
      g.rect(0, y, width, 1, t.line);
      y += 1;
    }
    return { width, height: y + 4 };
  }

  // --- pointer and keys ------------------------------------------------------------------------

  _at(e) {
    const row = e.target.closest?.(".gv-track");
    const track = row ? this._all.find((t) => t.el === row) : null;
    const box = this.lanes.getBoundingClientRect();
    const x = e.clientX - box.left - this.gutter;
    const y = track ? e.clientY - track.canvas.getBoundingClientRect().top : 0;
    return { track, x, y, inLane: x >= 0 && !!e.target.closest?.(".gv-lane") };
  }

  _down(e) {
    // (Ctrl + click on a Mac is a right-click: the menu, not a drag)
    if (e.button !== 0 || (e.ctrlKey && /Mac/.test(navigator.platform || ""))) return;
    // a second finger turns the drag into a pinch: the fingers' spread zooms, their midpoint moves
    const first = this._drag;
    if (e.pointerType === "touch" && first && first.mode === "pan" && !first.pts) {
      e.preventDefault();
      first.moved = true;
      first.pts = new Map([[first.id, first.cx], [e.pointerId, e.clientX]]);
      return;
    }
    const at = this._at(e);
    if (!at.inLane || !at.track) return;
    e.preventDefault();
    this.root.focus({ preventScroll: true });
    cancelAnimationFrame(this._anim);
    // an end of the picked feature, on a track whose features can be edited: drag it
    const grip = !e.shiftKey && at.track.grip?.(at.x, at.y, this._viewport());
    if (grip) { this._dragEnd(e, at.track, grip); return; }
    const mode = e.shiftKey || at.track.kind === "ruler" ? "select" : "pan";
    const d = this._drag = { mode, id: e.pointerId, cx: e.clientX, x0: at.x, cx0: e.clientX, start0: this.start, bp0: this.start + at.x * this.bpp, moved: false, at };
    const box = this.lanes.getBoundingClientRect();
    this.lanes.classList.add(mode === "pan" ? "panning" : "selecting");
    this.tip.hidden = true;
    const move = (ev) => {
      if (d.pts) {
        if (!d.pts.has(ev.pointerId)) return;
        const [a0, b0] = d.pts.values();
        d.pts.set(ev.pointerId, ev.clientX);
        const [a, b] = d.pts.values();
        this.start -= ((a + b) / 2 - (a0 + b0) / 2) * this.bpp;
        this.zoomBy(Math.max(24, Math.abs(a0 - b0)) / Math.max(24, Math.abs(a - b)), (a + b) / 2 - box.left - this.gutter);
        return;
      }
      if (ev.pointerId !== d.id) return;
      d.cx = ev.clientX;
      const x = ev.clientX - box.left - this.gutter;
      if (Math.abs(ev.clientX - d.cx0) > 3) d.moved = true;
      if (!d.moved) return;
      if (mode === "pan") {
        this.start = d.start0 - (x - d.x0) * this.bpp;
        this._clamp();
        this.invalidate();
      } else {
        const bp = Math.min(this.len, Math.max(0, this.start + Math.min(this.w, Math.max(0, x)) * this.bpp));
        const a = Math.floor(Math.min(d.bp0, bp)), b = Math.ceil(Math.max(d.bp0, bp));
        this.sel = { chr: this.chr, start: Math.max(0, a), end: Math.max(a + 1, b) };
        this._overlay();
        this.readout.textContent = `${nf(this.sel.start + 1)}–${nf(this.sel.end)} · ${formatSpan(this.sel.end - this.sel.start)}`;
      }
    };
    const up = (ev) => {
      if (d.pts ? !d.pts.has(ev.pointerId) : ev.pointerId !== d.id) return;
      removeEventListener("pointermove", move); removeEventListener("pointerup", up); removeEventListener("pointercancel", up);
      this.lanes.classList.remove("panning", "selecting");
      this._drag = null;
      if (!d.moved) this._click(ev, d.at);
      else if (mode === "select" && this.sel) { this._drawOverview(window.devicePixelRatio || 1); this._emit("select", { ...this.sel }); }
    };
    addEventListener("pointermove", move); addEventListener("pointerup", up); addEventListener("pointercancel", up);
  }

  /**
   * Drag one end of the picked feature to a new place, with the place and length shown as it
   * moves. A CDS keeps whole codons (hold Alt for single bases). Esc puts it back. On release:
   * a "resize" event { track, item, start, end, side }.
   */
  _dragEnd(e, t, side) {
    const f = t.selected;
    const box = this.lanes.getBoundingClientRect();
    const codon = f.type === "CDS";
    let start = f.start, end = f.end, cancelled = false;
    this.lanes.classList.add("resizing");
    this.tip.hidden = true;
    const say = () => {
      const n = end - start;
      this.readout.textContent = `${side === "start" ? "Start" : "End"} ${nf(side === "start" ? start + 1 : end)} · ${nf(start + 1)}–${nf(end)} · ${nf(n)} bp${codon ? (n % 3 ? " · not whole codons" : ` · ${nf(n / 3 - 1)} aa`) : ""}`;
    };
    const move = (ev) => {
      if (ev.pointerId !== e.pointerId) return;
      const x = ev.clientX - box.left - this.gutter;
      const bp = Math.max(0, Math.min(this.len, Math.round(this.start + x * this.bpp)));
      if (side === "start") {
        start = Math.min(bp, end - 1);
        if (codon && !ev.altKey) { const n = Math.max(3, Math.round((end - start) / 3) * 3); start = end - n; if (start < 0) start += 3; }
      } else {
        end = Math.max(bp, start + 1);
        if (codon && !ev.altKey) { const n = Math.max(3, Math.round((end - start) / 3) * 3); end = start + n; if (end > this.len) end -= 3; }
      }
      t.preview = { item: f, start, end };
      say();
      this.invalidate();
    };
    const key = (ev) => { if (ev.key === "Escape") { ev.preventDefault(); cancelled = true; up({ pointerId: e.pointerId }); } };
    const up = (ev) => {
      if (ev.pointerId !== e.pointerId) return;
      removeEventListener("pointermove", move); removeEventListener("pointerup", up); removeEventListener("pointercancel", up); removeEventListener("keydown", key, true);
      this.lanes.classList.remove("resizing");
      t.preview = null;
      this.readout.textContent = "";
      this.invalidate();
      if (!cancelled && (start !== f.start || end !== f.end)) this._emit("resize", { track: t, item: f, start, end, side });
    };
    say();
    addEventListener("pointermove", move); addEventListener("pointerup", up); addEventListener("pointercancel", up); addEventListener("keydown", key, true);
  }

  _click(e, at) {
    const hit = at.track.hit(at.x, at.y, this._viewport());
    for (const t of this._all) t.selected = null;
    if (!hit || !hit.item) { this._closePop(); this.invalidate(); this._emit("pick", null); return; }
    at.track.selected = hit.item;
    if (hit.region) { this.sel = { ...hit.region }; this._emit("select", { ...hit.region }); }
    this._emit("pick", { track: at.track, item: hit.item, region: hit.region ? { ...hit.region } : null });
    this._details(hit, e.clientX, e.clientY);
    this.invalidate();
  }

  _details(hit, clientX, clientY) {
    const box = this.pop;
    box.className = "gv-pop gv-pop-card";
    const kids = hit.lines.map((line, i) => el(i ? "p" : "h4", { text: line }));
    const attrs = hit.item.attributes;
    if (attrs && typeof attrs === "object") {
      const rows = Object.entries(attrs).filter(([k, val]) => val != null && val !== "" && !/^(ID|Name|gene|locus_tag|product|Parent)$/.test(k)).slice(0, 8);
      if (rows.length) kids.push(el("dl", null, ...rows.flatMap(([k, val]) => [el("dt", { text: k }), el("dd", { text: String(Array.isArray(val) ? val.join(", ") : val).slice(0, 220) })])));
    }
    if (hit.region) {
      const r = hit.region;
      kids.push(el("div.gv-pop-actions", null,
        el("button.gv-btn", { type: "button", text: "Zoom to", onclick: () => { const pad = Math.max(20, (r.end - r.start) * 0.15); this.goTo({ chr: r.chr, start: r.start - pad, end: r.end + pad }); this._closePop(); } }),
        el("button.gv-btn", { type: "button", text: "Copy location", onclick: () => { navigator.clipboard?.writeText(`${r.chr}:${r.start + 1}-${r.end}`); this._closePop(); } })));
    }
    box.replaceChildren(...kids);
    this._place(box, clientX, clientY);
  }

  /** A right-click: what is under the pointer, for the menu the owner of the view shows ("menu" event). */
  _context(e) {
    if (!this._handlers.get("menu")?.length || !this.ref) return;
    const at = this._at(e);
    if (!at.track) return;
    e.preventDefault();
    this._closePop();
    this.tip.hidden = true;
    const hit = at.inLane ? at.track.hit(at.x, at.y, this._viewport()) : null;
    const bp = Math.max(0, Math.min(this.len - 1, Math.floor(this.start + Math.max(0, at.x) * this.bpp)));
    const sel = this.sel && this.sel.chr === this.chr ? { ...this.sel } : null;
    // a right-click inside the selected range is about the range, not what is under it
    const inSel = sel && bp >= sel.start && bp < sel.end && (!hit?.region || hit.region.end - hit.region.start !== sel.end - sel.start || hit.region.start !== sel.start);
    if (hit?.item && !inSel) {
      for (const t of this._all) t.selected = null;
      at.track.selected = hit.item;
      if (hit.region) this.sel = { ...hit.region };
      this.invalidate();
      if (hit.region) this._emit("select", { ...hit.region });
      this._emit("pick", { track: at.track, item: hit.item, region: hit.region ? { ...hit.region } : null });
    }
    this._emit("menu", { x: e.clientX, y: e.clientY, chr: this.chr, bp, track: at.track,
      item: inSel ? null : hit?.item || null, region: inSel ? null : hit?.region ? { ...hit.region } : null, sel: inSel ? sel : null });
  }

  _dbl(e) {
    const at = this._at(e);
    if (!at.inLane || !at.track) return;
    e.preventDefault();
    const hit = at.track.hit(at.x, at.y, this._viewport());
    if (hit?.region && hit.item && !e.shiftKey) {
      const r = hit.region, pad = Math.max(20, (r.end - r.start) * 0.15);
      this.goTo({ chr: r.chr, start: r.start - pad, end: r.end + pad });
      this._closePop();
      return;
    }
    const factor = e.shiftKey ? 3 : 1 / 3;
    const bp = this.start + at.x * this.bpp;
    const bpp = this.bpp * factor;
    this._animate(bp - at.x * bpp, bpp);
  }

  _hover(e) {
    const at = this._at(e);
    if (!at.inLane || !this.ref) { this._unhover(); return; }
    this.cursor.hidden = false;
    this.cursor.style.left = this.gutter + at.x + "px";
    const bp = Math.floor(this.start + at.x * this.bpp);
    if (bp >= 0 && bp < this.len) this.readout.textContent = nf(bp + 1); else this.readout.textContent = "";
    const hit = at.track?.hit(at.x, at.y, this._viewport());
    this.lanes.classList.toggle("over-item", !!hit?.item);
    this.lanes.classList.toggle("over-grip", !!at.track?.grip?.(at.x, at.y, this._viewport()));
    if (!hit || !this.pop.hidden) { this.tip.hidden = true; return; }
    this.tip.replaceChildren(...hit.lines.filter(Boolean).map((line, i) => el(i ? "span" : "b", { text: line })));
    this._place(this.tip, e.clientX + 4, e.clientY + 6);
  }
  _unhover() { this.cursor.hidden = true; this.tip.hidden = true; this.readout.textContent = ""; }

  _wheel(e) {
    const at = this._at(e);
    if (!at.inLane || !this.ref) return;
    const unit = e.deltaMode === 1 ? 16 : 1;
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      this.zoomBy(Math.exp(Math.max(-60, Math.min(60, e.deltaY * unit)) * 0.012), at.x);
      this._hover(e);
      return;
    }
    const dx = (e.shiftKey && !e.deltaX ? e.deltaY : e.deltaX) * unit;
    if (Math.abs(dx) > Math.abs(e.deltaY * unit) || e.shiftKey) {
      e.preventDefault();
      cancelAnimationFrame(this._anim);
      this.start += dx * this.bpp;
      this._clamp();
      this.invalidate();
      return;
    }
    if (at.track?.wheel(e.deltaY * unit, at.y, this._viewport())) { e.preventDefault(); this.invalidate(); }
  }

  _overviewDown(e) {
    if (e.button !== 0 || !this.ref) return;
    e.preventDefault();
    cancelAnimationFrame(this._anim);
    const box = this.overview.getBoundingClientRect();
    const span = this.w * this.bpp;
    const centreAt = (clientX) => {
      const bp = ((clientX - box.left) / box.width) * this.len;
      this.start = bp - span / 2;
      this._clamp();
      this.invalidate();
    };
    const x = ((e.clientX - box.left) / box.width) * this.len;
    const grab = x >= this.start && x <= this.start + span ? x - (this.start + span / 2) : 0;
    const shift = (grab / this.len) * box.width;
    centreAt(e.clientX - shift);
    const move = (ev) => centreAt(ev.clientX - shift);
    const up = () => { removeEventListener("pointermove", move); removeEventListener("pointerup", up); };
    addEventListener("pointermove", move); addEventListener("pointerup", up);
  }

  _key(e) {
    if (e.target.closest("input, select, textarea") || e.ctrlKey || e.metaKey || e.altKey || !this.ref) return;
    const span = this.w * this.bpp;
    const pan = (frac) => this._animate(this.start + span * frac, this.bpp);
    if (e.key === "ArrowLeft") pan(e.shiftKey ? -0.9 : -0.25);
    else if (e.key === "ArrowRight") pan(e.shiftKey ? 0.9 : 0.25);
    else if (e.key === "+" || e.key === "=") this._zoomStep(0.5);
    else if (e.key === "-" || e.key === "_") this._zoomStep(2);
    else if (e.key === "0") this.fit();
    else if (e.key === "Home") this._animate(0, this.bpp);
    else if (e.key === "End") this._animate(this.len - span, this.bpp);
    else if (e.key === "Escape") { this.sel = null; for (const t of this._all) t.selected = null; this._closePop(); this._overlay(); this.invalidate(); this._emit("select", null); }
    else if (e.key === "/") this.locusInput.focus();
    else if (e.key === "]" || e.key === "[") this.stepVariant(e.key === "]" ? 1 : -1);
    else return;
    e.preventDefault();
  }

  // --- the position box ------------------------------------------------------------------------

  _parseLocus(q) {
    const s = String(q).trim();
    if (!s) return null;
    const num = (x) => Number(String(x).replace(/[,_\s]/g, ""));
    const byName = (name) => this.contigs.find((c) => c.name === name) || this.contigs.find((c) => c.name.toLowerCase() === name.toLowerCase());
    let m = /^(.+?):\s*([\d,_]+)\s*(?:-|–|\.\.)\s*([\d,_]+)$/.exec(s);
    if (m && byName(m[1])) return { chr: byName(m[1]).name, start: Math.max(0, num(m[2]) - 1), end: num(m[3]) };
    m = /^(.+?):\s*([\d,_]+)$/.exec(s);
    if (m && byName(m[1])) return { chr: byName(m[1]).name, start: Math.max(0, num(m[2]) - 60), end: num(m[2]) + 60 };
    m = /^([\d,_]+)\s*(?:-|–|\.\.)\s*([\d,_]+)$/.exec(s);
    if (m) return { chr: this.chr, start: Math.max(0, num(m[1]) - 1), end: num(m[2]) };
    if (/^[\d,_]+$/.test(s)) return { chr: this.chr, start: Math.max(0, num(s) - 60), end: num(s) + 60 };
    const c = byName(s);
    if (c) return { chr: c.name, start: 0, end: c.length };
    return null;
  }

  _pick(match) {
    const r = match.region, pad = Math.max(30, (r.end - r.start) * 0.15);
    for (const t of this._all) t.selected = null;
    match.track.selected = match.feature;
    this.sel = { ...r };
    this.goTo({ chr: r.chr, start: r.start - pad, end: r.end + pad });
    this._emit("select", { ...r });
    this._emit("pick", { track: match.track, item: match.feature, region: { ...r } });
    this.matchList.hidden = true;
  }

  _suggest() {
    const q = this.locusInput.value;
    this._matches = q.trim().length >= 2 && !this._parseLocus(q) ? this.findFeatures(q, 10) : [];
    this._matchAt = 0;
    this._showMatches();
  }
  _showMatches() {
    const list = this.matchList;
    list.hidden = !this._matches.length;
    list.replaceChildren(...this._matches.map((m, i) => el("button.gv-match" + (i === this._matchAt ? ".on" : ""), { type: "button", role: "option",
      onpointerdown: (e) => { e.preventDefault(); this._pick(m); this.locusInput.blur(); } },
      el("b", { text: m.label }), el("span", { text: m.detail }), el("small", { text: `${m.region.chr}:${nf(m.region.start + 1)}` }))));
  }
  _locusKey(e) {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      if (!this._matches.length) return;
      e.preventDefault();
      this._matchAt = (this._matchAt + (e.key === "ArrowDown" ? 1 : -1) + this._matches.length) % this._matches.length;
      this._showMatches();
    } else if (e.key === "Enter") {
      e.preventDefault();
      const m = this._matches[this._matchAt];
      if (m && !this.matchList.hidden) this._pick(m);
      else this.search(this.locusInput.value).then((found) => { if (!found.length && !this._parseLocus(this.locusInput.value)) this._flash(); });
      this.locusInput.blur();
    } else if (e.key === "Escape") { this.matchList.hidden = true; this.locusInput.blur(); }
  }
  _flash() {
    this.locusInput.classList.add("miss");
    setTimeout(() => this.locusInput.classList.remove("miss"), 900);
  }
}

function download(blob, name) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}

export { describeFeature };
