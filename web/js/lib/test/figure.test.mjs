// A figure that goes into a paper has to be the size it says it is, keep its words as
// words, and stand on its own away from the app's stylesheet. These check that.
import test from "node:test";
import assert from "node:assert/strict";
import { toMm, fromMm, mmToPx, mmToPt, mmToUnits, unitsToMm, resolveColor, toGrey, toCbSafe,
  recolour, parseSvg, labelsIn, applyLabels, stripBackground, niceRound, scaleLabel,
  wrapText, composeFigure, composePanels, normalizeSettings, DEFAULTS, resolveVars, unifyFonts, fontSizesIn,
  scaleFontSizes, scaleStrokes } from "../figure-core.js";
import { svgToPdf, parseXml, parseTransform, mul, apply, arcToCubic, parsePath, stringWidth1000, toWinAnsi } from "../figure-pdf.js";

const asText = (bytes) => Buffer.from(bytes).toString("latin1");
const DRAWING = parseSvg('<svg viewBox="0 0 200 100"><rect x="0" y="0" width="200" height="100" fill="#ffffff"/>'
  + '<rect x="10" y="10" width="40" height="20" fill="#d9541f"/><text x="20" y="60" font-size="10" fill="#11161b">Contig 1</text>'
  + '<text x="20" y="80" font-size="10" fill="#4a535d">Depth</text></svg>');

// --- units ------------------------------------------------------------------------------------

test("a width in inches is the same width in millimetres", () => {
  assert.equal(toMm(1, "in"), 25.4);
  assert.equal(toMm(10, "cm"), 100);
  assert.ok(Math.abs(toMm(72, "pt") - 25.4) < 1e-9);
  assert.ok(Math.abs(fromMm(toMm(3.5, "in"), "in") - 3.5) < 1e-12);
});

test("a one-column figure comes out the right number of pixels", () => {
  assert.equal(mmToPx(25.4, 300), 300);
  assert.equal(mmToPx(85, 600), Math.round((85 / 25.4) * 600));
  assert.ok(Math.abs(mmToPt(25.4) - 72) < 1e-9);
  assert.ok(Math.abs(unitsToMm(mmToUnits(85)) - 85) < 1e-9);
});

// --- colour ------------------------------------------------------------------------------------

test("every way the app writes a colour reads back the same", () => {
  assert.equal(resolveColor("#abc"), "#aabbcc");
  assert.equal(resolveColor("#AABBCC"), "#aabbcc");
  assert.equal(resolveColor("rgb(12, 34, 56)"), "#0c2238");
  assert.equal(resolveColor("rgba(255,255,255,0.5)"), "#ffffff");
  assert.equal(resolveColor("white"), "#ffffff");
  assert.equal(resolveColor("none"), null);
  assert.equal(resolveColor("url(#clip)"), null);
  assert.equal(resolveColor("currentColor"), null);
});

test("greyscale keeps how light a colour is and drops the colour", () => {
  assert.equal(toGrey("#ffffff"), "#ffffff");
  assert.equal(toGrey("#000000"), "#000000");
  const g = toGrey("#d9541f");
  const [r, gg, b] = [1, 3, 5].map((i) => parseInt(g.slice(i, i + 2), 16));
  assert.equal(r, gg);
  assert.equal(gg, b);
});

