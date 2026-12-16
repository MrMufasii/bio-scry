// Cloning: cut sequences with restriction enzymes and join the pieces, assemble by
// overlap (Gibson and the like), assemble with a Type IIS enzyme (Golden Gate), join a
// PCR product to a T-vector, or make a product by PCR. The methods themselves are in
// lib/cloning.js and the designs that go with them in lib/clonedesign.js; this is the
// bench for them, and what it makes goes into the library with the steps that made it.
import { h, fill, icon, bp, toast, pref, plural, download } from "../ui/dom.js";
import { menu, dialog, ask } from "../ui/overlay.js";
import { app } from "../ui/ctx.js";
import * as library from "../core/library.js";
import { cut, ligate, gibson, goldenGate, pcr, pcrMismatch, asFragment, endsMatch, endText, TYPE_IIS } from "../lib/cloning.js";
import { overlapPrimers, overhangFidelity, internalSites, taEnds, orientations,
  dephosphorylationNote, protocol, lineage, lineageLines, OVERLAP_DEFAULTS } from "../lib/clonedesign.js";
import { orderCsv } from "../lib/primerplan.js";
import { featureLength } from "../lib/seqedit.js";
import { ENZYMES, enzymeByName, findSites } from "../browser/enzymes.js";
import { toGenbank } from "../lib/seqio.js";
import { gelDialog } from "./gel.js";

