// "Save figure": one dialog for every drawing in the app.
//
// A view hands over the picture it already draws. This puts a size, a typeface, a
// colour mode, a title, a caption, a panel letter, a scale bar and a legend around it,
// shows the result at its true size, and writes it out as SVG, PNG or PDF. Nothing here
// changes what the view shows on screen.

import { h, fill, download, toast, pref } from "./dom.js";
import { dialog } from "./overlay.js";
import { inLightTheme, svgToString } from "../lib/svgexport.js";
import { COLUMNS, DPI_CHOICES, FONT_CHOICES, DEFAULTS, normalizeSettings, parseSvg, labelsIn,
  composeFigure, composePanels, fontCss, toMm, fromMm, mmToPx, unitsToMm, resolveVars } from "../lib/figure-core.js";
import { svgToPdf } from "../lib/figure-pdf.js";

// --- what a project remembers ------------------------------------------------------------------

// The open project is read each time, so switching projects switches the settings too.
const prefKey = () => `figure.${pref.get("project", "default") || "default"}`;
function loadSettings(key, defaults = {}) {
  const all = pref.get(prefKey(), {}) || {};
  // a view's own starting choices count until this kind of figure has been saved once
  return normalizeSettings({ ...(all.all || {}), ...(all[key] ? {} : defaults), ...(all[key] || {}), title: "", caption: "", panel: "" });
}
function saveSettings(key, s) {
  const all = pref.get(prefKey(), {}) || {};
  const keep = { ...s };
  delete keep.title; delete keep.caption; delete keep.panel; delete keep.hidden; delete keep.renames;
  pref.set(prefKey(), { ...all, all: keep, [key]: keep });
}

// --- the figures kept for a multi-panel figure ---------------------------------------------------

const kept = [];
export const keptFigures = () => kept.slice();
export const clearKeptFigures = () => { kept.length = 0; };

// --- fonts the computer actually has ---------------------------------------------------------------

let fontCache = null;
function availableFonts() {
  if (fontCache) return fontCache;
  // A family the computer does not have falls back to the one named after it, so a
  // family that measures the same as plain serif is probably missing.
  const width = (css) => {
    const c = document.createElement("canvas").getContext("2d");
    c.font = `32px ${css}`;
    return c.measureText("Handgloves 0123 WMil").width;
  };
  let has = (f) => true;
  try {
    const serif = width("serif"), sans = width("sans-serif"), mono = width("monospace");
    has = (f) => {
      const first = f.css.split(",")[0].trim().replace(/^"|"$/g, "");
      const w = width(`"${first}"`);
      if (f.id === "serif") return Math.abs(w - sans) > 0.5 || Math.abs(w - mono) > 0.5;
      if (f.id === "mono") return Math.abs(w - sans) > 0.5 || Math.abs(w - serif) > 0.5;
      return Math.abs(w - serif) > 0.5 || Math.abs(w - mono) > 0.5;
    };
  } catch { /* keep them all */ }
  fontCache = FONT_CHOICES.filter((f) => f.id === "system" || f.id === "sans" || has(f));
  return fontCache;
}

// --- making the drawing -----------------------------------------------------------------------

/**
 * The view's picture as markup with real colours in it: taken in the light theme unless
 * the screen's own colours were asked for, with every CSS variable written out.
 */
function drawingOf(spec, opts, palette = "light") {
  const take = () => {
    const got = spec.render(opts);
    if (!got) throw new Error("There is nothing to save yet.");
    let text;
    if (typeof got === "string") text = got;
    else {
      let holder = null;
      try {
        if (!got.isConnected) {
          holder = h("div", { style: "position:fixed;left:-10000px;top:0;visibility:hidden" });
          holder.append(got);
          document.body.append(holder);
        }
        text = svgToString(got, { background: null, padding: 0 });
      } finally { holder?.remove(); }
    }
    const root = getComputedStyle(document.documentElement);
    return parseSvg(resolveVars(text, (name) => root.getPropertyValue(name)));
  };
  return palette === "screen" ? take() : inLightTheme(take);
}

const safeName = (s) => String(s || "figure").replace(/[^\w.() -]+/g, "_").slice(0, 60) || "figure";

