// Short-read polishing of a long-read assembly: Polypolish 0.7.1, then pypolca
// 0.5.0 (--careful by default), as their authors recommend. Runs in a worker
// (engine/polish-worker.js): Polypolish and the aligners are WebAssembly tools,
// pypolca's Python runs in Pyodide.

const $ = (sel, root) => root.querySelector(sel);
const FASTA_RE = /\.(fasta|fna|fa|fas|fsa)(\.gz)?$/i;
const FASTQ_RE = /\.(fastq|fq)(\.gz)?$/i;

/** Assembly (one FASTA) and short reads (one or two FASTQ, R1/R2 by name). */
export function classifyPolishInputs(paths) {
  const assemblies = paths.filter((p) => FASTA_RE.test(p));
  const reads = paths.filter((p) => FASTQ_RE.test(p)).sort();
  return { assembly: assemblies[0] || null, extra: assemblies.slice(1), reads };
}

/** Per-contig results from Polypolish's log ("Polishing <name> (<n> bp):" blocks). */
export function parsePolypolishLog(text) {
  const rows = [];
  let cur = null;
  const num = (s) => Number(String(s).replace(/,/g, ""));
  for (const line of text.split("\n")) {
    let m = /^Polishing (\S+) \(([\d,]+) bp\):/.exec(line);
    if (m) { cur = { name: m[1], length: num(m[2]), depth: 0, zero: 0, changed: 0, accuracy: "" }; rows.push(cur); continue; }
    if (!cur) continue;
    if ((m = /mean read depth: ([\d.]+)x/.exec(line))) cur.depth = Number(m[1]);
    else if ((m = /([\d,]+) bp have a depth of zero/.exec(line))) cur.zero = num(m[1]);
    else if ((m = /([\d,]+) positions? changed/.exec(line))) cur.changed = num(m[1]);
    else if ((m = /estimated pre-polishing sequence accuracy: (.+)$/.exec(line))) cur.accuracy = m[1].trim();
  }
  return rows;
}

/** pypolca's report: "Substitution Errors Found: 21" etc. */
export function parsePypolcaReport(text) {
  const get = (label) => {
    const m = new RegExp(label + ":\\s*(\\S+)").exec(text);
    return m ? Number(m[1]) : null;
  };
  return {
    subs: get("Substitution Errors Found"),
    indels: get("Insertion/Deletion Errors Found"),
    size: get("Assembly Size"),
    qv: get("Consensus QV Before Polishing"),
  };
}

export const polish = {
  id: "polish",
  name: "Polish assembly",
  sub: "Polypolish · pypolca",
  template: "tpl-polish",
  worker: "js/engine/polish-worker.js",
  busyLabel: "Polishing…",
  againLabel: "Polish again",
  addHint: "Add an assembly and short reads to start",
  tools: {
    bwa: "vendor/snippy/bwa",
    samtools: "vendor/snippy/samtools",
    freebayes: "vendor/snippy/freebayes",
    polypolish: "vendor/polish/polypolish",
  },
  example: null,
  stages: [
    { id: "index", label: "index assembly" },
    { id: "map", label: "map reads (bwa -a)" },
    { id: "filter", label: "filter pairs" },
    { id: "polish", label: "Polypolish" },
    { id: "pypolca-map", label: "pypolca: map + sort" },
    { id: "pypolca-call", label: "pypolca: freebayes" },
    { id: "pypolca-fix", label: "pypolca: fix" },
  ],
  outputs: [
    { name: "polished.fasta", label: "Polished assembly (FASTA)", primary: true },
    { name: "polypolish.fasta", label: "After Polypolish only (FASTA)" },
    { name: "pypolca.report", label: "pypolca report" },
    { name: "pypolca.vcf", label: "pypolca changes (VCF)" },
    { name: "polypolish.log", label: "Polypolish log" },
    { name: "polish.log", label: "Full log" },
  ],

  buildEnv() { return {}; },

  buildArgs(values, inputPaths) {
    const { assembly, extra, reads } = classifyPolishInputs(inputPaths);
    if (!assembly) throw new Error("Add the assembly to polish as a FASTA file (.fasta, .fna, .fa).");
    if (extra.length) throw new Error("Add one assembly at a time (one FASTA file).");
    if (!reads.length) throw new Error("Add the short reads as FASTQ files (R1 and R2, gzipped or not).");
    if (reads.length > 2) throw new Error("Add the reads of one sample: one FASTQ file, or an R1/R2 pair.");
    return {
      assembly, reads, threads: values.threads,
      careful: values["polish-careful"] !== false,
      pypolca: values["polish-pypolca"] !== false,
    };
  },

  async renderResults(root, outputs, ok) {
    const verdict = $("#verdict", root);
    const stats = $("#stats", root);
    const table = $("#contig-table", root);
    stats.replaceChildren();
    table.replaceChildren();
    if (!ok || !outputs["polished.fasta"]) {
      verdict.textContent = "No polished assembly was produced. Check the log for details.";
      verdict.className = "verdict partial";
      return;
    }
    const contigs = outputs["polypolish.log"] ? parsePolypolishLog(await outputs["polypolish.log"].text()) : [];
    const report = outputs["pypolca.report"] ? parsePypolcaReport(await outputs["pypolca.report"].text()) : null;
    const pp = contigs.reduce((s, c) => s + c.changed, 0);
    const total = contigs.reduce((s, c) => s + c.length, 0);
    const fmt = (n) => (n == null ? "–" : n.toLocaleString());
    verdict.className = "verdict";
    verdict.textContent = `Polypolish changed ${fmt(pp)} position${pp === 1 ? "" : "s"}` +
      (report ? `; pypolca then fixed ${fmt(report.subs)} substitution${report.subs === 1 ? "" : "s"} and ` +
        `${fmt(report.indels)} insertion/deletion${report.indels === 1 ? "" : "s"}.` : ".");
    const stat = (label, v) => `<div><dt>${label}</dt><dd>${v}</dd></div>`;
    stats.innerHTML = [
      stat("Contigs", fmt(contigs.length)),
      stat("Assembly size", fmt(total) + " bp"),
      stat("Polypolish changes", fmt(pp)),
      ...(report ? [stat("pypolca substitutions", fmt(report.subs)), stat("pypolca indels", fmt(report.indels)),
        stat("QV before pypolca", report.qv ?? "–")] : []),
    ].join("");
    table.innerHTML = "<thead><tr><th>Contig</th><th class=\"num\">Length</th><th class=\"num\">Mean depth</th>" +
      "<th class=\"num\">Zero-depth bp</th><th class=\"num\">Polypolish changes</th><th>Accuracy before</th></tr></thead>";
    const tbody = document.createElement("tbody");
    for (const c of [...contigs].sort((a, b) => b.length - a.length)) {
      const tr = document.createElement("tr");
      for (const [v, cls] of [[c.name, ""], [fmt(c.length), "num"], [c.depth.toFixed(1) + "×", "num"],
        [fmt(c.zero), "num"], [fmt(c.changed), "num"], [c.accuracy, ""]]) {
        const td = document.createElement("td");
        td.textContent = v;
        if (cls) td.className = cls;
        tr.append(td);
      }
      tbody.append(tr);
    }
    table.append(tbody);
  },
};