const METHODS = {
  restriction: { label: "Cut and join", note: "Cut each part with restriction enzymes, then ligate the pieces whose ends fit." },
  gibson: { label: "Overlap (Gibson)", note: "Join fragments that share identical ends: Gibson, NEBuilder, HiFi, In-Fusion, SLIC." },
  golden: { label: "Golden Gate", note: "Cut every part with one Type IIS enzyme and join them by their four-base overhangs." },
  ta: { label: "TA / TOPO", note: "Give a PCR product a 3' A at each end and drop it into a T-vector. It goes in either way round." },
  pcr: { label: "PCR", note: "Amplify a piece of a template with two primers; the primers' tails go into the product." },
};
const safeName = (n) => String(n).replace(/[^\w.() -]+/g, "_");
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
  let overlapTm = pref.get("cloning.overlapTm", OVERLAP_DEFAULTS.overlapTm);
  let loose = pref.get("cloning.loose", false);     // let the PCR primers mismatch
  let plan = null;             // the primers designed for an overlap assembly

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
      onclick: () => { method = k; pref.set("cloning.method", k); product = null; plan = null; problem = ""; render(); } }, m.label)));
    fill(note, METHODS[method].note);
  }

  // --- the parts -------------------------------------------------------------------------
  function addPart(at) {
    const list = library.sequences.filter((s) => s.type !== "protein");
    if (!list.length) return toast("The library has no DNA sequences yet. Import or draw one first.");
    menu(at, list.slice(0, 40).map((s) => ({ label: s.name, title: `${s.circular ? "circular" : "linear"} · ${bp(s.length)}`,
      run: async () => { parts = [...parts, { row: s, rec: await library.fullSequence(s) }]; product = null; plan = null; render(); } })));
  }
  const removePart = (i) => { parts = parts.filter((_, k) => k !== i); product = null; plan = null; render(); };
  function movePart(i, d) {
    const j = i + d;
    if (j < 0 || j >= parts.length) return;
    const next = parts.slice();
    [next[i], next[j]] = [next[j], next[i]];
    parts = next;
    product = null; plan = null;
    render();
  }

  function renderParts() {
    const rows = parts.map((p, i) => {
      const frags = method === "restriction" ? cutOf(p) : null;
      const pick = frags && frags.length > 1
        ? h("select", { onchange: (e) => { chosen.set(p.row.id, Number(e.target.value)); product = null; plan = null; render(); } },
          frags.map((f, k) => h("option", { value: String(k), selected: (chosen.get(p.row.id) ?? defaultFragment(frags)) === k },
            `${bp(f.seq.length)} · ${endText(f.left)} / ${endText(f.right)}`)))
        : null;
      return h("div.clone-part",
        h("span.clone-order", String(i + 1)),
        h("div.clone-part-text",
          h("div.clone-part-name", p.row.name, h("small", ` ${p.rec.circular ? "circular" : "linear"} · ${bp(p.rec.seq.length)}`)),
          frags ? h("div.clone-part-meta", frags.length ? `${plural(frags.length, "fragment")} with ${enzymes.join(" + ") || "no enzyme"}` : `No site of ${enzymes.join(" or ") || "the chosen enzymes"}`) : null,
          method === "golden" ? h("div.clone-part-meta", goldenNote(p)) : null,
          method === "golden" ? internalNote(p) : null,
          method === "ta" ? h("div.clone-part-meta", i === 0 ? "The insert: a 3' A is added at each end, as Taq leaves it."
            : i === 1 ? "The T-vector: a 3' T is added at each end." : "Only the first two parts are used here.") : null,
          pick),
        h("div.clone-part-acts",
          h("button.icon-btn.mini", { type: "button", "aria-label": "Move up", disabled: i === 0, onclick: () => movePart(i, -1) }, icon("up")),
          h("button.icon-btn.mini", { type: "button", "aria-label": "Move down", disabled: i === parts.length - 1, onclick: () => movePart(i, 1) }, icon("down")),
          h("button.icon-btn.mini", { type: "button", "aria-label": `Open ${p.row.name}`, onclick: () => app.go(`#/seq/${p.row.id}`) }, icon("browser")),
          h("button.icon-btn.mini", { type: "button", "aria-label": `Take ${p.row.name} out`, onclick: () => removePart(i) }, icon("x"))));
    });
    fill(partsHost,
      h("div.clone-head", h("span.label", method === "pcr" ? "Template" : method === "ta" ? "Insert, then the T-vector" : "Parts"),
        h("button.btn.mini", { type: "button", onclick: (e) => addPart(e.currentTarget) }, method === "pcr" && parts.length ? "Change…" : "Add from the library…")),
      rows.length ? h("div.clone-part-list", rows) : h("p.muted", method === "pcr" ? "Choose the template to amplify."
        : method === "ta" ? "Add the piece to clone first, then the T-vector it goes into."
          : "Add the vector and the insert, or the parts to assemble. Their order here is the order they are tried in."),
      parts.length && method !== "pcr" ? h("p.hint", "Each part keeps its features: whatever ends up in the product is carried over with it.") : null);
  }
  /** A Type IIS site inside a part, and the one base that would get rid of it. */
  function internalNote(p) {
    let found;
    try { found = internalSites(p.rec, ggEnzyme); } catch { return null; }
    if (!found.internal.length) return null;
    return h("div.clone-check-list",
      h("div.clone-check-item.bad", `${plural(found.internal.length, `${ggEnzyme} site`, `${ggEnzyme} sites`)} inside ${p.row.name}. `
        + "A site inside a part is cut with the two that release it, so the part falls apart."),
      found.suggestions.map((s, k) => h("div.clone-check-item", `At ${(found.internal[k].start + 1).toLocaleString()}: ${s.text} `,
        s.seq ? h("button.btn.quiet.mini", { type: "button", onclick: () => domesticate(p, s) }, "Make the change") : null)));
  }
  /** Write a domestication change into the library part. Undo puts the old letters back. */
  async function domesticate(p, suggestion) {
    if (!suggestion.seq) return;
    const was = p.rec.seq;
    const id = p.row.id;
    const label = `remove a ${ggEnzyme} site from ${p.row.name}`;
    const put = async (seq) => {
      await library.updateSequence(id, { seq });
      const at = parts.findIndex((x) => x.row.id === id);
      if (at >= 0) { parts[at] = { ...parts[at], rec: { ...parts[at].rec, seq } }; }
      cutCache.clear();
      product = null;
      plan = null;
      render();
    };
    await put(suggestion.seq);
    const { push } = await import("../core/undo.js");
    push({ label, undo: () => put(was), redo: () => put(suggestion.seq) });
    toast(`${p.row.name}: base ${(suggestion.at + 1).toLocaleString()} changed. Edit > Undo puts it back.`);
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
        product = null; plan = null;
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
        product = null; plan = null;
        render();
      } },
    ]) }, enzymes.length ? enzymes.join(" + ") : "Choose enzymes…");

    const circularBox = h("label.check-row", h("input", { type: "checkbox", checked: circular,
      onchange: (e) => { circular = e.target.checked; pref.set("cloning.circular", circular); product = null; plan = null; render(); } }),
    h("div", h("span.label", "Close the product into a circle"), h("p.hint", "A plasmid. Turn it off to keep a linear product.")));

    if (method === "restriction") {
      fill(optionsHost, h("div.clone-head", h("span.label", "Enzymes")), enzymeButton, circularBox,
        endsAdvice(), runRow("Join the pieces"));
    } else if (method === "gibson") {
      const overlap = h("input", { type: "number", min: 10, max: 60, value: String(minOverlap),
        onchange: (e) => { minOverlap = Math.max(10, Math.min(60, Number(e.target.value) || 20)); pref.set("cloning.overlap", minOverlap); product = null; plan = null; render(); } });
      const hot = h("input", { type: "number", min: 45, max: 75, value: String(overlapTm),
        onchange: (e) => { overlapTm = Math.max(45, Math.min(75, Number(e.target.value) || 60)); pref.set("cloning.overlapTm", overlapTm); plan = null; render(); } });
      fill(optionsHost,
        h("div.clone-head", h("span.label", "Overlap")),
        h("label.field", h("span.label", "Shortest overlap to accept (bases)"), overlap),
        h("p.hint", "Fragments are joined where their ends are identical. Make them with PCR primers whose tails match the next fragment."),
        h("div.clone-head", h("span.label", "Primers to make those ends")),
        h("label.field", h("span.label", "Melting temperature to aim for (°C)"), hot),
        h("button.btn", { type: "button", disabled: parts.length < 2, onclick: designOverlap }, "Design the primers"),
        h("p.hint", "Each fragment is amplified with a pair whose 5' tails are its neighbours' ends, so the products share them."),
        circularBox, runRow("Assemble"));
    } else if (method === "golden") {
      const pick = h("select", { onchange: (e) => { ggEnzyme = e.target.value; pref.set("cloning.gg", ggEnzyme); product = null; plan = null; render(); } },
        TYPE_IIS.map((e) => h("option", { value: e.name, selected: e.name === ggEnzyme }, `${e.name} · ${e.notation}`)));
      fill(optionsHost,
        h("div.clone-head", h("span.label", "Enzyme")), pick,
        h("p.hint", "Every part must have exactly two sites, facing inwards, so the piece between them comes out with an overhang at each end."),
        fidelityBlock(),
        circularBox, runRow("Assemble"));
    } else if (method === "ta") {
      fill(optionsHost,
        h("div.clone-head", h("span.label", "The ends")),
        h("p.hint", "Amplify with Taq, which leaves a single 3' A, and the T-vector's 3' T pairs with it. "
          + "A TOPO vector is the same ends with the ligation already done for you."),
        parts.length < 2 ? h("p.hint", "Add a T-vector as the second part to close the circle, or run with the insert alone to see its ends.") : null,
        runRow("Join them"));
    } else {
      const looseBox = h("label.check-row", h("input", { type: "checkbox", checked: loose,
        onchange: (e) => { loose = e.target.checked; pref.set("cloning.loose", loose); product = null; plan = null; render(); } }),
      h("div", h("span.label", "Let the primers mismatch"),
        h("p.hint", "Up to three mismatches away from the 3' end. The primer's own bases go into the product, which is how a mutagenesis or a cross-allele primer works.")));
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
        looseBox,
        runRow("Amplify"));
    }
  }

  /** Which way round the insert can go, and whether the cut vector closes on itself. */
  function endsAdvice() {
    if (method !== "restriction" || parts.length !== 2 || !enzymes.length) return null;
    try {
      const pieces = parts.map((p) => {
        const frags = cutOf(p);
        return frags[chosen.get(p.row.id) ?? defaultFragment(frags)];
      });
      if (!pieces[0] || !pieces[1]) return null;
      const o = orientations(pieces[0], pieces[1]);
      return h("div.clone-check",
        h("span.label", "Before the ligation"),
        h("div.clone-check-list",
          h("div.clone-check-item" + (o.forward || o.reverse ? (o.directional ? ".good" : "") : ".bad"), o.text),
          h("div.clone-check-item" + (o.selfLigation ? ".bad" : ".good"), dephosphorylationNote(pieces[0]))));
    } catch { return null; }
  }

  /** How well the Golden Gate overhangs will sort themselves out in one tube. */
  function fidelityBlock() {
    if (parts.length < 2) return null;
    let pieces;
    try { pieces = goldenGate(parts.map((p) => p.rec), { enzyme: ggEnzyme, circular, name: "check" }).pieces; }
    catch { return null; }
    const check = overhangFidelity(pieces.map((p) => ({ name: p.name, overhang: p.right.overhang })));
    return h("div.clone-check",
      h("span.label", "The overhangs"),
      h("div.clone-check-list",
        h("div.clone-check-item" + (check.ok ? ".good" : ""), `${pieces.map((p) => p.right.overhang).join(", ")}. `
          + (check.ok ? "Every pair differs in more than one base, so they should go together in one order."
            : `${Math.round(check.score * 100)}% of the pairs differ in more than one base.`)),
        check.problems.map((pr) => h("div.clone-check-item.bad", pr.text))));
  }

  /** The primers that make an overlap assembly work, to the melting temperature asked for. */
  function designOverlap() {
    problem = "";
    plan = null;
    try {
      plan = overlapPrimers(parts.map((p) => p.rec), { overlapTm, annealTm: overlapTm, circular });
    } catch (err) {
      problem = String(err.message || err);
    }
    render();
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
      } else if (method === "ta") {
        const insert = taEnds(asFragment(parts[0].rec), { base: "A" });
        if (parts.length < 2) {
          product = { rec: { ...insert, circular: false, name: nameFor() }, parts: [insert],
            how: "given a 3' A at each end, ready for a T-vector" };
        } else {
          const vector = taEnds(asFragment(parts[1].rec), { base: "T" });
          const joined = ligate([vector, insert], { circular: true, name: nameFor() });
          product = { rec: joined, parts: [vector, insert], how: `${parts[0].row.name} dropped into ${parts[1].row.name}` };
        }
      } else {
        if (parts.length !== 1) throw new Error("Choose one template to amplify.");
        const made = loose
          ? pcrMismatch(parts[0].rec, primers.forward, primers.reverse, { name: nameFor() })
          : pcr(parts[0].rec, primers.forward, primers.reverse, { name: nameFor() });
        const off = loose ? (made.forwardMismatches || 0) + (made.reverseMismatches || 0) : 0;
        product = { rec: made, how: `amplified from ${parts[0].row.name}`
          + (off ? `, with ${plural(off, "mismatch", "mismatches")} carried into the product` : "") };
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
      return fill(resultHost,
        plan ? planBlock() : null,
        h("div.clone-empty",
          h("h2", "The product appears here"),
          h("p.muted", method === "restriction" ? "Add the parts, choose the enzymes, and pick which fragment of each to use. Ends that do not fit are refused with the reason."
            : method === "gibson" ? "Add the fragments. They are ordered by their shared ends, and flipped when that is how they fit."
              : method === "golden" ? "Add the parts, each with two sites of the enzyme facing inwards. They are put in the order their overhangs give."
                : method === "ta" ? "Add the piece to clone, then the T-vector. Both get the single 3' base that joins them."
                  : "Choose a template and type the two primers."),
          problem ? h("p.clone-problem", problem) : null));
    }
    const rec = product.rec;
    const feats = rec.features || [];
    fill(resultHost,
      h("div.clone-head", h("span.label", "Product"),
        h("div.toolbar",
          h("button.btn", { type: "button", onclick: showGel }, "Gel"),
          h("button.btn", { type: "button", onclick: () => download(`${safeName(rec.name)}.gb`, toGenbank(rec)) }, "Save as GenBank"),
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
      plan ? planBlock() : null,
      h("div.clone-check", h("span.label", "At the bench"),
        h("ol.clone-steps", protocol({ method, parts: parts.map((p) => p.rec), enzymes, enzyme: ggEnzyme, product: rec,
          notes: { dephosphorylate: method === "restriction" && product.parts?.[0] ? dephosphorylationNote(product.parts[0]) : "" } })
          .map((s) => h("li", s)))),
      h("div.clone-check", h("span.label", "Made from"), h("pre.mono.clone-lineage", lineageLines(lineageNow()).join("\n"))),
      h("details.clone-seq", h("summary", "The sequence"), h("pre.mono.clone-seq-text", rec.seq.replace(/(.{60})/g, "$1\n"))));
  }

  /** The primers an overlap assembly needs, each with its two melting temperatures. */
  function planBlock() {
    const cell = (p) => h("td.mono",
      p.tail ? h("span.tail", p.tail) : null, p.anneal,
      h("small", ` · ${p.length} bases · anneal ${p.annealTm.toFixed(1)} °C · whole ${p.fullTm.toFixed(1)} °C`));
    return h("div.clone-check",
      h("div.clone-head", h("span.label", "Primers for this assembly"),
        h("div.toolbar",
          h("button.btn.mini", { type: "button", onclick: () => download("primer-order.csv", orderCsv(planRows())) }, "Order sheet"),
          h("button.btn.mini", { type: "button", onclick: savePlanPrimers }, "Add to the primer book"))),
      h("table.grid.clone-primers",
        h("thead", h("tr", h("th", "Fragment"), h("th", "Forward"), h("th", "Reverse"))),
        h("tbody", plan.pieces.map((pc) => h("tr", h("td", pc.name), cell(pc.forward), cell(pc.reverse))))),
      h("p.se-note", `Overlaps: ${plan.junctions.map((j) => `${j.length} bases at ${j.from} → ${j.to}, ${j.tm.toFixed(1)} °C`).join("; ")}. `
        + "The 5' tail of each primer, shown lighter, is what makes the ends match."),
      plan.warnings.map((w) => h("p.clone-problem", w)),
      h("p.hint", "Melting temperatures here are nearest-neighbour sums worked out in the page (SantaLucia 1998), "
        + "the same parameters Primer3 is run with. See Licences and references."));
  }
  const planRows = () => plan.pieces.flatMap((pc) => [
    { name: `${pc.name} F`, seq: pc.forward.seq, note: `overlap forward primer for ${pc.name}` },
    { name: `${pc.name} R`, seq: pc.reverse.seq, note: `overlap reverse primer for ${pc.name}` }]);
  async function savePlanPrimers() {
    const rows = planRows();
    await library.addSequences(rows.map((r) => ({ name: library.nextName(r.name), type: "oligo", seq: r.seq,
      circular: false, description: r.note, features: [] })),
    { folder: "Primers", origin: `overlap assembly of ${parts.map((p) => p.row.name).join(" + ")}`,
      label: "add assembly primers" });
    toast(`${plural(rows.length, "primer")} in the primer book`, { label: "Open it", run: () => app.go("#/oligos") }, 12000);
  }

  /** What was made from what, as it is kept on the product. */
  const lineageNow = () => lineage({ method: METHODS[method].label, parents: parts.map((p) => p.rec),
    enzymes: method === "golden" ? [ggEnzyme] : method === "restriction" ? enzymes : [],
    primers: method === "pcr" ? [{ name: "forward", seq: primers.forward }, { name: "reverse", seq: primers.reverse }]
      : plan ? planRows() : [],
    note: product?.how || "" });

  /** The product beside what went into it, as they would run on a gel. */
  function showGel() {
    const band = (r, label) => ({ size: r.seq.length, label });
    const lanes = parts.map((p) => ({ name: p.row.name, fragments: method === "restriction" && enzymes.length
      ? cutOf(p).map((f) => band(f, `${enzymes.join(" + ")} fragment`)) : [band(p.rec, p.row.name)] }));
    lanes.push({ name: "Product", fragments: [band(product.rec, product.rec.name)],
      note: product.rec.circular ? "A circle does not run as its length on a gel; cut it first." : "" });
    gelDialog({ lanes, title: "What this would look like on a gel", base: safeName(product.rec.name) });
  }

  async function saveProduct() {
    const name = await ask({ title: "Add the product to the library", label: "Name", value: product.rec.name, action: "Add" });
    if (!name) return;
    const [saved] = await library.addSequences([{ ...product.rec, name: library.nextName(name) }],
      { origin: product.how, folder: parts[0]?.row.folder || "", construction: lineageNow(), label: "add a cloning product" });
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
    if (parts.length !== before) { product = null; plan = null; render(); }
  });
  render();
  return { update: render, closed: off, primaryLabel: () => (parts.length ? METHODS[method].label : null), primary: () => parts.length && run() };
}
