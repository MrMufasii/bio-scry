// Cloning: cut sequences with restriction enzymes and join the pieces, assemble by
// overlap (Gibson and the like), assemble with a Type IIS enzyme (Golden Gate), or
// make a product by PCR. The methods themselves are in lib/cloning.js; this is the
// bench for them, and what it makes goes into the library.
import { h, fill, icon, bp, toast, pref, plural, download } from "../ui/dom.js";
import { menu, dialog, ask } from "../ui/overlay.js";
import { app } from "../ui/ctx.js";
import * as library from "../core/library.js";
import { cut, ligate, gibson, goldenGate, pcr, asFragment, endsMatch, endText, TYPE_IIS } from "../lib/cloning.js";
import { featureLength } from "../lib/seqedit.js";
import { ENZYMES, enzymeByName, findSites } from "../browser/enzymes.js";
import { toGenbank } from "../lib/seqio.js";

const METHODS = {
  restriction: { label: "Cut and join", note: "Cut each part with restriction enzymes, then ligate the pieces whose ends fit." },
  gibson: { label: "Overlap (Gibson)", note: "Join fragments that share identical ends: Gibson, NEBuilder, HiFi, SLIC." },
  golden: { label: "Golden Gate", note: "Cut every part with one Type IIS enzyme and join them by their four-base overhangs." },
  pcr: { label: "PCR", note: "Amplify a piece of a template with two primers; the primers' tails go into the product." },
};
const CUT_ENZYMES = ["EcoRI", "BamHI", "HindIII", "XhoI", "NotI", "XbaI", "SalI", "PstI", "KpnI", "SacI", "SpeI", "NcoI", "NdeI", "BglII", "SmaI", "EcoRV"];

