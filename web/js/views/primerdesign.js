// Designing primers, for the jobs Primer3 is not the right shape for.
//
// The primer pane of the sequence editor asks Primer3 for the best pair around one
// region, and that is still the place for one careful design. This is the other half:
// a pair picked in the page against settings you can see, forty targets at once, a walk
// along a plasmid, a degenerate primer for a family. The picking is lib/primerplan.js
// and the chemistry lib/tm.js (nearest-neighbour, SantaLucia 1998, the parameters
// Primer3 is run with here); nothing is invented.
//
// What comes out goes into the primer book, which is the library, so every primer is then
// searched, exported and archived with everything else, and the book's own "Where do they
// bind?" works on it.
import { h, fill, bp, toast, pref, plural, download } from "../ui/dom.js";
import { dialog } from "../ui/overlay.js";
import { app } from "../ui/ctx.js";
import * as library from "../core/library.js";
import { dataTable } from "../ui/table.js";
import { PICK_DEFAULTS, QPCR_DEFAULTS, pickPair, sequencingWalk, batchDesign,
  degenerateFrom, orderCsv } from "../lib/primerplan.js";
import { profile, CONDITIONS } from "../lib/tm.js";
import { oligo } from "../lib/clonedesign.js";
import { OLIGO_TYPE } from "../lib/oligos.js";
import { inSilicoPcr } from "../browser/primers.js";

const fx = (v, d = 1) => (typeof v === "number" && isFinite(v) ? v.toFixed(d) : "—");
/** More targets than this in one batch keeps a page waiting for minutes. */
const MAX_BATCH = 24;

const MODES = {
  pair: { label: "A pair", note: "One pair of primers around a piece of a sequence." },
  qpcr: { label: "qPCR", note: "The same, with a short product and a narrow window of melting temperatures." },
  batch: { label: "Many targets", note: "One pair for each of several sequences, as a table to order from." },
  walk: { label: "Sequencing walk", note: "Primers spaced along a long piece, so the reads overlap and cover it." },
  degenerate: { label: "Degenerate", note: "One primer that sits on several sequences, ambiguous where they differ." },
};

const SETTINGS = [
  ["tmOpt", "Melting temperature to aim for (°C)", 40, 80],
  ["tmMin", "Coolest allowed (°C)", 40, 80],
  ["tmMax", "Hottest allowed (°C)", 40, 80],
  ["sizeMin", "Shortest primer", 14, 36],
  ["sizeMax", "Longest primer", 14, 40],
  ["productMin", "Shortest product", 50, 20000],
  ["productMax", "Longest product", 60, 20000],
];
const CONDITION_FIELDS = [
  ["saltMono", "Monovalent salt (mM)", 1, 1000],
  ["saltDiv", "Magnesium (mM)", 0, 20],
  ["dntp", "dNTPs (mM)", 0, 10],
  ["dnaConc", "Oligo concentration (nM)", 1, 2000],
];

/**
 * The dialog. `rec` and `region` seed it from wherever it was opened (the primer book
 * opens it with nothing; the sequence editor could open it on a selection).
 */
