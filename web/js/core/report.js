// Reports: one self-contained HTML document for a sample or for several, made from the
// results the project already holds. Nothing in it is fetched: charts are inline SVG,
// the font and the genome plot are embedded, so the file can be mailed, archived or
// printed to PDF as it is.
import * as project from "./project.js";
import { CREDITS, DATABASES } from "./credits.js";
import { parseBaktaSummary } from "../workflows/bakta.js";
import { nx, formatBp } from "../lib/assembly.js";

const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const nf = (n, d = 0) => (n == null || Number.isNaN(Number(n)) ? "–" : Number(n).toLocaleString("en-GB", { minimumFractionDigits: d, maximumFractionDigits: d }));
const bp = (n) => (n == null ? "–" : formatBp(n).join(" "));
const text = (blob) => (blob ? blob.text() : Promise.resolve(""));
const tsv = (t) => {
  const rows = t.split("\n").filter((l) => l && !l.startsWith("##")).map((l) => l.split("\t"));
  const head = (rows.shift() || []).map((x) => x.replace(/^#/, ""));
  return rows.map((r) => Object.fromEntries(head.map((k, i) => [k, r[i] ?? ""])));
};
const clock = (s) => (s >= 60 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${s} s`);

// --- which programs and reference data a step used ------------------------------------------
const credit = (name) => CREDITS.find((c) => c.name === name);
const version = (c) => String(c.version).split(/[;(,]/)[0].trim();
/** [credit name, label override] per workflow; functions of the step's settings where the choice depends on them. */
const PROGRAMS = {
  qc: (v) => (v["qc-type"] === "short" ? [["fastp"]]
    : [[v["long-filter"] === "chopper" ? "chopper" : "Filtlong"], v.porechop && ["Porechop_ABI (adapter set and alignment code)", "Porechop_ABI adapters"]]),
  flye: () => [["Flye"]],
  raven: () => [["Raven"]],
  "short-asm": () => [["SPAdes"]],
  hybrid: () => [["Unicycler"], ["SPAdes"], ["Racon"]],
  "ref-asm": () => [["minimap2 (reference-guided assembly)", "minimap2"], ["samtools consensus (reference-guided assembly)", "samtools consensus"], ["RagTag"]],
  polish: () => [["Polypolish"], ["pypolca"], ["BWA"]],
  quality: () => [["CheckM"], ["Prodigal"], ["HMMER"], ["pplacer and guppy", "pplacer"], ["QUAST (metrics, ported to JavaScript)", "QUAST 5.2.0 metrics", true]],
  annotate: () => [["Bakta"], ["tRNAscan-SE"], ["ARAGORN"], ["Infernal (with Easel)", "Infernal"], ["PILER-CR"], ["DIAMOND"], ["AMRFinderPlus"]],
  amr: (v) => [["AMRFinderPlus"], v.plus && ["StxTyper"], Object.keys(v).some((k) => k.startsWith("abr-") && v[k]) && ["ABRicate"], ["BLAST+"]],
  plasmids: () => [["MOB-suite"], ["Mash"], ["BLAST+"]],
};
const SPECIES = [["sourmash (method re-implemented as fracgather)", "sourmash gather method", true]];
const ABR_DB = { "abr-vfdb": /^VFDB/, "abr-plasmidfinder": /^PlasmidFinder/, "abr-resfinder": /^ResFinder/, "abr-card": /^CARD/, "abr-ecoli_vf": /^ecoli_vf/ };
const DATA = {
  quality: () => [/^CheckM reference data/],
  annotate: () => [/^Bakta database/],
  amr: (v) => [/^AMRFinderPlus database/, ...Object.entries(ABR_DB).filter(([k]) => v[k]).map(([, re]) => re)],
  plasmids: () => [/^MOB-suite database/],
};
const DB_VERSION = [[/^CheckM/, "2015-01-16"], [/^MOB-suite/, "3.1.8 (2023-12-08)"], [/^(VFDB|CARD|ResFinder|PlasmidFinder|ecoli_vf)/, "as bundled with ABRicate 1.4.0"]];
const dbVersion = (d) => {
  const fixed = DB_VERSION.find(([re]) => re.test(d.name));
  if (fixed) return fixed[1];
  const v = String(d.version);
  const m = /^[\w.\-]+(?: \([\d-]+\))?/.exec(v);
  return (/^(the|as|taxdump)/.test(v) ? v.split(/[;(,]/)[0] : m ? m[0] : v.split(/[;,]/)[0]).trim().replace(/_/g, " ");
};
/** The settings worth printing, as "name value" pairs, in the form's own words. */
const SETTINGS = {
  qc: (v) => (v["qc-type"] === "short" ? [["minimum length", v["min-len"]], v["cut-right"] && ["sliding-window trimming", "on"]]
    : [["minimum length", v["min-len-long"]], v["keep-percent"] && ["keep best", v["keep-percent"] + " % of bases"], v["target-bases"] && ["target bases", v["target-bases"]], ["adapter trimming", v.porechop ? "on" : "off"]]),
  flye: (v) => [["read type", String(v["read-type"] || "").replace(/^--/, "")], v["genome-size"] && ["genome size", v["genome-size"]], ["polishing iterations", v.iterations], v.meta && ["metagenome mode", "on"]],
  raven: (v) => [v.polish != null && ["polishing rounds", v.polish]],
  "short-asm": (v) => [["mode", String(v.mode || "").replace(/^--/, "")], v.kmers && ["k-mer sizes", v.kmers]],
  hybrid: (v) => [["mode", v["uni-mode"]], v["uni-no-rotate"] && ["rotation to dnaA", "off"]],
  quality: (v) => [["marker set", v.lineage ? "lineage-specific" : v["taxon-name"] ? `${v["taxon-rank"]} ${v["taxon-name"]}` : v.markers]],
  annotate: (v) => [["translation table", v["translation-table"]], v.genus && ["genus", v.genus], v.species && ["species", v.species], v.complete && ["complete genome", "yes"]],
  amr: (v) => [["organism", v.organism], ["minimum identity", v.minid + " %"], ["minimum coverage", v.mincov + " %"]],
  plasmids: (v) => [["mode", v.mode === "recon" ? "reconstruction and typing" : "typing"]],
};

// --- gathering ------------------------------------------------------------------------------
function fastaStats(t) {
  const lengths = [];
  let n = -1, gc = 0, acgt = 0;
  for (const line of t.split("\n")) {
    if (line.startsWith(">")) { lengths[++n] = 0; continue; }
    if (n < 0) continue;
    const s = line.trim();
    lengths[n] += s.length;
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i) & 0xdf;
      if (c === 71 || c === 67) { gc++; acgt++; } else if (c === 65 || c === 84) acgt++;
    }
  }
  lengths.sort((a, b) => b - a);
  const total = lengths.reduce((a, b) => a + b, 0);
  return { lengths, total, contigs: lengths.length, largest: lengths[0] || 0, n50: nx(lengths, 0.5), n90: nx(lengths, 0.9), gc: acgt ? (100 * gc) / acgt : NaN };
}

/** The genome plot, made small enough to carry in the document. */
async function shrink(blob, width = 900) {
  try {
    const img = await createImageBitmap(blob);
    const k = Math.min(1, width / img.width);
    const c = document.createElement("canvas");
    c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
    const g = c.getContext("2d");
    g.fillStyle = "#fff"; g.fillRect(0, 0, c.width, c.height);
    g.drawImage(img, 0, 0, c.width, c.height);
    return c.toDataURL("image/jpeg", 0.86);
  } catch { return null; }
}

async function collect(s) {
  const defs = project.stepDefs(s);
  const done = (key) => { const st = project.peekStep(s, key); return st?.state === "done" && st.ok !== false && st.outputs ? st : null; };
  const out = (key, name) => done(key)?.outputs[name];
  const d = { s, name: s.name, notes: s.notes || "", facts: s.facts, defs,
    files: [...s.short.map((f) => [f, "short reads"]), ...s.long.map((f) => [f, "long reads"]), ...(s.assembly ? [[s.assembly, "assembly"]] : []), ...(s.reference ? [[s.reference, "reference"]] : [])] };

  // reads
  d.qc = [];
  for (const key of ["qc-short", "qc-long"]) {
    const st = done(key);
    if (!st) continue;
    const row = { kind: key === "qc-short" ? "Short reads" : "Long reads", note: s.facts.notes?.[key] || "" };
    const fj = st.outputs["fastp.json"];
    if (fj) {
      try {
        const j = JSON.parse(await text(fj)).summary;
        row.before = { reads: j.before_filtering.total_reads, bases: j.before_filtering.total_bases, q30: 100 * j.before_filtering.q30_rate };
        row.after = { reads: j.after_filtering.total_reads, bases: j.after_filtering.total_bases, q30: 100 * j.after_filtering.q30_rate };
      } catch { /* the note still says what was kept */ }
    } else {
      const log = await text(st.outputs["qc.log"]);
      const m = /Input: ([\d,]+) reads, ([\d,]+) bp/.exec(log);
      const k = /Kept ([\d.]+)% of reads and ([\d.]+)% of bases/.exec(row.note);
      if (m) {
        row.before = { reads: Number(m[1].replace(/,/g, "")), bases: Number(m[2].replace(/,/g, "")) };
        if (k) row.after = { reads: Math.round(row.before.reads * k[1] / 100), bases: Math.round(row.before.bases * k[2] / 100) };
      }
    }
    d.qc.push(row);
  }

  // assembly
  const asm = project.currentAssembly(s);
  if (asm) {
    d.assembly = { ...fastaStats(await asm.text()), source: s.facts.assembly?.source || project.assemblySource(s) };
    const info = out("assemble", "assembly_info.txt");
    if (info) {
      const rows = tsv(await text(info));
      d.assembly.circular = rows.filter((r) => r["circ."] === "Y").length;
      const cov = rows.reduce((a, r) => a + Number(r.length) * Number(r["cov."]), 0) / rows.reduce((a, r) => a + Number(r.length), 0);
      if (cov) d.assembly.coverage = cov;
    }
  }

  // quality
  const q = tsv(await text(out("quality", "quality.tsv")))[0];
  if (q) {
    const num = (re) => { const k = Object.keys(q).find((x) => re.test(x)); return k ? Number(q[k]) : NaN; };
    d.quality = { lineage: q["Marker lineage"] || "", completeness: num(/^completeness/i), contamination: num(/^contamination/i), heterogeneity: num(/^strain/i) };
  }

  // annotation
  const ann = done("annotate");
  if (ann) {
    const txt = Object.keys(ann.outputs).find((k) => k.endsWith(".txt"));
    if (txt) d.annotation = parseBaktaSummary(await text(ann.outputs[txt])).annotation;
    const png = Object.keys(ann.outputs).find((k) => k.endsWith(".png"));
    if (png) d.plot = await shrink(ann.outputs[png]);
  }

  // resistance and virulence
  if (done("amr")) {
    const rows = tsv(await text(out("amr", "amr-combined.tsv")));
    d.amr = {
      resistance: rows.filter((r) => /resistance|AMR/i.test(r.Type) && !/virulence/i.test(r.Type)),
      virulence: rows.filter((r) => /virulence/i.test(r.Type)),
      other: rows.filter((r) => !/resistance|AMR|virulence/i.test(r.Type)),
    };
  }

  // plasmids
  const pl = done("plasmids");
  if (pl) {
    const typed = Object.keys(pl.outputs).find((k) => k.endsWith("mobtyper_results.txt"));
    const rep = Object.keys(pl.outputs).find((k) => k.endsWith("contig_report.txt"));
    d.plasmids = { list: typed ? tsv(await text(pl.outputs[typed])) : [], note: s.facts.notes?.plasmids || "" };
    if (rep) {
      const rows = tsv(await text(pl.outputs[rep]));
      d.plasmids.chromosome = rows.filter((r) => r.molecule_type === "chromosome").reduce((a, r) => a + Number(r.size), 0);
      d.plasmids.contigs = Object.fromEntries(d.plasmids.list.map((p) => [p.primary_cluster_id, rows.filter((r) => r.primary_cluster_id === p.primary_cluster_id).length]));
    }
  }

  // methods
  d.methods = [];
  for (const def of defs) {
    const st = done(def.key);
    if (!st) continue;
    const v = st.values?.() || {};
    const id = def.wf.id;
    let progs = (PROGRAMS[id]?.(v) || []).filter(Boolean);
    if (id === "qc" && s.facts.species && v.species) progs = [...progs, ...SPECIES];
    d.methods.push({ label: def.label, seconds: st.seconds,
      programs: progs.map(([name, label, bare]) => ({ c: credit(name), label: label || name, bare })).filter((p) => p.c),
      settings: (SETTINGS[id]?.(v) || []).filter((x) => x && x[1] !== "" && x[1] != null),
      data: [...(DATA[id]?.(v) || []), ...(id === "qc" && s.facts.species ? [/^GTDB/] : [])].map((re) => DATABASES.find((x) => re.test(x.name))).filter(Boolean) });
  }
  return d;
}

// --- charts ---------------------------------------------------------------------------------
const INK = "#11161b", INK2 = "#4a535d", INK3 = "#7b8591", LINE = "#dfe3e8", ACCENT = "#d9541f";
const niceStep = (span, n) => { const raw = span / n, p = 10 ** Math.floor(Math.log10(raw)); return [1, 2, 2.5, 5, 10].map((m) => m * p).find((x) => x >= raw); };
const short = (n) => (n >= 1e6 ? (n / 1e6).toFixed(n % 1e6 ? 1 : 0) + " Mb" : n >= 1e3 ? Math.round(n / 1e3) + " kb" : String(n));

/** Cumulative length over the contigs from the longest down: where it flattens, the small contigs start. */
function cumulativeChart(a) {
  const W = 420, H = 190, L = 54, R = 14, T = 12, B = 34, w = W - L - R, h = H - T - B;
  const n = a.lengths.length, total = a.total;
  const x = (i) => L + (w * i) / Math.max(1, n), y = (v) => T + h - (h * v) / total;
  let cum = 0, d = `M${L},${y(0)}`, n50x = null;
  a.lengths.forEach((len, i) => {
    cum += len; d += ` L${x(i + 1).toFixed(1)},${y(cum).toFixed(1)}`;
    if (n50x == null && cum >= total / 2) n50x = x(i + 1);
  });
  const ys = niceStep(total, 4), ticks = [];
  for (let v = 0; v <= total * 1.001; v += ys) ticks.push(v);
  const xs = Math.max(1, niceStep(n, 5)), xt = [];
  for (let i = 0; i <= n; i += Math.round(xs) || 1) xt.push(i);
  return `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Cumulative assembly length by contig">
${ticks.map((v) => `<line x1="${L}" x2="${W - R}" y1="${y(v).toFixed(1)}" y2="${y(v).toFixed(1)}" stroke="${LINE}"/><text x="${L - 6}" y="${(y(v) + 3.5).toFixed(1)}" text-anchor="end" class="tk">${short(v)}</text>`).join("")}
${xt.map((i) => `<text x="${x(i).toFixed(1)}" y="${H - B + 14}" text-anchor="middle" class="tk">${i}</text>`).join("")}
<line x1="${L}" x2="${W - R}" y1="${y(total / 2).toFixed(1)}" y2="${y(total / 2).toFixed(1)}" stroke="${INK3}" stroke-dasharray="3 3"/>
${n50x != null ? `<line x1="${n50x.toFixed(1)}" x2="${n50x.toFixed(1)}" y1="${y(total / 2).toFixed(1)}" y2="${T + h}" stroke="${INK3}" stroke-dasharray="3 3"/>` : ""}
<path d="${d}" fill="none" stroke="${ACCENT}" stroke-width="2" stroke-linejoin="round"/>
<text x="${W - R}" y="${(y(total / 2) - 5).toFixed(1)}" text-anchor="end" class="tk">half the assembly: N50 ${short(a.n50)}</text>
<text x="${L + w / 2}" y="${H - 4}" text-anchor="middle" class="ax">contigs, longest first</text></svg>`;
}

/** The contigs drawn to scale as one bar, longest first; the many small ones run together at the end. */
function contigStrip(a) {
  const W = 420, H = 40, gap = 1.5;
  let x = 0, out = "";
  const shown = a.lengths.filter((l) => (W * l) / a.total >= 2.5);
  const restLen = a.total - shown.reduce((p, c) => p + c, 0);
  shown.forEach((len, i) => {
    const w = (W * len) / a.total;
    out += `<rect x="${x.toFixed(1)}" y="0" width="${Math.max(1, w - gap).toFixed(1)}" height="20" rx="2" fill="${i % 2 ? INK2 : INK}"/>`;
    if (w > 54 && (shown.length === a.contigs || x + 40 < W - 150)) out += `<text x="${(x + 5).toFixed(1)}" y="34" class="tk">${short(len)}</text>`;
    x += w;
  });
  if (restLen > 0) out += `<rect x="${x.toFixed(1)}" y="0" width="${Math.max(1, W - x).toFixed(1)}" height="20" rx="2" fill="${LINE}"/>`;
  const rest = a.contigs - shown.length;
  return `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Contigs to scale">${out}${rest > 0 ? `<text x="${W}" y="34" text-anchor="end" class="tk">${rest} smaller contig${rest === 1 ? "" : "s"}, ${short(restLen)}</text>` : ""}</svg>`;
}

const meter = (pct, bad = false) => `<span class="meter"><i style="width:${Math.max(0, Math.min(100, pct)).toFixed(1)}%${bad ? ";background:#c5352b" : ""}"></i></span>`;

// --- sections -------------------------------------------------------------------------------
const table = (head, rows, cls = "") => `<table class="${cls}"><thead><tr>${head.map((x) => `<th${/^#/.test(x) ? ' class="num"' : ""}>${esc(x.replace(/^#/, ""))}</th>`).join("")}</tr></thead>
<tbody>${rows.map((r) => `<tr>${r.map((c, i) => `<td${/^#/.test(head[i]) ? ' class="num"' : ""}>${c}</td>`).join("")}</tr>`).join("")}</tbody></table>`;
const stat = (label, value, sub = "") => `<div class="stat"><dt>${esc(label)}</dt><dd>${value}</dd>${sub ? `<small>${sub}</small>` : ""}</div>`;

function keyFigures(d) {
  const f = d.facts, out = [];
  if (f.species) out.push(stat("Species", `<i>${esc(f.species.name)}</i>`, f.species.mixed ? `possible contamination: ${esc(f.species.flags.join(", "))}` : `${f.species.share.toFixed(0)} % of identified k-mers`));
  if (d.assembly) out.push(stat("Assembly", bp(d.assembly.total), `${nf(d.assembly.contigs)} contig${d.assembly.contigs === 1 ? "" : "s"} · N50 ${bp(d.assembly.n50)}`));
  if (d.quality && !Number.isNaN(d.quality.completeness)) out.push(stat("Completeness", d.quality.completeness.toFixed(1) + " %", `${d.quality.contamination.toFixed(2)} % contamination`));
  if (d.annotation) out.push(stat("Genes", nf(d.annotation.CDSs), `${nf(d.annotation.tRNAs)} tRNA · ${nf(d.annotation.rRNAs)} rRNA`));
  if (d.amr) out.push(stat("Resistance", `${d.amr.resistance.length} gene${d.amr.resistance.length === 1 ? "" : "s"}`, `${d.amr.virulence.length} virulence factor${d.amr.virulence.length === 1 ? "" : "s"}`));
  if (d.plasmids) out.push(stat("Plasmids", String(d.plasmids.list.length), d.plasmids.list.map((p) => p["rep_type(s)"]).filter((x) => x && x !== "-").join(", ")));
  return out.length ? `<dl class="stats">${out.join("")}</dl>` : "";
}

function sampleSections(d) {
  const sec = [];
  const pending = d.defs.filter((x) => project.statusOf(d.s, x.key) !== "done").map((x) => x.label);

  sec.push(`<h3>Input</h3>${table(["File", "Kind", "#Size"], d.files.map(([f, kind]) => [`<code>${esc(f.name)}</code>`, kind, esc(formatBp(f.size).join(" ").replace(/b$/, "B").replace("bp", "B"))]))}
${d.notes ? `<p class="notes"><b>Notes.</b> ${esc(d.notes)}</p>` : ""}`);

  if (d.qc.length) {
    sec.push(`<h3>Reads</h3>${table(["Reads", "#Reads in", "#Bases in", "#Reads kept", "#Bases kept", "Kept"], d.qc.map((r) => [r.kind, nf(r.before?.reads), bp(r.before?.bases), nf(r.after?.reads), bp(r.after?.bases),
      r.before && r.after ? `${meter((100 * r.after.bases) / r.before.bases)} ${((100 * r.after.bases) / r.before.bases).toFixed(1)} % of bases` : esc(r.note)]))}
${d.qc.some((r) => r.before?.q30 != null) ? `<p class="cap">${d.qc.filter((r) => r.before?.q30 != null).map((r) => `${r.kind}: ${r.before.q30.toFixed(1)} % of bases at Q30 or better before filtering, ${r.after.q30.toFixed(1)} % after.`).join(" ")}</p>` : ""}`);
  }

  if (d.assembly) {
    const a = d.assembly;
    sec.push(`<h3>Assembly</h3><div class="cols"><div>${table(["Measure", "#Value"], [
      ["Total length", nf(a.total) + " bp"], ["Contigs", nf(a.contigs)], a.circular != null && ["Circular contigs", nf(a.circular)], ["Largest contig", nf(a.largest) + " bp"],
      ["N50", nf(a.n50) + " bp"], ["N90", nf(a.n90) + " bp"], ["GC content", Number.isNaN(a.gc) ? "–" : a.gc.toFixed(2) + " %"],
      a.coverage && ["Mean read depth", a.coverage.toFixed(0) + "×"], ["Source", esc(a.source || "")]].filter(Boolean), "kv")}</div>
<figure>${contigStrip(a)}${a.contigs > 2 ? cumulativeChart(a) : ""}<figcaption>Contigs to scale, longest first${a.contigs > 2 ? "; below, the length reached as contigs are added" : ""}.</figcaption></figure></div>`);
  }

  if (d.quality) {
    const q = d.quality;
    sec.push(`<h3>Quality</h3>${table(["Measure", "Value", ""], [
      ["Completeness", Number.isNaN(q.completeness) ? "–" : q.completeness.toFixed(2) + " %", Number.isNaN(q.completeness) ? "" : meter(q.completeness)],
      ["Contamination", Number.isNaN(q.contamination) ? "–" : q.contamination.toFixed(2) + " %", Number.isNaN(q.contamination) ? "" : meter(q.contamination, true)],
      !Number.isNaN(q.heterogeneity) && ["Strain heterogeneity", q.heterogeneity.toFixed(2) + " %", ""],
      ["Marker set", esc(q.lineage), ""]].filter(Boolean), "kv")}
<p class="cap">Share of the marker genes expected in this lineage that are present once (completeness) or more than once (contamination).</p>`);
  }

  if (d.annotation || d.plot) {
    const a = d.annotation || {};
    const rows = [["Protein-coding genes", a.CDSs], ["of them hypothetical", a.hypotheticals], ["Pseudogenes", a.pseudogenes], ["tRNA", a.tRNAs], ["tmRNA", a.tmRNAs], ["rRNA", a.rRNAs],
      ["ncRNA", a.ncRNAs], ["CRISPR arrays", a["CRISPR arrays"]], ["Short ORFs", a.sORFs], ["Origins of replication", (Number(a.oriCs) || 0) + (Number(a.oriVs) || 0)], ["Origins of transfer", a.oriTs]]
      .filter((r) => r[1] != null && r[1] !== "").map(([k, v]) => [k, nf(v)]);
    sec.push(`<h3>Annotation</h3><div class="cols"><div>${table(["Feature", "#Count"], rows, "kv")}</div>
${d.plot ? `<figure class="plot"><img src="${d.plot}" alt="Genome plot"><figcaption>Genome plot: genes on both strands, GC content and GC skew.</figcaption></figure>` : ""}</div>`);
  }

  if (d.amr) {
    const r = d.amr.resistance;
    const loc = (x) => esc((x.Location || "").replace(/ ([+-])$/, " ($1)"));
    sec.push(`<h3>Resistance and virulence</h3>${r.length
      ? table(["Gene", "Class", "Subclass", "#Identity %", "#Coverage %", "Location", "Method", "Database"], r.map((x) => [`<i>${esc(x.Gene)}</i>`, esc((x.Class || "").toLowerCase()), esc((x.Subclass || "").toLowerCase()), esc(x["% Identity"]), esc(x["% Coverage"]), `<code>${loc(x)}</code>`, esc(x.Method), esc(x.Database)]), "wide")
      : `<p>No resistance gene or point mutation was found.</p>`}
${d.amr.virulence.length ? `<p class="genes"><b>${d.amr.virulence.length} virulence factor${d.amr.virulence.length === 1 ? "" : "s"}.</b> ${[...new Set(d.amr.virulence.map((x) => x.Gene))].map((g) => `<i>${esc(g)}</i>`).join(", ")}</p>` : ""}
${d.amr.other.length ? `<p class="genes"><b>Other hits.</b> ${d.amr.other.map((x) => `<i>${esc(x.Gene)}</i> (${esc(x.Type.toLowerCase())})`).join(", ")}</p>` : ""}
${d.facts.notes?.amr && /point mutations were not searched/.test(d.facts.notes.amr) ? `<p class="cap">Point mutations were not searched: no organism was set for this sample.</p>` : ""}`);
  }

  if (d.plasmids) {
    const p = d.plasmids.list;
    const dash = (x) => (x && x !== "-" ? esc(x) : "–");
    sec.push(`<h3>Plasmids</h3>${p.length
      ? table(["Plasmid", "#Size", "#Contigs", "#GC %", "Replicon", "Relaxase", "Mobility", "Nearest known plasmid"], p.map((x) => [`<code>${esc(x.primary_cluster_id || x.sample_id)}</code>`, nf(x.size) + " bp", nf(d.plasmids.contigs?.[x.primary_cluster_id] ?? x.num_contigs), (100 * Number(x.gc)).toFixed(1),
        dash(x["rep_type(s)"]), dash(x["relaxase_type(s)"]), dash(x.predicted_mobility), `${dash(x.mash_nearest_neighbor)}${x.mash_neighbor_identification && x.mash_neighbor_identification !== "-" ? ` <small><i>${esc(x.mash_neighbor_identification)}</i></small>` : ""}`]), "wide")
      : `<p>${esc(d.plasmids.note || "No plasmid was found.")}</p>`}
${d.plasmids.chromosome ? `<p class="cap">${nf(d.plasmids.chromosome)} bp were assigned to the chromosome.</p>` : ""}`);
  }

  if (pending.length) sec.push(`<p class="cap pending">Not run for this sample: ${esc(pending.join(", "))}.</p>`);
  return sec.join("\n");
}

function methodsSection(all) {
  // one row per step and distinct choice of programs and settings; the samples that share it are named
  const rows = new Map(), refs = [], data = new Map();
  const cite = (list) => (list || []).map((c) => {
    let i = refs.findIndex((r) => r.text === c.text);
    if (i < 0) { refs.push(c); i = refs.length - 1; }
    return i + 1;
  });
  for (const d of all) {
    for (const m of d.methods) {
      const progs = m.programs.map((p) => `${esc(p.label)}${p.bare ? "" : " " + esc(version(p.c))}<sup>${cite(p.c.cite).join(",")}</sup>`).join(", ");
      const set = m.settings.map(([k, v]) => `${esc(k)} ${esc(v)}`).join("; ");
      const key = m.label + "|" + progs + "|" + set;
      if (!rows.has(key)) rows.set(key, { label: m.label, progs, set, samples: [] });
      rows.get(key).samples.push(d.name);
      for (const db of m.data) if (!data.has(db.name)) data.set(db.name, { db, n: cite(db.cite) });
    }
  }
  if (!rows.size) return "";
  const many = all.length > 1;
  return `<section class="methods"><h2>Methods</h2>
<p>Every analysis ran in the web browser on the user's computer with Bio-Scry, which runs the programs below compiled to WebAssembly. No data left the computer.</p>
${table(["Step", "Programs", "Settings", ...(many ? ["Samples"] : [])], [...rows.values()].map((r) => [esc(r.label), r.progs, r.set || "defaults", ...(many ? [r.samples.length === all.length ? "all" : esc(r.samples.join(", "))] : [])]), "wide")}
${data.size ? `<h3>Reference data</h3>${table(["Database", "Version", "Terms"], [...data.values()].map(({ db, n }) => [`${esc(db.name)}<sup>${n.join(",")}</sup>`, esc(dbVersion(db)), esc(db.licence || "")]), "wide")}
${[...data.values()].some(({ db }) => /NC|non-commercial|academic/i.test(db.licence || "")) ? `<p class="cap">Some of these databases are free for academic and other non-commercial use only; commercial users need the provider's licence.</p>` : ""}` : ""}
<h3>References</h3><ol class="refs">${refs.map((r) => `<li>${esc(r.text)}${r.doi ? ` <a href="https://doi.org/${esc(r.doi)}">doi:${esc(r.doi)}</a>` : ""}</li>`).join("")}</ol></section>`;
}

function summarySection(all) {
  const classes = [...new Set(all.flatMap((d) => (d.amr ? d.amr.resistance.flatMap((r) => (r.Class || "").toLowerCase().split("/")) : [])).filter(Boolean))].sort();
  const maxLen = Math.max(1, ...all.map((d) => d.assembly?.total || 0));
  return `<section><h2>Samples</h2>
${table(["Sample", "Species", "#Assembly", "", "#Contigs", "#N50", "#Complete", "#Contam.", "#Genes", "#Resistance", "#Plasmids"], all.map((d, i) => [
    `<a href="#s${i}">${esc(d.name)}</a>`, d.facts.species ? `<i>${esc(d.facts.species.name)}</i>` : "–", d.assembly ? bp(d.assembly.total) : "–", d.assembly ? meter((100 * d.assembly.total) / maxLen) : "",
    d.assembly ? nf(d.assembly.contigs) : "–", d.assembly ? bp(d.assembly.n50) : "–",
    d.quality && !Number.isNaN(d.quality.completeness) ? d.quality.completeness.toFixed(1) + " %" : "–", d.quality && !Number.isNaN(d.quality.contamination) ? d.quality.contamination.toFixed(2) + " %" : "–",
    d.annotation ? nf(d.annotation.CDSs) : "–", d.amr ? String(d.amr.resistance.length) : "–", d.plasmids ? String(d.plasmids.list.length) : "–"]), "wide")}
${classes.length ? `<h3>Resistance genes by drug class</h3>
${table(["Sample", ...classes], all.filter((d) => d.amr).map((d) => [esc(d.name), ...classes.map((c) => {
    const genes = [...new Set(d.amr.resistance.filter((r) => (r.Class || "").toLowerCase().split("/").includes(c)).map((r) => r.Gene))];
    return genes.length ? `<i>${genes.map(esc).join(", ")}</i>` : `<span class="nil">·</span>`;
  })]), "wide matrix")}` : ""}</section>`;
}

// --- the document ---------------------------------------------------------------------------
let fontCss = null;
async function fonts() {
  if (fontCss != null) return fontCss;
  const b64 = async (url) => {
    const buf = new Uint8Array(await (await fetch(new URL(url, import.meta.url))).arrayBuffer());
    let s = "";
    for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode(...buf.subarray(i, i + 0x8000));
    return btoa(s);
  };
  try {
    const [sans, mono] = await Promise.all([b64("../../fonts/ibm-plex-sans-latin-wght-normal.woff2"), b64("../../fonts/ibm-plex-mono-latin-400-normal.woff2")]);
    fontCss = `@font-face{font-family:"IBM Plex Sans";src:url(data:font/woff2;base64,${sans}) format("woff2");font-weight:100 700}
@font-face{font-family:"IBM Plex Mono";src:url(data:font/woff2;base64,${mono}) format("woff2");font-weight:400}`;
  } catch { fontCss = ""; }
  return fontCss;
}

const CSS = `
:root{--ink:${INK};--ink2:${INK2};--ink3:${INK3};--line:${LINE};--accent:${ACCENT}}
*{box-sizing:border-box}
html{background:#eceef1}
body{margin:0;font:400 10.5pt/1.5 "IBM Plex Sans",system-ui,-apple-system,"Segoe UI",sans-serif;color:var(--ink);-webkit-print-color-adjust:exact;print-color-adjust:exact}
.page{max-width:210mm;margin:18px auto;padding:16mm 16mm 14mm;background:#fff;box-shadow:0 1px 3px rgba(17,22,27,.12)}
header.top{display:flex;justify-content:space-between;align-items:flex-end;gap:20px;padding-bottom:10px;border-bottom:2px solid var(--ink)}
.brand{font-weight:600;font-size:10pt;letter-spacing:-.01em;white-space:nowrap}.brand i{font-style:normal;color:var(--accent)}
h1{margin:0;font-size:21pt;font-weight:600;letter-spacing:-.02em;line-height:1.15}
.kicker{margin:0 0 3px;font-size:8.5pt;font-weight:600;letter-spacing:.08em;text-transform:uppercase;color:var(--accent)}
.meta{margin:8px 0 0;color:var(--ink2);font-size:9.5pt}
h2{margin:26px 0 8px;font-size:14pt;font-weight:600;letter-spacing:-.012em;break-after:avoid}
h3{margin:20px 0 6px;font-size:8.5pt;font-weight:600;letter-spacing:.08em;text-transform:uppercase;color:var(--ink3);break-after:avoid}
p{margin:6px 0}a{color:inherit}
code{font:400 9pt "IBM Plex Mono",ui-monospace,Menlo,monospace}
section.sample{break-before:page;padding-top:2px}
section.sample>h2{margin-top:30px;padding-bottom:6px;border-bottom:1px solid var(--ink);font-size:16pt}
.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(120px,1fr));gap:0;margin:12px 0 4px;border:1px solid var(--line);border-radius:6px;overflow:hidden}
.stat{padding:9px 12px 10px;box-shadow:1px 0 0 var(--line),0 1px 0 var(--line)}
.stat dt{font-size:8.5pt;color:var(--ink3);font-weight:500}.stat dd{margin:1px 0 0;font-size:14pt;font-weight:600;letter-spacing:-.015em;line-height:1.25}
.stat small{display:block;font-size:8.5pt;color:var(--ink2);line-height:1.35}
table{width:100%;border-collapse:collapse;font-size:9.5pt;font-variant-numeric:tabular-nums;break-inside:auto}
th{white-space:nowrap;text-align:left;font-size:8.5pt;font-weight:500;color:var(--ink3);padding:4px 8px 4px 0;border-bottom:1px solid var(--ink);vertical-align:bottom}
td{padding:4px 8px 4px 0;border-bottom:1px solid var(--line);vertical-align:top}
tr{break-inside:avoid}.num{text-align:right}td.num{white-space:nowrap}
th:last-child,td:last-child{padding-right:0}
table.kv td:first-child{color:var(--ink2)}table.kv{max-width:100%}
table.wide{font-size:9pt}table.matrix .nil{color:var(--line)}
.cols{display:grid;grid-template-columns:minmax(0,5fr) minmax(0,6fr);gap:22px;align-items:start}
figure{margin:0}figure svg{display:block;width:100%;height:auto;margin-bottom:8px}
figcaption,.cap{font-size:8.5pt;color:var(--ink3);margin-top:4px}
.plot img{display:block;width:100%;height:auto}
.tk{font:400 10px "IBM Plex Sans",sans-serif;fill:var(--ink3)}.ax{font:500 10.5px "IBM Plex Sans",sans-serif;fill:var(--ink2)}
.meter{display:inline-block;width:64px;height:6px;border-radius:3px;background:var(--line);vertical-align:1px;overflow:hidden}.meter i{display:block;height:100%;background:var(--ink)}
.genes{font-size:9pt;color:var(--ink2)}.genes b{color:var(--ink);font-weight:600}
.notes{padding:8px 10px;border-left:3px solid var(--line);color:var(--ink2);margin-top:10px}
.pending{margin-top:14px}
sup{font-size:7pt;color:var(--ink3);margin-left:1px;line-height:0}
.refs{margin:0;padding-left:18px;font-size:8.5pt;color:var(--ink2)}.refs li{margin-bottom:3px;break-inside:avoid}.refs a{color:var(--ink3)}
footer{margin-top:26px;padding-top:8px;border-top:1px solid var(--line);font-size:8pt;color:var(--ink3);display:flex;justify-content:space-between;gap:16px}
@media (max-width:700px){.page{margin:0;padding:18px 14px}.cols{grid-template-columns:minmax(0,1fr)}table.wide{display:block;overflow-x:auto}}
@page{size:A4;margin:14mm 14mm 16mm}
@media print{html{background:#fff}.page{margin:0;padding:0;max-width:none;box-shadow:none}section.sample:first-of-type.only{break-before:auto}}
`;

/**
 * The report of these samples as one HTML document.
 * One sample gives a sample report; several give a summary first, then a section each.
 */
export async function buildReport(list, { projectName = project.projects.current().name, when = new Date() } = {}) {
  const all = [];
  for (const s of list) all.push(await collect(s));
  const one = all.length === 1 ? all[0] : null;
  const date = when.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" });
  const title = one ? one.name : projectName;
  const body = `<header class="top"><div><p class="kicker">${one ? "Sample report" : "Project report"}</p><h1>${esc(title)}</h1>
<p class="meta">${one ? `Project ${esc(projectName)} · ` : `${all.length} samples · `}${date}</p></div><div class="brand">Bio<i>-</i>Scry</div></header>
${one ? keyFigures(one) + sampleSections(one) : summarySection(all)}
${one ? "" : all.map((d, i) => `<section class="sample" id="s${i}"><h2>${esc(d.name)}</h2>${keyFigures(d)}${sampleSections(d)}</section>`).join("\n")}
${methodsSection(all)}
<footer><span>Made with Bio-Scry (bioscry.app) on ${date}. For research use; not validated for clinical decisions.</span><span>${esc(title)}</span></footer>`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} · ${one ? "sample" : "project"} report</title>
<style>${await fonts()}${CSS}</style></head>
<body><main class="page">${body}</main></body></html>
`;
}

export const reportName = (list, projectName = project.projects.current().name) =>
  (list.length === 1 ? list[0].name : projectName).replace(/[^\w.-]+/g, "_") + "-report.html";