/** The figure as a PNG blob, drawn at the resolution asked for. */
async function svgToPngBlob(svgText, widthMm, heightMm, dpi, background) {
  const w = mmToPx(widthMm, dpi), hgt = mmToPx(heightMm, dpi);
  const url = URL.createObjectURL(new Blob([svgText], { type: "image/svg+xml" }));
  try {
    const img = new Image();
    await new Promise((ok, fail) => {
      img.onload = ok;
      img.onerror = () => fail(new Error("The browser could not draw the figure."));
      img.src = url;
    });
    const canvas = document.createElement("canvas");
    canvas.width = w; canvas.height = hgt;
    const ctx = canvas.getContext("2d");
    if (background === "white") { ctx.fillStyle = "#ffffff"; ctx.fillRect(0, 0, w, hgt); }
    ctx.drawImage(img, 0, 0, w, hgt);
    const blob = await new Promise((ok) => canvas.toBlob((b) => ok(b), "image/png"));
    if (!blob) throw new Error("The browser gave back no image.");
    return blob;
  } finally { URL.revokeObjectURL(url); }
}

// --- the dialog ---------------------------------------------------------------------------------

/**
 * Open "Save figure".
 *
 * spec: {
 *   key,            a name so the project remembers the settings for this kind of figure
 *   name,           the file name to suggest
 *   title,          a title to start with
 *   caption,
 *   render(opts),   the picture: an <svg> element or a whole SVG document as text
 *   legend,         [{ label, colour }]
 *   scale,          { perPx, unit } for a scale bar, or nothing
 *   tree,           true if the support-value choice should be offered
 *   defaults,       settings to start with until this kind of figure is saved once
 * }
 */
