// Across samples: resistance and virulence genes side by side, and a core-genome tree.
import { h, fill, download, pref, plural } from "../ui/dom.js";
import { app } from "../ui/ctx.js";
import * as project from "../core/project.js";

const parsed = new WeakMap(); // results blob -> rows
async function amrRows(s) {
  const step = project.peekStep(s, "amr");
  const blob = step?.state === "done" && step.outputs?.["amr-combined.tsv"];
  if (!blob) return null;
  if (!parsed.has(blob)) {
    const [head, ...lines] = (await blob.text()).split("\n").filter(Boolean).map((l) => l.split("\t"));
    parsed.set(blob, lines.map((l) => Object.fromEntries(head.map((k, i) => [k, l[i] || ""]))));
  }
  return parsed.get(blob);
}

export function compareView(main) {
  let tab = pref.get("compare.tab", "genes");
  let kind = "AMR";
  const seg = h("div.seg", { role: "group", "aria-label": "Comparison" });
  const body = h("div.compare-body");
  fill(main, h("div.doc-head", h("div", h("h1", "Compare samples"), h("p.step-sub", "What the samples of this project share and where they differ.")), seg), body);

  // ---- core-genome tree (the phylogeny tool, fed from the samples) ----
  const step = app.getCompareStep();
  const mine = new WeakSet();
  const picker = h("div.panel.from-samples");
  const filesOf = (s) => { const a = project.currentAssembly(s); return a ? [a] : [...s.short, ...s.long]; };
  function renderPicker() {
    if (!project.samples.length) return fill(picker, h("p.muted", "No samples yet. Add files below, or add samples first and bring them in from here."));
    const boxes = project.samples.map((s) => h("label.check",
      h("input", { type: "checkbox", value: s.id, checked: true }), s.name,
      h("small", project.currentAssembly(s) ? " assembly" : " reads")));
    fill(picker,
      h("div.from-head", h("span.label", "From your samples"),
        h("button.btn", { type: "button", onclick: () => {
          const ids = [...picker.querySelectorAll("input:checked")].map((x) => x.value);
          const add = project.samples.filter((s) => ids.includes(s.id)).flatMap(filesOf);
          for (const f of add) mine.add(f);
          step.setFiles([...step.files.filter((f) => !mine.has(f) || add.includes(f)), ...add.filter((f) => !step.files.includes(f))]);
        } }, "Use the ticked samples")),
      h("div.from-list", boxes),
      h("p.muted", "Then add a reference genome (FASTA or GenBank) below and pick it as the reference."));
  }
  const treePane = h("div.compare-tree", step.root);
  step.root.querySelector(".wf-head")?.after(picker);
  let pickerFor = "";

  // ---- gene matrix ----
  const matrix = h("div.matrix-wrap");
  const bar = h("div.grid-bar");
  const genesPane = h("div.compare-genes", bar, matrix);
  let token = 0;
  let drawn = "";
  async function renderGenes() {
    // only when something the matrix shows has changed (a run elsewhere refreshes every second)
    const sig = kind + "|" + project.samples.map((s) => {
      const st = project.peekStep(s, "amr");
      return `${s.id}:${s.name}:${st?.state}:${st?.outputs?.["amr-combined.tsv"]?.size}:${st?.startedAt}`;
    }).join("|");
    if (sig === drawn && genesPane.isConnected) return;
    drawn = sig;
    const mine2 = ++token;
    const data = [];
    for (const s of project.samples) data.push([s, await amrRows(s)]);
    if (mine2 !== token) return;
    const have = data.filter(([, rows]) => rows);
    const want = (r) => (kind === "AMR" ? /resistance|AMR/i.test(r.Type) : kind === "Virulence" ? /VIRULENCE/i.test(r.Type) : true);
    const genes = new Map(); // gene -> { cls, n }
    for (const [, rows] of have) {
      for (const r of rows.filter(want)) {
        const g = genes.get(r.Gene) || { cls: (r.Class || r.Type || "").toLowerCase() || "other", n: 0 };
        g.n++;
        genes.set(r.Gene, g);
      }
    }
    const cols = [...genes].sort((a, b) => a[1].cls.localeCompare(b[1].cls) || a[0].localeCompare(b[0]));
    const missingN = data.length - have.length;
    fill(bar,
      h("div.seg", ["AMR", "Virulence", "All"].map((k) => h("button", { type: "button", "aria-pressed": String(kind === k), onclick: () => { kind = k; renderGenes(); } },
        k === "AMR" ? "Resistance" : k))),
      h("span.grid-count", `${plural(cols.length, "gene")} in ${plural(have.length, "sample")}`,
        missingN ? ` · ${missingN} not screened yet` : ""),
      h("span.sb-space"),
      cols.length ? h("button.btn", { type: "button", onclick: () => {
        const lines = [["Sample", ...cols.map(([g]) => g)], ["Class", ...cols.map(([, v]) => v.cls)],
          ...have.map(([s, rows]) => [s.name, ...cols.map(([g]) => { const r = rows.find((x) => x.Gene === g && want(x)); return r ? r["% Identity"] || "1" : ""; })])];
        download("gene-matrix.tsv", lines.map((l) => l.join("\t")).join("\n") + "\n");
      } }, "Export the matrix") : null);
    if (!have.length) {
      return fill(matrix, h("div.blank",
        h("h3", "No resistance screening to compare yet"),
        h("p", "Run the pipeline (or the Resistance step) for your samples. Their genes then line up here, one column per gene."),
        project.samples.length ? h("button.btn.primary", { type: "button", onclick: () => app.go("#/") }, "Go to the samples") : null));
    }
    if (!cols.length) return fill(matrix, h("div.blank", h("h3", "No genes of this kind were found"), h("p", "None of the screened samples carries one.")));
    // class band above the gene names
    const bands = [];
    for (const [, v] of cols) { if (bands.at(-1)?.cls === v.cls) bands.at(-1).n++; else bands.push({ cls: v.cls, n: 1 }); }
    fill(matrix, h("table.matrix",
      h("thead",
        h("tr.bands", h("th"), bands.map((b) => h("th", { colSpan: b.n, title: b.cls }, h("span", b.cls)))),
        h("tr.genes", h("th", "Sample"), cols.map(([g, v]) => h("th", { title: `${g} · ${v.cls} · in ${plural(v.n, "sample")}` }, h("span", g))))),
      h("tbody", have.map(([s, rows]) => h("tr",
        h("th", h("a", { href: `#/s/${s.id}/amr` }, s.name)),
        cols.map(([g]) => {
          const r = rows.find((x) => x.Gene === g && want(x));
          const id = r ? Number(r["% Identity"]) || 100 : 0;
          return h("td", r ? { class: id >= 99.9 ? "hit" : "hit part", title: `${s.name} · ${g}\n${r.Product || ""}\n${r["% Identity"] || "?"}% identity, ${r["% Coverage"] || "?"}% coverage · ${r.Method || r.Database || ""}` } : null);
        }))))),
    h("p.muted.matrix-key", h("span.key.hit"), "exact or near-exact match", h("span.key.hit.part"), "partial or diverged (below 99.9% identity)"));
  }

  function update() {
    fill(seg, [["genes", "Resistance & virulence genes"], ["tree", "Core-genome tree"]].map(([id, label]) =>
      h("button", { type: "button", "aria-pressed": String(tab === id), onclick: () => { tab = id; pref.set("compare.tab", id); update(); } }, label)));
    if (tab === "tree") {
      if (treePane.parentNode !== body) fill(body, treePane);
      const sig = project.samples.map((s) => s.id + s.name + !!project.currentAssembly(s)).join("|");
      if (sig !== pickerFor) { pickerFor = sig; renderPicker(); }
    } else {
      if (genesPane.parentNode !== body) fill(body, genesPane);
      renderGenes();
    }
  }
  update();
  return { update, primary: () => { if (tab === "tree") step.submit(); }, primaryLabel: () => (tab === "tree" ? "Build the tree" : null) };
}
