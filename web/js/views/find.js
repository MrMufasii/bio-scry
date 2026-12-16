// Find: where a piece of sequence occurs across everything in the project, and what
// is called what.
//
// Two questions, one box. Paste letters and it searches the sequence itself (lib/search.js:
// seeds, then alignment); type words and it searches names, descriptions and feature
// names. Which one it is, is decided from what was typed, and said out loud, so nobody
// wonders why a search for "ampR" returned nothing.
import { h, fill, bp, download, pref, plural } from "../ui/dom.js";
import { app } from "../ui/ctx.js";
import * as library from "../core/library.js";
import { search } from "../lib/search.js";
import { cleanSequence } from "../browser/seqtools.js";
import { viewGenome } from "./common.js";

const PCT = [100, 99, 98, 95, 90, 85, 80, 70];
const looksLikeSequence = (text) => {
  const letters = text.replace(/^>.*$/gm, "").replace(/\s+/g, "");
  if (letters.length < 12) return false;
  const acgt = (letters.match(/[ACGTUNRYKMSWBDHVacgtunrykmswbdhv]/g) || []).length;
  return acgt / letters.length > 0.9;
};

export function findView(main) {
  let query = app.findQuery?.text || pref.get("find.query", "");
  let queryName = app.findQuery?.name || "";
  let minIdentity = pref.get("find.identity", 90);
  let minCoverage = pref.get("find.coverage", 80);
  let withAssemblies = pref.get("find.assemblies", false);
  let running = false;
  let result = null;           // { kind, hits|rows, query, searched, ms }
  let problem = "";
  app.findQuery = null;

  const box = h("textarea.find-box", { rows: 4, spellcheck: false, placeholder: "Paste a sequence, or type a name",
    value: query, oninput: (e) => { query = e.target.value; pref.set("find.query", query.slice(0, 20000)); renderHead(); } });
  const head = h("section.find-head");
  const out = h("section.find-out");
  fill(main, h("div.doc-head", h("div", h("h1", "Find"),
    h("p.step-sub", "Where a sequence occurs, and what is called what.")), h("div.toolbar")), head, out);

  // --- what is being searched -------------------------------------------------------------
  async function subjects() {
    const list = [];
    for (const row of library.sequences) {
      if (row.type === "protein") continue;
      const rec = await library.fullSequence(row);
      list.push({ id: row.id, name: row.name, seq: rec.seq, circular: rec.circular, kind: "sequence", row, rec });
    }
    if (withAssemblies) {
      const project = await import("../core/project.js");
      const { readSequenceFile } = await import("../lib/seqio.js");
      for (const s of project.samples) {
        const file = project.currentAssembly(s);
        if (!file) continue;
        for (const contig of await readSequenceFile(file)) {
          list.push({ id: `sample:${s.id}:${contig.name}`, name: `${s.name} · ${contig.name}`, seq: contig.seq,
            circular: false, kind: "assembly", sample: s, contig: contig.name });
        }
      }
    }
    return list;
  }

  async function run() {
    problem = "";
    const text = query.trim();
    if (!text) return;
    running = true;
    render();
    const began = Date.now();
    try {
      if (looksLikeSequence(text)) {
        const seq = cleanSequence(text.replace(/^>.*$/gm, ""));
        const where = await subjects();
        const hits = search(where, seq, { minIdentity: minIdentity / 100, minCoverage: minCoverage / 100 });
        result = { kind: "sequence", hits, query: seq, searched: where.length, ms: Date.now() - began };
      } else {
        result = { kind: "text", rows: await byName(text), query: text, searched: library.sequences.length, ms: Date.now() - began };
      }
    } catch (err) {
      problem = String(err.message || err);
      result = null;
    }
    running = false;
    render();
  }

  /** Names, descriptions and features that hold the words typed. */
  async function byName(text) {
    const words = text.toLowerCase().split(/\s+/).filter(Boolean);
    const has = (s) => { const low = String(s || "").toLowerCase(); return words.every((w) => low.includes(w)); };
    const rows = [];
    for (const row of library.sequences) {
      const rec = await library.fullSequence(row);
      if (has(row.name) || has(rec.description)) {
        rows.push({ row, rec, what: "the sequence", label: row.name, note: rec.description || "" });
      }
      for (const f of rec.features || []) {
        const label = f.name || f.type;
        if (has(label) || has(f.type) || has(f.q?.product) || has(f.q?.gene) || has(f.q?.note)) {
          rows.push({ row, rec, what: "a feature", label, note: `${f.type} · ${bp(Math.abs(f.end - f.start))}`, feature: f });
        }
      }
    }
    return rows.slice(0, 500);
  }

  // --- drawing ------------------------------------------------------------------------------
  function renderHead() {
    const text = query.trim();
    const mode = !text ? "" : looksLikeSequence(text) ? "sequence" : "name";
    fill(head,
      h("div.find-row", box),
      h("div.find-controls",
        h("span.find-mode", mode === "sequence" ? `Searching ${bp(cleanSequence(text.replace(/^>.*$/gm, "")).length)} of sequence`
          : mode === "name" ? "Searching names, descriptions and features" : " "),
        h("span.sb-space"),
        mode === "sequence" ? h("label.field.mini", h("span.label", "Identity"),
          h("select", { onchange: (e) => { minIdentity = Number(e.target.value); pref.set("find.identity", minIdentity); } },
            PCT.map((p) => h("option", { value: String(p), selected: p === minIdentity }, `${p}%`)))) : null,
        mode === "sequence" ? h("label.field.mini", h("span.label", "Of the query"),
          h("select", { onchange: (e) => { minCoverage = Number(e.target.value); pref.set("find.coverage", minCoverage); } },
            PCT.map((p) => h("option", { value: String(p), selected: p === minCoverage }, `${p}%`)))) : null,
        mode === "sequence" ? h("label.check.mini", h("input", { type: "checkbox", checked: withAssemblies,
          onchange: (e) => { withAssemblies = e.target.checked; pref.set("find.assemblies", withAssemblies); } }),
          h("span", "the samples' assemblies too")) : null,
        h("button.btn.primary", { type: "button", disabled: running || !text, onclick: run }, running ? "Searching…" : "Search")),
      queryName ? h("p.muted.se-note", `From ${queryName}.`) : null,
      problem ? h("p.clone-problem", problem) : null);
  }

  function open(hit) {
    if (hit.subject.kind === "assembly") {
      // the sample's genome, with the hit selected (and a margin either side)
      return viewGenome(hit.subject.sample, { chr: hit.subject.contig, start: Math.max(0, hit.start), end: hit.end, exact: true, name: queryName || "" });
    }
    app.seqGoto = { id: hit.subject.id, start: hit.start, end: Math.min(hit.end, hit.subject.seq.length),
      strand: hit.strand === "-" ? -1 : 1 };
    app.go(`#/seq/${hit.subject.id}`);
  }

  function hitRow(hit) {
    const where = hit.crosses ? `${(hit.start + 1).toLocaleString()}–${(hit.end - hit.subject.seq.length).toLocaleString()} (over the origin)`
      : `${(hit.start + 1).toLocaleString()}–${hit.end.toLocaleString()}`;
    return h("tr",
      h("td", h("button.link", { type: "button", onclick: () => open(hit) }, hit.name)),
      h("td.num", where),
      h("td", hit.strand === "-" ? "reverse" : "forward"),
      h("td.num", `${(hit.identity * 100).toFixed(1)}%`),
      h("td.num", `${(hit.coverage * 100).toFixed(0)}%`),
      h("td.num", bp(hit.length)),
      h("td", hit.identity === 1 && hit.coverage === 1 ? h("span.tag", "exact") : hit.pieces > 1 ? `${hit.pieces} pieces` : ""));
  }

  function renderOut() {
    if (running) return fill(out, h("p.muted", "Searching…"));
    if (!result) return fill(out, h("div.blank", h("p.muted", "Paste a sequence to find where it occurs, or type a name.")));
    if (result.kind === "sequence") {
      const { hits } = result;
      return fill(out,
        h("p.find-count", hits.length
          ? `${plural(hits.length, "place")} in ${plural(new Set(hits.map((x) => x.subject)).size, "sequence")}, of ${plural(result.searched, "sequence")} searched · ${result.ms} ms`
          : `Nothing at ${minIdentity}% identity over ${minCoverage}% of the query, in ${plural(result.searched, "sequence")} · ${result.ms} ms`),
        hits.length ? h("table.grid.find-table",
          h("thead", h("tr", h("th", "Sequence"), h("th.num", "Position"), h("th", "Strand"),
            h("th.num", "Identity"), h("th.num", "Of the query"), h("th.num", "Length"), h("th", ""))),
          h("tbody", hits.map(hitRow))) : null,
        hits.length ? h("div.toolbar", h("button.btn.mini", { type: "button", onclick: saveHits }, "Save as TSV")) : null,
        !hits.length ? h("p.muted.se-note", "A search finds near-identical sequence, not distant relatives. "
          + "Lowering the identity finds more, and starts finding stretches that match by chance rather than by descent.") : null);
    }
    const { rows } = result;
    fill(out,
      h("p.find-count", rows.length ? `${plural(rows.length, "match")} for “${result.query}”` : `Nothing called “${result.query}”`),
      rows.length ? h("table.grid.find-table",
        h("thead", h("tr", h("th", "Name"), h("th", "What"), h("th", "In"), h("th", ""))),
        h("tbody", rows.map((r) => h("tr",
          h("td", h("button.link", { type: "button", onclick: () => {
            if (r.feature) app.seqGoto = { id: r.row.id, start: Math.min(r.feature.start, r.feature.end), end: Math.max(r.feature.start, r.feature.end) };
            app.go(`#/seq/${r.row.id}`);
          } }, r.label)),
          h("td", r.what),
          h("td", r.row.name),
          h("td.muted", r.note))))) : null);
  }

  function saveHits() {
    const lines = [["sequence", "start", "end", "strand", "identity", "coverage", "length"].join("\t")];
    for (const x of result.hits) lines.push([x.name, x.start + 1, x.end, x.strand, (x.identity * 100).toFixed(2),
      (x.coverage * 100).toFixed(1), x.length].join("\t"));
    download("find-hits.tsv", lines.join("\n") + "\n");
  }

  function render() { renderHead(); renderOut(); }
  render();
  if (query && app.findRunNow) { app.findRunNow = false; run(); }
  return { update: render, primaryLabel: () => (query.trim() && !running ? "Search" : null), primary: run };
}

export { looksLikeSequence };
