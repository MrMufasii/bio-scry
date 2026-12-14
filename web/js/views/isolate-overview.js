// The top of a sample's overview: its genome as a map (genes on each strand, GC skew, where the
// resistance genes sit), four headline numbers, what it resists by drug class, and the genes
// around the chosen resistance gene. Drawn from what the sample's facts say at once; the map and
// the gene places fill in when the files have been read (once per file, see lib/genome-summary.js).
import { h, fill, bp, plural, toast } from "../ui/dom.js";
import * as project from "../core/project.js";
import { drugClass, classColour, classLabel, arcPath } from "../ui/genomeglyph.js";
import { viewGenome } from "./common.js";
import { summarizeAssembly, readGff, contigAliases, genesByContig, geneDensity, resistanceHits, groupByClass,
  contigRoles, flyeCircular, shortContig, ringOffsets, geneWindow, spreadAngles, resistanceSentence } from "../lib/genome-summary.js";

const TAU = 2 * Math.PI;
const FRAGMENTED = 12; // more contigs than this: one ring split into contigs, no skew
const SMALL_RINGS = 6;
const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const num = (n) => Number(n).toLocaleString("en-US");
const doneOk = (st) => st && st.state === "done" && st.ok;
const classOrder = (a, b) => drugClass(a).rank - drugClass(b).rank || a.localeCompare(b);

// --- reading, once per file (the summaries are small; the files' text is not kept) ----------------------
const caches = { asm: new WeakMap(), gff: new WeakMap(), amr: new WeakMap(), roles: new WeakMap(), flye: new WeakMap() };
const readers = {
  asm: (b) => summarizeAssembly(b),
  gff: (b) => readGff(b),
  amr: async (b) => resistanceHits(await b.text()),
  roles: async (b) => contigRoles(await b.text()),
  flye: async (b) => flyeCircular(await b.text()),
};
function read(kind, blob) {
  const c = caches[kind];
  if (!c.has(blob)) c.set(blob, readers[kind](blob).catch((err) => { console.warn("overview: reading", kind, err); return { failed: true }; }));
  return c.get(blob);
}
const ids = new WeakMap();
let nextId = 1;
const idOf = (blob) => { if (!blob) return 0; if (!ids.has(blob)) ids.set(blob, nextId++); return ids.get(blob); };

/** The files the overview is drawn from, as the sample has them now. */
function sources(s) {
  const has = (k) => project.stepDefs(s).some((d) => d.key === k);
  const out = (k) => { const st = has(k) ? project.peekStep(s, k) : null; return doneOk(st) ? st.outputs : null; };
  const ann = out("annotate"), amr = out("amr"), pl = out("plasmids"), asm = out("assemble");
  const find = (o, test) => (o ? o[Object.keys(o).sort().find(test)] || null : null);
  return {
    asm: project.currentAssembly(s) || null,
    gff: find(ann, (n) => n.endsWith(".gff3")),
    amr: amr?.["amr-combined.tsv"] || null,
    roles: find(pl, (n) => n.endsWith("contig_report.txt")),
    flye: asm?.["assembly_info.txt"] || null,
  };
}

