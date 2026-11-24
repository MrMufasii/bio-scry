// Read QC: fastp for short reads (adapter and quality trimming, with its report)
// and Filtlong for long reads (keep the longest, best reads). Both run in this
// browser; read statistics before and after come from readstats (tools/qc).
import { run as runTool } from "../engine/tools.js";
import { parseReadstats, guessReadType } from "../lib/reads.js";
import { formatBp } from "../lib/assembly.js";

const $ = (sel, root) => root.querySelector(sel);
const FASTQ_RE = /\.(fastq|fq)(\.gz)?$/i;
const NS = "http://www.w3.org/2000/svg";

/** Output name for a read file: S1_R1.fastq.gz -> S1_R1.qc.fastq.gz */
const qcName = (path) => path.split("/").pop().replace(/\.(fastq|fq)(\.gz)?$/i, "") + ".qc.fastq.gz";

async function gzip(bytes) {
  const s = new Blob([bytes]).stream().pipeThrough(new CompressionStream("gzip"));
  return new Response(s).blob();
}

let lastRun = null; // statistics for the results screen
const decoder = new TextDecoder();

export const qc = {
  id: "qc",
  name: "Read QC",
  sub: "fastp · Filtlong",
  template: "tpl-qc",
  busyLabel: "Checking reads…",
  againLabel: "Run QC again",
  addHint: "Add reads to start",
  tools: { fastp: "vendor/qc/fastp", filtlong: "vendor/qc/filtlong", readstats: "vendor/qc/readstats" },
  example: null,
  stages: [
    { id: "inspect", label: "inspect reads" },
    { id: "filter", label: "trim + filter" },
    { id: "summary", label: "summary" },
  ],
  stageFromLine(line) {
    const m = /^>>> stage (\S+)/.exec(line);
    return m ? m[1] : null;
  },
  outputs: [
    { suffix: ".qc.fastq.gz", label: "Cleaned reads", primary: true },
    { name: "fastp.html", label: "fastp report (HTML)" },
    { name: "fastp.json", label: "fastp report (JSON)" },
    { name: "qc.log", label: "Full log" },
  ],
  /** Downloads: one per cleaned read file (named after the input), then the reports. */
  listOutputs(outputs) {
    const reads = Object.keys(outputs).filter((k) => k.endsWith(".qc.fastq.gz")).sort();
    return [
      ...reads.map((name, i) => ({ name, label: reads.length > 1 ? `Cleaned reads (${i ? "R2" : "R1"})` : "Cleaned reads", primary: i === 0 })),
      ...this.outputs.filter((o) => o.name),
    ];
  },

  buildEnv() { return {}; },

  async runOnPage({ files, inputPaths, values, onLine }) {
    const log = [];
    const say = (line) => { log.push(line); onLine(line); };
    const reads = inputPaths.filter((p) => FASTQ_RE.test(p)).sort();
    if (!reads.length) throw new Error("Add reads as FASTQ files (.fastq or .fq, gzipped or not).");
    if (reads.length > 2) throw new Error("Add the reads of one sample at a time (one file, or an R1/R2 pair).");
    const byPath = (p) => files.find((f) => "/input/" + f.name === p);
    // counts, lengths, GC and quality of a read file (an input, or bytes in memory)
    const statsOf = async (path, data) => {
      const r = await runTool("readstats", [path], null, { files: data ? [[path, data]] : [], dirs: [] },
        data ? [] : files, null, {}, {});
      if (r.code !== 0) throw new Error("readstats failed: " + decoder.decode(r.stderr));
      return parseReadstats(decoder.decode(r.stdout));
    };

    say(">>> stage inspect");
    let type = values["qc-type"];
    if (type === "auto") {
      type = await guessReadType(byPath(reads[0]));
      say(`Read type: ${type} reads (from the first 2,000 reads' lengths)`);
    }
    const before = [];
    for (const p of reads) before.push(await statsOf(p));
    say(`Input: ${before.reduce((a, s) => a + s.reads, 0).toLocaleString()} reads, ` +
      `${before.reduce((a, s) => a + s.bases, 0).toLocaleString()} bp`);

    say(">>> stage filter");
    const outputs = {};
    const kept = {}; // cleaned reads' bytes, for their statistics
    let res;
    if (type === "short") {
      const args = ["-i", reads[0], "-o", "/work/out/" + qcName(reads[0])];
      if (reads[1]) args.push("-I", reads[1], "-O", "/work/out/" + qcName(reads[1]));
      // adapter sequence detection for pairs (pairs are otherwise trimmed by overlap)
      if (reads[1] && values["detect-pe"]) args.push("--detect_adapter_for_pe");
      args.push("-w", String(Math.min(values.threads, 16)), "-j", "/work/out/fastp.json", "-h", "/work/out/fastp.html",
        "-l", String(values["min-len"] || 15));
      if (values["cut-right"]) args.push("--cut_right");
      say("$ fastp " + args.join(" "));
      res = await runTool("fastp", args, null, { files: [], dirs: ["/work/out"] }, files, say, {}, { cwd: "/work" });
      for (const [path, data] of res.changed) {
        if (path.startsWith("/work/out/")) { outputs[path.slice(10)] = new Blob([data]); kept[path.slice(10)] = data; }
      }
    } else {
      const args = ["--min_length", String(values["min-len-long"] || 1000)];
      if (values["keep-percent"]) args.push("--keep_percent", String(values["keep-percent"]));
      if (values["target-bases"]) args.push("--target_bases", String(Math.round(Number(values["target-bases"]) * 1e6)));
      if (reads.length > 1) throw new Error("Filtlong takes one long-read file; add one file at a time.");
      args.push(reads[0]);
      say("$ filtlong " + args.join(" "));
      res = await runTool("filtlong", args, null, { files: [], dirs: ["/work"] }, files, say, {}, { cwd: "/work" });
      if (res.code === 0) {
        say("Compressing the kept reads…");
        outputs[qcName(reads[0])] = await gzip(res.stdout);
        kept[qcName(reads[0])] = res.stdout;
      }
    }

    say(">>> stage summary");
    const after = [];
    for (const p of reads) {
      const name = qcName(p);
      if (kept[name]) after.push(await statsOf("/work/" + name.replace(/\.gz$/, ""), kept[name]));
    }
    lastRun = { type, before, after, reads: reads.map((p) => p.split("/").pop()) };
    outputs["qc.log"] = new Blob([log.join("\n") + "\n"]);
    return { code: res.code, outputs };
  },

  async renderResults(root, outputs, ok) {
    const verdict = $("#verdict", root);
    const stats = $("#stats", root);
    const table = $("#qc-table", root);
    const chart = $("#qc-chart", root);
    if (!ok || !lastRun || !lastRun.after.length) {
      verdict.textContent = "QC did not finish. Check the log for details.";
      verdict.className = "verdict partial";
      stats.replaceChildren(); table.replaceChildren(); chart.replaceChildren();
      return;
    }
    const { type, before, after } = lastRun;
    const sum = (xs, k) => xs.reduce((a, s) => a + s[k], 0);
    const rb = sum(before, "reads"), ra = sum(after, "reads"), bb = sum(before, "bases"), ba = sum(after, "bases");
    verdict.className = "verdict";
    verdict.textContent = `Kept ${(100 * ra / rb).toFixed(1)}% of reads and ${(100 * ba / bb).toFixed(1)}% of bases.`;
    const stat = (label, [v, unit]) => `<div><dt>${label}</dt><dd>${v}<small>${unit}</small></dd></div>`;
    stats.innerHTML = [
      stat("Reads kept", [ra.toLocaleString(), ` of ${rb.toLocaleString()}`]),
      stat("Bases kept", formatBp(ba)),
      stat(type === "long" ? "Read N50" : "Mean length", type === "long" ? formatBp(after[0].n50) : [after[0].mean.toFixed(0), "bp"]),
      stat("Mean quality", [after[0].meanQ.toFixed(1), "Q"]),
    ].join("");

    const rows = [
      ["Reads", (s) => s.reads.toLocaleString()],
      ["Bases", (s) => formatBp(s.bases).join(" ")],
      ["Mean length", (s) => s.mean.toFixed(0) + " bp"],
      ["N50", (s) => formatBp(s.n50).join(" ")],
      ["Longest", (s) => formatBp(s.longest).join(" ")],
      ["GC", (s) => (100 * s.gc).toFixed(1) + "%"],
      ["Mean base quality", (s) => "Q" + s.meanQ.toFixed(1)],
    ];
    const cols = [];
    lastRun.reads.forEach((name, i) => {
      cols.push([`${name} before`, before[i]]);
      if (after[i]) cols.push([`after`, after[i]]);
    });
    table.innerHTML = `<thead><tr><th></th>${cols.map(() => '<th class="num"></th>').join("")}</tr></thead>`;
    [...table.tHead.rows[0].cells].slice(1).forEach((th, i) => { th.textContent = cols[i][0]; });
    const tb = table.createTBody();
    for (const [label, f] of rows) {
      const tr = tb.insertRow();
      tr.insertCell().textContent = label;
      for (const [, s] of cols) { const td = tr.insertCell(); td.className = "num"; td.textContent = f(s); }
    }

    const cap = $("#qc-chart-cap", root);
    if (type === "short" && outputs["fastp.json"]) {
      const j = JSON.parse(await outputs["fastp.json"].text());
      const series = [
        ["before", j.read1_before_filtering?.quality_curves?.mean],
        ["after", j.read1_after_filtering?.quality_curves?.mean],
      ].filter(([, v]) => v);
      lineChart(chart, series, { x: "Position in read (R1)", y: "Mean quality", yMin: 0, yMax: 42 });
      cap.textContent = "Mean base quality along read 1, before and after trimming (from fastp's report).";
    } else {
      histogram(chart, [["before", before[0].hist], ["after", after[0].hist]]);
      cap.textContent = "Read lengths before and after filtering (log scale), weighted by bases.";
    }
  },
};