export function saveFigure(spec) {
  const s = loadSettings(spec.key || "figure", spec.defaults);
  if (spec.title) s.title = spec.title;
  if (spec.caption) s.caption = spec.caption;
  const legend = spec.legend || [];
  const scale = spec.scale || null;

  let drawing = null, labels = [], built = null, busy = false;
  const preview = h("div.fig-preview");
  const sizeNote = h("p.fig-note");
  const controls = h("div.fig-controls");
  const labelBox = h("div.fig-labels");

  const num = (value, attrs, on) => {
    const i = h("input.fig-num", { type: "number", value: String(value), ...attrs });
    i.addEventListener("input", () => on(i.value));
    return i;
  };
  const pick = (options, value, on) => {
    const sel = h("select", {}, options.map(([v, label]) => h("option", { value: v, selected: v === value }, label)));
    sel.addEventListener("change", () => on(sel.value));
    return sel;
  };
  const check = (label, value, on) => {
    const i = h("input", { type: "checkbox", checked: !!value });
    i.addEventListener("change", () => on(i.checked));
    return h("label.check", i, label);
  };
  const line = (label, ...kids) => h("label.field.fig-field", h("span.label", label), ...kids);

  let timer = 0;
  const later = () => { clearTimeout(timer); timer = setTimeout(update, 120); };

  function rebuildDrawing() {
    drawing = drawingOf(spec, { support: s.support, scaleBar: s.scaleBar }, s.palette);
    labels = labelsIn(drawing.inner);
    for (const k of Object.keys(s.renames)) if (!labels.includes(k)) delete s.renames[k];
    s.hidden = s.hidden.filter((k) => labels.includes(k));
  }

  function update() {
    try {
      if (!drawing) rebuildDrawing();
      built = composeFigure({ drawing, settings: s, legend, scale });
      const body = built.svg.replace(/^<\?xml[^>]*\?>\s*/, "");
      preview.innerHTML = body;
      const node = preview.querySelector("svg");
      if (node) { node.removeAttribute("width"); node.removeAttribute("height"); node.setAttribute("preserveAspectRatio", "xMidYMid meet"); }
      const inch = (mm) => (mm / 25.4).toFixed(2);
      fill(sizeNote, `${s.widthMm.toFixed(1)} by ${built.heightMm.toFixed(1)} mm `
        + `(${inch(s.widthMm)} by ${inch(built.heightMm)} inches)`
        + (s.format === "png" ? ` · ${mmToPx(s.widthMm, s.dpi)} by ${mmToPx(built.heightMm, s.dpi)} pixels at ${s.dpi} dpi` : ""));
    } catch (err) {
      preview.innerHTML = "";
      preview.append(h("p.fig-note", String(err.message || err)));
    }
  }

  function renderControls() {
    fill(controls,
      h("div.fig-group",
        line("Width", pick(COLUMNS.map((c) => [c.id, `${c.label} (${c.mm} mm)`]), s.column, (v) => {
          s.column = v;
          const c = COLUMNS.find((x) => x.id === v);
          if (c && v !== "custom") s.widthMm = c.mm;
          renderControls();
          later();
        }))),
      h("div.fig-row",
        line("Size", num(Number(fromMm(s.widthMm, s.unit).toFixed(2)), { step: "0.1", min: "0.5" }, (v) => { s.widthMm = toMm(v, s.unit); s.column = "custom"; later(); })),
        line("Units", pick([["mm", "Millimetres"], ["in", "Inches"]], s.unit, (v) => { s.unit = v; renderControls(); }))),
      h("div.fig-row",
        line("Save as", pick([["svg", "SVG (vector)"], ["pdf", "PDF (vector)"], ["png", "PNG (picture)"]], s.format, (v) => { s.format = v; renderControls(); later(); })),
        s.format === "png" ? line("Resolution", pick(DPI_CHOICES.map((d) => [String(d), `${d} dpi`]), String(s.dpi), (v) => { s.dpi = Number(v); later(); })) : null),
      h("div.fig-row",
        line("Typeface", pick(availableFonts().map((f) => [f.id, f.label]), s.font, (v) => { s.font = v; later(); })),
        line("Text size", num(s.fontSize, { step: "0.5", min: "4", max: "24" }, (v) => { s.fontSize = Number(v) || DEFAULTS.fontSize; later(); }))),
      h("div.fig-row",
        line("Line weight", num(s.lineScale, { step: "0.1", min: "0.25", max: "4" }, (v) => { s.lineScale = Number(v) || 1; later(); })),
        line("Margin (mm)", num(s.marginMm, { step: "0.5", min: "0", max: "40" }, (v) => { s.marginMm = Number(v) || 0; later(); }))),
      h("div.fig-row",
        line("Colours", pick([["colour", "Colour"], ["grey", "Greyscale"], ["cb", "Colour-blind safe"]], s.colour, (v) => { s.colour = v; later(); })),
        line("Background", pick([["white", "White"], ["none", "See-through"]], s.background, (v) => { s.background = v; later(); }))),
      h("div.fig-row",
        line("Palette", pick([["light", "Light"], ["screen", "As on screen"]], s.palette, (v) => { s.palette = v; drawing = null; later(); })),
        line("Labels in the picture", pick([["drawn", "As drawn"], ["match", "At the text size"]], s.labelSize, (v) => { s.labelSize = v; later(); }))),
      h("div.fig-group",
        line("Title", textInput(s.title, (v) => { s.title = v; later(); })),
        line("Caption", textArea(s.caption, (v) => { s.caption = v; later(); })),
        h("div.fig-row",
          line("Panel letter", textInput(s.panel, (v) => { s.panel = v; later(); }, "A")),
          legend.length ? line("Legend", pick([["top-right", "Top right"], ["top-left", "Top left"], ["bottom-right", "Bottom right"],
            ["bottom-left", "Bottom left"], ["below", "Below the picture"], ["none", "Leave it out"]], s.legend, (v) => { s.legend = v; later(); })) : null)),
      h("div.fig-group",
        scale || spec.treeScale ? check("Show a scale bar", s.scaleBar, (v) => { s.scaleBar = v; if (spec.treeScale) drawing = null; later(); }) : null,
        spec.tree ? check("Show support values", s.support, (v) => { s.support = v; drawing = null; later(); }) : null),
      labelBox,
      kept.length ? h("div.fig-group", h("button.btn.quiet", { type: "button", onclick: () => openComposer() },
        `Combine kept figures (${kept.length})…`)) : null);
    renderLabels();
  }

  function renderLabels() {
    if (!labels.length) { fill(labelBox); return; }
    const rows = labels.slice(0, 40).map((text) => {
      const box = h("input", { type: "checkbox", checked: !s.hidden.includes(text), title: "Show this label" });
      box.addEventListener("change", () => {
        s.hidden = box.checked ? s.hidden.filter((x) => x !== text) : [...s.hidden, text];
        later();
      });
      const input = h("input.fig-rename", { type: "text", value: s.renames[text] ?? text, spellcheck: false });
      input.addEventListener("input", () => {
        if (input.value === text) delete s.renames[text];
        else s.renames[text] = input.value;
        later();
      });
      return h("div.fig-label-row", box, input);
    });
    fill(labelBox, h("details.fig-details", h("summary", `Labels (${labels.length})`),
      h("p.fig-note", "Turn a label off, or give it other words."), ...rows,
      labels.length > 40 ? h("p.fig-note", "Only the first 40 are listed.") : null));
  }

  function textInput(value, on, placeholder = "") {
    const i = h("input", { type: "text", value: value || "", spellcheck: false, placeholder });
    i.addEventListener("input", () => on(i.value));
    return i;
  }
  function textArea(value, on) {
    const i = h("textarea", { rows: 2, spellcheck: true, value: value || "" });
    i.addEventListener("input", () => on(i.value));
    return i;
  }

  async function save() {
    if (busy) return false;
    busy = true;
    try {
      update();
      if (!built) throw new Error("There is nothing to save yet.");
      const base = safeName(spec.name || spec.key || "figure");
      saveSettings(spec.key || "figure", s);
      if (s.format === "svg") download(`${base}.svg`, new Blob([built.svg], { type: "image/svg+xml" }));
      else if (s.format === "pdf") download(`${base}.pdf`, new Blob([svgToPdf(built.svg, { widthMm: built.widthMm, heightMm: built.heightMm, title: s.title || base })], { type: "application/pdf" }));
      else download(`${base}.png`, await svgToPngBlob(built.svg, built.widthMm, built.heightMm, s.dpi, s.background));
    } catch (err) {
      toast(String(err.message || err));
      busy = false;
      return false;
    }
    busy = false;
    return true;
  }

  function keep() {
    update();
    if (!built) return false;
    kept.push({ id: `${Date.now()}-${kept.length}`, label: s.panel || String.fromCharCode(65 + kept.length),
      title: s.title || spec.title || spec.name || "Figure", svg: built.svg, widthMm: built.widthMm, heightMm: built.heightMm });
    toast(`Kept for a multi-panel figure (${kept.length} so far)`, { label: "Combine…", run: () => openComposer() });
    renderControls();
    return false;
  }

  const d = dialog({
    title: "Save figure",
    wide: true,
    cls: "fig-dialog",
    body: h("div.fig-wrap", h("div.fig-left", preview, sizeNote), controls),
    buttons: [
      { label: "Cancel" },
      { label: "Keep for a panel", run: keep },
      { label: "Save", primary: true, run: save },
    ],
  });
  renderControls();
  update();
  return d;
}