export function primerDesignDialog({ rec = null, region = null, folder = "Primers" } = {}) {
  let mode = pref.get("primer.plan.mode", "pair");
  let opts = { ...PICK_DEFAULTS, productMin: 100, productMax: 1000, numReturn: 3, ...CONDITIONS,
    ...pref.get("primer.plan", {}) };
  let target = rec ? { row: null, rec } : null;       // the sequence worked on
  let targetRegion = region;
  let many = [];                // rows chosen for a batch or a degenerate primer
  let walk = { spacing: 500, readLength: 800, bothStrands: false };
  let tails = { forward: "", reverse: "" };
  let result = null;            // what the last run gave
  let problem = "";
  let busy = "";
  let specificity = null;

  const seg = h("div.seg", { role: "group", "aria-label": "What to design" });
  const note = h("p.step-sub");
  const pickHost = h("div.pd-pick");
  const optionHost = h("details.pd-settings");
  const outHost = h("div.pd-out");
  const body = h("div.pd", h("div.pd-head", seg, note), pickHost, optionHost, outHost);

  const d = dialog({ title: "Design primers", wide: true, cls: "pd-dialog", body, buttons: [
    { label: "Close", primary: true },
  ] });

  // --- what is being designed for ---------------------------------------------------------
  function renderSeg() {
    fill(seg, Object.entries(MODES).map(([k, m]) => h("button", { type: "button", "aria-pressed": String(mode === k),
      onclick: () => { mode = k; pref.set("primer.plan.mode", k); result = null; problem = ""; specificity = null; render(); } }, m.label)));
    fill(note, MODES[mode].note);
  }

  const dnaRows = () => library.sequences.filter((s) => s.type !== "protein" && s.type !== OLIGO_TYPE);

  // A menu cannot be shown over a modal dialog (it is in the top layer), so the choosing
  // here is done with plain selects.
  async function chooseOne(id) {
    const row = library.sequences.find((s) => s.id === id);
    target = row ? { row, rec: await library.fullSequence(row) } : null;
    targetRegion = null;
    result = null;
    specificity = null;
    render();
  }

  function renderPick() {
    if (mode === "batch" || mode === "degenerate") {
      const list = dnaRows();
      const limit = mode === "batch" ? MAX_BATCH : 12;
      fill(pickHost,
        h("div.pd-row", h("span.label", mode === "batch" ? "Targets" : "The sequences the primer must sit on"),
          h("span.muted", `${plural(many.length, "chosen")} of ${list.length}`)),
        h("div.pd-list", list.slice(0, 200).map((s) => h("label.check-row",
          h("input", { type: "checkbox", checked: many.includes(s.id),
            onchange: (e) => {
              many = e.target.checked ? [...many, s.id] : many.filter((x) => x !== s.id);
              if (many.length > limit) { many = many.slice(0, limit); toast(`${limit} at a time is as many as this will do in one go.`); }
              result = null;
              letters().then(render, render);
            } }),
          h("div", h("span.label", s.name), h("p.hint", bp(s.length)))))),
        mode === "degenerate"
          ? h("p.hint", "The sequences are read from their starts, so align them first, or give pieces that already line up.")
          : null,
        runRow(mode === "batch" ? "Design them" : "Build the primer"));
      return;
    }
    const list = dnaRows();
    const chooser = h("select", { "aria-label": "The sequence", onchange: (e) => chooseOne(e.target.value) },
      h("option", { value: "", selected: !target }, list.length ? "choose…" : "the library has no DNA sequences"),
      list.map((s) => h("option", { value: s.id, selected: target?.row?.id === s.id }, `${s.name} · ${bp(s.length)}`)));
    const feats = target ? (target.rec.features || []) : [];
    const feature = feats.length
      ? h("select", { "aria-label": "The part the product must contain",
        onchange: (e) => {
          const f = feats[Number(e.target.value)];
          targetRegion = f ? { start: Math.min(f.start, f.end), end: Math.max(f.start, f.end) } : null;
          result = null;
          render();
        } },
      h("option", { value: "", selected: !targetRegion }, "the whole sequence"),
      feats.slice(0, 200).map((f, i) => h("option", { value: String(i),
        selected: !!targetRegion && targetRegion.start === Math.min(f.start, f.end) && targetRegion.end === Math.max(f.start, f.end) },
      `${f.name} · ${bp(Math.abs(f.end - f.start))}`)))
      : null;
    fill(pickHost,
      h("div.pd-row", h("span.label", mode === "walk" ? "The piece to read" : "The sequence"), chooser,
        feature ? h("span.label", "Around") : null, feature),
      mode === "walk" ? walkFields() : tailFields(),
      runRow(mode === "walk" ? "Lay out the walk" : "Pick the primers"));
  }

  const number = (value, min, max, set) => h("input", { type: "number", min: String(min), max: String(max), value: String(value),
    onchange: (e) => { set(Math.max(min, Math.min(max, Number(e.target.value) || min))); result = null; render(); } });

  const walkFields = () => h("div.pd-fields",
    h("label.field", h("span.label", "Between primers (bases)"), number(walk.spacing, 50, 5000, (v) => { walk.spacing = v; })),
    h("label.field", h("span.label", "Bases a read gives"), number(walk.readLength, 100, 2000, (v) => { walk.readLength = v; })),
    h("label.check-row", h("input", { type: "checkbox", checked: walk.bothStrands,
      onchange: (e) => { walk.bothStrands = e.target.checked; result = null; render(); } }),
    h("div", h("span.label", "Read both strands"), h("p.hint", "Twice the primers, and every base read twice."))));

  const tailFields = () => h("details.pd-tails", h("summary", "Tails"),
    h("p.hint", "Anything typed here goes on the 5' end of the primer: a restriction site, an overlap, a promoter. "
      + "The primer then has two melting temperatures, and the one that matters in the first rounds is the annealing part."),
    h("div.pd-fields",
      h("label.field", h("span.label", "Forward tail"), h("input", { type: "text", spellcheck: false, value: tails.forward,
        oninput: (e) => { tails.forward = e.target.value.toUpperCase().replace(/[^ACGT]/g, ""); } })),
      h("label.field", h("span.label", "Reverse tail"), h("input", { type: "text", spellcheck: false, value: tails.reverse,
        oninput: (e) => { tails.reverse = e.target.value.toUpperCase().replace(/[^ACGT]/g, ""); } }))));

  const runRow = (label) => h("div.pd-run",
    h("button.btn.primary", { type: "button", disabled: !!busy, onclick: run }, busy ? "Working…" : label),
    busy ? h("p.step-sub", busy) : null,
    problem ? h("p.clone-problem", problem) : null);

  // --- the settings ------------------------------------------------------------------------
  function renderSettings() {
    const live = mode === "qpcr" ? { ...QPCR_DEFAULTS, ...conditionsOf() } : opts;
    fill(optionHost,
      h("summary", "Settings"),
      mode === "qpcr" ? h("p.hint", "qPCR settings are fixed: a product of 70 to 200 bases and primers between 58 and 63 °C.") : null,
      h("div.pd-fields", SETTINGS.map(([key, label, min, max]) => h("label.field", h("span.label", label),
        h("input", { type: "number", min: String(min), max: String(max), value: String(live[key] ?? ""), disabled: mode === "qpcr",
          onchange: (e) => { opts = { ...opts, [key]: Math.max(min, Math.min(max, Number(e.target.value) || min)) }; save(); result = null; render(); } })))),
      h("div.pd-row", h("span.label", "The reaction")),
      h("div.pd-fields", CONDITION_FIELDS.map(([key, label, min, max]) => h("label.field", h("span.label", label),
        h("input", { type: "number", min: String(min), max: String(max), step: "0.1", value: String(opts[key] ?? ""),
          onchange: (e) => { opts = { ...opts, [key]: Math.max(min, Math.min(max, Number(e.target.value))) }; save(); result = null; render(); } })))),
      h("p.hint", "Melting temperatures are nearest-neighbour sums worked out in the page, with the salt and magnesium "
        + "above folded into an equivalent sodium concentration (SantaLucia 1998; von Ahsen 2001). "
        + "The same parameters Primer3 is run with here. See Licences and references."));
  }
  const conditionsOf = () => ({ saltMono: opts.saltMono, saltDiv: opts.saltDiv, dntp: opts.dntp, dnaConc: opts.dnaConc });
  const settingsNow = () => (mode === "qpcr" ? { ...QPCR_DEFAULTS, ...conditionsOf() } : opts);
  function save() {
    const keep = {};
    for (const [k] of [...SETTINGS, ...CONDITION_FIELDS]) keep[k] = opts[k];
    pref.set("primer.plan", keep);
  }

  // --- running -----------------------------------------------------------------------------
  function run() {
    problem = "";
    result = null;
    specificity = null;
    busy = "Working through the candidates…";
    render();
    // let the dialog paint before the sums start: a long sequence takes a moment
    setTimeout(() => {
      try {
        const o = settingsNow();
        if (mode === "pair" || mode === "qpcr") {
          if (!target) throw new Error("Choose a sequence first.");
          const r = targetRegion || { start: 0, end: target.rec.seq.length };
          const out = pickPair(target.rec, r, o);
          if (!out.pairs.length) throw new Error(out.why || "Nothing met these settings.");
          result = { kind: "pair", pairs: out.pairs };
        } else if (mode === "walk") {
          if (!target) throw new Error("Choose a sequence first.");
          const r = targetRegion || { start: 0, end: target.rec.seq.length };
          result = { kind: "walk", ...sequencingWalk(target.rec, { ...o, start: r.start, end: r.end,
            spacing: walk.spacing, readLength: walk.readLength, bothStrands: walk.bothStrands,
            prefix: target.rec.name }), span: r };
        } else if (mode === "batch") {
          if (!many.length) throw new Error("Choose the sequences to design for.");
          const targets = many.filter((id) => cache.has(id)).map((id) => ({ name: cache.get(id).name, rec: cache.get(id) }));
          if (!targets.length) throw new Error("The sequences are still being read. Try again in a moment.");
          result = { kind: "batch", rows: batchDesign(targets, o) };
        } else {
          if (many.filter((id) => cache.has(id)).length < 2) throw new Error("A degenerate primer needs at least two sequences.");
          const rows = many.filter((id) => cache.has(id)).map((id) => cache.get(id).seq.slice(0, Math.max(o.sizeMax, 30)));
          result = { kind: "degenerate", ...degenerateFrom(rows, { maxDegeneracy: 256 }) };
        }
      } catch (err) {
        problem = String(err.message || err);
      }
      busy = "";
      render();
    }, 20);
  }

  // the letters of everything that might be designed for, fetched once
  const cache = new Map();
  async function letters() {
    for (const id of many) {
      if (cache.has(id)) continue;
      const row = library.sequences.find((s) => s.id === id);
      if (row) cache.set(id, await library.fullSequence(row));
    }
  }

  // --- what came out -------------------------------------------------------------------------
  function renderOut() {
    if (busy) return fill(outHost, h("p.step-sub", busy));
    if (!result) return fill(outHost, h("p.muted", "Nothing designed yet."));
    if (result.kind === "pair") return pairOut();
    if (result.kind === "walk") return walkOut();
    if (result.kind === "batch") return batchOut();
    return degenerateOut();
  }

  function primerCell(seq, tail) {
    const p = oligo(tail || "", seq, conditionsOf());
    return h("div.pd-oligo", h("code", p.seq),
      h("small", `${p.length} bases · ${p.gc.toFixed(0)}% GC · ` + (tail
        ? `anneal ${fx(p.annealTm)} °C · whole ${fx(p.fullTm)} °C`
        : `Tm ${fx(p.fullTm)} °C`)
      + ` · hairpin ${fx(p.hairpin?.dG)} · self-dimer ${fx(p.selfDimer?.dG)} kcal/mol`));
  }

  function pairOut() {
    fill(outHost,
      h("div.pd-row", h("span.label", plural(result.pairs.length, "pair")),
        h("button.btn.mini", { type: "button", onclick: () => download("primer-order.csv", orderCsv(pairRows(0), conditionsOf())) }, "Order sheet"),
        h("button.btn.mini", { type: "button", onclick: checkSpecificity }, "Where would they bind?")),
      result.pairs.map((p, i) => h("div.pd-pair",
        h("div.pd-pair-head", h("span.label", `Product ${p.productSize.toLocaleString()} bp`),
          h("span.muted", `at ${(p.left.start + 1).toLocaleString()}–${p.right.end.toLocaleString()} · `
            + `cross-dimer ${fx(p.crossDimer)} kcal/mol`),
          h("button.btn.mini", { type: "button", onclick: () => savePair(i) }, "Add to the primer book")),
        h("div.pd-pair-body",
          h("div", h("span.label", "Forward"), primerCell(p.left.seq, tails.forward)),
          h("div", h("span.label", "Reverse"), primerCell(p.right.seq, tails.reverse))),
        [...p.left.why, ...p.right.why].length
          ? h("p.se-note", `Worth knowing: ${[...new Set([...p.left.why, ...p.right.why])].join("; ")}.`) : null)),
      specificity ? h("div.pd-spec", h("span.label", "Across the library"),
        h("p.se-note", specificity)) : null,
      h("p.hint", "Hairpins and dimers here are a stacked-pair search with a loop penalty, not Primer3's full "
        + "thermodynamic alignment. They rank structures; the primer book's melting temperatures come from Primer3 itself."));
  }

  const pairRows = (i) => {
    const p = result.pairs[i];
    const name = (target?.rec.name || "primer");
    return [{ name: `${name} F`, seq: tails.forward + p.left.seq, note: `forward, product ${p.productSize} bp` },
      { name: `${name} R`, seq: tails.reverse + p.right.seq, note: `reverse, product ${p.productSize} bp` }];
  };

  async function checkSpecificity() {
    const p = result.pairs[0];
    const primers = [{ name: "forward", seq: p.left.seq }, { name: "reverse", seq: p.right.seq }];
    busy = "Looking for every place these two bind…";
    render();
    try {
      const contigs = [];
      let total = 0;
      for (const row of dnaRows()) {
        if (total + row.length > 20e6) break;
        total += row.length;
        const full = cache.get(row.id) || await library.fullSequence(row);
        cache.set(row.id, full);
        contigs.push({ name: row.name, seq: full.seq });
      }
      const out = inSilicoPcr(contigs, primers, { mismatches: 2, exact3: 3, minSize: 30, maxSize: 10000 });
      const f = out.sites.filter((s) => s.primer === "forward").length;
      const r = out.sites.filter((s) => s.primer === "reverse").length;
      specificity = `The first pair, across ${plural(contigs.length, "sequence")}: the forward primer binds in ${plural(f, "place")}, `
        + `the reverse in ${plural(r, "place")}, and the two together would make ${plural(out.products.length, "product")} `
        + "between 30 bp and 10 kb (at most two mismatches, none in the last three bases).";
    } catch (err) {
      specificity = String(err.message || err);
    }
    busy = "";
    render();
  }

  function walkOut() {
    const host = h("div.pd-table");
    fill(outHost,
      h("div.pd-row", h("span.label", `${plural(result.primers.length, "primer")} · `
        + `${Math.round((100 * result.covered) / Math.max(1, result.span.end - result.span.start))}% read`),
        h("button.btn.mini", { type: "button", onclick: () => download("walk-order.csv", orderCsv(walkRows(), conditionsOf())) }, "Order sheet"),
        h("button.btn.mini", { type: "button", onclick: () => saveRows(walkRows(), "add a sequencing walk") }, "Add to the primer book")),
      host,
      result.gaps.length
        ? h("div.pd-spec", h("p.se-note", `No read reaches ${result.gaps.map((g) => `${(g.start + 1).toLocaleString()}–${g.end.toLocaleString()}`).join(", ")}. `
          + "A closer spacing, or a primer placed by hand, covers them.")) : null);
    dataTable(host, {
      id: "primer-walk",
      columns: [
        { key: "name", label: "Name" },
        { key: "seq", label: "Sequence (5'-3')", value: (r) => r.seq },
        { key: "at", label: "Sits at", num: true, value: (r) => r.start + 1 },
        { key: "strand", label: "Strand", value: (r) => (r.strand === -1 ? "reverse" : "forward") },
        { key: "tm", label: "Tm (°C)", num: true, value: (r) => Number(r.tm.toFixed(1)) },
        { key: "gc", label: "GC (%)", num: true, value: (r) => Math.round(r.gc) },
        { key: "reads", label: "Reads", value: (r) => `${(r.reads.start + 1).toLocaleString()}–${r.reads.end.toLocaleString()}` },
      ],
      rows: result.primers,
      filter: false,
      save: "sequencing-walk.tsv",
      empty: "No primer could be placed with these settings.",
    });
  }
  const walkRows = () => result.primers.map((p) => ({ name: p.name, seq: p.seq,
    note: `reads ${(p.reads.start + 1).toLocaleString()}–${p.reads.end.toLocaleString()} of ${target.rec.name}` }));

  function batchOut() {
    const host = h("div.pd-table");
    const ok = result.rows.filter((r) => r.ok);
    fill(outHost,
      h("div.pd-row", h("span.label", `${plural(ok.length, "target")} designed of ${result.rows.length}`),
        h("button.btn.mini", { type: "button", disabled: !ok.length, onclick: () => download("primer-order.csv", orderCsv(batchRows(), conditionsOf())) }, "Order sheet"),
        h("button.btn.mini", { type: "button", disabled: !ok.length, onclick: () => saveRows(batchRows(), "add designed primers") }, "Add to the primer book")),
      host);
    dataTable(host, {
      id: "primer-batch",
      columns: [
        { key: "name", label: "Target" },
        { key: "forward", label: "Forward", value: (r) => r.forward || "" },
        { key: "reverse", label: "Reverse", value: (r) => r.reverse || "" },
        { key: "ftm", label: "Forward Tm", num: true, value: (r) => (r.ok ? Number(r.forwardTm.toFixed(1)) : null) },
        { key: "rtm", label: "Reverse Tm", num: true, value: (r) => (r.ok ? Number(r.reverseTm.toFixed(1)) : null) },
        { key: "size", label: "Product (bp)", num: true, value: (r) => r.productSize ?? null },
        { key: "why", label: "Worth knowing", value: (r) => (r.ok ? (r.alternatives ? `${r.alternatives} other placings` : "") : r.problem) },
      ],
      rows: result.rows,
      filter: "Filter the targets",
      save: "primer-batch.tsv",
      empty: "Nothing designed.",
    });
  }
  const batchRows = () => result.rows.filter((r) => r.ok).flatMap((r) => [
    { name: `${r.name} F`, seq: r.forward, note: `forward, product ${r.productSize} bp` },
    { name: `${r.name} R`, seq: r.reverse, note: `reverse, product ${r.productSize} bp` }]);

  function degenerateOut() {
    const p = profile(result.seq, conditionsOf());
    fill(outHost,
      h("div.pd-row", h("span.label", "One primer for all of them"),
        h("button.btn.mini", { type: "button", onclick: () => saveRows([{ name: "degenerate primer", seq: result.seq,
          note: `${result.degeneracy} oligos in the mixture` }], "add a degenerate primer") }, "Add to the primer book")),
      h("div.pd-oligo", h("code", result.seq),
        h("small", `${result.seq.length} bases · ${result.degeneracy} different oligos in the mixture · `
          + `melts between ${fx(p.tmMin ?? p.tm)} and ${fx(p.tmMax ?? p.tm)} °C`)),
      h("p.se-note", result.columns.length
        ? `The sequences differ at ${plural(result.columns.length, "position")}: ${result.columns.map((c) => c + 1).join(", ")}.`
        : "The sequences agree everywhere here, so the primer is not degenerate at all."),
      h("p.hint", "An ambiguous base near the 3' end costs more than one further back: most of the mixture will not extend. "
        + "Choose a stretch that agrees in the last few bases."));
  }

  // --- saving ---------------------------------------------------------------------------------
  async function savePair(i) { await saveRows(pairRows(i), "add a primer pair"); }
  async function saveRows(rows, label) {
    if (!rows.length) return toast("Nothing to save.");
    const added = await library.addSequences(rows.map((r) => ({ name: library.nextName(r.name), type: OLIGO_TYPE,
      seq: r.seq, circular: false, description: r.note || "", features: [] })),
    { folder, origin: `designed in the page${target ? ` from ${target.rec.name}` : ""}`, label });
    toast(`${plural(added.length, "primer")} in the primer book`, { label: "Open it", run: () => app.go("#/oligos") }, 12000);
  }

  function render() {
    renderSeg();
    renderPick();
    renderSettings();
    renderOut();
  }
  letters().then(render, render);
  render();
  return d;
}
