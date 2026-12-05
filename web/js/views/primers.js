// The primer pane of the sequence editor: pick primers for a piece of the sequence,
// check primers you already have, and see what they would amplify here.
//
// Primer3 (primer3_core 2.6.1, built to WebAssembly in tools/primer3) does the
// chemistry, exactly as the genome browser uses it: browser/primers.js writes its
// input and reads its output. Nothing here invents a melting temperature.
//
// The one thing this module adds is the window: a plasmid is a circle, so the piece
// you want primers around may run across the origin. The template handed to Primer3
// is the sequence turned so that the piece is whole and in the middle, and the
// positions that come back are turned again to land on the record.
import { h, fill, icon, bp, download, toast, pref, plural } from "../ui/dom.js";
import { menu, dialog, ask } from "../ui/overlay.js";
import { app } from "../ui/ctx.js";
import * as library from "../core/library.js";
import { register as registerTool, run as runTool } from "../engine/tools.js";
import { DESIGN_DEFAULTS, MAX_TEMPLATE, designInput, checkInput, parseBoulder, primerPairs,
  explain, cleanPrimer, pairsToTsv, inSilicoPcr } from "../browser/primers.js";
import { templateFor, placePairs } from "../lib/primer-window.js";
import { pcr } from "../lib/cloning.js";
import { revcomp } from "../browser/seqtools.js";

const fmtPos = (n) => n.toLocaleString();
const fx = (v, d = 1) => (v === null || v === undefined || !isFinite(v) ? "—" : v.toFixed(d));

// --- running Primer3 --------------------------------------------------------------------
let ready = false;
async function primer3(input) {
  if (!ready) { registerTool("primer3_core", "vendor/primer3/primer3_core"); ready = true; }
  const lines = [];
  let res;
  try {
    res = await runTool("primer3_core", [], new TextEncoder().encode(input), { files: [], dirs: [] }, [], (l) => lines.push(l), {}, {});
  } catch (e) {
    throw new Error(`Primer3 could not start (${e.message || e}).`);
  }
  const recs = parseBoulder(new TextDecoder().decode(res.stdout));
  if (!recs.length) throw new Error("Primer3 gave no answer" + (lines.length ? ": " + lines.slice(-2).join(" ") : "."));
  return recs[0];
}

const SETTINGS = [
  ["productMin", "Shortest product", 50, 20000],
  ["productMax", "Longest product", 100, 20000],
  ["tmOpt", "Best melting temperature (°C)", 40, 80],
  ["tmMaxDiff", "Most the two may differ (°C)", 0, 10],
  ["sizeOpt", "Best primer length", 15, 36],
  ["numReturn", "How many pairs", 1, 20],
];

/**
 * The pane. `ctx` is what the editor lends it:
 * `{ rec(), selection(), select(), scrollTo(), apply(), folder, busyChanged }`.
 */
