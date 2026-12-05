// An SVG on the page as a file you can put in a paper.
//
// The maps and plots in this app are styled with the stylesheet, so a plain copy of
// the element loses its colours as soon as it leaves the page. This walks the copy
// and writes the styles that matter onto the elements themselves, so the file stands
// on its own in Illustrator, Inkscape or a figure panel.

// Only the properties that change how the drawing looks. Writing all of them would
// make a file ten times the size and no better.
const PROPS = ["fill", "fill-opacity", "fill-rule", "stroke", "stroke-width", "stroke-opacity", "stroke-dasharray",
  "stroke-linecap", "stroke-linejoin", "opacity", "font-family", "font-size", "font-weight", "font-style",
  "letter-spacing", "text-anchor", "dominant-baseline", "paint-order", "color"];
const DEFAULTS = { "fill-opacity": "1", "stroke-opacity": "1", opacity: "1", "stroke-dasharray": "none",
  "stroke-linecap": "butt", "stroke-linejoin": "miter", "font-weight": "400", "font-style": "normal",
  "letter-spacing": "normal", "fill-rule": "nonzero", "paint-order": "normal" };

/**
 * Run `fn` with the page in its light theme, then put the theme back. A figure
 * exported from the dark theme would be pale grey ink on white paper, which is not
 * what anyone wants in a manuscript.
 */
export function inLightTheme(fn) {
  const root = document.documentElement;
  const was = root.dataset.theme;
  if (was === "dark") root.dataset.theme = "light";
  try {
    return fn();
  } finally {
    if (was === "dark") root.dataset.theme = was;
  }
}

/** A standalone SVG document for `svg` as it looks on the page right now. */
export function svgToString(svg, { background = "#ffffff", padding = 8 } = {}) {
  const [, , vbW, vbH] = (svg.getAttribute("viewBox") || "").split(/[\s,]+/).map(Number);
  const box = svg.getBoundingClientRect();
  const width = vbW || box.width || 600;
  const height = vbH || box.height || 400;
  const copy = svg.cloneNode(true);
  inlineStyles(svg, copy);
  copy.setAttribute("xmlns", "http://www.w3.org/2000/svg");
  copy.setAttribute("xmlns:xlink", "http://www.w3.org/1999/xlink");
  copy.setAttribute("width", String(width));
  copy.setAttribute("height", String(height));
  if (!copy.getAttribute("viewBox")) copy.setAttribute("viewBox", `0 0 ${width} ${height}`);
  copy.removeAttribute("class");
  copy.removeAttribute("style");
  if (background) {
    const [x, y, w, hh] = (copy.getAttribute("viewBox") || `0 0 ${width} ${height}`).split(/[\s,]+/).map(Number);
    const rect = document.createElementNS("http://www.w3.org/2000/svg", "rect");
    rect.setAttribute("x", String(x - padding));
    rect.setAttribute("y", String(y - padding));
    rect.setAttribute("width", String(w + padding * 2));
    rect.setAttribute("height", String(hh + padding * 2));
    rect.setAttribute("fill", background);
    copy.insertBefore(rect, copy.firstChild);
  }
  const text = new XMLSerializer().serializeToString(copy);
  return `<?xml version="1.0" encoding="UTF-8"?>\n${text}\n`;
}

function inlineStyles(live, copy) {
  const from = [live, ...live.querySelectorAll("*")];
  const to = [copy, ...copy.querySelectorAll("*")];
  for (let i = 0; i < from.length && i < to.length; i++) {
    const el = to[i];
    if (el.nodeName === "title" || el.nodeName === "desc") continue;
    const style = getComputedStyle(from[i]);
    const bits = [];
    for (const p of PROPS) {
      const v = style.getPropertyValue(p);
      if (!v || v === "none" && p !== "fill" && p !== "stroke") continue;
      if (DEFAULTS[p] === v) continue;
      if (p === "fill" && el.hasAttribute("fill")) continue;       // the element's own colour wins
      if (p === "stroke" && el.hasAttribute("stroke")) continue;
      bits.push(`${p}:${v}`);
    }
    if (bits.length) el.setAttribute("style", bits.join(";"));
    el.removeAttribute("class");
  }
}

/** The same drawing as a PNG, `scale`× the drawing's own size (3 is about 300 dpi). */
export async function svgToPng(svg, { scale = 3, background = "#ffffff" } = {}) {
  const text = inLightTheme(() => svgToString(svg, { background }));
  const [, , vbW, vbH] = (svg.getAttribute("viewBox") || "").split(/[\s,]+/).map(Number);
  const box = svg.getBoundingClientRect();
  const width = Math.round((vbW || box.width || 600) * scale);
  const height = Math.round((vbH || box.height || 400) * scale);
  const url = URL.createObjectURL(new Blob([text], { type: "image/svg+xml" }));
  try {
    const img = new Image();
    img.decoding = "sync";
    await new Promise((ok, fail) => {
      img.onload = ok;
      img.onerror = () => fail(new Error("The browser could not draw the map."));
      img.src = url;
    });
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (background) { ctx.fillStyle = background; ctx.fillRect(0, 0, width, height); }
    ctx.drawImage(img, 0, 0, width, height);
    return await new Promise((ok) => canvas.toBlob((b) => ok(b), "image/png"));
  } finally {
    URL.revokeObjectURL(url);
  }
}
