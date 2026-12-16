// Reports: one self-contained HTML document for a sample or for several, made from the
// results the project already holds. Nothing in it is fetched: charts are inline SVG,
// the font and the genome plot are embedded, so the file can be mailed, archived or
// printed to PDF as it is.
import * as project from "./project.js";
import { CREDITS, DATABASES } from "./credits.js";
import { parseBaktaSummary } from "../workflows/bakta.js";
import { nx, formatBp } from "../lib/assembly.js";
import { BRAND } from "./brand.js";
import { parseNewick, midpointRoot, ladderize, leaves } from "../lib/tree.js";
import { counts as curationCounts } from "../browser/curation.js";

const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const nf = (n, d = 0) => (n == null || Number.isNaN(Number(n)) ? "–" : Number(n).toLocaleString("en-GB", { minimumFractionDigits: d, maximumFractionDigits: d }));
const bp = (n) => (n == null ? "–" : formatBp(n).join(" "));
const text = (blob) => (blob ? blob.text() : Promise.resolve(""));
const tsv = (t) => {
  const rows = t.split("\n").filter((l) => l && !l.startsWith("##")).map((l) => l.split("\t"));
  const head = (rows.shift() || []).map((x) => x.replace(/^#/, ""));
  return rows.map((r) => Object.fromEntries(head.map((k, i) => [k, r[i] ?? ""])));
};
const bytes = (n) => formatBp(n).join(" ").replace("bp", "B").replace("kb", "kB").replace("Mb", "MB").replace("Gb", "GB");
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
  variants: (v) => (LONG_READS.has(v.readtype) ? [["minimap2 (reference-guided assembly)", "minimap2"], ["BCFtools"], ["SAMtools"]]
    : [["Snippy"], ["BWA"], ["SAMtools"], ["freebayes"], ["BCFtools"]]),
  phylo: (v) => [["Snippy"], ["BWA"], ["freebayes"], ["SNP-sites"], ["snp-dists"], v["tree-method"] === "iqtree" ? ["IQ-TREE 2"] : ["FastTree"]],
};
/** The programs a step used, with their versions: [{ name, version }] (for a saved project). */
export function programsFor(wfId, values) {
  try {
    return (PROGRAMS[wfId]?.(values || {}) || []).filter(Boolean)
      .map(([name, label]) => { const c = credit(name); return c ? { name: label || name, version: version(c) } : null; })
      .filter(Boolean);
  } catch { return []; }
}
const LONG_READS = new Set(["ont", "hifi", "clr"]);
const READ_LABEL = { illumina: "Illumina", ont: "Nanopore", hifi: "PacBio HiFi", clr: "PacBio CLR" };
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
  flye: (v) => [["read type", String(v["read-type"] || "").replace(/^--/, "")], v["genome-size"] && ["genome size", v["genome-size"]], ["polishing iterations", v.iterations], v.meta && ["metagenome mode", "on"], (v["cap-coverage"] ? 40 : v["asm-coverage"]) && v["genome-size"] && !v.meta && ["coverage limit", (v["cap-coverage"] ? 40 : v["asm-coverage"]) + "x"]],
  raven: (v) => [v.polish != null && ["polishing rounds", v.polish]],
  "short-asm": (v) => [["mode", String(v.mode || "").replace(/^--/, "")], v.kmers && ["k-mer sizes", v.kmers]],
  hybrid: (v) => [["mode", v["uni-mode"]], v["uni-no-rotate"] && ["rotation to dnaA", "off"]],
  quality: (v) => [["marker set", v.lineage ? "lineage-specific" : v["taxon-name"] ? `${v["taxon-rank"]} ${v["taxon-name"]}` : v.markers]],
  annotate: (v) => [["translation table", v["translation-table"]], v.genus && ["genus", v.genus], v.species && ["species", v.species], v.complete && ["complete genome", "yes"]],
  amr: (v) => [["organism", v.organism], ["minimum identity", v.minid + " %"], ["minimum coverage", v.mincov + " %"]],
  plasmids: (v) => [["mode", v.mode === "recon" ? "reconstruction and typing" : "typing"]],
  variants: (v) => [["read type", READ_LABEL[v.readtype] || v.readtype], v.mincov && ["minimum depth", v.mincov], Number(v.minfrac) > 0 && ["minimum fraction of reads", v.minfrac], v.minqual && ["minimum quality", v.minqual]],
  phylo: (v) => [v["ref-pick"] && ["reference", v["ref-pick"]], v.mincov && ["minimum depth", v.mincov]],
};
const settingsOf = (id, v) => { try { return (SETTINGS[id]?.(v || {}) || []).filter((x) => x && x[1] !== "" && x[1] != null); } catch { return []; } };
const methodOf = (id, label, v, seconds) => ({ label, seconds,
  programs: (PROGRAMS[id]?.(v) || []).filter(Boolean).map(([name, lab, bare]) => ({ c: credit(name), label: lab || name, bare })).filter((p) => p.c),
  settings: settingsOf(id, v), data: [] });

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
    files: [...s.short.map((f) => [f, "short reads"]), ...s.long.map((f) => [f, "long reads"]), ...(s.assembly ? [[s.assembly, "assembly"]] : []), ...(s.reference ? [[s.reference, "reference"]] : []),
      ...(s.dropped || []).map((f) => [f, ({ short: "short reads", long: "long reads" }[f.kind] || f.kind) + " (not kept in the browser)"])]
      .map(([f, kind]) => ({ name: f.name, size: f.size, kind, sum: project.checksumOf(s, f) })) };
  d.meta = project.META_FIELDS.map((m) => [m.label, s.meta?.[m.id]]).filter((x) => x[1]);
  d.group = s.meta?.group || "";
  // the runs behind the results shown, and every run recorded
  const current = new Set();
  for (const def of defs) { const st = done(def.key); if (st) { const h = [...(s.history || [])].reverse().find((r) => r.key === def.key && r.ok); if (h) current.add(h); } }
  d.history = (s.history || []).map((r) => ({ ...r, current: current.has(r) }));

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
  d.pipelines = []; // the pipelines its finished steps ran under: [{ id, name }]
  for (const def of defs) {
    const st = done(def.key);
    if (!st) continue;
    if (st.ranUnder && !d.pipelines.some((p) => p.id === st.ranUnder.id)) d.pipelines.push({ id: st.ranUnder.id, name: st.ranUnder.name });
    const v = st.ranValues || st.values?.() || {};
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
const INK = "#11161b", INK2 = "#4a535d", INK3 = "#7b8591", LINE = "#dfe3e8", ACCENT = /^#[0-9a-f]{3,8}$/i.test(BRAND.accent || "") ? BRAND.accent : "#1f4fa8";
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

// --- the tools that compare: variants against a reference, the core-genome tree ---------------
const toolDone = (step) => (step && step.state === "done" && step.ok !== false && step.outputs ? step : null);
const HIGH = new Set(["transcript_ablation", "frameshift_variant", "stop_gained", "stop_lost", "start_lost"]);
const MODERATE = new Set(["missense_variant", "conservative_inframe_insertion", "conservative_inframe_deletion", "disruptive_inframe_insertion", "disruptive_inframe_deletion"]);
const prettyEffect = (t) => t.replace(/_variant$/, "").replace(/_region$/, "").replace(/_/g, " ");

async function collectVariants(step) {
  step = toolDone(step);
  const tab = step && (step.outputs["snps.annotated.tab"] || step.outputs["snps.tab"]);
  if (!tab) return null;
  const rows = tsv(await text(tab));
  const seen = new Map();
  for (const r of rows) {
    const k = [r.CHROM, r.POS, r.REF, r.ALT].join("\t");
    const effects = (r.EFFECT || "").split(" ")[0].split("&").filter(Boolean);
    const rank = effects.some((e) => HIGH.has(e)) ? 0 : effects.some((e) => MODERATE.has(e)) ? 1 : 2;
    const cur = seen.get(k);
    if (!cur || rank < cur.rank) seen.set(k, { ...r, pos: Number(r.POS), effects, rank, change: (r.EFFECT || "").split(" ").find((x) => x.startsWith("p.")) || (r.EFFECT || "").split(" ").find((x) => /^[cn]\./.test(x)) || "" });
  }
  const list = [...seen.values()];
  const counts = {}, byEffect = new Map();
  for (const v of list) { counts[v.TYPE] = (counts[v.TYPE] || 0) + 1; for (const e of v.effects) byEffect.set(e, (byEffect.get(e) || 0) + 1); }
  // the reference's sequences and lengths, from the VCF header
  const contigs = [];
  const vcf = await text(step.outputs["snps.vcf"]);
  for (const m of vcf.matchAll(/^##contig=<ID=([^,>]+),length=(\d+)/gm)) contigs.push({ name: m[1], length: Number(m[2]) });
  if (!contigs.length) for (const v of list) { let c = contigs.find((x) => x.name === v.CHROM); if (!c) contigs.push((c = { name: v.CHROM, length: 0 })); c.length = Math.max(c.length, v.pos); }
  const inputs = (step.inputs || []).map((f) => ({ name: f.name, size: f.size }));
  const v = step.values?.() || {};
  return { list, counts, byEffect: [...byEffect].sort((a, b) => b[1] - a[1]), annotated: !!step.outputs["snps.annotated.tab"], contigs, inputs, values: v,
    leftOut: step.outputs["snps.homopolymer.vcf"] ? (await text(step.outputs["snps.homopolymer.vcf"])).split("\n").filter((l) => l && !l.startsWith("#")).length : 0,
    method: methodOf("variants", "Variants vs reference", v, step.seconds) };
}

async function collectTree(step) {
  step = toolDone(step);
  if (!step?.outputs["core.nwk"]) return null;
  let tree;
  try { tree = ladderize(midpointRoot(parseNewick(await text(step.outputs["core.nwk"])))); } catch { return null; }
  const rows = (await text(step.outputs["dists.tsv"])).split("\n").filter(Boolean).map((l) => l.split("\t"));
  const names = (rows.shift() || []).slice(1);
  const dist = rows.map((r) => r.slice(1).map(Number));
  const order = leaves(tree).map((n) => n.name);
  const coreSites = (await text(step.outputs["core.aln"])).split("\n")[1]?.length || 0;
  const aligned = tsv(await text(step.outputs["core.txt"]));
  const v = step.values?.() || {};
  return { tree, names, dist, order, coreSites, aligned, inputs: (step.inputs || []).map((f) => ({ name: f.name, size: f.size })), values: v,
    method: methodOf("phylo", "Core-genome tree", v, step.seconds) };
}

/** Variants along the reference: one bar per window, the sequences end to end. */
function densityChart(v) {
  const W = 680, H = 120, L = 40, R = 8, T = 8, B = 28, w = W - L - R, h = H - T - B;
  const total = v.contigs.reduce((a, c) => a + c.length, 0) || 1;
  const offset = new Map(); let o = 0;
  for (const c of v.contigs) { offset.set(c.name, o); o += c.length; }
  const N = 120, bins = new Array(N).fill(0);
  for (const x of v.list) bins[Math.min(N - 1, Math.floor(((offset.get(x.CHROM) || 0) + x.pos) / total * N))]++;
  const max = Math.max(1, ...bins), step = Math.max(1, Math.ceil(niceStep(max, 3) || 1));
  const ticks = []; for (let t = 0; t <= max; t += step) ticks.push(t);
  const y = (n) => T + h - (h * n) / max;
  const bw = w / N;
  const xs = niceStep(total, 6), xt = []; for (let t = 0; t <= total; t += xs) xt.push(t);
  return `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Variants along the reference">
${ticks.map((t) => `<line x1="${L}" x2="${W - R}" y1="${y(t).toFixed(1)}" y2="${y(t).toFixed(1)}" stroke="${LINE}"/><text x="${L - 6}" y="${(y(t) + 3.5).toFixed(1)}" text-anchor="end" class="tk">${t}</text>`).join("")}
${bins.map((n, i) => (n ? `<rect x="${(L + i * bw + 0.5).toFixed(1)}" y="${y(n).toFixed(1)}" width="${Math.max(1, bw - 1).toFixed(1)}" height="${(T + h - y(n)).toFixed(1)}" fill="${ACCENT}"/>` : "")).join("")}
${(v.contigs.length > 12 ? [] : v.contigs.slice(1)).map((c) => { const x = L + (w * offset.get(c.name)) / total; return `<line x1="${x.toFixed(1)}" x2="${x.toFixed(1)}" y1="${T}" y2="${T + h + 4}" stroke="${INK3}" stroke-dasharray="2 2"/>`; }).join("")}
${xt.map((t) => `<text x="${(L + (w * t) / total).toFixed(1)}" y="${T + h + 13}" text-anchor="middle" class="tk">${t ? short(t) : "0"}</text>`).join("")}
<text x="${L + w / 2}" y="${H - 2}" text-anchor="middle" class="ax">position on the reference${v.contigs.length > 1 ? ` (${v.contigs.length} sequences end to end)` : ""}</text></svg>`;
}

function variantsBlock(v, tag = "h3") {
  const n = v.list.length;
  const reads = v.inputs.filter((f) => /\.(fastq|fq)(\.gz)?$/i.test(f.name)).map((f) => f.name);
  const ref = v.inputs.filter((f) => !/\.(fastq|fq)(\.gz)?$/i.test(f.name)).map((f) => f.name);
  const changing = v.list.filter((x) => x.rank < 2);
  const shown = (v.annotated ? changing : v.list).slice(0, 60);
  const seq = (x) => (x.length > 12 ? x.length + " bp" : x);
  return `<${tag}>Variants against a reference</${tag}>
<p class="cap up">${reads.length ? `Reads <code>${reads.map(esc).join("</code>, <code>")}</code>` : "Reads"} against ${ref.length ? `<code>${ref.map(esc).join("</code>, <code>")}</code>` : "the reference"}.</p>
<dl class="stats">${[["Variants", n], ["SNPs", v.counts.snp || 0], ["MNPs", v.counts.mnp || 0], ["Insertions", v.counts.ins || 0], ["Deletions", v.counts.del || 0], ["Complex", v.counts.complex || 0],
    ...(v.annotated ? [["Change a protein", changing.length]] : [])].map(([k, x]) => stat(k, nf(x))).join("")}</dl>
${n ? `<figure>${densityChart(v)}</figure>` : `<p>No variants: the reads match the reference.</p>`}
${v.byEffect.length ? `<p class="genes"><b>By effect.</b> ${v.byEffect.map(([e, c]) => `${esc(prettyEffect(e))} ${nf(c)}`).join(" · ")}</p>` : ""}
${shown.length ? table(["Sequence", "#Position", "Type", "Ref", "Alt", ...(v.annotated ? ["Gene", "Effect", "Change", "Product"] : ["Evidence"])], shown.map((x) => [esc(x.CHROM), nf(x.pos), esc(x.TYPE), `<code>${esc(seq(x.REF))}</code>`, `<code>${esc(seq(x.ALT))}</code>`,
    ...(v.annotated ? [`<i>${esc(x.GENE || x.LOCUS_TAG || "")}</i>`, esc(x.effects.map(prettyEffect).join(", ")), `<code>${esc(x.change)}</code>`, esc(x.PRODUCT || "")] : [esc(x.EVIDENCE || "")])]), "wide")
    + `<p class="cap">${v.annotated ? `The ${nf(changing.length)} variant${changing.length === 1 ? "" : "s"} that change a protein${changing.length > shown.length ? ` (first ${shown.length} shown)` : ""}; the full table is in the results.` : n > shown.length ? `The first ${shown.length} of ${nf(n)} variants.` : "Every variant."}</p>` : ""}
${v.leftOut ? `<p class="cap">${nf(v.leftOut)} insertion${v.leftOut === 1 ? "" : "s"} or deletion${v.leftOut === 1 ? "" : "s"} in runs of one base ${v.leftOut === 1 ? "was" : "were"} left out by the long-read rule.</p>` : ""}`;
}

/** The tree as a phylogram: branch lengths to scale, tips in the order of the distance matrix. */
function treeChart(t) {
  const tips = leaves(t.tree), ROW = 18, PAD = 8, W = 680;
  const labelW = Math.min(240, Math.max(...tips.map((x) => x.name.length)) * 6 + 14);
  let maxD = 0;
  (function depth(n, d) { n._d = n === t.tree ? 0 : d + (n.length || 0); maxD = Math.max(maxD, n._d); for (const c of n.children) depth(c, n._d); })(t.tree, 0);
  const plotW = W - 2 * PAD - labelW, x = (d) => PAD + (maxD ? (d / maxD) * plotW : 0);
  let row = 0;
  (function place(n) { if (!n.children.length) { n._y = PAD + row++ * ROW + ROW / 2; return; } n.children.forEach(place); n._y = (n.children[0]._y + n.children.at(-1)._y) / 2; })(t.tree);
  const H = PAD * 2 + tips.length * ROW + 26;
  let out = "";
  (function draw(n) {
    for (const c of n.children) {
      out += `<path d="M${x(n._d).toFixed(1)},${c._y.toFixed(1)} H${x(c._d).toFixed(1)}" stroke="${INK}" stroke-width="1.2" fill="none"/>`;
      draw(c);
    }
    if (n.children.length) out += `<path d="M${x(n._d).toFixed(1)},${n.children[0]._y.toFixed(1)} V${n.children.at(-1)._y.toFixed(1)}" stroke="${INK}" stroke-width="1.2" fill="none"/>`;
    else out += `<line x1="${x(n._d).toFixed(1)}" x2="${(W - PAD - labelW + 4).toFixed(1)}" y1="${n._y.toFixed(1)}" y2="${n._y.toFixed(1)}" stroke="${LINE}" stroke-dasharray="1 3"/><text x="${W - PAD - labelW + 8}" y="${(n._y + 3.5).toFixed(1)}" class="${n.name === "Reference" ? "tk" : "tl"}">${esc(n.name)}</text>`;
  })(t.tree);
  const bar = niceStep(maxD, 4) || maxD;
  const by = H - 14;
  out += `<path d="M${PAD},${by} h${((bar / (maxD || 1)) * plotW).toFixed(1)}" stroke="${INK2}" stroke-width="1.2"/><text x="${PAD}" y="${by + 11}" class="tk">${Number(bar.toPrecision(2))} substitutions per variable site</text>`;
  return `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Core-genome tree">${out}</svg>`;
}

function treeBlock(t) {
  const idx = t.order.map((n) => t.names.indexOf(n)).filter((i) => i >= 0);
  const real = idx.filter((i) => t.names[i] !== "Reference");
  let min = Infinity, max = 0, pair = null;
  for (const i of real) for (const j of real) { if (j <= i) continue; if (t.dist[i][j] < min) { min = t.dist[i][j]; pair = [t.names[i], t.names[j]]; } max = Math.max(max, t.dist[i][j]); }
  const top = Math.max(1, ...idx.flatMap((i) => idx.map((j) => t.dist[i][j])));
  const heat = (d) => `background:rgba(214,74,30,${(0.55 * (1 - d / top)).toFixed(3)})`;
  const al = t.aligned.filter((r) => r.ID && r.ID !== "Reference");
  return `<section class="compare"><h2>Core-genome tree</h2>
<p class="cap up">${real.length} samples mapped to ${t.values["ref-pick"] ? `<code>${esc(t.values["ref-pick"])}</code>` : "the reference"}; the tree is built from the positions every sample covers.</p>
<dl class="stats">${stat("Samples", String(real.length))}${stat("Core SNP sites", nf(t.coreSites))}${pair ? stat("Closest pair", `${nf(min)} SNPs`, esc(pair.join(" and "))) + stat("Most distant", `${nf(max)} SNPs`) : ""}</dl>
<figure>${treeChart(t)}<figcaption>Maximum-likelihood tree of the core SNP alignment (${t.values["tree-method"] === "iqtree" ? `IQ-TREE 2, ${esc(t.values["iq-model"] === "MFP" ? "model chosen by ModelFinder" : "GTR+G")}` : "FastTree, GTR"}), rooted at its midpoint.</figcaption></figure>
${idx.length <= 24 ? `<h3>SNP distances</h3>${table(["", ...idx.map((i) => "#" + t.names[i])], idx.map((i) => [`<b>${esc(t.names[i])}</b>`, ...idx.map((j) => (i === j ? `<span class="nil">·</span>` : `<span class="heat" style="${heat(t.dist[i][j])}">${nf(t.dist[i][j])}</span>`))]), "wide dist")}
<p class="cap">Core SNPs between each pair; darker cells are closer.</p>` : ""}
${al.length ? `<h3>Alignment to the reference</h3>${table(["Sample", "#Aligned", "#Unaligned", "#Variant sites", "#Low coverage"], al.map((r) => [esc(r.ID), nf(r.ALIGNED), nf(r.UNALIGNED), nf(r.VARIANT), nf(r.LOWCOV)]), "wide")}` : ""}</section>`;
}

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

  const sums = d.files.some((f) => f.sum);
  sec.push(`<h3>Input</h3>${table(["File", "Kind", "#Size", ...(sums ? ["SHA-256"] : [])], d.files.map((f) => [`<code>${esc(f.name)}</code>`, esc(f.kind), esc(bytes(f.size)),
    ...(sums ? [f.sum ? `<code class="sha">${f.sum.sha256}</code>${f.sum.of ? `<small> of ${esc(f.sum.of)}</small>` : ""}` : `<span class="nil">not yet worked out</span>`] : [])]), "files")}
${sums ? `<p class="cap">The checksum identifies the exact file: run <code>shasum -a 256</code> (macOS, Linux) or <code>certutil -hashfile &lt;file&gt; SHA256</code> (Windows) on your copy and compare.</p>` : ""}
${d.notes ? `<p class="notes"><b>Notes.</b> ${esc(d.notes)}</p>` : ""}`);
  if (d.meta.length) sec.unshift(`<h3>Details</h3><dl class="meta">${d.meta.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join("")}</dl>`);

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
    // corrections made by hand in the genome document (browser/curation.js)
    const fix = d.s?.curation ? curationCounts(d.s.curation) : null;
    if (fix?.total) {
      const named = [...Object.values(d.s.curation.features || {}).filter((e) => !e.deleted && e.set?.gene).map((e) => e.set.gene),
        ...(d.s.curation.added || []).map((x) => x.gene).filter(Boolean)];
      sec.push(`<p class="genes"><b>Corrected by hand.</b> ${fix.edited} edited, ${fix.added} added and ${fix.deleted} removed feature${fix.edited + fix.added + fix.deleted === 1 ? "" : "s"}${fix.contigs ? `, ${fix.contigs} sequence change${fix.contigs === 1 ? "" : "s"}` : ""}${fix.reviewed ? `, ${fix.reviewed} reviewed` : ""}. The counts above are the annotation's own.${named.length ? ` Named by hand: ${named.slice(0, 60).map((g) => `<i>${esc(g)}</i>`).join(", ")}${named.length > 60 ? " and more" : ""}.` : ""}</p>`);
    }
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

  if (d.variants?.length) for (const v of d.variants) sec.push(variantsBlock(v, "h3"));
  if (d.history.length) {
    const shown = d.history.slice(-40);
    const when = (t) => new Date(t).toLocaleString("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
    sec.push(`<h3>Runs</h3>${table(["When", "Step", "Program", "Settings", "#Time", "Result"], shown.map((r) => [esc(when(r.at)), esc(r.label), esc(r.tool),
      esc(settingsOf(r.wf, r.values).map(([k, v]) => `${k} ${v}`).join("; ") || "defaults"), clock(r.seconds), r.ok ? (r.current ? "<b>in this report</b>" : "replaced by a later run") : r.stopped ? "stopped" : "failed"]), "wide runs")}
<p class="cap">Every run of this sample's steps since the record began${d.history.length > shown.length ? ` (the latest ${shown.length} of ${d.history.length})` : ""}. Results in this report come from the runs marked.</p>`);
  }
  if (pending.length) sec.push(`<p class="cap pending">Not run for this sample: ${esc(pending.join(", "))}.</p>`);
  return sec.join("\n");
}

/** Which pipeline the steps ran under, in one sentence ("" when no step recorded one). */
function pipelineSentence(all) {
  const by = new Map(); // id -> { name, samples }
  for (const d of all.filter((x) => !x.virtual)) {
    for (const p of d.pipelines || []) {
      if (!by.has(p.id)) by.set(p.id, { name: p.name, samples: [] });
      by.get(p.id).samples.push(d.name);
    }
  }
  if (!by.size) return "";
  const list = [...by.values()];
  const one = all.filter((x) => !x.virtual).length === 1;
  if (list.length === 1) return `<p>The steps ran under the pipeline “${esc(list[0].name)}”${one ? "" : list[0].samples.length === all.filter((x) => !x.virtual && x.pipelines?.length).length ? " for every sample" : ` for ${esc(list[0].samples.join(", "))}`}.</p>`;
  return `<p>The steps ran under these pipelines: ${list.map((x) => `“${esc(x.name)}” (${esc(x.samples.join(", "))})`).join("; ")}.</p>`;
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
  const many = all.filter((d) => !d.virtual).length > 1;
  const nReal = all.filter((d) => !d.virtual).length;
  return `<section class="methods"><h2>Methods</h2>
<p>Every analysis ran in the web browser on the user's computer with ${esc(BRAND.name)}, which runs the programs below compiled to WebAssembly. No data left the computer.</p>
${pipelineSentence(all)}
${table(["Step", "Programs", "Settings", ...(many ? ["Samples"] : [])], [...rows.values()].map((r) => [esc(r.label), r.progs, r.set || "defaults", ...(many ? [r.samples.length === nReal && !r.samples.includes("comparison") ? "all" : esc(r.samples.join(", "))] : [])]), "wide")}
${data.size ? `<h3>Reference data</h3>${table(["Database", "Version", "Terms"], [...data.values()].map(({ db, n }) => [`${esc(db.name)}<sup>${n.join(",")}</sup>`, esc(dbVersion(db)), esc(db.licence || "")]), "wide")}
${[...data.values()].some(({ db }) => /NC|non-commercial|academic/i.test(db.licence || "")) ? `<p class="cap">Some of these databases are free for academic and other non-commercial use only; commercial users need the provider's licence.</p>` : ""}` : ""}
<h3>References</h3><ol class="refs">${refs.map((r) => `<li>${esc(r.text)}${r.doi ? ` <a href="https://doi.org/${esc(r.doi)}">doi:${esc(r.doi)}</a>` : ""}</li>`).join("")}</ol></section>`;
}

function summarySection(all) {
  const classes = [...new Set(all.flatMap((d) => (d.amr ? d.amr.resistance.flatMap((r) => (r.Class || "").toLowerCase().split("/")) : [])).filter(Boolean))].sort();
  const maxLen = Math.max(1, ...all.map((d) => d.assembly?.total || 0));
  const anyGroup = all.some((d) => d.group);
  return `<section><h2>Samples</h2>
${table(["Sample", ...(anyGroup ? ["Group"] : []), "Species", "#Assembly", "", "#Contigs", "#N50", "#Complete", "#Contam.", "#Genes", "#Resistance", "#Plasmids"], all.map((d, i) => [
    `<a href="#s${i}">${esc(d.name)}</a>`, ...(anyGroup ? [d.group ? (d.group.length <= 14 ? `<span class="nw">${esc(d.group)}</span>` : esc(d.group)) : "–"] : []), d.facts.species ? `<i>${esc(d.facts.species.name)}</i>` : "–", d.assembly ? bp(d.assembly.total) : "–", d.assembly ? meter((100 * d.assembly.total) / maxLen).replace('class="meter"', anyGroup ? 'class="meter" style="width:36px"' : 'class="meter"') : "",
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
.brand{font-weight:600;font-size:10pt;letter-spacing:-.01em;white-space:nowrap}.brand i{font-style:normal;color:var(--accent)}.brand img{vertical-align:-5px;margin-right:6px;border-radius:4px}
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
.tl{font:500 10.5px "IBM Plex Sans",sans-serif;fill:var(--ink)}.sha{font-size:6.5pt;white-space:nowrap;color:var(--ink2)}table.files td:first-child{word-break:break-all}
dl.meta{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:6px 18px;margin:0}dl.meta dt{font-size:8.5pt;color:var(--ink3)}dl.meta dd{margin:0;font-weight:500}
.cap.up{margin:0 0 8px}section.compare{break-before:page}section.compare>h2{margin-top:30px;padding-bottom:6px;border-bottom:1px solid var(--ink);font-size:16pt}
.heat{display:block;margin:-3px -4px;padding:3px 4px;border-radius:2px}table.dist{width:auto}table.dist th,table.dist td{padding-right:10px}table.runs td{vertical-align:top}
.tk{font:400 10px "IBM Plex Sans",sans-serif;fill:var(--ink3)}.ax{font:500 10.5px "IBM Plex Sans",sans-serif;fill:var(--ink2)}
.meter{display:inline-block;width:64px;height:6px;border-radius:3px;background:var(--line);vertical-align:1px;overflow:hidden}.meter i{display:block;height:100%;background:var(--ink)}
.genes{font-size:9pt;color:var(--ink2)}.genes b{color:var(--ink);font-weight:600}
.notes{padding:8px 10px;border-left:3px solid var(--line);color:var(--ink2);margin-top:10px}
.pending{margin-top:14px}
sup{font-size:7pt;color:var(--ink3);margin-left:1px;line-height:0}
.refs{margin:0;padding-left:18px;font-size:8.5pt;color:var(--ink2)}.refs li{margin-bottom:3px;break-inside:avoid}.refs a{color:var(--ink3)}
footer{margin-top:26px;padding-top:8px;border-top:1px solid var(--line);font-size:8pt;color:var(--ink3);display:flex;justify-content:space-between;gap:16px}
.nw{white-space:nowrap}
@media (max-width:700px){.page{margin:0;padding:18px 14px}.cols{grid-template-columns:minmax(0,1fr)}table.wide{display:block;overflow-x:auto}code.sha{white-space:normal;word-break:break-all}}
@page{size:A4;margin:14mm 14mm 16mm}
@media print{html{background:#fff}.page{margin:0;padding:0;max-width:none;box-shadow:none}section.sample:first-of-type.only{break-before:auto}}
`;

/**
 * The report of these samples as one HTML document.
 * One sample gives a sample report; several give a summary first, then a section each.
 */
/** The name in the corner of a report: the app's own, or a branded build's logo and name. */
async function brandMark() {
  if (!BRAND.mark) return `<div class="brand">Bio<i>-</i>Scry</div>`;
  let img = "";
  try {
    const blob = await (await fetch(BRAND.mark)).blob();
    const url = await new Promise((ok, no) => { const r = new FileReader(); r.onload = () => ok(r.result); r.onerror = no; r.readAsDataURL(blob); });
    img = `<img src="${url}" alt="" width="22" height="22">`;
  } catch { /* the name alone */ }
  return `<div class="brand">${img}${esc(BRAND.name)}</div>`;
}

export async function buildReport(list, { projectName = project.projects.current().name, when = new Date(), tools = {} } = {}) {
  const all = [];
  for (const s of list) all.push(await collect(s));
  // the comparison tools: variants go with the sample whose reads they used, the tree with the project
  const extra = [];
  const variants = await collectVariants(tools.variants).catch(() => null);
  let loose = null;
  if (variants) {
    const names = new Set(variants.inputs.map((f) => f.name));
    const owner = all.find((d) => [...d.s.short, ...d.s.long].some((f) => names.has(f.name) || names.has(f.name.replace(/\.(fastq|fq)(\.gz)?$/i, ".qc.fastq.gz"))));
    if (owner) { (owner.variants ||= []).push(variants); owner.methods.push(variants.method); } else if (all.length > 1 || !all.length) { loose = variants; extra.push(variants.method); }
  }
  const tree = all.length !== 1 ? await collectTree(tools.tree).catch(() => null) : null;
  if (tree) extra.push(tree.method);
  if (extra.length) all.push({ name: "comparison", methods: extra, virtual: true });
  const real = all.filter((d) => !d.virtual);
  const one = real.length === 1 ? real[0] : null;
  const date = when.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" });
  const title = one ? one.name : projectName;
  const body = `<header class="top"><div><p class="kicker">${one ? "Sample report" : "Project report"}</p><h1>${esc(title)}</h1>
<p class="meta">${one ? `Project ${esc(projectName)} · ` : `${real.length} samples · `}${date}</p></div>${await brandMark()}</header>
${one ? keyFigures(one) + sampleSections(one) : summarySection(real)}
${tree ? treeBlock(tree) : ""}${loose ? `<section class="compare">${variantsBlock(loose, "h2")}</section>` : ""}
${one ? "" : real.map((d, i) => `<section class="sample" id="s${i}"><h2>${esc(d.name)}</h2>${keyFigures(d)}${sampleSections(d)}</section>`).join("\n")}
${methodsSection(all)}
<footer><span>Made with ${esc(BRAND.name)}${BRAND.site ? ` (${esc(BRAND.site)})` : ""} on ${date}. For research use; not validated for clinical decisions.</span><span>${esc(title)}</span></footer>`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} · ${one ? "sample" : "project"} report</title>
<style>${await fonts()}${CSS}</style></head>
<body><main class="page">${body}</main></body></html>
`;
}

export const reportName = (list, projectName = project.projects.current().name) =>
  (list.length === 1 ? list[0].name : projectName).replace(/[^\w.-]+/g, "_") + "-report.html";