export function cloningView(main) {
  let method = pref.get("cloning.method", "restriction");
  let parts = [];              // { row, rec } chosen from the library
  let chosen = new Map();      // part id -> which fragment of it to use (restriction)
  let enzymes = pref.get("cloning.enzymes", ["EcoRI", "HindIII"]);
  let ggEnzyme = pref.get("cloning.gg", "BsaI");
  let minOverlap = pref.get("cloning.overlap", 20);
  let circular = pref.get("cloning.circular", true);
  let primers = { forward: "", reverse: "" };
  let product = null;          // the last thing made
  let problem = "";

  const seg = h("div.seg", { role: "group", "aria-label": "Method" });
  const note = h("p.step-sub");
  const partsHost = h("div.clone-parts");
  const optionsHost = h("div.clone-options.panel");
  const resultHost = h("div.clone-result");
  fill(main,
    h("div.doc-head", h("div", h("h1", "Cloning"), note), seg),
    h("div.clone-body", h("section.clone-left", partsHost, optionsHost), h("section.clone-right", resultHost)));

  // sequences picked elsewhere (the library's "Use in cloning", the editor's Edit menu)
  if (app.cloningPick?.length) {
    const want = app.cloningPick;
    app.cloningPick = null;
    Promise.all(want.map(async (id) => {
      const row = library.sequences.find((s) => s.id === id);
      return row ? { row, rec: await library.fullSequence(row) } : null;
    })).then((list) => { parts = list.filter(Boolean); render(); });
  }

  function renderSeg() {
    fill(seg, Object.entries(METHODS).map(([k, m]) => h("button", { type: "button", "aria-pressed": String(method === k),
      onclick: () => { method = k; pref.set("cloning.method", k); product = null; problem = ""; render(); } }, m.label)));
    fill(note, METHODS[method].note);
  }

  // --- the parts -------------------------------------------------------------------------
  function addPart(at) {
    const list = library.sequences.filter((s) => s.type !== "protein");
    if (!list.length) return toast("The library has no DNA sequences yet. Import or draw one first.");
    menu(at, list.slice(0, 40).map((s) => ({ label: s.name, title: `${s.circular ? "circular" : "linear"} · ${bp(s.length)}`,
      run: async () => { parts = [...parts, { row: s, rec: await library.fullSequence(s) }]; product = null; render(); } })));
  }
  const removePart = (i) => { parts = parts.filter((_, k) => k !== i); product = null; render(); };
  function movePart(i, d) {
    const j = i + d;
    if (j < 0 || j >= parts.length) return;
    const next = parts.slice();
    [next[i], next[j]] = [next[j], next[i]];
    parts = next;
    product = null;
    render();
  }

  function renderParts() {
    const rows = parts.map((p, i) => {
      const frags = method === "restriction" ? cutOf(p) : null;
      const pick = frags && frags.length > 1
        ? h("select", { onchange: (e) => { chosen.set(p.row.id, Number(e.target.value)); product = null; render(); } },
          frags.map((f, k) => h("option", { value: String(k), selected: (chosen.get(p.row.id) ?? defaultFragment(frags)) === k },
            `${bp(f.seq.length)} · ${endText(f.left)} / ${endText(f.right)}`)))
        : null;
      return h("div.clone-part",
        h("span.clone-order", String(i + 1)),
        h("div.clone-part-text",
          h("div.clone-part-name", p.row.name, h("small", ` ${p.rec.circular ? "circular" : "linear"} · ${bp(p.rec.seq.length)}`)),
          frags ? h("div.clone-part-meta", frags.length ? `${plural(frags.length, "fragment")} with ${enzymes.join(" + ") || "no enzyme"}` : `No site of ${enzymes.join(" or ") || "the chosen enzymes"}`) : null,
          method === "golden" ? h("div.clone-part-meta", goldenNote(p)) : null,
          pick),
        h("div.clone-part-acts",
          h("button.icon-btn.mini", { type: "button", "aria-label": "Move up", disabled: i === 0, onclick: () => movePart(i, -1) }, icon("up")),
          h("button.icon-btn.mini", { type: "button", "aria-label": "Move down", disabled: i === parts.length - 1, onclick: () => movePart(i, 1) }, icon("down")),
          h("button.icon-btn.mini", { type: "button", "aria-label": `Open ${p.row.name}`, onclick: () => app.go(`#/seq/${p.row.id}`) }, icon("browser")),
          h("button.icon-btn.mini", { type: "button", "aria-label": `Take ${p.row.name} out`, onclick: () => removePart(i) }, icon("x"))));
    });
    fill(partsHost,
      h("div.clone-head", h("span.label", method === "pcr" ? "Template" : "Parts"),
        h("button.btn.mini", { type: "button", onclick: (e) => addPart(e.currentTarget) }, method === "pcr" && parts.length ? "Change…" : "Add from the library…")),
      rows.length ? h("div.clone-part-list", rows) : h("p.muted", method === "pcr" ? "Choose the template to amplify." : "Add the vector and the insert, or the parts to assemble. Their order here is the order they are tried in."),
      parts.length && method !== "pcr" ? h("p.hint", "Each part keeps its features: whatever ends up in the product is carried over with it.") : null);
  }
  const goldenNote = (p) => {
    const e = enzymeByName(ggEnzyme);
    if (!e) return "";
    const n = findSites(p.rec.seq, [e], { circular: p.rec.circular }).length;
    return n === 2 ? `Two ${ggEnzyme} sites: ready` : `${n} ${ggEnzyme} ${n === 1 ? "site" : "sites"} — a part needs exactly two`;
  };
  const cutCache = new Map();
  function cutOf(p) {
    const key = `${p.row.id}:${p.rec.seq.length}:${enzymes.join(",")}`;
    if (!cutCache.has(key)) {
      try { cutCache.set(key, enzymes.length ? cut(p.rec, enzymes).fragments : []); } catch { cutCache.set(key, []); }
    }
    return cutCache.get(key);
  }
  /** Which fragment a part offers by default: for a circular part the longest (the backbone), else the middle one. */
  const defaultFragment = (frags) => {
    if (frags.length < 2) return 0;
    let at = 0;
    for (let i = 1; i < frags.length; i++) if (frags[i].seq.length > frags[at].seq.length) at = i;
    return at;
  };

  // --- the options -----------------------------------------------------------------------
  function renderOptions() {
    const enzymeButton = h("button.btn", { type: "button", onclick: (e) => menu(e.currentTarget, [
      ...CUT_ENZYMES.map((name) => ({ label: name, checked: enzymes.includes(name), run: () => {
        enzymes = enzymes.includes(name) ? enzymes.filter((x) => x !== name) : [...enzymes, name];
        pref.set("cloning.enzymes", enzymes);
        cutCache.clear();
        chosen.clear();
        product = null;
        render();
      } })),
      "-",
      { label: "Another enzyme…", run: async () => {
        const name = await ask({ title: "Add an enzyme", label: "Name (as in REBASE, e.g. AvrII)", value: "", action: "Add" });
        if (!name) return;
        if (!enzymeByName(name)) return toast(`${name} is not in the table of ${ENZYMES.length} enzymes.`);
        enzymes = [...new Set([...enzymes, enzymeByName(name).name])];
        pref.set("cloning.enzymes", enzymes);
        cutCache.clear();
        product = null;
        render();
      } },
    ]) }, enzymes.length ? enzymes.join(" + ") : "Choose enzymes…");

    const circularBox = h("label.check-row", h("input", { type: "checkbox", checked: circular,
      onchange: (e) => { circular = e.target.checked; pref.set("cloning.circular", circular); product = null; render(); } }),
    h("div", h("span.label", "Close the product into a circle"), h("p.hint", "A plasmid. Turn it off to keep a linear product.")));

    if (method === "restriction") {
      fill(optionsHost, h("div.clone-head", h("span.label", "Enzymes")), enzymeButton, circularBox, runRow("Join the pieces"));
    } else if (method === "gibson") {
      const overlap = h("input", { type: "number", min: 10, max: 60, value: String(minOverlap),
        onchange: (e) => { minOverlap = Math.max(10, Math.min(60, Number(e.target.value) || 20)); pref.set("cloning.overlap", minOverlap); product = null; render(); } });
      fill(optionsHost,
        h("div.clone-head", h("span.label", "Overlap")),
        h("label.field", h("span.label", "Shortest overlap to accept (bases)"), overlap),
        h("p.hint", "Fragments are joined where their ends are identical. Make them with PCR primers whose tails match the next fragment."),
        circularBox, runRow("Assemble"));
    } else if (method === "golden") {
      const pick = h("select", { onchange: (e) => { ggEnzyme = e.target.value; pref.set("cloning.gg", ggEnzyme); product = null; render(); } },
        TYPE_IIS.map((e) => h("option", { value: e.name, selected: e.name === ggEnzyme }, `${e.name} · ${e.notation}`)));
      fill(optionsHost,
        h("div.clone-head", h("span.label", "Enzyme")), pick,
        h("p.hint", "Every part must have exactly two sites, facing inwards, so the piece between them comes out with an overhang at each end."),
        circularBox, runRow("Assemble"));
    } else {
      const fwd = h("input", { type: "text", spellcheck: false, placeholder: "Forward primer, 5' to 3'", value: primers.forward,
        oninput: (e) => { primers.forward = e.target.value; } });
      const rev = h("input", { type: "text", spellcheck: false, placeholder: "Reverse primer, 5' to 3'", value: primers.reverse,
        oninput: (e) => { primers.reverse = e.target.value; } });
      const fromLibrary = (which) => {
        const list = library.sequences.filter((s) => s.type !== "protein" && s.length <= 120);
        if (!list.length) return toast("No short sequences in the library to use as a primer.");
        menu(app.lastPoint || { x: 240, y: 200 }, list.map((s) => ({ label: s.name, hint: bp(s.length), run: async () => {
          const full = await library.fullSequence(s);
          primers[which] = full.seq;
          render();
        } })));
      };
      fill(optionsHost,
        h("div.clone-head", h("span.label", "Primers")),
        h("label.field", h("span.label", "Forward"), fwd, h("button.btn.quiet.mini", { type: "button", onclick: () => fromLibrary("forward") }, "From the library…")),
        h("label.field", h("span.label", "Reverse"), rev, h("button.btn.quiet.mini", { type: "button", onclick: () => fromLibrary("reverse") }, "From the library…")),
        h("p.hint", "The 3' end of each primer must match the template once. Anything else at the 5' end is a tail and goes into the product."),
        runRow("Amplify"));
    }
  }
  const runRow = (label) => h("div.clone-run",
    h("button.btn.primary.big", { type: "button", disabled: !parts.length, onclick: run }, label),
    problem ? h("p.clone-problem", problem) : null);

  // --- making the product ----------------------------------------------------------------
  function run() {
    problem = "";
    product = null;
    try {
      if (method === "restriction") {
        const pieces = parts.map((p) => {
          const frags = cutOf(p);
          if (!frags.length) throw new Error(`${p.row.name} has no site of ${enzymes.join(" or ")}.`);
          return frags[chosen.get(p.row.id) ?? defaultFragment(frags)];
        });
        const joined = ligate(pieces, { circular, name: nameFor() });
        product = { rec: joined, parts: pieces, how: `cut with ${enzymes.join(" + ")} and ligated` };
      } else if (method === "gibson") {
        const frags = parts.map((p) => asFragment(p.rec));
        const { product: made, joins } = gibson(frags, { minOverlap, circular, name: nameFor() });
        product = { rec: made, joins, how: `joined by ${joins.map((j) => j.overlap).join(", ")} base overlaps` };
      } else if (method === "golden") {
        const { product: made, pieces } = goldenGate(parts.map((p) => p.rec), { enzyme: ggEnzyme, circular, name: nameFor() });
        product = { rec: made, parts: pieces, how: `assembled with ${ggEnzyme}` };
      } else {
        if (parts.length !== 1) throw new Error("Choose one template to amplify.");
        const made = pcr(parts[0].rec, primers.forward, primers.reverse, { name: nameFor() });
        product = { rec: made, how: `amplified from ${parts[0].row.name}` };
      }
    } catch (err) {
      problem = String(err.message || err);
    }
    render();
  }
  const nameFor = () => library.nextName(method === "pcr" ? `${parts[0]?.row.name || "template"} product`
    : parts.length === 2 ? `${parts[0].row.name} + ${parts[1].row.name}` : `${METHODS[method].label} product`);

  function renderResult() {
    if (!product) {
      return fill(resultHost, h("div.clone-empty",
        h("h2", "The product appears here"),
        h("p.muted", method === "restriction" ? "Add the parts, choose the enzymes, and pick which fragment of each to use. Ends that do not fit are refused with the reason."
          : method === "gibson" ? "Add the fragments. They are ordered by their shared ends, and flipped when that is how they fit."
            : method === "golden" ? "Add the parts, each with two sites of the enzyme facing inwards. They are put in the order their overhangs give."
              : "Choose a template and type the two primers."),
        problem ? h("p.clone-problem", problem) : null));
    }
    const rec = product.rec;
    const feats = rec.features || [];
    fill(resultHost,
      h("div.clone-head", h("span.label", "Product"),
        h("div.toolbar",
          h("button.btn", { type: "button", onclick: () => download(`${rec.name.replace(/[^\w.() -]+/g, "_")}.gb`, toGenbank(rec)) }, "Save as GenBank"),
          h("button.btn.primary", { type: "button", onclick: saveProduct }, "Add to the library"))),
      h("div.clone-summary",
        h("div.fact-row", h("span.label", "Name"), h("span", rec.name)),
        h("div.fact-row", h("span.label", "Size"), h("span", bp(rec.seq.length))),
        h("div.fact-row", h("span.label", "Form"), h("span", rec.circular ? "Circular" : "Linear")),
        h("div.fact-row", h("span.label", "Features kept"), h("span", String(feats.length))),
        h("div.fact-row", h("span.label", "How"), h("span", product.how))),
      product.joins?.length ? h("div.clone-joins", h("span.label", "Joins"),
        h("ul", product.joins.map((j) => h("li", `${j.left} → ${j.right}: ${j.overlap} bases`)))) : null,
      product.parts?.length ? h("div.clone-joins", h("span.label", "In this order"),
        h("ol", product.parts.map((p) => h("li", `${p.name} · ${bp(p.seq.length)}${p.right?.overhang ? ` · ${p.right.overhang} overhang` : ""}`)))) : null,
      feats.length ? h("div.clone-feats", h("span.label", "Features"),
        h("div.tags", feats.slice(0, 40).map((f) => h("span.tag", f.name)))) : null,
      h("details.clone-seq", h("summary", "The sequence"), h("pre.mono.clone-seq-text", rec.seq.replace(/(.{60})/g, "$1\n"))));
  }

  async function saveProduct() {
    const name = await ask({ title: "Add the product to the library", label: "Name", value: product.rec.name, action: "Add" });
    if (!name) return;
    const saved = await library.addSequence({ ...product.rec, name: library.nextName(name) },
      { origin: product.how, folder: parts[0]?.row.folder || "" });
    toast(`${saved.name} is in the library`, { label: "Open it", run: () => app.go(`#/seq/${saved.id}`) }, 12000);
  }

  function render() {
    renderSeg();
    renderParts();
    renderOptions();
    renderResult();
  }

  const off = library.subscribe(() => {
    // a part that was deleted from the library goes with it
    const before = parts.length;
    parts = parts.filter((p) => library.sequences.some((s) => s.id === p.row.id));
    if (parts.length !== before) { product = null; render(); }
  });
  render();
  return { update: render, closed: off, primaryLabel: () => (parts.length ? METHODS[method].label : null), primary: () => parts.length && run() };
}
