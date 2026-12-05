// A gel drawn as an SVG: lanes of bands, a ladder beside them, and the sizes
// written next to the bands so the picture can be read without counting.
//
// It is drawn, not photographed: lib/gel.js says where a band of a given size sits
// on a gel of a given percentage. The dialog says so, because a drawing that looks
// like a photograph invites more trust than it has earned.
import { h, fill, bp, download, toast, pref, plural } from "../ui/dom.js";
import { dialog } from "../ui/overlay.js";
import { svgToString, svgToPng, inLightTheme } from "../lib/svgexport.js";
import { LADDERS, PERCENTAGES, lane, place, tooClose, suggestPercent } from "../lib/gel.js";

const SVG = "http://www.w3.org/2000/svg";
const el = (name, attrs = {}, ...kids) => {
  const node = document.createElementNS(SVG, name);
  for (const [k, v] of Object.entries(attrs)) if (v != null) node.setAttribute(k, v);
  node.append(...kids.flat().filter(Boolean));
  return node;
};
const sizeLabel = (n) => (n >= 1000 ? `${(n / 1000).toFixed(n % 1000 === 0 ? 0 : 1)} kb` : `${n} bp`);

/**
 * The gel.
 * `lanes` is `[{ name, fragments: [{ size, label, start, end }], note }]`.
 * `onBand(band, lane)` is called when a band is clicked.
 */
export function gelSvg(lanes, { percent = 1.0, ladder = "1kb", onBand = null, title = "" } = {}) {
  const L = LADDERS[ladder] || LADDERS.none;
  // a lane is wide enough for its band and the size written beside it
  const laneW = 112;
  const left = L.sizes.length ? 80 : 10;
  const top = 46;
  const height = 430;
  const gelTop = top;
  const gelBottom = top + height;
  const width = left + laneW * lanes.length + 18;
  const svg = el("svg", { viewBox: `0 0 ${width} ${gelBottom + 26}`, class: "gel-svg", role: "img",
    "aria-label": title || `A ${percent}% agarose gel with ${plural(lanes.length, "lane")}` });

  svg.append(el("rect", { x: 0, y: gelTop - 14, width, height: height + 14, rx: 4, class: "gel-bg" }));

  // the ladder's own bands, written down the left edge
  if (L.sizes.length) {
    // Bands pile up above and below the resolving range, so the labels would too:
    // each one is pushed down to where it can still be read, as a person writing on
    // the picture would do.
    let lastLabel = -Infinity;
    for (const size of L.sizes) {
      const y = gelTop + place(size, percent) * height;
      svg.append(el("line", { x1: left - 34, y1: y, x2: left - 10, y2: y, class: "gel-ladder-band",
        "stroke-width": L.bright.includes(size) ? 4 : 2.2 }));
      const ly = Math.max(y, lastLabel + 10);
      lastLabel = ly;
      svg.append(el("text", { x: left - 38, y: ly + 3, class: "gel-ladder-label", "text-anchor": "end" }, sizeLabel(size)));
    }
    svg.append(el("text", { x: left - 38, y: gelTop - 20, class: "gel-lane-name", "text-anchor": "end" }, L.name.replace(/ ladder| DNA/, "")));
  }

  lanes.forEach((ln, i) => {
    const x = left + i * laneW;
    const w = laneW - 42;        // the rest of the lane's width is room for the sizes
    svg.append(el("rect", { x, y: gelTop - 12, width: w, height: 7, class: "gel-well" }));
    const name = el("text", { x: x + w / 2, y: gelTop - 20, class: "gel-lane-name", "text-anchor": "middle" }, ln.name);
    name.append(el("title", {}, ln.note || ln.name));
    svg.append(name);
    const bands = lane(ln.fragments, { percent });
    let lastLabel = -Infinity;
    bands.forEach((b) => {
      const y = gelTop + b.at * height;
      const band = el("rect", { x, y: y - 2.6, width: w, height: 5.2, rx: 1.4, class: "gel-band",
        "fill-opacity": (0.35 + 0.65 * b.intensity).toFixed(2) });
      band.append(el("title", {}, `${sizeLabel(b.size)}${b.count > 1 ? ` × ${b.count}` : ""}`
        + (b.fragments[0]?.label ? ` · ${b.fragments.map((f) => f.label).filter(Boolean).join(", ")}` : "")));
      if (onBand) {
        band.classList.add("gel-band-click");
        band.addEventListener("click", () => onBand(b, ln));
      }
      svg.append(band);
      const ly = Math.max(y, lastLabel + 10);
      lastLabel = ly;
      svg.append(el("text", { x: x + w + 3, y: ly + 3, class: "gel-band-label" },
        sizeLabel(b.size) + (b.count > 1 ? ` ×${b.count}` : "")));
    });
    if (!bands.length) svg.append(el("text", { x: x + w / 2, y: gelTop + 24, class: "gel-band-label", "text-anchor": "middle" }, "nothing"));
  });

  svg.append(el("text", { x: 6, y: gelBottom + 18, class: "gel-foot" },
    `${percent}% agarose · drawn, not measured`));
  return svg;
}