export function primerPane(ctx) {
  const host = h("div.se-primer");
  let opts = { ...DESIGN_DEFAULTS, productMin: 150, productMax: 1000, numReturn: 5, ...pref.get("seq.primer", {}) };
  let mode = pref.get("seq.primerMode", "flank");
  let pairs = [];
  let why = [];
  let busy = "";
  let error = "";
  let checked = null;        // what "Check a primer" found

  const rec = () => ctx.rec();
  function save() { pref.set("seq.primer", opts); }

  async function design() {
    const r = rec();
    const sel = ctx.selection();
    if (!sel.length && mode === "flank") return toast("Select the piece the product has to contain first.");
    const piece = sel.length ? { start: sel.start, length: sel.length } : { start: 0, length: r.seq.length };
    busy = "Picking primers…";
    error = "";
    render();
    try {
      const t = templateFor(r, piece, { ...opts, mode });
      if (t.text.length > MAX_TEMPLATE) throw new Error(`The template would be ${fmtPos(t.text.length)} bases; Primer3 is given at most ${fmtPos(MAX_TEMPLATE)}. Select a smaller piece.`);
      const out = await primer3(designInput(t.text, { ...opts, mode, id: (r.name || "region").replace(/[\s=]+/g, "_"), target: t.target }));
      pairs = placePairs(primerPairs(out, { chr: r.name, tplStart: t.tplStart }), t);
      why = explain(out);
      if (!pairs.length) error = "Primer3 found no pair that meets these settings.";
    } catch (e) {
      pairs = [];
      why = [];
      error = String(e.message || e);
    }
    busy = "";
    render();
  }

  // --- what to do with a pair -------------------------------------------------------------
  const pairMenu = (p) => [
    { label: "Select the product", run: () => { ctx.select(p.left.start, p.right.end > p.left.start ? p.right.end : p.left.start + p.productSize); ctx.scrollTo(p.left.start); } },
    { label: "Add both as features", run: () => addFeatures(p) },
    { label: "Save both to the library…", run: () => savePair(p) },
    { label: "Copy both sequences", run: () => {
      navigator.clipboard?.writeText(`${p.left.seq}\n${p.right.seq}\n`);
      toast("Two primers copied");
    } },
    "-",
    { label: "Make the product as a sequence…", run: () => saveProduct(p) },
  ];

  function addFeatures(p) {
    const r = rec();
    const name = `${r.name} pair ${p.rank}`;
    const mk = (o, strand, tag) => ({ name: `${name} ${tag}`, type: "primer_bind", start: o.start, end: o.end,
      strand, color: "#7b8591", q: { note: `${o.seq} · Tm ${fx(o.tm)} °C · GC ${fx(o.gc)}%` } });
    ctx.apply({ ...r, features: [...(r.features || []), mk(p.left, 1, "F"), mk(p.right, -1, "R")] }, `adding ${name}`);
    toast("Both primers added as features");
  }

  async function savePair(p) {
    const stem = await ask({ title: "Save the primers", label: "Name them after",
      value: library.nextName(`${rec().name} pair ${p.rank}`), action: "Save" });
    if (!stem) return;
    for (const [tag, o] of [["F", p.left], ["R", p.right]]) {
      await library.addSequence({ name: `${stem} ${tag}`, type: "dna", seq: o.seq, circular: false, features: [] },
        { folder: ctx.folder?.(), origin: `primer for ${rec().name}, Tm ${fx(o.tm)} °C` });
    }
    toast(`Saved two primers as ${stem} F and ${stem} R`);
  }

  async function saveProduct(p) {
    const r = rec();
    try {
      const product = pcr(r, p.left.seq, p.right.seq, { name: `${r.name} pair ${p.rank} product` });
      const name = await ask({ title: "Save the product", label: "Name", value: library.nextName(product.name), action: "Save" });
      if (!name) return;
      const saved = await library.addSequence({ ...product, name }, { folder: ctx.folder?.(), origin: `PCR from ${r.name}` });
      toast(`Saved ${bp(product.seq.length)} as ${saved.name}`, { label: "Open it", run: () => app.go(`#/seq/${saved.id}`) });
    } catch (e) { toast(String(e.message || e)); }
  }

  // --- checking a primer you already have -------------------------------------------------
  async function checkPrimers(fwdText, revText) {
    busy = "Checking…";
    render();
    try {
      const fwd = fwdText ? cleanPrimer(fwdText, "forward primer") : "";
      const rev = revText ? cleanPrimer(revText, "reverse primer") : "";
      if (!fwd && !rev) throw new Error("Type a primer first.");
      const out = await primer3(checkInput(fwd, rev));
      const got = primerPairs(out, { chr: rec().name, tplStart: 0 });
      // check_primers reports the oligos whether or not they pair up
      const one = (side, seq) => {
        if (!seq) return null;
        const p = `PRIMER_${side}_0`;
        return { seq, tm: Number(out[p + "_TM"]), gc: Number(out[p + "_GC_PERCENT"]),
          selfAny: Number(out[p + "_SELF_ANY_TH"] ?? out[p + "_SELF_ANY"]),
          selfEnd: Number(out[p + "_SELF_END_TH"] ?? out[p + "_SELF_END"]),
          hairpin: Number(out[p + "_HAIRPIN_TH"]), problems: out[p + "_PROBLEMS"] || "" };
      };
      const r = rec();
      const binding = inSilicoPcr([{ name: r.name, seq: r.seq }],
        [fwd && { name: "forward", seq: fwd }, rev && { name: "reverse", seq: rev }].filter(Boolean),
        { mismatches: 2, exact3: 3, minSize: 30, maxSize: Math.max(20000, r.seq.length) });
      let product = null;
      if (fwd && rev) {
        try { product = pcr(r, fwd, rev); } catch (e) { product = { error: String(e.message || e) }; }
      }
      checked = { fwd: one("LEFT", fwd), rev: one("RIGHT", rev),
        pair: got[0] || null, complAny: Number(out.PRIMER_PAIR_0_COMPL_ANY_TH ?? out.PRIMER_PAIR_0_COMPL_ANY),
        complEnd: Number(out.PRIMER_PAIR_0_COMPL_END_TH ?? out.PRIMER_PAIR_0_COMPL_END),
        sites: binding.sites, products: binding.products, product, why: explain(out) };
      error = "";
    } catch (e) {
      checked = null;
      error = String(e.message || e);
    }
    busy = "";
    render();
  }

  function checkDialog() {
    const sel = ctx.selection();
    const picked = sel.length && sel.length <= 60 ? ctx.selectedSeq() : "";
    const fwd = h("input", { type: "text", spellcheck: false, value: picked, placeholder: "ACGT… (5' to 3')" });
    const rev = h("input", { type: "text", spellcheck: false, placeholder: "ACGT… (5' to 3')" });
    const fromLibrary = library.sequences.filter((s) => s.type !== "protein" && s.length >= 10 && s.length <= 60);
    const pick = (into) => menu(app.lastPoint || { x: 240, y: 200 }, fromLibrary.length
      ? fromLibrary.slice(0, 40).map((s) => ({ label: s.name, hint: `${s.length} bases`, run: async () => {
        into.value = (await library.fullSequence(s)).seq;
      } }))
      : [{ label: "No short sequence in the library", disabled: true, run() {} }]);
    dialog({ title: "Check a primer", body: h("div.form-rows",
      h("label.field", h("span.label", "Forward primer"), h("div.se-find-row", fwd,
        h("button.btn.quiet", { type: "button", onclick: () => pick(fwd) }, "From the library"))),
      h("label.field", h("span.label", "Reverse primer (optional)"), h("div.se-find-row", rev,
        h("button.btn.quiet", { type: "button", onclick: () => pick(rev) }, "From the library"))),
      h("p.hint", "Primer3 gives the melting temperature, GC, hairpin and dimers; the binding sites are found on this sequence, allowing two mismatches but none in the last three bases.")),
    buttons: [{ label: "Cancel" }, { label: "Check", primary: true, run: () => { checkPrimers(fwd.value, rev.value); } }] });
  }

  // --- drawing ----------------------------------------------------------------------------
  function optionFields() {
    return h("div.form-grid.se-primer-opts", SETTINGS.map(([key, label, min, max]) => {
      const input = h("input", { type: "number", min, max, value: String(opts[key]) });
      input.addEventListener("change", () => {
        const v = Number(input.value);
        if (isFinite(v)) { opts = { ...opts, [key]: Math.min(max, Math.max(min, v)) }; save(); }
        input.value = String(opts[key]);
      });
      return h("label.field", h("span.label", label), input);
    }));
  }

  function pairCard(p) {
    const row = (tag, o, strand) => h("div.se-primer-row",
      h("span.se-primer-tag", tag),
      h("span.mono.se-primer-seq", o.seq),
      h("span.se-primer-meta", `${fmtPos(o.start + 1)}–${fmtPos(o.end)} ${strand} · ${o.len} nt · Tm ${fx(o.tm)} °C · GC ${fx(o.gc)}% · hairpin ${fx(o.hairpin)}`));
    return h("div.se-primer-pair",
      h("div.se-pane-head",
        h("span.label", `Pair ${p.rank} · ${bp(p.productSize ?? 0)} product`),
        h("button.icon-btn.mini", { type: "button", "aria-label": `What to do with pair ${p.rank}`,
          onclick: (e) => menu(e.currentTarget, pairMenu(p)) }, icon("gear"))),
      row("F", p.left, "→"), row("R", p.right, "←"),
      p.internal ? row("Probe", p.internal, "→") : null,
      h("div.se-primer-meta.se-primer-pairmeta",
        `product Tm ${fx(p.productTm)} °C · pair dimer ${fx(p.complAny)} / 3' ${fx(p.complEnd)} · penalty ${fx(p.penalty, 2)}`));
  }

  function checkedBlock() {
    if (!checked) return null;
    const line = (tag, o) => (o ? h("div.se-primer-row", h("span.se-primer-tag", tag), h("span.mono.se-primer-seq", o.seq),
      h("span.se-primer-meta", `${o.seq.length} nt · Tm ${fx(o.tm)} °C · GC ${fx(o.gc)}% · hairpin ${fx(o.hairpin)} · self ${fx(o.selfAny)} / 3' ${fx(o.selfEnd)}`
        + (o.problems ? ` · ${o.problems}` : ""))) : null);
    const r = rec();
    const sites = checked.sites;
    const products = checked.products;
    return h("div.se-primer-checked",
      h("div.se-pane-head", h("span.label", "The primers you gave"),
        h("button.btn.mini", { type: "button", onclick: () => { checked = null; render(); } }, "Clear")),
      line("F", checked.fwd), line("R", checked.rev),
      checked.fwd && checked.rev
        ? h("p.se-primer-meta", `pair dimer ${fx(checked.complAny)} / 3' ${fx(checked.complEnd)}`) : null,
      h("p.muted.se-note", sites.length
        ? `${plural(sites.length, "binding site")} on ${r.name}${products.length ? `, ${plural(products.length, "product")}` : ", no product"}.`
        : `Neither primer binds ${r.name} (two mismatches allowed, none in the last three bases).`),
      products.length ? h("table.mini-table",
        h("thead", h("tr", h("th", "Product"), h("th.num", "Size"), h("th", "From"), h("th.num", "Mismatches"))),
        h("tbody", products.slice(0, 20).map((x, i) => h("tr", { onclick: () => { ctx.select(x.start, x.end); ctx.scrollTo(x.start); } },
          h("td", `${i + 1}`), h("td.num", bp(x.size)), h("td.mono", `${fmtPos(x.start + 1)}–${fmtPos(x.end)}`),
          h("td.num", String(x.forwardMismatches + x.reverseMismatches)))))) : null,
      checked.product?.seq
        ? h("div.se-pane-head", h("span.label", `One clean product, ${bp(checked.product.seq.length)}`),
          h("button.btn.mini", { type: "button", onclick: async () => {
            const name = await ask({ title: "Save the product", label: "Name", value: library.nextName(checked.product.name), action: "Save" });
            if (!name) return;
            const saved = await library.addSequence({ ...checked.product, name }, { folder: ctx.folder?.(), origin: `PCR from ${r.name}` });
            toast(`Saved ${saved.name}`, { label: "Open it", run: () => app.go(`#/seq/${saved.id}`) });
          } }, "Save it"))
        : checked.product?.error ? h("p.muted.se-note", checked.product.error) : null,
      r.circular ? h("p.muted.se-note", "The binding search reads the sequence as it is written, so a product across the origin of a circle is only found by the one-clean-product check above.") : null);
  }

  function render() {
    const sel = ctx.selection();
    const base = (rec()?.name || "primers").replace(/[^\w.() -]+/g, "_");
    fill(host,
      h("div.se-pane-head", h("span.label", "Primers"),
        h("button.btn.mini", { type: "button", onclick: checkDialog }, "Check a primer…")),
      h("label.field", h("span.label", "Where"),
        h("select", { onchange: (e) => { mode = e.target.value; pref.set("seq.primerMode", mode); render(); } },
          h("option", { value: "flank", selected: mode === "flank" }, "Either side of the selection"),
          h("option", { value: "inside", selected: mode === "inside" }, sel.length ? "Inside the selection" : "Anywhere in the sequence"))),
      optionFields(),
      h("div.se-find-row",
        h("button.btn.primary", { type: "button", disabled: !!busy, onclick: design },
          busy || (mode === "flank" ? "Pick primers around the selection" : "Pick primers")),
        pairs.length ? h("button.btn", { type: "button", onclick: (e) => menu(e.currentTarget, [
          { label: "Save the table (.tsv)", run: () => download(`${base}-primers.tsv`, pairsToTsv(pairs)) },
          { label: "Save the sequences (.fasta)", run: () => download(`${base}-primers.fasta`,
            pairs.map((p) => `>${base}_pair${p.rank}_F\n${p.left.seq}\n>${base}_pair${p.rank}_R\n${p.right.seq}\n`).join("")) },
          { label: "Add every pair as features", run: () => {
            const r = rec();
            const feats = pairs.flatMap((p) => [
              { name: `pair ${p.rank} F`, type: "primer_bind", start: p.left.start, end: p.left.end, strand: 1, color: "#7b8591", q: { note: p.left.seq } },
              { name: `pair ${p.rank} R`, type: "primer_bind", start: p.right.start, end: p.right.end, strand: -1, color: "#7b8591", q: { note: p.right.seq } }]);
            ctx.apply({ ...r, features: [...(r.features || []), ...feats] }, `adding ${plural(pairs.length, "primer pair")}`);
          } },
        ]) }, "Save as…") : null),
      sel.length ? h("p.muted.se-note", `${mode === "flank" ? "The product will contain" : "Primers are picked inside"} ${fmtPos(sel.start + 1)}–${fmtPos(sel.start + sel.length)} (${bp(sel.length)}).`)
        : h("p.muted.se-note", mode === "flank" ? "Select the piece the product has to contain." : "Nothing is selected, so primers are picked anywhere in the sequence."),
      error ? h("p.warn.se-note", error) : null,
      pairs.length ? h("div.se-primer-list", pairs.map(pairCard)) : null,
      why.length && !pairs.length ? h("details", h("summary", "What Primer3 considered"), h("pre.se-explain", why.join("\n"))) : null,
      checkedBlock(),
      h("p.muted.se-note", "Primer3 2.6.1, with SantaLucia's nearest-neighbour parameters and salt correction. "
        + "Self, 3' and hairpin are the melting temperatures of the most stable unwanted structure; lower is better."));
    return host;
  }

  return { el: host, render, reset: () => { pairs = []; why = []; error = ""; } };
}
