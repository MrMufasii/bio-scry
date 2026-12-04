// The app shell: sidebar, routes and views. Samples and their steps live in
// core/project.js; running a step in core/runner.js.
import { WORKFLOWS } from "./workflows/index.js";
import { genomeBrowser } from "./browser/genome-browser.js";
import { formatBp } from "./lib/assembly.js";
import * as datastore from "./engine/datastore.js";
import { qc } from "./workflows/qc.js";
import { caps, missing, hooks, createStep, currentStep, queued, cancelQueued, onChange as onStepChange,
  setupData, showResults, fileSize } from "./core/runner.js";
import * as project from "./core/project.js";

const $ = (sel, root = document) => root.querySelector(sel);
const TOOLS = WORKFLOWS.filter((w) => !w.mount);

/** Element builder: h("button.primary", { onclick }, "Run"). */
function h(spec, attrs, ...kids) {
  const [tag, ...cls] = spec.split(".");
  const el = document.createElement(tag || "div");
  if (cls.length) el.className = cls.join(" ");
  if (attrs && (typeof attrs !== "object" || attrs instanceof Node || Array.isArray(attrs))) { kids.unshift(attrs); attrs = null; }
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "html") el.innerHTML = v;
    else if (k in el && k !== "list") el[k] = v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  el.append(...kids.flat().filter((x) => x != null && x !== false));
  return el;
}

/** Replace an element's children (nulls and nested lists allowed). */
function fill(el, ...kids) { el.replaceChildren(...kids.flat().filter((x) => x != null && x !== false)); }

const MARK = '<svg viewBox="0 0 24 24" fill="none" stroke-linecap="round" aria-hidden="true"><path class="ring" d="M20.42 13.18A8.5 8.5 0 1 1 13.04 3.56" stroke-width="2.3"/><path class="arc" d="M14.91 4.01A8.5 8.5 0 0 1 20.47 11.26" stroke-width="2.3"/><circle class="pupil" cx="12" cy="12" r="3.1"/></svg>';
const ICON = {
  info: '<circle cx="10" cy="10" r="7"/><path d="M10 9v4.5M10 6.4v.2"/>',
  samples: '<path d="M3 5.5h14M3 10h14M3 14.5h14"/>',
  compare: '<path d="M4 4v5h6M4 9v7h6M10 6.5h6M10 11.5h0M10 16h6M10 6.5v0M10 14v4M10 4.5v4"/>',
  browser: '<path d="M3 5h14M3 10h6M12 10h5M3 15h9M15 15h2"/>',
  data: '<ellipse cx="10" cy="5" rx="6" ry="2.3"/><path d="M4 5v10c0 1.3 2.7 2.3 6 2.3s6-1 6-2.3V5M4 10c0 1.3 2.7 2.3 6 2.3s6-1 6-2.3"/>',
  plus: '<path d="M10 4v12M4 10h12"/>',
  play: '<path d="M6.5 4.5v11l9-5.5z" fill="currentColor" stroke="none"/>',
  sun: '<circle cx="10" cy="10" r="3.2"/><path d="M10 2.5v2M10 15.5v2M2.5 10h2M15.5 10h2M4.7 4.7l1.4 1.4M13.9 13.9l1.4 1.4M4.7 15.3l1.4-1.4M13.9 6.1l1.4-1.4"/>',
  moon: '<path d="M16 11.5A6.5 6.5 0 0 1 8.5 4a6.5 6.5 0 1 0 7.5 7.5z"/>',
  arrow: '<path d="M4 10h12M11 5l5 5-5 5"/>',
  x: '<path d="M5 5l10 10M15 5L5 15"/>',
};
const icon = (name) => h("span.icon", { html: `<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON[name]}</svg>` });

const bp = (n) => formatBp(n).join(" ");
const clock = (s) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
const plural = (n, one, many = one + "s") => `${n} ${n === 1 ? one : many}`;
const STATUS = { ready: "Ready to run", waiting: "Waiting", queued: "Queued", running: "Running", done: "Done",
  failed: "Failed", stale: "Out of date", skipped: "Skipped" };