test("the colour-blind safe mode leaves greys alone and moves colours onto the palette", () => {
  assert.equal(toCbSafe("#808080"), "#808080");
  assert.equal(toCbSafe("#ffffff"), "#ffffff");
  const out = toCbSafe("#d0423a");
  assert.match(out, /^#[0-9a-f]{6}$/);
  assert.notEqual(out, "#d0423a");
});

test("recolouring touches colours but not the names of things", () => {
  const markup = '<rect fill="#d9541f" clip-path="url(#abc)"/><g style="stroke:rgb(10,20,30)"/>';
  const grey = recolour(markup, "grey");
  assert.ok(grey.includes("url(#abc)"), "a reference by name is left alone");
  assert.ok(!grey.includes("#d9541f"));
  assert.equal(recolour(markup, "colour"), markup);
});

// --- the drawing that goes in ---------------------------------------------------------------------

test("the size of a drawing is read from its viewBox", () => {
  assert.equal(DRAWING.width, 200);
  assert.equal(DRAWING.height, 100);
  assert.ok(DRAWING.inner.includes("<text"));
});

test("labels can be listed, renamed and left out", () => {
  const found = labelsIn(DRAWING.inner);
  assert.deepEqual(found, ["Contig 1", "Depth"]);
  const renamed = applyLabels(DRAWING.inner, { renames: { "Contig 1": "chr1" }, hidden: ["Depth"] });
  assert.ok(renamed.includes(">chr1<"));
  assert.ok(!renamed.includes("Depth"));
  assert.equal(labelsIn(renamed).length, 1);
});

test("a see-through background drops the white rectangle the view painted", () => {
  const out = stripBackground(DRAWING.inner, 200, 100);
  assert.ok(!out.includes('width="200"'));
  assert.ok(out.includes('fill="#d9541f"'), "the drawing itself stays");
  // a small rectangle at the start is not a background
  const keep = stripBackground('<rect x="0" y="0" width="4" height="4" fill="#fff"/><rect/>', 200, 100);
  assert.ok(keep.includes('width="4"'));
});

// --- the figure --------------------------------------------------------------------------------

test("the figure is the width asked for and says so in millimetres", () => {
  const f = composeFigure({ drawing: DRAWING, settings: { widthMm: 85, marginMm: 4 } });
  assert.equal(f.widthMm, 85);
  assert.match(f.svg, /width="85mm"/);
  assert.match(f.svg, new RegExp(`height="${f.heightMm.toFixed(3).replace(/0+$/, "").replace(/\.$/, "")}`.slice(0, 12)));
  assert.ok(f.heightMm > 40 && f.heightMm < 85, `height was ${f.heightMm}`);
});

test("the file carries no class names and no CSS variables", () => {
  const f = composeFigure({ drawing: DRAWING, settings: {} });
  assert.ok(!f.svg.includes("var(--"), "no stylesheet variables");
  assert.ok(!/\sclass="/.test(f.svg), "no class attributes");
  assert.match(f.svg, /fill="#[0-9a-f]{6}"/i, "colours are written out");
});

test("words stay words: the title, caption and labels are text elements", () => {
  const f = composeFigure({ drawing: DRAWING, settings: { title: "Assembly of strain 7", caption: "Contigs over 1 kb.", panel: "A" } });
  for (const want of ["Assembly of strain 7", "Contigs over 1 kb.", "A", "Contig 1"]) {
    assert.ok(new RegExp(`<text[^>]*>[^<]*${want.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`).test(f.svg), `"${want}" is text`);
  }
  assert.ok(!f.svg.includes("<path d=\"M0"), "nothing was turned into outlines");
});

test("the chosen typeface and text size reach the file once, on the outer group", () => {
  const f = composeFigure({ drawing: DRAWING, settings: { font: "serif", fontSize: 7 } });
  assert.match(f.svg, /font-family="[^"]*Times[^"]*"/);
  assert.match(f.svg, /font-size="7"/);
});

test("greyscale and see-through reach the finished figure", () => {
  const f = composeFigure({ drawing: DRAWING, settings: { colour: "grey", background: "none" } });
  assert.ok(!f.svg.includes("#d9541f"));
  assert.ok(!/<rect x="0" y="0"[^>]*fill="#ffffff"/.test(f.svg), "no white paper behind it");
});

test("a legend and a scale bar are drawn when asked for", () => {
  const f = composeFigure({ drawing: DRAWING, settings: { scaleBar: true, legend: "top-right" },
    legend: [{ label: "CDS", colour: "#3f74c2" }], scale: { perPx: 500, unit: "bp" } });
  assert.ok(f.svg.includes("CDS"));
  assert.ok(/<text[^>]*>\d[\d.]*\s?kb</.test(f.svg) || f.svg.includes(" kb"), "the bar says how long it is");
  const off = composeFigure({ drawing: DRAWING, settings: { scaleBar: false, legend: "none" },
    legend: [{ label: "CDS", colour: "#3f74c2" }], scale: { perPx: 500, unit: "bp" } });
  assert.ok(!off.svg.includes("CDS"));
});

test("scale bars use round numbers and the unit people expect", () => {
  assert.equal(niceRound(1300), 1000);
  assert.equal(niceRound(900), 1000);
  assert.equal(niceRound(3100), 2500);
  assert.equal(scaleLabel(10000, "bp"), "10 kb");
  assert.equal(scaleLabel(2500000, "bp"), "2.5 Mb");
  assert.equal(scaleLabel(250, "bp"), "250 bp");
  assert.equal(scaleLabel(30, "columns"), "30 columns");
});

test("a caption too long for one line is broken up", () => {
  const lines = wrapText("one two three four five six seven eight nine ten", 10, 60);
  assert.ok(lines.length > 1);
  assert.equal(lines.join(" "), "one two three four five six seven eight nine ten");
});

test("odd settings are put back inside sensible limits", () => {
  const s = normalizeSettings({ widthMm: 9999, fontSize: 0, dpi: 77, colour: "mauve", hidden: "no" });
  assert.equal(s.widthMm, 400);
  assert.equal(s.fontSize, DEFAULTS.fontSize);
  assert.equal(s.dpi, 300);
  assert.equal(s.colour, "colour");
  assert.deepEqual(s.hidden, []);
});

test("panels go in a grid, each with its letter", () => {
  const one = composeFigure({ drawing: DRAWING, settings: { widthMm: 85 } });
  const two = composeFigure({ drawing: DRAWING, settings: { widthMm: 85 } });
  const g = composePanels([{ ...one, label: "A" }, { ...two, label: "B" }], { columns: 2, widthMm: 178 });
  assert.equal(g.widthMm, 178);
  assert.match(g.svg, /<text[^>]*>A</);
  assert.match(g.svg, /<text[^>]*>B</);
  assert.equal((g.svg.match(/Contig 1/g) || []).length, 2, "both drawings are in there");
  assert.ok(g.heightMm < one.heightMm * 1.5, "two across make one row, not two");
});

// --- PDF ----------------------------------------------------------------------------------------

test("the XML reader keeps nesting, attributes and text", () => {
  const root = parseXml('<svg viewBox="0 0 10 10"><g fill="red"><text x="1" y="2">hi</text></g></svg>');
  const svg = root.kids[0];
  assert.equal(svg.name, "svg");
  assert.equal(svg.attrs.viewBox, "0 0 10 10");
  assert.equal(svg.kids[0].kids[0].text, "hi");
});

test("transforms combine in the order SVG says", () => {
  const M = parseTransform("translate(10 20) scale(2)");
  assert.deepEqual(apply(M, 1, 1), [12, 22]);
  const rot = parseTransform("rotate(90)");
  const [x, y] = apply(rot, 1, 0);
  assert.ok(Math.abs(x) < 1e-9 && Math.abs(y - 1) < 1e-9);
  assert.deepEqual(mul([1, 0, 0, 1, 0, 0], [2, 0, 0, 2, 0, 0]), [2, 0, 0, 2, 0, 0]);
});

test("paths come out absolute, and arcs become curves", () => {
  const segs = parsePath("M10,10 h20 v10 l-5 5 z");
  assert.deepEqual(segs[0], { op: "m", pts: [10, 10] });
  assert.deepEqual(segs[1].pts, [30, 10]);
  assert.deepEqual(segs[2].pts, [30, 20]);
  assert.deepEqual(segs[3].pts, [25, 25]);
  assert.equal(segs[4].op, "h");
  const arc = parsePath("M0,0 A10,10 0 1 1 20,0");
  assert.ok(arc.slice(1).every((s) => s.op === "c"), "no arc command is left");
  const last = arc.at(-1).pts;
  assert.ok(Math.abs(last[4] - 20) < 0.01 && Math.abs(last[5]) < 0.01, "the arc ends where it should");
  assert.ok(arcToCubic(0, 0, 0, 0, 0, 0, 1, 5, 5).length === 1, "a zero radius falls back to a straight line");
});

test("text that the built-in fonts cannot spell is swapped for something they can", () => {
  assert.equal(toWinAnsi("N50 − 1…"), "N50 - 1...");
  assert.ok(stringWidth1000("MMM") > stringWidth1000("iii"));
});

test("the PDF has the parts a reader looks for and the page is the right size", () => {
  const f = composeFigure({ drawing: DRAWING, settings: { widthMm: 85, title: "Panel A" } });
  const pdf = asText(svgToPdf(f.svg, { widthMm: f.widthMm, heightMm: f.heightMm, title: "Panel A" }));
  assert.ok(pdf.startsWith("%PDF-1.4"));
  assert.ok(pdf.trimEnd().endsWith("%%EOF"));
  assert.ok(pdf.includes("/Type /Catalog") && pdf.includes("/Type /Pages") && pdf.includes("/Type /Page "));
  assert.ok(pdf.includes("stream") && pdf.includes("endstream"));
  const box = /\/MediaBox \[0 0 ([\d.]+) ([\d.]+)\]/.exec(pdf);
  assert.ok(box, "it has a page size");
  assert.ok(Math.abs(Number(box[1]) - (85 / 25.4) * 72) < 0.1, `page width was ${box[1]} pt`);
  // the cross-reference table must point at the real byte offsets
  const start = Number(/startxref\n(\d+)/.exec(pdf)[1]);
  assert.equal(pdf.slice(start, start + 4), "xref");
  for (const m of pdf.matchAll(/^(\d{10}) 00000 n $/gm)) {
    assert.match(pdf.slice(Number(m[1]), Number(m[1]) + 12), /^\d+ 0 obj/);
  }
});

test("the PDF keeps text as text, in a font every reader has", () => {
  const f = composeFigure({ drawing: DRAWING, settings: { title: "Assembly", caption: "A caption." } });
  const pdf = asText(svgToPdf(f.svg, { widthMm: f.widthMm, heightMm: f.heightMm }));
  assert.ok(pdf.includes("/BaseFont /Helvetica"));
  assert.ok(pdf.includes("/Encoding /WinAnsiEncoding"));
  for (const want of ["Assembly", "A caption.", "Contig 1"]) {
    assert.ok(pdf.includes(`(${want}) Tj`), `"${want}" is still text in the PDF`);
  }
  assert.ok(pdf.includes(" re\n") || pdf.includes(" m\n"), "shapes were drawn too");
});

test("a serif figure asks the PDF for a serif font", () => {
  const f = composeFigure({ drawing: DRAWING, settings: { font: "serif" } });
  const pdf = asText(svgToPdf(f.svg, { widthMm: f.widthMm, heightMm: f.heightMm }));
  assert.ok(/\/F3 [\d.]+ Tf/.test(pdf), "it picked Times");
});

// --- standing apart from the app ----------------------------------------------------------------

test("CSS variables become the colours they stand for", () => {
  const theme = { "--ink": "#11161b", "--accent": " #d9541f " };
  const out = resolveVars('<rect fill="var(--accent)"/><text style="fill:var(--ink)">a</text><line stroke="var(--gone, #ff0000)"/><line stroke="var(--gone)"/>',
    (n) => theme[n]);
  assert.ok(!out.includes("var("), out);
  assert.ok(out.includes('fill="#d9541f"') && out.includes("fill:#11161b") && out.includes('stroke="#ff0000"') && out.includes('stroke="#808080"'));
  assert.equal(resolveVars("var(--a)", (n) => ({ "--a": "var(--b)", "--b": "#000000" })[n]), "#000000", "a variable that names another is followed");
});

test("the chosen typeface replaces the view's, but sequence letters stay fixed width", () => {
  const out = unifyFonts('<text font-family="IBM Plex Sans, sans-serif">a</text><text font-family="ui-monospace, Menlo">ACGT</text>'
    + '<text style="font-family:Inter;fill:#000000">b</text><text style="font-family:Inter">c</text>');
  assert.ok(!/Plex|Inter/.test(out), out);
  assert.ok(out.includes("Menlo"), "the fixed-width face is kept");
  assert.ok(out.includes('style="fill:#000000"'), "the rest of the style stays");
  const quoted = unifyFonts('<text style="fill:#000000;font-family:&quot;IBM Plex Mono&quot;, Menlo;font-size:12px">A</text>'
    + '<text style="font-family:&quot;IBM Plex Sans&quot;, sans-serif;font-size:12px">B</text>');
  assert.ok(quoted.includes("font-family:'IBM Plex Mono', Menlo;font-size:12px"), quoted);
  assert.ok(!quoted.includes("Plex Sans") && quoted.includes('style="font-size:12px">B'), quoted);
  const f = composeFigure({ drawing: parseSvg('<svg viewBox="0 0 100 50"><text font-family="Segoe UI" font-size="10">x</text></svg>'), settings: { font: "serif" } });
  assert.ok(!f.svg.includes("Segoe"));
  assert.ok(f.svg.includes("Times"));
});

test("labels can be set to the figure's text size", () => {
  const markup = '<text font-size="10">a</text><text font-size="10">b</text><text style="font-size:20px">c</text>';
  assert.deepEqual(fontSizesIn(markup), [10, 10, 20]);
  assert.deepEqual(fontSizesIn(scaleFontSizes(markup, 0.5)), [5, 5, 10]);
  // a 200-unit drawing in a figure 85 mm wide is scaled up; matched labels come out at the text size
  const drawing = parseSvg('<svg viewBox="0 0 200 100"><text x="1" y="10" font-size="10">Contig 1</text></svg>');
  const f = composeFigure({ drawing, settings: { widthMm: 85, marginMm: 0, fontSize: 8, labelSize: "match" } });
  const k = Number(/scale\(([\d.]+)\)/.exec(f.svg)[1]);
  const size = Number(/<text x="1" y="10" font-size="([\d.]+)"/.exec(f.svg)[1]);
  assert.ok(Math.abs(size * k - 8) < 0.05, `labels print at ${size * k}`);
});

test("line weight scales every line in the drawing", () => {
  const out = scaleStrokes('<line x1="0" y1="0" x2="1" y2="1" stroke="#000000" stroke-width="1"/><path d="M0 0" stroke="#000000"/><rect style="stroke-width:2px"/>', 2);
  assert.ok(out.includes('stroke-width="2"'));
  assert.ok(/<path[^>]*stroke-width="2"/.test(out), "a line with no width gets one");
  assert.ok(out.includes("stroke-width:4px"));
  assert.equal(scaleStrokes("<line/>", 1), "<line/>");
});

test("odd palette and label size settings go back to the defaults", () => {
  const s = normalizeSettings({ palette: "neon", labelSize: "huge", unit: "furlong", format: "gif" });
  assert.equal(s.palette, "light");
  assert.equal(s.labelSize, "drawn");
  assert.equal(s.unit, "mm");
  assert.equal(s.format, "svg");
});

test("the PDF honours boxes and clips, and moves text by em", () => {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><defs><clipPath id="c1"><rect x="0" y="0" width="50" height="50"/></clipPath></defs>'
    + '<g clip-path="url(#c1)"><rect x="0" y="0" width="80" height="80" fill="#ff0000"/></g>'
    + '<svg x="20" y="30" width="40" height="10"><rect x="0" y="0" width="5" height="5" fill="#0000ff"/></svg>'
    + '<text x="0" y="10" dy="0.5em" font-size="10">Hi</text></svg>';
  const pdf = asText(svgToPdf(svg, { widthMm: 100 * 25.4 / 72 / 96 * 72, heightMm: 100 * 25.4 / 72 / 96 * 72 }));
  assert.equal((pdf.match(/W n/g) || []).length, 2, "one clip for the clipPath, one for the inner box");
  assert.ok(pdf.includes("(Hi) Tj"));
});

test("result bar charts are drawn again as SVG with their words as text", async () => {
  const { barsSvg, splitSvg } = await import("../chart-figure.js");
  const b = barsSvg([{ label: "Beta-lactam", frac: 0.5, text: "3", colour: "rgb(217, 84, 31)", note: "two genes", mark: 0.8 },
    { label: "Tetracycline", frac: 0, text: "0" }]);
  const d = parseSvg(b);
  assert.ok(d.width > 0 && d.height > 0);
  assert.deepEqual(labelsIn(d.inner), ["Beta-lactam", "3", "two genes", "Tetracycline", "0"]);
  assert.ok(!b.includes("var(") && !/class=/.test(b));
  const sp = splitSvg([{ label: "chromosome", frac: 0.9, colour: "#2f6fb8", key: "chromosome 4.8 Mb 90%" }, { label: "plasmids", frac: 0.1, colour: "#cf7c10", key: "plasmids 0.5 Mb 10%" }]);
  assert.deepEqual(labelsIn(parseSvg(sp).inner), ["chromosome 4.8 Mb 90%", "plasmids 0.5 Mb 10%"]);
  const f = composeFigure({ drawing: parseSvg(sp), settings: { colour: "grey" } });
  assert.ok(!f.svg.includes("#2f6fb8"), "the colour mode reaches redrawn charts");
});

test("the scale bar can start where the measured part of the drawing starts", () => {
  const drawing = parseSvg('<svg viewBox="0 0 1000 100"><rect x="0" y="0" width="10" height="10" fill="#000000"/></svg>');
  const at = (left) => Number(/<line x1="([\d.]+)"/.exec(composeFigure({ drawing, settings: { marginMm: 0 }, scale: { perPx: 10, unit: "bp", left } }).svg)[1]);
  assert.ok(at(200) > at(0) + 50, "the bar moved right");
});
