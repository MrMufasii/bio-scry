// The primer book: every oligo in the project, what it is like, and where it binds.
//
// A lab's primer list lives in a spreadsheet and answers nothing. This is the same list
// with the two answers attached: Primer3 (primer3_core 2.6.1, the same build the primer
// pane uses) gives the melting temperature, the hairpin and the self-dimer — nothing here
// invents a melting temperature — and in-silico PCR gives every place each primer sits in
// the project's own sequences, and which pairs of them would make a product.
//
// An oligo is an ordinary library sequence, so it is searched, exported, imported and
// archived with everything else; lib/oligos.js says what counts as one.
import { h, fill, icon, download, toast, plural } from "../ui/dom.js";
import { dialog, menu, confirm } from "../ui/overlay.js";
import { app } from "../ui/ctx.js";
import * as library from "../core/library.js";
import { register as registerTool, run as runTool } from "../engine/tools.js";
import { checkManyInput, parseBoulder, inSilicoPcr, MAX_CHECKED } from "../browser/primers.js";
import { isOligo, parseList, facts, warnings, bookTsv, OLIGO_TYPE } from "../lib/oligos.js";

const fx = (v, d = 1) => (typeof v === "number" && isFinite(v) ? v.toFixed(d) : "—");
const safe = (n) => String(n).replace(/[^\w.() -]+/g, "_");
/** Templates bigger than this in total are left out of the binding search. */
const MAX_TEMPLATE = 20e6;

let ready = false;
async function primer3(input) {
  if (!ready) { registerTool("primer3_core", "vendor/primer3/primer3_core"); ready = true; }
  const lines = [];
  const res = await runTool("primer3_core", [], new TextEncoder().encode(input), { files: [], dirs: [] }, [], (l) => lines.push(l), {}, {});
  const recs = parseBoulder(new TextDecoder().decode(res.stdout));
  if (!recs.length) throw new Error("Primer3 gave no answer" + (lines.length ? ": " + lines.slice(-2).join(" ") : "."));
  return recs;
}