// --- theme --------------------------------------------------------------------------
const themePref = () => { try { return localStorage.getItem("theme"); } catch { return null; } };
const isDark = () => (themePref() || (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light")) === "dark";
function applyTheme() { document.documentElement.dataset.theme = isDark() ? "dark" : "light"; }
applyTheme();

// --- routing ------------------------------------------------------------------------
let view = null; // { update() }
let shownHash = null;
function go(hash) {
  if (location.hash !== hash) location.hash = hash;
  show();
}
addEventListener("hashchange", () => show());

function parseRoute() {
  const p = (location.hash.replace(/^#\/?/, "") || "").split("/").map(decodeURIComponent);
  if (p[0] === "s" && project.samples.some((s) => s.id === p[1])) return { name: "sample", id: p[1], key: p[2] || "overview" };
  if (p[0] === "tool" && TOOLS.some((w) => w.id === p[1])) return { name: "tool", id: p[1] };
  if (["compare", "browser", "data", "about"].includes(p[0])) return { name: p[0] };
  return { name: "samples" };
}
let route = { name: "samples" };

function show(force = false) {
  if (!force && shownHash === location.hash) return;
  shownHash = location.hash;
  route = parseRoute();
  const main = $("#view");
  main.className = "view view-" + route.name;
  main.scrollTop = 0;
  view = VIEWS[route.name](main, route);
  renderChrome();
}

// --- refresh on change (throttled; a timer so background tabs keep up) -----------------
let dirty = false;
function schedule() {
  if (dirty) return;
  dirty = true;
  setTimeout(() => { dirty = false; renderChrome(); view?.update?.(); }, 80);
}
project.subscribe(schedule);
onStepChange(schedule);

// --- sidebar and top bar ----------------------------------------------------------------
function sampleDot(s) {
  const defs = project.stepDefs(s);
  const sts = defs.map((d) => project.statusOf(s, d.key));
  const st = sts.includes("running") ? "running" : sts.includes("queued") || s.pipeline ? "queued"
    : sts.includes("failed") ? "failed" : sts.every((x) => x === "done") ? "done"
      : sts.includes("done") ? "partial" : "idle";
  return h("span.dot", { "data-st": st });
}

function renderChrome() {
  const nav = $("#nav");
  const link = (hash, label, ic, { count, active, cls = "" } = {}) => h("a.nav-item" + (cls ? "." + cls : ""),
    { href: hash, "aria-current": active ? "page" : null }, ic && icon(ic), h("span.nav-label", label),
    count ? h("span.count", String(count)) : null);
  const r = route;
  fill(nav, 
    link("#/", "Samples", "samples", { count: project.samples.length, active: r.name === "samples" }),
    project.samples.length ? h("div.nav-samples", project.samples.map((s) =>
      h("a.nav-sample", { href: `#/s/${s.id}`, "aria-current": r.name === "sample" && r.id === s.id ? "page" : null, title: s.name },
        sampleDot(s), h("span", s.name)))) : null,
    link("#/compare", "Compare", "compare", { active: r.name === "compare" }),
    link("#/browser", "Genome browser", "browser", { active: r.name === "browser" }),
    h("div.nav-head", "Tools"),
    h("div.nav-tools", TOOLS.map((w) => h("a.nav-tool", { href: `#/tool/${w.id}`, title: w.sub,
      "aria-current": r.name === "tool" && r.id === w.id ? "page" : null },
    h("span", w.name), toolSteps[w.id]?.state === "running" ? h("span.dot", { "data-st": "running" }) : null))),
  );

  const foot = $("#side-foot");
  if (!foot.childElementCount) {
    foot.append(
      h("a.nav-item", { href: "#/data", id: "nav-data" }, icon("data"), h("span.nav-label", "Databases & storage")),
      h("a.nav-item", { href: "#/about", id: "nav-about" }, icon("info"), h("span.nav-label", "Licences & references")),
      h("div.env", { title: caps.map((c) => `${c.ok ? "✓" : "✗"} ${c.label}${c.ok ? "" : ": " + c.help}`).join("\n") },
        h("span.dot", { "data-st": missing.length ? "failed" : "done" }),
        h("span", missing.length ? "This browser can't run the tools" : "Runs on this computer. Nothing is uploaded.")),
      h("button.theme", { type: "button", title: "Light or dark", "aria-label": "Switch between light and dark",
        onclick: (e) => {
          try { localStorage.setItem("theme", isDark() ? "light" : "dark"); } catch { /* private mode */ }
          applyTheme();
          fill(e.currentTarget, icon(isDark() ? "sun" : "moon"));
        } }, icon(isDark() ? "sun" : "moon")),
    );
  }
  $("#nav-data").setAttribute("aria-current", r.name === "data" ? "page" : "false");
  $("#nav-about").setAttribute("aria-current", r.name === "about" ? "page" : "false");

  // breadcrumb
  const crumbs = $("#crumbs");
  const s = r.name === "sample" && project.samples.find((x) => x.id === r.id);
  const parts = r.name === "sample" && s ? [["#/", "Samples"], [null, s.name]]
    : r.name === "tool" ? [[null, "Tools"], [null, TOOLS.find((w) => w.id === r.id).name]]
      : r.name === "compare" ? [[null, "Compare"]] : r.name === "browser" ? [[null, "Genome browser"]]
        : r.name === "data" ? [[null, "Databases & storage"]]
          : r.name === "about" ? [[null, "Licences & references"]] : [[null, "Samples"]];
  fill(crumbs, ...parts.flatMap(([href, label], i) => [
    i ? h("span.sep", "/") : null, href ? h("a", { href }, label) : h("span", label)]).filter(Boolean));

  // what is running
  const jobs = $("#jobs");
  const cur = currentStep();
  const q = queued().length;
  if (!cur) { fill(jobs, ); return; }
  const o = cur.owner;
  const label = o ? `${project.stepDefs(o.sample).find((d) => d.key === o.key)?.label || cur.wf.name} · ${o.sample.name}` : cur.wf.name;
  fill(jobs, h("a.job", { href: routeOf(cur) },
    h("span.dot", { "data-st": "running" }), h("span.job-name", label),
    cur.stage ? h("span.job-stage", cur.stage) : null, h("span.job-time", clock(cur.seconds)),
    q ? h("span.job-more", `+${q} queued`) : null));
}
function routeOf(step) {
  if (step.owner) return `#/s/${step.owner.sample.id}/${step.owner.key}`;
  if (step === compareStep) return "#/compare";
  return `#/tool/${step.wf.id}`;
}

// --- toasts ---------------------------------------------------------------------------
function toast(msg) {
  const t = h("div.toast", { role: "status" }, msg);
  $("#toasts").append(t);
  setTimeout(() => t.classList.add("out"), 4200);
  setTimeout(() => t.remove(), 4700);
}

// --- adding files -----------------------------------------------------------------------
async function addFiles(files, into = null) {
  if (!files.length) return;
  const { added, updated, ignored } = await project.addFiles(files, into);
  const bits = [];
  if (added.length) bits.push(added.length === 1 ? `Added ${added[0].name}` : `Added ${added.length} samples`);
  if (updated.length) bits.push(updated.length === 1 ? `Added files to ${updated[0].name}` : `Added files to ${updated.length} samples`);
  if (ignored.length) bits.push(`Not reads or an assembly: ${ignored.join(", ")}`);
  toast(bits.join(". ") || "Nothing to add");
  if (into) show(true);
  else if (added.length === 1 && !updated.length && project.samples.length === 1) go(`#/s/${added[0].id}`);
  else if (route.name !== "samples") go("#/");
  else show(true);
}
function chooseFiles(into = null) {
  const input = $("#add-files");
  input.onchange = () => { addFiles(Array.from(input.files), into); input.value = ""; };
  input.click();
}
async function loadExample(btn) {
  btn.disabled = true;
  btn.textContent = "Loading the example…";
  const get = async (url, name) => new File([await fetch(url).then((r) => r.blob())], name);
  try {
    const files = await Promise.all([
      get("vendor/examples/ecoli_500kb_reads.fastq.gz", "ecoli_500kb_reads.fastq.gz"),
      get("vendor/examples/GCF_000008865.2.fna.gz", "Ecoli_Sakai.fna.gz"),
    ]);
    const { added } = await project.addFiles(files);
    const reads = added.find((s) => s.long.length);
    if (reads) reads.presets = { flye: { "read-type": "--pacbio-raw", "genome-size": "500k" } };
    go("#/");
    show(true);
  } catch (err) {
    toast("The example could not be loaded: " + (err.message || err));
    btn.disabled = false;
    btn.textContent = "Try the example";
  }
}

// whole-window drop on the samples pages
{
  const veil = $("#dropveil");
  let depth = 0;
  const hasFiles = (e) => Array.from(e.dataTransfer?.types || []).includes("Files");
  const here = () => route.name === "samples" || route.name === "sample";
  addEventListener("dragenter", (e) => { if (hasFiles(e) && here()) { depth++; veil.hidden = false; } });
  addEventListener("dragleave", () => { if (depth && --depth === 0) veil.hidden = true; });
  addEventListener("dragover", (e) => { if (hasFiles(e)) e.preventDefault(); });
  addEventListener("drop", (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    depth = 0;
    veil.hidden = true;
    if (here()) addFiles(Array.from(e.dataTransfer.files));
  });
}

// --- views ----------------------------------------------------------------------------
const selected = new Set(); // sample ids ticked in the table
const toolSteps = {};
let compareStep = null;
const browserHost = h("div.browser-host");

function dataChips(s) {
  const chips = [];
  if (s.short.length) chips.push(h("span.tag", s.short.length === 2 ? "short reads, paired" : "short reads"));
  if (s.long.length) chips.push(h("span.tag", "long reads"));
  if (s.assembly) chips.push(h("span.tag", "assembly"));
  return chips;
}
function pipelineDots(s) {
  return h("span.dots", project.stepDefs(s).map((d) => {
    const st = project.statusOf(s, d.key);
    return h("span.dot", { "data-st": st, title: `${d.label}: ${st === "skipped" ? s.skipped[d.key] : STATUS[st]}` });
  }));
}
function download(name, text) {
  const a = h("a", { href: URL.createObjectURL(new Blob([text])), download: name });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

const VIEWS = {
  // ---- samples table ------------------------------------------------------------------
  samples(main) {
    if (!project.samples.length) {
      fill(main, h("div.empty",
        h("div.empty-mark", { html: MARK }),
        h("h1", "Add your sequencing files"),
        h("p", "Drop reads (FASTQ) or assemblies (FASTA) anywhere on this window. Files are grouped into samples by name, and every analysis runs on this computer."),
        h("div.empty-actions",
          h("button.btn.primary", { type: "button", onclick: () => chooseFiles() }, "Choose files"),
          h("button.btn", { type: "button", onclick: (e) => loadExample(e.currentTarget) }, "Try the example")),
        h("ul.empty-notes",
          h("li", h("b", "Reads"), " are checked, assembled and polished."),
          h("li", h("b", "Assemblies"), " are quality-checked, annotated, typed and screened for resistance genes and plasmids."),
          h("li", h("b", "Several samples"), " can be compared in a core-genome tree."))));
      return { update() { if (project.samples.length) show(true); } };
    }
    const bar = h("div.toolbar");
    const wrap = h("div.table-card");
    fill(main, h("div.page-head", h("h1", "Samples"), bar), wrap,
      h("p.foot-hint", "Drop more files anywhere to add samples. Reads and assemblies with the same name go to one sample."));

    function update() {
      if (!project.samples.length) return show(true);
      for (const id of [...selected]) if (!project.samples.some((s) => s.id === id)) selected.delete(id);
      const sel = project.samples.filter((s) => selected.has(s.id));
      const targets = sel.length ? sel : project.samples;
      const idle = targets.filter((s) => !s.pipeline);
      fill(bar, 
        sel.length ? h("span.sel-count", `${sel.length} selected`) : null,
        sel.length >= 2 ? h("button.btn.quiet", { type: "button", title: "The selected samples are one isolate: put their files together",
          onclick: () => { project.mergeSamples(sel[0], sel.slice(1)); selected.clear(); } }, "Merge") : null,
        sel.length ? h("button.btn.quiet", { type: "button", onclick: () => {
          const busy = sel.filter(project.isBusy);
          if (busy.length) return toast(`${busy[0].name} is running. Wait for it to finish.`);
          for (const s of sel) project.removeSample(s);
          selected.clear();
        } }, "Remove") : null,
        h("button.btn.quiet", { type: "button", onclick: () => download("samples.tsv", project.summaryTsv()) }, "Export table"),
        h("button.btn", { type: "button", onclick: () => chooseFiles() }, icon("plus"), "Add files"),
        h("button.btn.primary", { type: "button", disabled: !idle.length || missing.length > 0,
          onclick: () => { for (const s of idle) project.runPipeline(s); } },
        icon("play"), sel.length ? `Run pipeline (${sel.length})` : project.samples.length > 1 ? "Run all pipelines" : "Run pipeline"),
      );
      const all = project.samples.every((s) => selected.has(s.id));
      const table = h("table.samples",
        h("thead", h("tr",
          h("th.chk", h("input", { type: "checkbox", checked: all, "aria-label": "Select all",
            onchange: (e) => { for (const s of project.samples) e.target.checked ? selected.add(s.id) : selected.delete(s.id); update(); } })),
          h("th", "Sample"), h("th", "Data"), h("th", "Species"), h("th", "Assembly"), h("th", "ST"),
          h("th", "Resistance"), h("th", "Pipeline"))),
        h("tbody", project.samples.map((s) => {
          const f = s.facts;
          const none = () => h("span.none", "–");
          return h("tr", { class: selected.has(s.id) ? "sel" : "", onclick: () => go(`#/s/${s.id}`) },
            h("td.chk", { onclick: (e) => e.stopPropagation() },
              h("input", { type: "checkbox", checked: selected.has(s.id), "aria-label": `Select ${s.name}`,
                onchange: (e) => { e.target.checked ? selected.add(s.id) : selected.delete(s.id); update(); } })),
            h("td.name", h("a", { href: `#/s/${s.id}`, onclick: (e) => e.stopPropagation() }, s.name)),
            h("td", h("span.tags", dataChips(s))),
            h("td", f.species ? h("span", { class: f.species.mixed ? "warn" : "", title: f.species.flags.join(", ") },
              h("i", f.species.name), f.species.mixed ? " · mixed?" : "") : none()),
            h("td.mono", f.assembly ? `${bp(f.assembly.total)} · ${plural(f.assembly.contigs, "contig")}` : none()),
            h("td.mono", f.mlst ? (f.mlst.st === "-" ? "none" : "ST" + f.mlst.st) : none()),
            h("td", f.amr ? h("span", { title: f.amr.classes.join(", ") }, plural(f.amr.genes, "gene"),
              f.amr.classes.length ? h("small", ` · ${plural(f.amr.classes.length, "class", "classes")}`) : null) : none()),
            h("td", pipelineDots(s)));
        })));
      fill(wrap, table);
    }
    update();
    return { update };
  },

  // ---- one sample ----------------------------------------------------------------------
  sample(main, r) {
    const s = project.samples.find((x) => x.id === r.id);
    const defs = () => project.stepDefs(s);
    if (r.key !== "overview" && !defs().some((d) => d.key === r.key)) r.key = "overview";

    const name = h("input.sample-name", { value: s.name, "aria-label": "Sample name", spellcheck: false,
      onchange: (e) => { project.renameSample(s, e.target.value); e.target.value = s.name; },
      onkeydown: (e) => { if (e.key === "Enter") e.target.blur(); } });
    const actions = h("div.toolbar");
    const rail = h("nav.rail", { "aria-label": "Steps" });
    const content = h("div.step-pane");
    fill(main, 
      h("div.page-head", h("div.sample-title", name, h("span.tags", dataChips(s))), actions),
      h("div.sample-body", rail, content));

    let mountedSlot = null;
    const dyn = h("div.step-notes");
    const next = h("div.step-next");

    function mountContent() {
      if (r.key === "overview") { mountedSlot = "overview"; return; }
      const def = defs().find((d) => d.key === r.key);
      const step = project.getStep(s, r.key);
      mountedSlot = r.key + ":" + def.wf.id;
      const methods = r.key === "assemble" ? project.methodsFor(s) : [];
      const head = h("div.step-head",
        h("div", h("h2", def.label), h("p.step-sub", def.wf.sub)),
        methods.length > 1 ? h("div.seg", { role: "group", "aria-label": "Assembly method" }, methods.map((m) =>
          h("button", { type: "button", "aria-pressed": String(m.id === project.methodOf(s)), title: m.note,
            onclick: () => {
              if (project.statusOf(s, "assemble") === "running" || project.statusOf(s, "assemble") === "queued") return toast("Wait for the assembly to finish.");
              project.setMethod(s, m.id);
            } }, m.label))) : null);
      fill(content, head, next, dyn, step.root);
      project.prepare(s, r.key).then(update);
    }

    function overview() {
      const f = s.facts;
      const card = (key, label, value, sub) => {
        const def = defs().find((d) => d.key === key);
        const st = def ? project.statusOf(s, key) : "";
        return h("a.fact", { href: def ? `#/s/${s.id}/${key}` : null, "data-st": st },
          h("span.fact-label", label, def ? h("span.dot", { "data-st": st }) : null),
          value ? h("span.fact-value", value) : h("span.fact-value.none", st === "running" ? "Running…" : st === "queued" ? "Queued" : st === "failed" ? "Failed" : st === "skipped" ? "Skipped" : "Not run yet"),
          h("span.fact-sub", sub || (st === "skipped" ? s.skipped[key] : "")));
      };
      const qcKey = defs().find((d) => d.key.startsWith("qc-"))?.key;
      const cards = [];
      if (qcKey) {
        const qcDone = project.statusOf(s, qcKey) === "done";
        cards.push(card(qcKey, "Species", f.species ? h("i", f.species.name) : qcDone && h("span.unknown", "Not checked"),
          f.species ? (f.species.mixed ? "Possible contamination: " + f.species.flags.join(", ") : `${f.species.share.toFixed(0)}% of identified k-mers`)
            : qcDone ? "Install the species database to identify the sample." : ""));
      }
      cards.push(card(defs().some((d) => d.key === "assemble") ? "assemble" : null, "Assembly",
        f.assembly && bp(f.assembly.total),
        f.assembly ? `${plural(f.assembly.contigs, "contig")} · N50 ${bp(f.assembly.n50)} · ${f.assembly.source}` : ""));
      cards.push(card("quality", "Completeness", f.quality && !Number.isNaN(f.quality.completeness) && f.quality.completeness.toFixed(1) + "%",
        f.quality ? `${f.quality.contamination.toFixed(2)}% contamination` : ""));
      cards.push(card("typing", "Sequence type", f.mlst && (f.mlst.st === "-" ? "No ST" : "ST" + f.mlst.st), f.mlst ? f.mlst.scheme : ""));
      cards.push(card("amr", "Resistance", f.amr && plural(f.amr.genes, "gene"),
        f.amr ? [f.amr.classes.slice(0, 6).join(", "), f.amr.virulence ? plural(f.amr.virulence, "virulence gene") : ""].filter(Boolean).join(" · ") : ""));
      cards.push(card("annotate", "Genes", f.annotation && f.annotation.cds.toLocaleString(),
        f.annotation ? `${f.annotation.trna} tRNA · ${f.annotation.rrna} rRNA` : ""));
      cards.push(card("plasmids", "Plasmids", f.plasmids && f.plasmids.text, f.notes?.plasmids && !f.plasmids ? f.notes.plasmids : ""));

      const todo = defs().filter((d) => !["done", "running", "queued"].includes(project.statusOf(s, d.key)));
      const files = [...s.short, ...s.long, ...(s.assembly ? [s.assembly] : [])];
      const runBox = h("div.run-box",
        h("div", h("h3", s.pipeline ? "Pipeline running" : todo.length ? "Run the pipeline" : "All steps are done"),
          h("p", s.pipeline ? "Steps run one after another. You can open any step to watch it, or leave this page."
            : todo.length ? `Runs ${todo.length === 1 ? "one step" : todo.length + " steps"}: ${todo.map((d) => d.label).join(", ")}. Each uses the result of the one before.`
              : "Open a step to see its results and downloads.")),
        todo.length && !s.pipeline ? h("button.btn.primary.big", { type: "button", disabled: missing.length > 0,
          onclick: () => project.runPipeline(s) }, icon("play"), "Run pipeline") : null);
      const pane = h("div.overview", runBox, h("div.facts", cards),
        h("div.files", h("h3", "Files"), h("ul", files.map((x) => h("li", h("span.mono", x.name), h("span.size", fileSize(x.size)))),
          s.dropped.map((x) => h("li.gone", h("span.mono", x.name), h("span.size", "too large to keep: add it again to re-run its steps")))),
          h("button.link", { type: "button", onclick: () => chooseFiles(s) }, "Add files to this sample")));
      fill(content, pane);
      // steps that would be skipped for want of a database
      if (todo.length && !s.pipeline) {
        project.pipelinePreview(s).then((list) => {
          const need = list.filter((d) => d.blocked);
          if (!need.length || !pane.isConnected) return;
          runBox.firstChild.append(h("p.need", "Will be skipped until their database is installed: ",
            need.flatMap((d, i) => [i ? ", " : "", h("a", { href: `#/s/${s.id}/${d.key}` }, d.label)]), "."));
        });
      }
    }

    function update() {
      if (!project.samples.includes(s)) return go("#/");
      const ds = defs();
      if (r.key !== "overview" && !ds.some((d) => d.key === r.key)) return go(`#/s/${s.id}`);
      fill(actions, 
        h("button.btn.quiet", { type: "button", onclick: () => {
          if (project.isBusy(s)) return toast("This sample is running. Wait for it to finish.");
          project.removeSample(s);
          go("#/");
        } }, "Remove"),
        project.currentAssembly(s) ? h("button.btn", { type: "button", title: "The assembly, with its annotation if there is one",
          onclick: () => {
            const files = [project.currentAssembly(s)];
            const ann = project.peekStep(s, "annotate");
            const gff = ann?.ok && Object.keys(ann.outputs || {}).find((k) => k.endsWith(".gff3"));
            if (gff) files.push(new File([ann.outputs[gff]], gff));
            hooks.openBrowser(files);
          } }, icon("browser"), "View genome") : null,
        h("button.btn", { type: "button", onclick: () => chooseFiles(s) }, icon("plus"), "Add files"),
        h("button.btn.primary", { type: "button", disabled: s.pipeline || missing.length > 0, onclick: () => project.runPipeline(s) },
          icon("play"), s.pipeline ? "Pipeline running…" : "Run pipeline"));

      fill(rail, 
        h("a.rail-item", { href: `#/s/${s.id}`, "aria-current": r.key === "overview" ? "page" : null },
          h("span.rail-label", "Overview")),
        ...ds.map((d) => {
          const st = project.statusOf(s, d.key);
          const step = project.peekStep(s, d.key);
          const sub = st === "running" ? `${step.stage || "starting"} · ${clock(step.seconds)}`
            : st === "skipped" ? s.skipped[d.key]
              : st === "done" ? (s.facts.notes?.[d.key] || "Done") : st === "ready" ? ""
                : st === "failed" && step.stopped ? "Stopped" : STATUS[st];
          return h("a.rail-item", { href: `#/s/${s.id}/${d.key}`, "aria-current": r.key === d.key ? "page" : null, "data-st": st },
            h("span.dot", { "data-st": st }), h("span.rail-label", d.label), sub ? h("span.rail-sub", sub) : null);
        }));

      if (r.key === "overview") { overview(); return; }
      const def = ds.find((d) => d.key === r.key);
      if (mountedSlot !== r.key + ":" + def.wf.id) { mountContent(); return; }
      const step = project.getStep(s, r.key);
      const st = project.statusOf(s, r.key);
      const wait = project.waitingOn(s, r.key);
      content.classList.toggle("is-waiting", !!wait && !step.outputs);
      const notes = [];
      if (wait) {
        const hasReads = s.short.length || s.long.length;
        notes.push(h("div.callout",
          h("div", h("strong", wait + "."), " ", hasReads ? "Run the assembly first; this step then uses its result." : "Add an assembly (FASTA) or reads to this sample."),
          hasReads ? h("a.btn", { href: `#/s/${s.id}/assemble` }, "Go to Assembly") : h("button.btn", { type: "button", onclick: () => chooseFiles(s) }, "Add files")));
      } else if (st === "stale") {
        notes.push(h("div.callout", h("div", h("strong", "Out of date."), " An earlier step was run again since this result was made."),
          h("button.btn", { type: "button", onclick: () => project.runStep(s, r.key) }, "Run again")));
      } else if (st === "skipped") {
        notes.push(h("div.callout", h("div", h("strong", "Skipped by the pipeline."), " ", s.skipped[r.key] + ".")));
      } else if (st === "queued") {
        notes.push(h("div.callout", h("div", h("strong", "Queued."), " Starts when the run before it finishes."),
          h("button.btn", { type: "button", onclick: () => cancelQueued(step) }, "Take out of the queue")));
      }
      if ((r.key === "assemble" || r.key === "polish") && !wait && st !== "running") {
        const kinds = ["short", "long"].filter((k) => s[k].length && project.usesCleanedReads(s, k));
        if (kinds.length) notes.push(h("p.using", `Using the cleaned ${kinds.join(" and ")} reads from Read QC.`));
      }
      fill(dyn, ...notes);

      const i = ds.findIndex((d) => d.key === r.key);
      const nx = st === "done" ? ds.slice(i + 1).find((d) => project.statusOf(s, d.key) !== "done") : null;
      const rest = ds.filter((d) => !["done", "running", "queued"].includes(project.statusOf(s, d.key)));
      fill(next, ...(st !== "done" ? [] : [
        h("span.done-mark", h("span.dot", { "data-st": "done" }), `Done in ${clock(step.seconds)}`),
        nx ? h("a.btn.primary", { href: `#/s/${s.id}/${nx.key}` }, `Next: ${nx.label}`, icon("arrow"))
          : h("a.btn.primary", { href: `#/s/${s.id}` }, "Back to overview"),
        rest.length > 1 && !s.pipeline ? h("button.btn", { type: "button", onclick: () => project.runPipeline(s) },
          `Run the remaining ${rest.length} steps`) : null,
      ]));
    }
    update();
    return { update };
  },

  // ---- compare (core-genome tree) ----------------------------------------------------------
  compare(main) {
    compareStep ||= createStep(WORKFLOWS.find((w) => w.id === "phylo"));
    const mine = new WeakSet();
    const picker = h("div.panel.from-samples");
    const filesOf = (s) => { const a = project.currentAssembly(s); return a ? [a] : [...s.short, ...s.long]; };
    function renderPicker() {
      if (!project.samples.length) {
        fill(picker, h("p.muted", "No samples yet. Add files below, or add samples first and bring them in from here."));
        return;
      }
      const boxes = project.samples.map((s) => h("label.check",
        h("input", { type: "checkbox", value: s.id, checked: true }), s.name,
        h("small", project.currentAssembly(s) ? " assembly" : " reads")));
      fill(picker, 
        h("div.from-head", h("span.label", "From your samples"),
          h("button.btn", { type: "button", onclick: () => {
            const ids = [...picker.querySelectorAll("input:checked")].map((x) => x.value);
            const add = project.samples.filter((s) => ids.includes(s.id)).flatMap(filesOf);
            for (const f of add) mine.add(f);
            compareStep.setFiles([...compareStep.files.filter((f) => !mine.has(f) || add.includes(f)), ...add.filter((f) => !compareStep.files.includes(f))]);
          } }, "Use the ticked samples")),
        h("div.from-list", boxes),
        h("p.muted", "Then add a reference genome (FASTA or GenBank) below and pick it as the reference."));
    }
    renderPicker();
    fill(main, picker, compareStep.root);
    compareStep.root.querySelector(".wf-head")?.after(picker);
    return {};
  },

  // ---- one tool on its own -------------------------------------------------------------------
  tool(main, r) {
    const wf = TOOLS.find((w) => w.id === r.id);
    const step = (toolSteps[wf.id] ||= createStep(wf));
    fill(main, step.root);
    return {};
  },

  browser(main) {
    genomeBrowser.mount(browserHost);
    fill(main, browserHost);
    return {};
  },

  // ---- databases and storage -------------------------------------------------------------------
  data(main) {
    const usage = h("p.muted", "Checking storage…");
    const list = h("div.data-list");
    fill(main, h("div.page-head", h("h1", "Databases & storage")),
      h("p.lede", "Some tools need a reference database. Each is downloaded once and kept in this browser's storage on this computer; nothing is uploaded."),
      usage, list);
    datastore.quota().then(({ quota, usage: used }) => {
      usage.textContent = quota ? `Using ${(used / 1e9).toFixed(1)} GB of the ${(quota / 1e9).toFixed(0)} GB this browser allows.` : "";
    }, () => { usage.textContent = ""; });
    const seen = new Set();
    for (const wf of TOOLS) {
      if (!wf.data || seen.has(wf.data.name)) continue;
      seen.add(wf.data.name);
      const holder = h("div.data-item");
      const tpl = $("#" + wf.template).content.querySelector("#data-panel");
      holder.append(h("p.data-for", "Used by ", h("a", { href: `#/tool/${wf.id}` }, wf.name)), tpl.cloneNode(true));
      list.append(holder);
      setupData(wf, holder, () => {});
    }
    // the species-check database belongs to Read QC, which manages it itself
    const probe = h("div");
    probe.append($("#" + qc.template).content.cloneNode(true));
    const panel = $("#species-db", probe);
    if (panel) {
      qc.setup(probe);
      list.append(h("div.data-item", h("p.data-for", "Used by ", h("a", { href: "#/tool/qc" }, "Read QC"), " (optional)"), panel));
    }
    return {};
  },

  // ---- licences and references -----------------------------------------------------------------
  about(main) {
    const body = h("div");
    const search = h("input", { type: "search", placeholder: "Find a tool, licence or author", "aria-label": "Filter" });
    fill(main, h("div.about",
      h("div.page-head", h("h1", "Licences & references")),
      h("div.about-intro",
        h("p", "Bio-Scry runs established open-source bioinformatics tools, compiled to WebAssembly, inside this browser. Each tool keeps its own licence and authors. The app adds the interface and the glue between tools; it does not change their methods."),
        h("p", "If you publish results, cite the tools that produced them, with the versions listed here. The citation each author asks for is given with its tool.")),
      h("div.about-tools", search,
        h("button.btn.quiet", { type: "button", onclick: () => download("bio-scry-references.txt", refsText) }, "Download the reference list")),
      body));
    let refsText = "";
    import("./core/credits.js").then(({ CREDITS, DATABASES = [], NOTES = [] }) => {
      const doi = (c) => (c.doi ? h("a", { href: "https://doi.org/" + c.doi, target: "_blank", rel: "noopener" }, "doi:" + c.doi) : null);
      const entry = (c, isDb) => h("div.credit", { "data-text": JSON.stringify(c).toLowerCase() },
        h("div", h("div.credit-name", c.name, c.version ? h("small", String(c.version)) : null),
          h("div.credit-lic",
            c.licence ? (c.licenceUrl ? h("a", { href: c.licenceUrl, target: "_blank", rel: "noopener" }, c.licence) : h("span", c.licence))
              : h("span.warn", "licence to be confirmed"),
            c.modified ? h("span.tag", { title: c.changes || "" }, "patched") : null,
            c.source ? h("a", { href: c.source, target: "_blank", rel: "noopener" }, "source") : null)),
        h("div.credit-body",
          h("div.role", c.role || c.use || ""),
          isDb && c.terms ? h("div", c.terms) : null,
          c.modified && c.changes ? h("div.changes", "Changes in this build: " + c.changes) : null,
          (c.cite || []).map((r) => h("div.ref", r.text, r.doi ? " " : "", doi(r)))));
      const groups = new Map();
      for (const c of CREDITS) { if (!groups.has(c.group)) groups.set(c.group, []); groups.get(c.group).push(c); }
      fill(body,
        [...groups].flatMap(([g, list]) => [h("h2", g), h("div.credit-list", list.map((c) => entry(c, false)))]),
        DATABASES.length ? [h("h2", "Reference data"), h("div.credit-list", DATABASES.map((c) => entry(c, true)))] : null,
        NOTES.length ? [h("h2", "Notes"), h("ul.about-notes", NOTES.map((n) => h("li", typeof n === "string" ? n : n.text || "")))] : null);
      refsText = [...CREDITS, ...DATABASES].flatMap((c) => (c.cite || []).map((r) =>
        `${c.name}${c.version ? " " + c.version : ""}: ${r.text}${r.doi ? " https://doi.org/" + r.doi : ""}`)).join("\n") + "\n";
      search.oninput = () => {
        const q = search.value.trim().toLowerCase();
        for (const el of body.querySelectorAll(".credit")) el.hidden = !!q && !el.dataset.text.includes(q);
      };
    }, () => fill(body, h("p.muted", "The list of tools and references could not be loaded.")));
    return {};
  },
};

// --- links between steps ---------------------------------------------------------------------
hooks.openBrowser = (files) => {
  genomeBrowser.mount(browserHost);
  go("#/browser");
  genomeBrowser.open(files);
};

// Open a tool with files and settings (Bakta's results -> AMR screening).
globalThis.bioOpenWith = (id, files, settings = {}) => {
  const wf = TOOLS.find((w) => w.id === id);
  if (!wf) return;
  const step = (toolSteps[wf.id] ||= createStep(wf));
  if (step.state === "running" || step.state === "queued") return toast(`${wf.name} is running. Wait for it to finish.`);
  go(`#/tool/${id}`);
  step.setFiles(files).then(() => {
    for (const [k, v] of Object.entries(settings)) { const el = $("#" + k, step.root); if (el) el.value = v; }
  });
};

addEventListener("beforeunload", (e) => {
  if (currentStep()) e.preventDefault(); // (finished work is kept; a run in progress is not)
});

show(true);
project.restore().then(() => show(true));

// Local development only.
if (["localhost", "127.0.0.1"].includes(location.hostname)) {
  globalThis.bioscry = { project, go };
  // Render a results screen from sample outputs.
  globalThis.bioscryDebug = {
    showResults: (outputs, id = "flye", inputs = []) => {
      go(`#/tool/${id}`);
      return showResults(TOOLS.find((w) => w.id === id), toolSteps[id].root, outputs, true, inputs);
    },
  };
  // ?wf=spades&autorun=<url>[,<url>]&type=--nano-hq&mode=--isolate&threads=8 : load
  // reads from URLs and run, then store timings in localStorage("autorun-result").
  // For timing in a tab that no automation debugger is attached to (an attached
  // debugger slows WebAssembly ~4x).
  const q = new URLSearchParams(location.search);
  if (q.get("wf") && TOOLS.some((w) => w.id === q.get("wf"))) go(`#/tool/${q.get("wf")}`);
  if (q.get("autorun") && route.name === "tool") {
    (async () => {
      const step = toolSteps[route.id];
      const root = step.root;
      const files = [];
      for (const url of q.get("autorun").split(",")) {
        files.push(new File([await fetch(url).then((r) => r.blob())], url.split("/").pop()));
      }
      await step.setFiles(files);
      if (q.get("type")) $("#read-type", root).value = q.get("type");
      if (q.has("mode")) $("#mode", root).value = q.get("mode"); // empty: standard SPAdes
      if (q.get("threads")) $("#threads", root).value = q.get("threads");
      // &installdb=1: install a missing database from the mirror first (dev timing runs)
      await new Promise((r) => setTimeout(r, 1000));
      const dl = $("#data-download", root);
      if (q.get("installdb") && dl && !dl.hidden && $("#run", root).disabled) dl.click();
      // wait until the form is ready (database check or install)
      for (let i = 0; i < 3000 && $("#run", root).disabled; i++) await new Promise((r) => setTimeout(r, 200));
      const t0 = Date.now();
      globalThis.bioTimings = [];
      globalThis.bioLog = [];
      await step.submit();
      const lines = $("#log", root).textContent.split("\n")
        .filter((l) => />>>STAGE|Parallel stage|Computing consensus|Separating|Correcting|^=====/.test(l));
      const info = $("#results table", root)?.innerText || "";
      // checksum of each .tsv/.tab result without # lines, to compare with native
      const digests = {};
      for (const a of root.querySelectorAll("a[download]")) {
        if (!/\.(tsv|tab)$/.test(a.download)) continue;
        const rows = (await (await fetch(a.href)).text()).split("\n").filter((l) => l && !l.startsWith("#"));
        const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(rows.join("\n")));
        digests[a.download] = { rows: rows.length, sha256: [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("") };
      }
      try {
        localStorage.setItem("autorun-result", JSON.stringify({
          seconds: Math.round((Date.now() - t0) / 1000), heading: $("#progress h3", root).textContent,
          stages: lines, contigs: info, tools: globalThis.bioTimings || [], digests,
          log: (globalThis.bioLog || []).filter((l) => !/^\d+ \$ /.test(l)).slice(0, 400),
        }));
      } catch { /* storage unavailable */ }
    })();
  }
}