// --- the multi-panel composer ---------------------------------------------------------------------

/** Put two or more kept figures together in a grid and save them as one file. */
export function openComposer() {
  const chosen = new Set(kept.map((f) => f.id));
  const opts = { columns: 2, widthMm: 178, gapMm: 4, format: "svg", dpi: 300, background: "white", labels: true,
    ...(pref.get(prefKey(), {})?.panels || {}) };
  const remember = () => pref.set(prefKey(), { ...(pref.get(prefKey(), {}) || {}), panels: { ...opts } });
  const preview = h("div.fig-preview");
  const note = h("p.fig-note");
  const list = h("div.fig-panel-list");
  let built = null;

  function picked() { return kept.filter((f) => chosen.has(f.id)); }

  function update() {
    const items = picked();
    if (items.length < 2) {
      preview.innerHTML = "";
      preview.append(h("p.fig-note", "Pick two or more figures."));
      built = null;
      fill(note, "");
      return;
    }
    built = composePanels(items.map((f, i) => ({ ...f, label: opts.labels ? String.fromCharCode(65 + i) : "" })), opts);
    preview.innerHTML = built.svg.replace(/^<\?xml[^>]*\?>\s*/, "");
    const node = preview.querySelector("svg");
    if (node) { node.removeAttribute("width"); node.removeAttribute("height"); }
    fill(note, `${opts.widthMm.toFixed(1)} by ${built.heightMm.toFixed(1)} mm`);
  }

  function renderList() {
    fill(list, kept.length ? kept.map((f, i) => {
      const box = h("input", { type: "checkbox", checked: chosen.has(f.id) });
      box.addEventListener("change", () => { box.checked ? chosen.add(f.id) : chosen.delete(f.id); update(); });
      return h("div.fig-label-row", box, h("span", `${String.fromCharCode(65 + i)}  ${f.title}`));
    }) : h("p.fig-note", 'Nothing kept yet. Use "Keep for a panel" in Save figure.'));
  }

  const d = dialog({
    title: "Combine figures",
    wide: true,
    cls: "fig-dialog",
    body: h("div.fig-wrap", h("div.fig-left", preview, note),
      h("div.fig-controls",
        list,
        h("div.fig-row",
          h("label.field.fig-field", h("span.label", "Columns"), numberInput(opts.columns, 1, 6, (v) => { opts.columns = v; update(); })),
          h("label.field.fig-field", h("span.label", "Width (mm)"), numberInput(opts.widthMm, 20, 400, (v) => { opts.widthMm = v; update(); }, 1))),
        h("div.fig-row",
          h("label.field.fig-field", h("span.label", "Gap (mm)"), numberInput(opts.gapMm, 0, 40, (v) => { opts.gapMm = v; update(); }, 0.5)),
          h("label.field.fig-field", h("span.label", "Save as"), selectInput([["svg", "SVG (vector)"], ["pdf", "PDF (vector)"], ["png", "PNG (picture)"]], opts.format, (v) => { opts.format = v; }))),
        h("div.fig-row",
          h("label.field.fig-field", h("span.label", "Resolution"), selectInput(DPI_CHOICES.map((d) => [String(d), `${d} dpi`]), String(opts.dpi), (v) => { opts.dpi = Number(v); })),
          h("label.field.fig-field", h("span.label", "Background"), selectInput([["white", "White"], ["none", "See-through"]], opts.background, (v) => { opts.background = v; update(); }))),
        h("label.check", checkbox(opts.labels, (v) => { opts.labels = v; update(); }), "Letter each panel"))),
    buttons: [
      { label: "Close" },
      { label: "Forget the kept figures", run: () => { clearKeptFigures(); chosen.clear(); renderList(); update(); return false; } },
      { label: "Save", primary: true, run: async () => {
        if (!built) { toast("Pick two or more figures."); return false; }
        remember();
        try {
          if (opts.format === "svg") download("figure-panels.svg", new Blob([built.svg], { type: "image/svg+xml" }));
          else if (opts.format === "pdf") download("figure-panels.pdf", new Blob([svgToPdf(built.svg, { widthMm: built.widthMm, heightMm: built.heightMm, title: "Figure" })], { type: "application/pdf" }));
          else download("figure-panels.png", await svgToPngBlob(built.svg, built.widthMm, built.heightMm, opts.dpi, opts.background));
        } catch (err) { toast(String(err.message || err)); return false; }
      } },
    ],
  });
  renderList();
  update();
  return d;
}

function numberInput(value, min, max, on, step = 1) {
  const i = h("input.fig-num", { type: "number", value: String(value), min: String(min), max: String(max), step: String(step) });
  i.addEventListener("input", () => { const v = Number(i.value); if (Number.isFinite(v) && v >= min && v <= max) on(v); });
  return i;
}
function selectInput(options, value, on) {
  const sel = h("select", {}, options.map(([v, label]) => h("option", { value: v, selected: v === value }, label)));
  sel.addEventListener("change", () => on(sel.value));
  return sel;
}
function checkbox(value, on) {
  const i = h("input", { type: "checkbox", checked: !!value });
  i.addEventListener("change", () => on(i.checked));
  return i;
}

/** The menu entries a view can drop into its own Save menu. */
export function figureMenuItems(spec) {
  return [
    { label: "Save figure…", run: () => saveFigure(spec) },
    kept.length >= 2 ? { label: `Combine kept figures (${kept.length})…`, run: () => openComposer() } : null,
  ].filter(Boolean);
}

export { unitsToMm, fontCss };