// --- the part of the page -----------------------------------------------------------------------------
export function isolateHero(s) {
  const has = (k) => project.stepDefs(s).some((d) => d.key === k);
  const status = (k) => (has(k) ? project.statusOf(s, k) : "");
  const mapPanel = h("section.iso-panel.iso-map", { "aria-label": "Genome map" });
  const tiles = h("div.iso-tiles");
  const resist = h("section.iso-panel.iso-resist", { "aria-label": "What it resists" });
  const strip = h("section.iso-panel.iso-strip", { "aria-label": "Genes around the chosen resistance gene" });
  const el = h("div.iso-hero", mapPanel, h("div.iso-side", tiles, resist, strip));

  const data = { asm: undefined, gff: undefined, amr: undefined, roles: undefined, flye: undefined }; // undefined: being read
  const from = {};      // kind -> the blob the data above is of
  let model = null, modelSig = "";
  let selected = null;  // key of the chosen hit
  const drawn = {};     // part -> the signature it was last drawn with

  function part(name, sig, draw) {
    if (drawn[name] === sig) return;
    drawn[name] = sig;
    draw();
  }

  /** Start reading what changed; each part is drawn again when its file has been read. */
  function load(src) {
    for (const kind of Object.keys(data)) {
      const blob = src[kind];
      if (from[kind] === blob) continue;
      from[kind] = blob;
      if (!blob) { data[kind] = null; continue; }
      data[kind] = undefined;
      // (the assembly waits for the first paint)
      const go = () => read(kind, blob).then((v) => { if (from[kind] !== blob) return; data[kind] = v; update(); });
      if (kind === "asm" || kind === "gff") setTimeout(go, 30); else go();
    }
  }
  const ok = (v) => v && !v.failed;

  /** Everything the panels draw from, made again only when a file read has changed. */
  function buildModel() {
    const sig = Object.keys(data).map((k) => `${k}:${data[k] === undefined ? "?" : ok(data[k]) ? idOf(from[k]) : 0}`).join("|");
    if (sig === modelSig) return model;
    modelSig = sig;
    const asm = ok(data.asm) ? data.asm : null;
    const roles = ok(data.roles) ? data.roles : null;
    const flye = ok(data.flye) ? data.flye : null;
    const contigs = asm ? asm.contigs : [];
    const byName = new Map(contigs.map((c) => [c.name, c]));
    let genes = null;
    if (asm && ok(data.gff)) genes = genesByContig(data.gff.genes, contigAliases(contigs, data.gff.seqs));
    const hits = ok(data.amr) ? data.amr.map((x, i) => ({ ...x, k: `${i}:${x.chr}:${x.start}:${x.gene}` })) : null;
    const groups = hits ? groupByClass(hits, classOrder) : null;
    const circular = (name) => !!(roles?.get(name)?.circular || flye?.get(name) || byName.get(name)?.circular === true);
    const place = (chr) => ({ label: shortContig(chr), full: chr, plasmid: !!roles?.get(chr)?.plasmid, chromosome: !!roles?.get(chr)?.chromosome, cluster: roles?.get(chr)?.cluster || "" });
    model = { asm, contigs, byName, skew: asm?.skew || null, genes, hits, groups, roles, circular, place };
    return model;
  }

  function update() {
    if (!el.isConnected && drawn.map) return;
    load(sources(s));
    const m = buildModel();
    const f = s.facts;
    const hitsOrder = m.groups ? m.groups.flatMap((g) => g.hits) : [];
    if (!selected || !hitsOrder.some((x) => x.k === selected)) selected = hitsOrder.find((x) => x.chr)?.k || null;

    part("tiles", JSON.stringify([f.assembly, f.quality, f.amr, f.plasmids, f.notes?.plasmids, ["assemble", "quality", "amr", "plasmids"].map(status),
      m.hits?.length ?? -1, m.roles ? m.roles.size : -1, modelSig]), () => drawTiles(m));
    part("map", JSON.stringify([modelSig, f.assembly?.total, f.assembly?.contigs, status("annotate"), data.asm === undefined]), () => drawMap(m));
    part("resist", JSON.stringify([modelSig, status("amr"), status("assemble"), data.amr === undefined, f.amr?.genes]), () => drawResist(m));
    part("strip", `${modelSig}|${selected}`, () => drawStrip(m));
    markSelected();
  }

  function choose(k) {
    if (!k || k === selected) return;
    selected = k;
    update();
  }

  // --- tiles -----------------------------------------------------------------------------------------
  function stateText(k) {
    const st = status(k);
    return st === "running" ? "Running…" : st === "queued" ? "Queued" : st === "failed" ? "Failed" : st === "skipped" ? "Skipped" : "Not run yet";
  }
  function tile(k, label, value, unit, sub, colour) {
    const st = status(k);
    return h(has(k) ? "a.iso-tile" : "div.iso-tile", { href: has(k) ? `#/s/${s.id}/${k}` : null, "data-st": st || null, title: st === "skipped" ? s.skipped[k] : null },
      value != null && value !== ""
        ? h("span.iso-big", { style: colour ? `color:${colour}` : null }, String(value), unit ? h("small", " " + unit) : null)
        : h("span.iso-big.none", stateText(k)),
      h("span.iso-tile-label", label),
      sub ? h("span.iso-tile-sub", sub) : null);
  }
  function drawTiles(m) {
    const f = s.facts;
    const a = f.assembly;
    const [gv, gu] = a ? bp(a.total).split(" ") : [];
    const q = f.quality && !Number.isNaN(f.quality.completeness) ? f.quality : null;
    let genes = null, muts = 0, carb = false;
    if (m.hits) {
      genes = m.hits.filter((x) => x.kind === "gene").length;
      muts = m.hits.length - genes;
      carb = m.hits.some((x) => x.cls === "carbapenem");
    } else if (f.amr) {
      genes = f.amr.genes;
      carb = f.amr.classes.some((c) => drugClass(c).key === "carbapenem");
    }
    let plas = null, plasSub = "";
    if (m.roles) {
      const clusters = new Set([...m.roles.values()].filter((r) => r.plasmid).map((r) => r.cluster));
      const contigs = [...m.roles.values()].filter((r) => r.plasmid).length;
      plas = clusters.size;
      plasSub = plas ? `on ${plural(contigs, "contig")}` : "";
    } else if (f.plasmids) {
      const w = /^(\d+|no|one|two|three)/i.exec(f.plasmids.text)?.[1]?.toLowerCase();
      plas = { no: 0, one: 1, two: 2, three: 3 }[w] ?? (w ? Number(w) : null);
    }
    fill(tiles,
      tile(has("assemble") ? "assemble" : "", "Genome size", gv, gu,
        a ? [plural(a.contigs, "contig"), a.contigs > 1 ? `N50 ${bp(a.n50)}` : "", a.source].filter(Boolean).join(" · ") : ""),
      tile("quality", "Completeness", q ? q.completeness.toFixed(1) : null, q ? "%" : "",
        q && !Number.isNaN(q.contamination) ? `${q.contamination.toFixed(2)}% contamination` : ""),
      tile("amr", "Resistance genes", genes, "",
        [muts ? `and ${plural(muts, "point mutation")}` : "", f.amr?.virulence ? plural(f.amr.virulence, "virulence gene") : ""].filter(Boolean).join(" · "),
        carb && genes ? classColour("carbapenem") : null),
      tile("plasmids", "Plasmids", plas, "", plasSub));
  }

  // --- what it resists -------------------------------------------------------------------------------
  function whereText(m, contigs, hits) {
    if (!contigs.length) return hits.some((x) => x.kind === "mutation") ? "point mutation" : "place not given";
    const names = contigs.map((c) => { const p = m.place(c); return p.plasmid ? `${p.label} (plasmid)` : p.label; });
    return names.length > 3 ? `${names.slice(0, 2).join(", ")} and ${names.length - 2} more` : names.join(", ");
  }
  function drawResist(m) {
    const head = h("h3.iso-h", "What it resists");
    const st = status("amr");
    if (!has("amr")) return fill(resist, head, h("p.iso-quiet", "Resistance screening is not a step of this sample's pipeline."));
    if (!m.hits) {
      if (data.amr === undefined && from.amr) return fill(resist, head, h("p.iso-quiet", "Reading the results…"));
      const busy = st === "running" || st === "queued";
      const waiting = st === "waiting";
      return fill(resist, head,
        h("p.iso-quiet", busy ? "Screening for resistance genes…" : st === "failed" ? "Screening did not finish." : waiting ? "Not screened yet. It needs an assembly first."
          : st === "skipped" ? `Not screened: ${s.skipped.amr}.` : "Not screened for resistance genes yet."),
        busy ? null : h("button.btn", { type: "button", disabled: waiting, onclick: () => project.runStep(s, "amr").then((r) => { if (r?.blocked) toast(r.blocked); }) },
          st === "failed" ? "Screen again" : "Screen for resistance genes"));
    }
    if (!m.hits.length) return fill(resist, head, h("p.iso-quiet", "No resistance genes found."), st === "stale" ? h("p.iso-note", "Out of date: the assembly has changed since.") : null);
    const hasCarb = m.groups.some((g) => g.cls === "carbapenem");
    fill(resist, head,
      h("p.iso-sum", resistanceSentence(m.groups, m.place)),
      st === "stale" ? h("p.iso-note", "Out of date: the assembly has changed since this screen.") : null,
      h("div.iso-rows", { role: "list" }, m.groups.map((g) => h("div.iso-row", { role: "listitem" },
        h("span.iso-cls", hasCarb && g.cls === "beta-lactam" ? "Other beta-lactam" : classLabel(g.cls)),
        h("span.iso-chips", g.hits.map((x) => h("button.iso-chip", { type: "button", "data-k": x.k, "aria-pressed": String(x.k === selected),
          style: `--c:${classColour(x.cls)}`,
          title: [x.product, x.classText, x.kind === "mutation" ? "point mutation" : "", x.identity ? `${x.identity}% identity` : "",
            x.chr ? `${x.chr}:${num(x.start + 1)}-${num(x.end)}` : ""].filter(Boolean).join("\n"),
          onclick: () => choose(x.k) }, x.kind === "mutation" ? x.gene.replace(/_/g, " ") : x.gene))),
        h("span.iso-where", whereText(m, g.contigs, g.hits))))));
  }

  // --- the genes around the chosen one ---------------------------------------------------------------
  function drawStrip(m) {
    const hit = m.hits?.find((x) => x.k === selected && x.chr);
    strip.hidden = !hit;
    if (!hit) return fill(strip);
    const len = m.byName.get(hit.chr)?.length || 0;
    const genesHere = m.genes?.get(hit.chr) || [];
    const w = geneWindow(hit, len || Math.max(hit.end + 6000, 12000), genesHere);
    const hitsHere = m.hits.filter((x) => x.chr === hit.chr && x.end > w.start && x.start < w.end);
    const p = m.place(hit.chr);
    fill(strip,
      h("div.iso-strip-head",
        h("div", h("b", p.label), p.plasmid ? h("span.iso-tag", "plasmid") : null, " ",
          h("span.iso-coord", `${num(w.start + 1)}–${num(w.end)}`)),
        h("div.iso-strip-act",
          h("span.iso-quiet", "around ", h("span.iso-mono", hit.kind === "mutation" ? hit.gene.replace(/_/g, " ") : hit.gene)),
          h("button.btn.mini", { type: "button", title: `${hit.chr}:${num(w.start + 1)}-${num(w.end)}`,
            onclick: () => viewGenome(s, { chr: hit.chr, start: w.start, end: w.end }) }, "Open in genome browser"))),
      h("div.iso-strip-svg", { html: stripSvg(w, hitsHere, hit, !!m.genes), onclick: pick, onkeydown: pickKey }),
      m.genes ? null : h("p.iso-note", "Only the resistance genes are drawn: the other genes appear once Annotation has run."));
  }
  function stripSvg(w, hits, hit, annotated) {
    const W = 760, x0 = 8, x1 = W - 8, y = 40, hh = 9;
    const span = Math.max(1, w.end - w.start);
    const X = (p) => x0 + ((Math.min(w.end, Math.max(w.start, p)) - w.start) / span) * (x1 - x0);
    const isHit = (g) => hits.some((x) => Math.min(x.end, g.end) - Math.max(x.start, g.start) > 0.5 * Math.min(x.end - x.start, g.end - g.start));
    const arrow = (a, b, strand) => {
      const head = Math.min(9, (b - a) * 0.6);
      if (strand > 0 && b < x1 - 0.5) return `M${a} ${y - hh}H${b - head}L${b} ${y}L${b - head} ${y + hh}H${a}Z`;
      if (strand < 0 && a > x0 + 0.5) return `M${b} ${y - hh}H${a + head}L${a} ${y}L${a + head} ${y + hh}H${b}Z`;
      return `M${a} ${y - hh}H${b}V${y + hh}H${a}Z`;
    };
    const fits = (text, a, b) => text.length * 7 + 10 < b - a;
    let s = `<svg viewBox="0 0 ${W} 74" width="100%" role="img" aria-label="${esc(`Genes from ${num(w.start + 1)} to ${num(w.end)}`)}">`;
    s += `<line class="iso-axis" x1="${x0}" y1="${y}" x2="${x1}" y2="${y}"/>`;
    for (const g of annotated ? w.genes : []) {
      if (isHit(g)) continue;
      const a = X(g.start), b = X(g.end);
      if (b - a < 0.6) continue;
      s += `<path class="iso-g" d="${arrow(a, b, g.strand)}"><title>${esc([g.name, g.tag].filter(Boolean).join(" · ") || "gene")}</title></path>`;
      if (g.name && fits(g.name, a, b)) s += `<text class="iso-g-t" x="${((a + b) / 2).toFixed(1)}" y="${y + 4}" text-anchor="middle">${esc(g.name)}</text>`;
    }
    const placed = [];
    for (const x of hits) {
      const a = X(x.start), b = Math.max(X(x.end), a + 2);
      const on = x.k === hit.k, c = classColour(x.cls);
      const label = x.kind === "mutation" ? x.gene.replace(/_/g, " ") : x.gene;
      s += `<g class="iso-sh${on ? " on" : ""}" data-k="${esc(x.k)}" tabindex="0" role="button" aria-label="${esc(`${label}, ${x.cls}`)}">`;
      s += `<path d="${arrow(a, b, x.strand)}" fill="${c}" fill-opacity="${on ? 1 : 0.22}" stroke="${c}" stroke-width="1.2"/>`;
      if (on && fits(label, a, b)) s += `<text class="iso-sh-in" x="${((a + b) / 2).toFixed(1)}" y="${y + 4}" text-anchor="middle">${esc(label)}</text>`;
      else {
        // above the arrow, moved right when it would sit on the one before
        let tx = (a + b) / 2;
        const tw = label.length * 7;
        for (const p of placed) if (Math.abs(p - tx) < tw) tx = p + tw;
        placed.push(tx);
        s += `<text class="iso-sh-t" x="${Math.min(W - tw / 2, tx).toFixed(1)}" y="${y - hh - 6}" text-anchor="middle" fill="${c}">${esc(label)}</text>`;
      }
      s += `<title>${esc(`${label}: ${x.product || x.cls}`)}</title></g>`;
    }
    return s + `</svg>`;
  }

  // --- the genome map --------------------------------------------------------------------------------
  function pick(e) {
    const t = e.target.closest?.("[data-k]");
    if (t) choose(t.getAttribute("data-k"));
  }
  function pickKey(e) {
    if (e.key !== "Enter" && e.key !== " ") return;
    const t = e.target.closest?.("[data-k]");
    if (!t) return;
    e.preventDefault();
    const k = t.getAttribute("data-k");
    const inStrip = e.currentTarget.classList.contains("iso-strip-svg");
    choose(k);
    // (the strip is drawn again: keep the focus on the same gene)
    if (inStrip) el.querySelector(`.iso-strip-svg [data-k="${CSS.escape(k)}"]`)?.focus();
  }
  function markSelected() {
    for (const n of el.querySelectorAll("[data-k]")) {
      const on = n.getAttribute("data-k") === selected;
      if (n.tagName === "BUTTON") n.setAttribute("aria-pressed", String(on));
      else n.classList.toggle("on", on);
    }
  }

  function drawMap(m) {
    const a = s.facts.assembly;
    const caption = h("p.iso-cap");
    if (!from.asm) {
      const st = status("assemble");
      return fill(mapPanel, h("div.iso-empty",
        h("span", { html: `<svg viewBox="0 0 120 120" width="120" height="120" aria-hidden="true"><circle class="iso-empty-ring" cx="60" cy="60" r="44"/></svg>` }),
        h("p", st === "running" || st === "queued" ? "Assembling. The genome map appears here when it is done."
          : "The genome map appears here once there is an assembly: its contigs, the genes on each strand, GC skew, and where any resistance genes sit.")));
    }
    if (!m.asm) {
      const reading = data.asm === undefined;
      return fill(mapPanel, h("h3.iso-h.iso-map-h", "Genome map"),
        h("div.iso-map-svg", { html: placeholderSvg(a, reading ? "Reading the assembly…" : "Could not read the assembly") }));
    }
    const frag = m.contigs.length > FRAGMENTED;
    const parts = [!frag && m.genes ? "Genes on each strand" : "", !frag && m.skew ? "GC skew" : "", m.hits?.some((x) => x.chr) ? "where the resistance sits" : ""].filter(Boolean);
    const and = (l) => (l.length < 2 ? l.join("") : `${l.slice(0, -1).join(", ")} and ${l[l.length - 1]}`);
    const title = frag ? `${num(m.contigs.length)} contigs by size${m.hits?.some((x) => x.chr) ? ", and where the resistance sits" : ""}`
      : parts.length ? and(parts) : "Genome map";
    if (!frag && !m.genes && has("annotate")) caption.textContent = status("annotate") === "running" ? "Annotating: the genes on each strand appear when it is done." : "The genes on each strand appear once Annotation has run.";
    if (frag) caption.textContent = "A fragmented assembly: each arc is a contig, longest first. Small contigs are joined in the dashed stretch.";
    fill(mapPanel, h("h3.iso-h.iso-map-h", title[0].toUpperCase() + title.slice(1)),
      h("div.iso-map-svg", { html: frag ? fragmentedSvg(m) : ringSvg(m), onclick: pick, onkeydown: pickKey }),
      caption.textContent ? caption : null);
  }

  function placeholderSvg(a, note) {
    return `<svg viewBox="0 0 600 470" width="100%" aria-hidden="true"><circle class="iso-backbone" cx="300" cy="236" r="186"/>`
      + (a ? `<text class="iso-mid" x="300" y="240" text-anchor="middle">${esc(bp(a.total))}</text>` : "")
      + `<text class="iso-mid-sub" x="300" y="266" text-anchor="middle">${esc(note)}</text></svg>`;
  }

  /** Markers for the hits on a ring: dots at their places, leaders out to spread labels. */
  function markers(m, cx, cy, R, list, angleOf, { labels = true, dot = 5 } = {}) {
    if (!list.length) return "";
    const ang = list.map(angleOf);
    const LR = R + 24;
    const lab = labels ? spreadAngles(ang, 15 / LR) : ang;
    const P = (r, t) => [cx + r * Math.sin(t), cy - r * Math.cos(t)];
    let s = "";
    list.forEach((x, i) => {
      const c = classColour(x.cls);
      const label = x.kind === "mutation" ? x.gene.replace(/_/g, " ") : x.gene;
      const [dx, dy] = P(R, ang[i]);
      s += `<g class="iso-mk" data-k="${esc(x.k)}" tabindex="0" role="button" aria-label="${esc(`${label}, ${x.cls}, ${x.chr} ${num(x.start + 1)}`)}">`;
      if (labels && i < 30) {
        const [ex, ey] = P(R + 10, ang[i]), [lx, ly] = P(R + 18, lab[i]), [tx, ty] = P(LR, lab[i]);
        const sin = Math.sin(lab[i]);
        const anchor = sin > 0.12 ? "start" : sin < -0.12 ? "end" : "middle";
        s += `<path d="M${dx.toFixed(1)} ${dy.toFixed(1)}L${ex.toFixed(1)} ${ey.toFixed(1)}L${lx.toFixed(1)} ${ly.toFixed(1)}" stroke="${c}" stroke-width="1.5" fill="none"/>`;
        s += `<text class="iso-mk-t" x="${tx.toFixed(1)}" y="${(ty + 4 + (anchor === "middle" ? (Math.cos(lab[i]) > 0 ? -4 : 6) : 0)).toFixed(1)}" text-anchor="${anchor}" fill="${c}">${esc(label)}</text>`;
      }
      s += `<circle class="iso-mk-focus" cx="${dx.toFixed(1)}" cy="${dy.toFixed(1)}" r="${dot + 4}"/>`;
      s += `<circle class="iso-mk-dot" cx="${dx.toFixed(1)}" cy="${dy.toFixed(1)}" r="${dot}" fill="${c}"/>`;
      s += `<title>${esc(`${label} (${x.cls}): ${x.chr}:${num(x.start + 1)}-${num(x.end)}`)}</title></g>`;
    });
    return s;
  }

  function ringSvg(m) {
    const main = m.contigs[0];
    const others = m.contigs.slice(1);
    const shown = others.slice(0, SMALL_RINGS);
    const W = 600, cx = 300, cy = 236, R = 186;
    const H = shown.length ? 620 : 470;
    let s = `<svg viewBox="0 0 ${W} ${H}" width="100%">`;
    s += `<circle class="iso-backbone" cx="${cx}" cy="${cy}" r="${R}"/>`;
    // genes on each strand: how much of each of 720 stretches they cover, in four shades
    const genes = m.genes?.get(main.name);
    if (genes?.length) {
      const d = geneDensity(genes, main.length, 720);
      for (const [arr, r, cls] of [[d.plus, R - 14, "iso-plus"], [d.minus, R - 29, "iso-minus"]]) {
        const lv = ["", "", "", ""];
        for (let i = 0; i < arr.length; i++) {
          if (arr[i] <= 0.02) continue;
          const t0 = (i / arr.length) * TAU, t1 = ((i + 1) / arr.length) * TAU;
          lv[Math.min(3, Math.floor(arr[i] * 4))] += arcPath(cx, cy, r, t0, t1 + 0.0005);
        }
        lv.forEach((p, i) => { if (p) s += `<path class="${cls}" d="${p}" stroke-width="11" opacity="${(0.3 + i * 0.23).toFixed(2)}"/>`; });
      }
    }
    // GC skew, around a quiet base line
    if (m.skew && m.skew.contig === main.name && m.skew.values.length > 8) {
      const v = m.skew.values, base = R - 62, amp = 20;
      const max = Math.max(1e-6, ...v.map(Math.abs));
      let p = "";
      v.forEach((x, i) => {
        const t = ((i + 0.5) / v.length) * TAU, r = base + (x / max) * amp;
        p += `${i ? "L" : "M"}${(cx + r * Math.sin(t)).toFixed(1)} ${(cy - r * Math.cos(t)).toFixed(1)}`;
      });
      s += `<circle class="iso-skew-base" cx="${cx}" cy="${cy}" r="${base}"/><path class="iso-skew" d="${p}Z"/>`;
    }
    // the middle: size, and what it is when that is known
    const pl = m.place(main.name);
    const what = pl.plasmid ? "plasmid" : pl.chromosome && m.contigs.length > 1 ? "chromosome" : shortContig(main.name);
    s += `<text class="iso-mid" x="${cx}" y="${cy + 4}" text-anchor="middle">${esc(bp(main.length))}</text>`;
    s += `<text class="iso-mid-sub" x="${cx}" y="${cy + 30}" text-anchor="middle">${esc([what, m.circular(main.name) ? "circular" : ""].filter(Boolean).join(" · "))}</text>`;
    if (m.contigs.length > 1 && what !== shortContig(main.name)) s += `<text class="iso-mid-sub iso-mono" x="${cx}" y="${cy + 50}" text-anchor="middle">${esc(shortContig(main.name))}</text>`;
    const hits = m.hits || [];
    s += markers(m, cx, cy, R, hits.filter((x) => x.chr === main.name), (x) => (((x.start + x.end) / 2) / main.length) * TAU);
    // the other contigs as small rings, sized by length
    if (shown.length) {
      const maxLen = shown[0].length;
      const slot = W / shown.length;
      const y = H - 100;
      shown.forEach((c, i) => {
        const r = Math.max(14, 44 * Math.sqrt(c.length / maxLen));
        const x = slot * (i + 0.5);
        const p = m.place(c.name);
        s += `<g><title>${esc(`${c.name}: ${num(c.length)} bp${p.plasmid ? ", plasmid" : ""}${m.circular(c.name) ? ", circular" : ""}`)}</title>`;
        s += `<circle class="iso-small${p.plasmid ? " pl" : ""}" cx="${x.toFixed(1)}" cy="${y}" r="${r.toFixed(1)}"/></g>`;
        const name = shortContig(c.name);
        s += `<text class="iso-small-t iso-mono" x="${x.toFixed(1)}" y="${y + 66}" text-anchor="middle">${esc(name.length > 14 ? name.slice(0, 13) + "…" : name)}</text>`;
        s += `<text class="iso-small-t" x="${x.toFixed(1)}" y="${y + 84}" text-anchor="middle">${esc([bp(c.length), p.plasmid ? "plasmid" : "", m.circular(c.name) ? "circular" : ""].filter(Boolean).join(" · "))}</text>`;
        s += markers(m, x, y, r, hits.filter((h) => h.chr === c.name), (h) => (((h.start + h.end) / 2) / c.length) * TAU, { labels: false, dot: 4.5 });
      });
      if (others.length > shown.length) {
        const rest = others.slice(shown.length);
        s += `<text class="iso-small-t" x="${W - 6}" y="${H - 4}" text-anchor="end">${esc(`and ${plural(rest.length, "smaller contig")}, ${bp(rest.reduce((t, c) => t + c.length, 0))}`)}</text>`;
      }
    }
    return s + `</svg>`;
  }

  function fragmentedSvg(m) {
    const W = 600, H = 470, cx = 300, cy = 236, R = 186;
    const { offsets, total } = ringOffsets(m.contigs);
    let s = `<svg viewBox="0 0 ${W} ${H}" width="100%">`;
    let at = 0, restFrom = null;
    const gap = 0.006;
    for (const c of m.contigs) {
      const t0 = (at / total) * TAU, t1 = ((at + c.length) / total) * TAU;
      if (c.length / total >= 0.004) s += `<path class="iso-seg" d="${arcPath(cx, cy, R - 10, t0 + gap / 2, Math.max(t0 + gap, t1 - gap / 2))}"><title>${esc(`${c.name}: ${num(c.length)} bp`)}</title></path>`;
      else if (restFrom == null) restFrom = t0;
      at += c.length;
    }
    if (restFrom != null && TAU - restFrom > 0.01) s += `<path class="iso-seg rest" d="${arcPath(cx, cy, R - 10, restFrom + gap / 2, TAU - gap / 2)}"/>`;
    s += `<text class="iso-mid" x="${cx}" y="${cy + 4}" text-anchor="middle">${esc(bp(total))}</text>`;
    s += `<text class="iso-mid-sub" x="${cx}" y="${cy + 30}" text-anchor="middle">${esc(`${num(m.contigs.length)} contigs`)}</text>`;
    const hits = (m.hits || []).filter((x) => x.chr && offsets.has(x.chr));
    s += markers(m, cx, cy, R - 10, hits, (x) => ((offsets.get(x.chr) + (x.start + x.end) / 2) / total) * TAU);
    return s + `</svg>`;
  }

  update();
  return { el, update };
}