/**
 * Show a gel in a dialog.
 * `build()` gives `{ lanes, title, base }`, and is called again when the gel is
 * changed, so the caller can recompute what is loaded.
 */
export function gelDialog({ lanes, title = "Gel", base = "gel", onBand = null, sizes = null }) {
  let percent = pref.get("gel.percent", 0) || suggestPercent(sizes || lanes.flatMap((l) => l.fragments.map((f) => f.size)));
  let ladder = pref.get("gel.ladder", "1kb");
  const body = h("div.gel-body");
  const draw = () => {
    const svg = gelSvg(lanes, { percent, ladder, onBand, title });
    const warnings = lanes.map((l) => ({ name: l.name, pairs: tooClose(lane(l.fragments, { percent }), percent) }))
      .filter((x) => x.pairs.length);
    fill(body,
      h("div.gel-controls",
        h("label.field", h("span.label", "Agarose"),
          h("select", { onchange: (e) => { percent = Number(e.target.value); pref.set("gel.percent", percent); draw(); } },
            PERCENTAGES.map((p) => h("option", { value: String(p), selected: p === percent }, `${p}%`)))),
        h("label.field", h("span.label", "Ladder"),
          h("select", { onchange: (e) => { ladder = e.target.value; pref.set("gel.ladder", ladder); draw(); } },
            Object.entries(LADDERS).map(([k, l]) => h("option", { value: k, selected: k === ladder }, l.name)))),
        h("span.sb-space"),
        h("button.btn.mini", { type: "button", onclick: () => save("svg") }, "SVG"),
        h("button.btn.mini", { type: "button", onclick: () => save("png") }, "PNG")),
      h("div.gel-scroll", svg),
      warnings.length
        ? h("div.gel-warn", warnings.map((w) => h("p.se-note", `${w.name}: `
          + w.pairs.map((p) => `${sizeLabel(p.a)} and ${sizeLabel(p.b)} would run ${p.how === "together" ? "as one band" : "very close"}`).join("; ")
          + ". A different percentage may separate them.")))
        : null,
      h("p.muted.se-note", "Where the bands sit comes from the size of the fragments and the percentage of the gel, "
        + "not from a model of your run. Read the order of the bands and the gaps between them."));
    async function save(kind) {
      const node = body.querySelector("svg");
      if (kind === "svg") return download(`${base}-gel.svg`, inLightTheme(() => svgToString(node)));
      try { download(`${base}-gel.png`, await svgToPng(node, { scale: 3 })); }
      catch (e) { toast(String(e.message || e)); }
    }
  };
  draw();
  return dialog({ title, wide: true, body, buttons: [{ label: "Close", primary: true }] });
}