// --- charts ---------------------------------------------------------------------------
function svgEl(tag, attrs, text) {
  const e = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  if (text != null) e.textContent = text;
  return e;
}

function frame(svg, { x, y, xTicks, yTicks, W = 760, H = 260 }) {
  const L = 52, R = 16, T = 14, B = 42;
  svg.replaceChildren();
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  svg.setAttribute("class", "chart");
  const px = (f) => L + f * (W - L - R);
  const py = (f) => H - B - f * (H - T - B);
  for (const [f, label] of yTicks) {
    svg.append(svgEl("line", { x1: L, x2: W - R, y1: py(f), y2: py(f), class: "grid" }));
    svg.append(svgEl("text", { x: L - 8, y: py(f) + 4, "text-anchor": "end", class: "tick" }, label));
  }
  for (const [f, label] of xTicks) {
    svg.append(svgEl("text", { x: px(f), y: H - B + 18, "text-anchor": "middle", class: "tick" }, label));
  }
  svg.append(svgEl("text", { x: (L + W - R) / 2, y: H - 6, "text-anchor": "middle", class: "axis" }, x));
  svg.append(svgEl("text", { x: 14, y: (T + H - B) / 2, transform: `rotate(-90 14 ${(T + H - B) / 2})`, "text-anchor": "middle", class: "axis" }, y));
  return { px, py, W, H, L, R };
}