export function oligosView(main) {
  let filter = "";
  let chem = new Map();        // sequence -> what Primer3 said
  let binding = null;          // { sites: Map<name, site[]>, products, searched, skipped }
  let open = null;             // the oligo whose binding sites are showing
  let busy = "";

  const search = h("input", { type: "search", placeholder: "Filter the book", "aria-label": "Filter the book", spellcheck: false,
    oninput: () => { filter = search.value.trim().toLowerCase(); render(); } });
  const count = h("span.grid-count");
  const actions = h("div.toolbar");
  const body = h("div.oli-body");
  fill(main,
    h("div.doc-head", h("div", h("h1", "Primers"),
      h("p.step-sub", "Every oligo in this project, what it is like, and where it sits in your own sequences.")), actions),
    h("div.grid-bar", h("label.grid-filter", icon("search"), search), count, h("span.sb-space")),
    body);

  const list = () => library.sequences.filter(isOligo);
  const shown = () => list().filter((r) => !filter || `${r.name} ${r.description || ""}`.toLowerCase().includes(filter));

  let fetching = false;
  function render() {
    const all = list();
    // a primer added a moment ago has no letters in hand yet: fetch them, then draw again
    if (!fetching && all.some((r) => !seqCache.has(r.id))) {
      fetching = true;
      letters().then(() => { fetching = false; render(); });
    }
    const rows = shown();
    fill(count, `${plural(rows.length, "primer")}${rows.length === all.length ? "" : ` of ${all.length}`}`);
    fill(actions,
      h("button.btn", { type: "button", onclick: pasteDialog }, "Add primers"),
      h("button.btn", { type: "button", onclick: designDialog }, "Design primers"),
      h("button.btn", { type: "button", disabled: !all.length || !!busy, onclick: checkAll }, "Melting temperatures"),
      h("button.btn", { type: "button", disabled: !all.length || !!busy, onclick: findBinding }, "Where do they bind?"),
      h("button.btn", { type: "button", disabled: !all.length, onclick: saveBook }, "Save the book"),
      h("button.btn", { type: "button", disabled: !all.length, onclick: orderSheet }, "Order sheet"),
      h("button.btn.primary", { type: "button", onclick: () => app.go("#/library") }, "Library"));
    if (!all.length) {
      fill(body, h("div.blank",
        h("p.muted", "No primers in this project yet."),
        h("p.hint", "Paste the lab's list — a name and a sequence to a line, FASTA, or sequences on their own — and they are kept in the library like anything else."),
        h("button.btn.primary", { type: "button", onclick: pasteDialog }, "Add primers"),
        h("button.btn", { type: "button", onclick: designDialog }, "Design primers")));
      return;
    }
    fill(body,
      busy ? h("p.step-sub", busy) : null,
      bookTable(rows),
      binding ? bindingNote() : null,
      binding && binding.products.length ? productTable() : null);
  }

  function bookTable(rows) {
    return h("div.table-card", h("table.grid.oli-grid",
      h("thead", h("tr", h("th", "Name"), h("th", "Sequence (5'→3')"), h("th.num", "Length"), h("th.num", "GC"),
        h("th.num", "Tm"), h("th.num", "Hairpin"), h("th.num", "Self-dimer"), h("th.num", "Binds"), h("th", "Worth knowing"))),
      h("tbody", rows.flatMap((r) => {
        const seq = r.seq || seqOf(r);
        const c = chem.get(seq) || null;
        const f = seq ? facts(seq) : null;
        const sites = binding ? binding.sites.get(r.name) || [] : null;
        const notes = seq ? warnings(seq) : [];
        const row = h("tr", { class: open === r.id ? "sel" : "",
          onclick: () => { open = open === r.id ? null : r.id; render(); },
          ondblclick: () => app.go(`#/seq/${r.id}`),
          oncontextmenu: (e) => { e.preventDefault(); menu({ x: e.clientX, y: e.clientY }, [
            { label: "Open in the editor", run: () => app.go(`#/seq/${r.id}`) },
            { label: "Copy the sequence", run: () => navigator.clipboard?.writeText(seq).then(() => toast("Copied."), () => {}) },
            { label: "Copy the reverse complement", run: () => import("../browser/seqtools.js").then((m) => navigator.clipboard?.writeText(m.revcomp(seq))).then(() => toast("Copied."), () => {}) },
            "-",
            { label: "Delete", danger: true, run: async () => {
              if (await confirm({ title: `Delete ${r.name}?`, text: "The primer is removed from this project. Edit > Undo puts it back.", action: "Delete", danger: true })) {
                library.removeSequence(r.id, "delete primer"); render();
              }
            } }]); } },
        h("td.lib-name", h("span.lib-icon", icon("dna")), r.name),
        h("td.mono.oli-seq", seq || "…"),
        h("td.num", f ? String(f.length) : ""),
        h("td.num", f ? `${f.gc.toFixed(0)}%` : ""),
        h("td.num", c ? (c.tooLong ? h("span.muted", "—") : fx(c.tm)) : h("span.muted", "")),
        h("td.num", c && !c.tooLong ? fx(c.hairpin) : ""),
        h("td.num", c && !c.tooLong ? fx(c.selfAny) : ""),
        h("td.num", sites ? (sites.length ? String(sites.length) : h("span.muted", "none")) : ""),
        h("td.oli-notes", notes.map((w) => h("span.warn-pill", w)),
          c && c.tooLong ? h("span.muted", `${MAX_CHECKED} bases is as long as Primer3 will score`) : null,
          c && c.problems ? h("span.warn-pill", `Primer3: ${c.problems.replace(/\s*\/\s*$/, "")}`) : null,
          r.description ? h("span.muted", r.description) : null));
        return open === r.id ? [row, siteRow(r, sites)] : [row];
      }))));
  }

  function siteRow(r, sites) {
    const inner = !sites
      ? h("p.hint", "Press “Where do they bind?” to search this project's sequences.")
      : !sites.length
        ? h("p.hint", `${r.name} binds nowhere in the ${plural(binding.searched, "sequence")} searched (at most two mismatches, and none in the last three bases).`)
        : h("div.oli-sites", sites.slice(0, 60).map((s) => h("button.oli-site", { type: "button", onclick: (e) => {
          e.stopPropagation();
          const rec = library.sequences.find((x) => x.name === s.chr);
          if (!rec) return;
          app.seqGoto = { id: rec.id, start: s.start, end: s.end, strand: s.strand === "-" ? -1 : 1 };
          app.go(`#/seq/${rec.id}`);
        } },
        h("span.oli-site-chr", s.chr),
        h("span.mono", `${(s.start + 1).toLocaleString()}–${s.end.toLocaleString()}`),
        h("span.oli-site-strand", s.strand === "-" ? "reverse" : "forward"),
        s.mismatches ? h("span.warn-pill", plural(s.mismatches, "mismatch", "mismatches")) : null)));
    return h("tr.oli-open", h("td", { colspan: "9" }, inner));
  }

  function bindingNote() {
    return h("p.step-sub", `Searched ${plural(binding.searched, "sequence")}`
      + `${binding.skipped.length ? `, leaving out ${binding.skipped.join(", ")} (too long)` : ""}`
      + `. ${binding.products.length ? `${plural(binding.products.length, "product")} between 30 bp and 10 kb.` : "No pair of these primers makes a product."}`);
  }

  function productTable() {
    return h("div.oli-products",
      h("p.label", "What these primers would amplify"),
      h("div.table-card", h("table.grid",
        h("thead", h("tr", h("th", "Sequence"), h("th", "Forward"), h("th", "Reverse"), h("th.num", "Product"), h("th.num", "Where"), h("th", ""))),
        h("tbody", binding.products.slice(0, 200).map((p) => h("tr",
          h("td", p.chr),
          h("td", p.forward, p.forwardMismatches ? h("span.warn-pill", plural(p.forwardMismatches, "mismatch", "mismatches")) : null),
          h("td", p.reverse, p.reverseMismatches ? h("span.warn-pill", plural(p.reverseMismatches, "mismatch", "mismatches")) : null),
          h("td.num", `${p.size.toLocaleString()} bp`),
          h("td.num.mono", `${(p.start + 1).toLocaleString()}–${p.end.toLocaleString()}`),
          h("td", h("button.btn.mini", { type: "button", onclick: () => {
            const rec = library.sequences.find((x) => x.name === p.chr);
            if (!rec) return;
            app.seqGoto = { id: rec.id, start: p.start, end: p.end };
            app.go(`#/seq/${rec.id}`);
          } }, "Show"))))))));
  }

  // --- adding ------------------------------------------------------------------------------
  /** Design new primers: a pair, a batch, a sequencing walk, a degenerate one. */
  async function designDialog() {
    const { primerDesignDialog } = await import("./primerdesign.js");
    primerDesignDialog({ folder: "Primers" });
  }

  /**
   * The book as the file an oligo maker takes: name, sequence, scale, purification.
   * The scale and the purification are what the length suggests, not a quote.
   */
  async function orderSheet() {
    const { orderCsv } = await import("../lib/primerplan.js");
    const rows = shown().map((r) => ({ name: r.name, seq: seqOf(r), note: r.description || "" })).filter((r) => r.seq);
    if (!rows.length) return toast("Nothing to order yet.");
    download("primer-order.csv", orderCsv(rows));
  }

  function pasteDialog() {
    const area = h("textarea.oli-paste", { rows: 12, spellcheck: false,
      placeholder: "M13F\tGTAAAACGACGGCCAGT\nM13R\tCAGGAAACAGCTATGAC\n\n…or FASTA, or sequences on their own." });
    const preview = h("p.hint", "A name and a sequence to a line, separated by a tab or a comma; FASTA; or sequences on their own, which are named for you. Anything else on the line is kept as a note.");
    const look = () => {
      const { rows, skipped } = parseList(area.value);
      fill(preview, rows.length
        ? `${plural(rows.length, "primer")} read${skipped.length ? `, ${plural(skipped.length, "line")} left out` : ""}.`
        : "Nothing that looks like a primer yet.");
    };
    area.addEventListener("input", look);
    const d = dialog({ title: "Add primers", wide: true, body: h("div.oli-add", area, preview), buttons: [
      { label: "Cancel" },
      { label: "Add them", primary: true, run: async () => {
        const { rows, skipped } = parseList(area.value);
        if (!rows.length) { toast("Nothing in there looks like a primer."); return false; }
        for (const r of rows) {
          await library.addSequence({ name: r.name, type: OLIGO_TYPE, seq: r.seq, circular: false,
            description: r.note || "", features: [] }, { folder: "Primers", origin: "pasted" });
        }
        toast(`${plural(rows.length, "primer")} added${skipped.length ? `; ${plural(skipped.length, "line")} left out` : ""}.`);
        chem = new Map();
        binding = null;
        render();
      } },
    ] });
    setTimeout(() => area.focus(), 20);
    return d;
  }

  // --- the chemistry ------------------------------------------------------------------------
  const seqCache = new Map();
  const seqOf = (r) => seqCache.get(r.id) || "";
  async function letters() {
    for (const r of list()) if (!seqCache.has(r.id)) seqCache.set(r.id, (await library.lettersOf(r)).toUpperCase());
  }

  async function checkAll() {
    busy = "Primer3 is working out the melting temperatures…";
    render();
    try {
      await letters();
      const rows = list().map((r) => ({ r, seq: seqOf(r) })).filter((x) => x.seq);
      const can = rows.filter((x) => x.seq.length <= MAX_CHECKED && /^[ACGT]+$/.test(x.seq));
      for (const x of rows) if (!can.includes(x)) chem.set(x.seq, { tooLong: true });
      if (can.length) {
        const out = await primer3(checkManyInput(can.map((x) => ({ seq: x.seq }))));
        can.forEach((x, i) => {
          const o = out[i] || {};
          const p = "PRIMER_LEFT_0";
          chem.set(x.seq, { tm: Number(o[p + "_TM"]), gc: Number(o[p + "_GC_PERCENT"]),
            selfAny: Number(o[p + "_SELF_ANY_TH"] ?? o[p + "_SELF_ANY"]),
            hairpin: Number(o[p + "_HAIRPIN_TH"]), problems: o[p + "_PROBLEMS"] || "" });
        });
      }
      const skipped = rows.length - can.length;
      if (skipped) toast(`${plural(skipped, "primer")} could not be scored: Primer3 goes up to ${MAX_CHECKED} bases of plain A, C, G and T.`);
    } catch (err) {
      toast(`Primer3 could not run (${err.message || err}).`);
    }
    busy = "";
    render();
  }

  // --- where they bind -----------------------------------------------------------------------
  async function findBinding() {
    busy = "Looking for every place these primers bind…";
    render();
    try {
      await letters();
      const primers = list().map((r) => ({ name: r.name, seq: seqOf(r) })).filter((p) => p.seq.length >= 10);
      if (!primers.length) throw new Error("There are no primers long enough to search with.");
      const targets = library.sequences.filter((s) => s.type !== "protein" && !isOligo(s));
      const contigs = [];
      const skipped = [];
      let total = 0;
      for (const t of targets) {
        if (total + t.length > MAX_TEMPLATE) { skipped.push(t.name); continue; }
        total += t.length;
        const full = await library.fullSequence(t);
        // a circular template is carried round so a primer over the origin is found too
        contigs.push({ name: t.name, seq: t.circular ? full.seq + full.seq.slice(0, Math.min(full.seq.length, 200)) : full.seq });
      }
      if (!contigs.length) throw new Error("There is nothing in the library to search: add the plasmids or genes these primers are for.");
      const out = inSilicoPcr(contigs, primers, { mismatches: 2, exact3: 3, minSize: 30, maxSize: 10000 });
      const sites = new Map();
      for (const s of out.sites) {
        const n = (library.sequences.find((x) => x.name === s.chr)?.length) || Infinity;
        if (s.start >= n) continue;                 // the carried-round copy, counted once already
        if (!sites.has(s.primer)) sites.set(s.primer, []);
        sites.get(s.primer).push(s);
      }
      for (const v of sites.values()) v.sort((a, b) => a.chr.localeCompare(b.chr) || a.start - b.start);
      const n = (name) => (library.sequences.find((x) => x.name === name)?.length) || Infinity;
      binding = { sites, searched: contigs.length, skipped,
        products: out.products.filter((p) => p.start < n(p.chr)).sort((a, b) => a.size - b.size) };
      if (out.truncated.length) toast(`${out.truncated.join(", ")} bind in too many places to list them all.`);
    } catch (err) {
      toast(String(err.message || err));
    }
    busy = "";
    render();
  }

  function saveBook() {
    const rows = shown().map((r) => {
      const seq = seqOf(r);
      const c = chem.get(seq) || {};
      return { name: r.name, seq, tm: c.tm, hairpin: c.hairpin, selfAny: c.selfAny,
        sites: binding ? (binding.sites.get(r.name) || []).length : undefined, note: r.description || "" };
    }).filter((r) => r.seq);
    if (!rows.length) return toast("Nothing to save yet.");
    download("primers.tsv", bookTsv(rows));
  }

  const off = library.subscribe(() => render());
  (async () => { await letters(); render(); })();
  return { update: render, closed: off, key: "oligos" };
}