function legend(svg, names, W, R) {
  names.forEach((n, i) => {
    const x = W - R - 150 + i * 75;
    svg.append(svgEl("rect", { x, y: 8, width: 14, height: 4, rx: 2, class: `s${i}` }));
    svg.append(svgEl("text", { x: x + 20, y: 14, class: "tick" }, n));
  });
}

function lineChart(svg, series, { x, y, yMin, yMax }) {
  const n = Math.max(...series.map(([, v]) => v.length));
  const step = n > 200 ? 50 : n > 60 ? 25 : 10;
  const xTicks = [];
  for (let i = 0; i <= n; i += step) xTicks.push([n > 1 ? i / (n - 1) : 0, String(i)]);
  const yTicks = [0, 10, 20, 30, 40].map((v) => [(v - yMin) / (yMax - yMin), String(v)]);
  const { px, py, W, R } = frame(svg, { x, y, xTicks, yTicks });
  series.forEach(([, v], k) => {
    const d = v.map((q, i) => `${i ? "L" : "M"}${px(n > 1 ? i / (n - 1) : 0).toFixed(1)},${py((q - yMin) / (yMax - yMin)).toFixed(1)}`).join("");
    svg.append(svgEl("path", { d, class: `line s${k}` }));
  });
  legend(svg, series.map(([name]) => name), W, R);
}

function histogram(svg, series) {
  // log10 bins of read length, height = bases in the bin; series: [name, [[length, count]...]]
  let mn = Infinity, hi = 0;
  for (const [, h] of series) if (h.length) { mn = Math.min(mn, h[0][0]); hi = Math.max(hi, h[h.length - 1][0]); }
  const lo = Math.floor(Math.log10(Math.max(1, mn === Infinity ? 1 : mn)) * 10) / 10;
  const top = Math.ceil(Math.log10(Math.max(10, hi)) * 10) / 10;
  const nb = Math.max(10, Math.round((top - lo) * 20));
  const bins = series.map(([, h]) => {
    const b = new Float64Array(nb);
    for (const [x, c] of h) {
      const k = Math.min(nb - 1, Math.max(0, Math.floor(((Math.log10(Math.max(1, x)) - lo) / (top - lo)) * nb)));
      b[k] += x * c;
    }
    return b;
  });
  const max = Math.max(...bins.map((b) => Math.max(...b)));
  const xTicks = [];
  for (let e = Math.ceil(lo); e <= Math.floor(top); e++) {
    xTicks.push([(e - lo) / (top - lo), e >= 6 ? `${10 ** (e - 6)} Mb` : e >= 3 ? `${10 ** (e - 3)} kb` : `${10 ** e} bp`]);
  }
  const { px, py, W, R } = frame(svg, { x: "Read length", y: "Bases", xTicks, yTicks: [[0, "0"], [1, formatBp(max).join(" ")]] });
  bins.forEach((b, k) => {
    let d = `M${px(0)},${py(0)}`;
    for (let i = 0; i < nb; i++) d += `L${px(i / nb).toFixed(1)},${py(b[i] / max).toFixed(1)}L${px((i + 1) / nb).toFixed(1)},${py(b[i] / max).toFixed(1)}`;
    d += `L${px(1)},${py(0)}Z`;
    svg.append(svgEl("path", { d, class: `area s${k}` }));
  });
  legend(svg, series.map(([name]) => name), W, R);
}
