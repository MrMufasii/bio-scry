// The application frame: menu bar, navigator, tabs, activity panel and status bar.
// Samples and their steps live in core/project.js; running a step in core/runner.js;
// what each tab shows in views/*.js.
import { WORKFLOWS } from "./workflows/index.js";
import { genomeBrowser } from "./browser/genome-browser.js";
import * as datastore from "./engine/datastore.js";
import { caps, missing, hooks, createStep, currentStep, queued, cancelQueued, moveUp, jobs, onLog, clearHistory,
  onChange as onStepChange, showResults, defaultThreads, fileSize, outputName } from "./core/runner.js";
import { keepMax, setKeepMax } from "./core/store.js";
import { BRAND } from "./core/brand.js";
const PROJECT_FILE = new RegExp(`\\.(bioscry|${BRAND.ext})$`, "i");
import * as project from "./core/project.js";
import * as results from "./core/results.js";
import * as store from "./core/store.js";
import { $, h, fill, icon, MARK, clock, plural, bp, toast, download, pref, dragHandle, keyLabel, isMac } from "./ui/dom.js";
import { menu, closeMenu, dialog, confirm, ask, palette } from "./ui/overlay.js";
import { workspace } from "./ui/workspace.js";
import { app } from "./ui/ctx.js";
import { sampleState, sampleDot, sampleMenu, runPipelines, exportResults, stopSample, STATE_LABEL } from "./views/common.js";
import { samplesView } from "./views/samples.js";
import { sampleView } from "./views/sample.js";
import { compareView } from "./views/compare.js";
import { variantsCompareView } from "./views/variants-compare.js";
import { toolView, browserView, dataView, aboutView, browserHost } from "./views/pages.js";
import { reportView } from "./views/report.js";
import { libraryView } from "./views/library.js";
import { seqEditView } from "./views/seqedit.js";
import { cloningView } from "./views/cloning.js";
import { alignmentView } from "./views/alignment.js";
import { tracesView } from "./views/traces.js";
import { findView } from "./views/find.js";
import { oligosView } from "./views/oligos.js";
import { proteinView, proteinKnown, proteinTitle } from "./views/protein.js";
import { startView, startGoal, goalItems, offerFiles } from "./views/start.js";
import { isOligo } from "./lib/oligos.js";
import * as library from "./core/library.js";
import { seqFileKind } from "./lib/seqio.js";
import { pipelineView } from "./views/pipeline.js";
import { pipelinesView } from "./views/pipelines.js";
import { genomeView, genomeKnown, genomeTitle, genomeOpener, keyOfStep, setPending as setGenomePlace } from "./views/genome.js";
import { exportDialog, importDialog } from "./views/project-file.js";
import { resultsView, resultView, madeFromText } from "./views/results.js";
import * as undo from "./core/undo.js";

const TOOLS = WORKFLOWS.filter((w) => !w.mount);
const TOOL_GROUPS = [
  ["Reads", ["qc"]],
  ["Assembly", ["flye", "raven", "short-asm", "hybrid", "ref-asm", "polish"]],
  ["Genome", ["quality", "annotate", "amr", "plasmids"]],
  ["Comparison", ["variants", "phylo", "pangenome", "wga"]],
];
{
  const known = new Set(TOOL_GROUPS.flatMap((g) => g[1]));
  const rest = TOOLS.filter((w) => !known.has(w.id)).map((w) => w.id);
  if (rest.length) TOOL_GROUPS.push(["Other", rest]);
}
const toolById = (id) => TOOLS.find((w) => w.id === id);
const PAGES = { pipeline: ["Pipeline", "flow"], pipelines: ["Pipelines", "tool"], compare: ["Compare", "compare"], variants: ["Compare variants", "compare"], browser: ["Genome browser", "browser"], report: ["Project report", "report"],
  data: ["Databases & storage", "data"], about: ["Licences & references", "info"], start: ["Start", "start"],
  library: ["Library", "library"], cloning: ["Cloning", "clone"], align: ["Alignment", "align"], find: ["Find", "search"], oligos: ["Primers", "dna"],
  protein: ["Protein", "protein"], results: ["Results", "folder"] };
const VIEWS = { samples: samplesView, sample: sampleView, compare: compareView, variants: variantsCompareView, tool: toolView, browser: browserView, genome: genomeView,
  data: dataView, about: aboutView, report: reportView, pipeline: pipelineView, pipelines: pipelinesView, start: startView,
  library: libraryView, seq: seqEditView, cloning: cloningView, align: alignmentView, traces: tracesView, find: findView, oligos: oligosView,
  protein: proteinView, results: resultsView, result: resultView };
const projectNow = project.projects.current();
undo.forProject(projectNow.id);

// --- theme --------------------------------------------------------------------------
const themePref = () => pref.get("theme", null) || (() => { try { return localStorage.getItem("theme"); } catch { return null; } })() || "system";
const isDark = () => (themePref() === "system" ? matchMedia("(prefers-color-scheme: dark)").matches : themePref() === "dark");
function applyTheme() { document.documentElement.dataset.theme = isDark() ? "dark" : "light"; }
function setTheme(t) { pref.set("theme", t); applyTheme(); }
applyTheme();
matchMedia("(prefers-color-scheme: dark)").addEventListener("change", applyTheme);

// --- tabs and routes ------------------------------------------------------------------
// One tab per open thing. A tab keeps its view alive while another is in front.
// A tab opened by browsing the navigator is provisional (its title is in italics):
// the next thing opened takes its place, so looking around does not pile tabs up.
// It stays once it is used: something typed, chosen or dropped in it, a double-click
// on the tab, a drag, or "Keep open".
const tabs = []; // { id, name, route, hash, el, view, preview, seen, pane }
let active = null;
let seenTick = 0;
// Side by side (ui/workspace.js): the documents can be on two sides, each with its own
// tabs and its own tab in front. `active` is the tab in front on the side worked in;
// a view is moved between sides, never made twice.
const front = [null, null]; // the tab in front on each side
const ws = workspace({ onFocus: (p) => front[p] && go(front[p].hash), onResized: () => saveTabs(),
  onNarrow: () => { placeViews(); renderTabs(); } });
const sideOf = (t) => t.pane || 0;
/** The tab last in front on a side. */
const latestIn = (p) => tabs.filter((t) => sideOf(t) === p).reduce((a, b) => (!a || (b.seen || 0) > (a.seen || 0) ? b : a), null);
// A tab's element is a box: the trail to where it is in the project (crumbs), then the view.
function mount(tab) {
  const main = h("div.view.view-" + tab.route.name, { role: "tabpanel" });
  tab.crumbs = h("nav.crumbs", { "aria-label": "Where this is in the project" });
  tab.el = h("div.view-box", tab.crumbs, main);
  for (const ev of ["input", "change", "drop"]) tab.el.addEventListener(ev, () => keepTab(tab), true);
  ws.bodies[ws.shown() ? sideOf(tab) : 0].append(tab.el);
  tab.view = VIEWS[tab.route.name](main, tab.route) || {};
  renderCrumbs(tab);
}
/** Put each view on its tab's side and show the ones in front. */
function placeViews() {
  if (!ws.st.two) { for (const t of tabs) t.pane = 0; ws.st.focus = 0; front[0] = active; front[1] = null; }
  for (const p of [0, 1]) if (!front[p] || !tabs.includes(front[p]) || sideOf(front[p]) !== p) front[p] = latestIn(p);
  ws.apply();
  const two = ws.shown();
  for (const t of tabs) {
    const on = t === active || (two && front[sideOf(t)] === t);
    if (on && !t.el) mount(t); // (a tab restored on the other side, seen for the first time)
    if (!t.el) continue;
    const body = ws.bodies[two ? sideOf(t) : 0];
    if (t.el.parentNode !== body) body.append(t.el);
    const was = !t.el.hidden;
    t.el.hidden = !on;
    if (on && !was && t !== active) { t.view.update?.(); t.view.shown?.(); }
  }
}
/** The left (top) side's tabs first, then the others, on one side again. */
function unsplit() {
  ws.st.two = false;
  const order = tabs.slice().sort((a, b) => (a.id === "samples" ? -1 : b.id === "samples" ? 1 : sideOf(a) - sideOf(b)));
  tabs.splice(0, tabs.length, ...order);
  for (const t of tabs) t.pane = 0;
  ws.st.focus = 0;
}
/** Move a tab to a side (next to `near`: { other, after }), splitting if need be. */
function moveTab(t, to, near = null) {
  const from = sideOf(t);
  if (t.id !== "samples") {
    tabs.splice(tabs.indexOf(t), 1);
    if (near) tabs.splice(tabs.indexOf(near.other) + (near.after ? 1 : 0), 0, t);
    else tabs.push(t);
  }
  t.pane = to;
  t.preview = false;
  t.seen = ++seenTick;
  ws.st.two = true;
  if (!tabs.some((x) => sideOf(x) === from)) unsplit();
  else if (front[from] === t) front[from] = latestIn(from);
  front[sideOf(t)] = t;
  shownHash = null;
  go(t.hash);
}
const aloneOnSide = (t) => !tabs.some((x) => x !== t && sideOf(x) === sideOf(t));
/** Show a tab beside the others: on the right, or below. */
function splitWith(t, down) {
  if (!t) return;
  if (ws.isNarrow()) return toast("Widen the window to see two sides.");
  if (!ws.st.two && aloneOnSide(t)) return toast("Open another tab first.");
  ws.st.down = down;
  if (!ws.st.two || (sideOf(t) === 0 && !aloneOnSide(t))) return moveTab(t, 1);
  placeViews(); saveTabs(); renderChrome();
}
function closeSplit() {
  if (!ws.st.two) return;
  unsplit();
  placeViews(); saveTabs(); renderChrome();
}
function focusOther() {
  const t = ws.shown() && front[1 - ws.st.focus];
  if (t) go(t.hash);
}
/** The tabs on the side worked in (all of them when there is one side). */
const sideTabs = () => (ws.shown() ? tabs.filter((t) => sideOf(t) === ws.st.focus) : tabs);
/** Split, Move and Close split, for a tab's menu and the View menu. */
function sideItems(t) {
  const n = ws.isNarrow(), two = ws.st.two;
  return [
    { label: "Split right", key: two ? null : "alt+\\", disabled: !t || n || (!two && aloneOnSide(t)), run: () => splitWith(t, false) },
    { label: "Split down", disabled: !t || n || (!two && aloneOnSide(t)), run: () => splitWith(t, true) },
    { label: "Move to other side", key: two ? "alt+\\" : null, disabled: !t || n || !two, run: () => moveTab(t, 1 - sideOf(t)) },
    { label: "Close split", disabled: !two, run: closeSplit }];
}
function keepTab(tab) {
  if (!tab?.preview) return;
  tab.preview = false;
  saveTabs();
  renderTabs();
}
let shownHash = null;

function parseRoute(hash = location.hash) {
  const p = (hash.replace(/^#\/?/, "") || "").split("/").map(decodeURIComponent);
  if (p[0] === "s" && project.samples.some((s) => s.id === p[1])) return { name: "sample", id: p[1], key: p[2] || "overview" };
  if (p[0] === "tool" && toolById(p[1])) return { name: "tool", id: p[1] };
  if (p[0] === "report") return { name: "report", id: project.samples.some((s) => s.id === p[1]) ? p[1] : null };
  if (p[0] === "seq" && library.sequences.some((x) => x.id === p[1])) return { name: "seq", id: p[1] };
  if (p[0] === "align") return { name: "align", id: library.alignments.some((a) => a.id === p[1]) ? p[1] : null };
  if (p[0] === "traces" && library.traceSets.some((t) => t.id === p[1])) return { name: "traces", id: p[1] };
  if (p[0] === "genome" && genomeKnown(p[1])) return { name: "genome", id: p[1] };
  if (p[0] === "protein") return { name: "protein", id: proteinKnown(p[1]) ? p[1] || "" : "" };
  if (p[0] === "result" && results.get(p[1])) return { name: "result", id: p[1] };
  if (PAGES[p[0]]) return { name: p[0] };
  return { name: "samples" };
}
const tabIdOf = (r) => (r.name === "sample" ? "s:" + r.id : r.name === "tool" ? "tool:" + r.id
  : r.name === "report" && r.id ? "report:" + r.id : r.name === "seq" ? "seq:" + r.id
  : r.name === "align" && r.id ? "align:" + r.id : r.name === "traces" ? "trc:" + r.id : r.name === "genome" ? "g:" + r.id
    : r.name === "protein" ? "prot:" + (r.id || "") : r.name === "result" ? "res:" + r.id : r.name);

function go(hash) {
  if (location.hash !== hash) location.hash = hash;
  show();
}
addEventListener("hashchange", () => show());

function show(force = false) {
  if (!force && shownHash === location.hash) return;
  shownHash = location.hash;
  const route = parseRoute();
  const id = tabIdOf(route);
  let tab = tabs.find((t) => t.id === id);
  if (!tab) {
    // (a new tab opens on the side worked in; one open on the other side comes to front there)
    const side = ws.st.two ? ws.st.focus : 0;
    tab = { id, name: route.name, route, hash: location.hash || "#/", el: null, view: null, preview: true, seen: 0, pane: side };
    const old = tabs.findIndex((t) => t.preview && !tabBusy(t) && sideOf(t) === side);
    if (old >= 0) {
      const [gone] = tabs.splice(old, 1, tab);
      gone.view?.closed?.();
      gone.el?.remove();
      sweepResultSteps();
    } else tabs.push(tab);
  }
  // already in sight, as it is (on the other side): only the focus moves there
  // (the samples tab is always "#/": a link read before the samples are loaded is not its own)
  const here = tab.id === "samples" ? "#/" : location.hash || "#/";
  const inSight = !force && tab.el && !tab.el.hidden && tab.hash === here;
  tab.hash = here;
  tab.seen = ++seenTick;
  if (!tab.el) {
    tab.route = route;
    mount(tab);
  } else if (inSight) {
    // nothing to redraw
  } else if (force && route.name === "samples") {
    tab.view.update?.();
  } else {
    tab.route = route;
    tab.view.navigate?.(route);
    if (active !== tab) tab.view.update?.();   // the project may have changed while this tab was behind another
  }
  active = tab;
  front[sideOf(tab)] = tab;
  ws.st.focus = ws.st.two ? sideOf(tab) : 0;
  placeViews();
  if (!inSight) tab.view.shown?.();
  saveTabs();
  renderChrome();
}

const closedTabs = []; // hashes of closed tabs, last closed last (Reopen closed tab)
function closeTab(tab) {
  if (tab.id === "samples") return;
  const i = tabs.indexOf(tab);
  if (i < 0) return;
  tabs.splice(i, 1);
  closedTabs.push(tab.hash);
  if (closedTabs.length > 20) closedTabs.shift();
  tab.view?.closed?.();
  tab.el?.remove();
  sweepResultSteps();
  // a side left without tabs goes; back to the tab that was in front before this one
  if (ws.st.two && !tabs.some((t) => sideOf(t) === sideOf(tab))) unsplit();
  if (tab === active) go(latestIn(ws.st.two ? sideOf(tab) : 0).hash);
  else { placeViews(); saveTabs(); renderChrome(); }
}
/** Open the last closed tab again (skipping any whose sample or sequence is gone). */
function reopenTab() {
  while (closedTabs.length) {
    const hash = closedTabs.pop();
    const r = parseRoute(hash);
    if (r.name === "samples" && hash.replace(/^#\/?/, "")) continue;
    go(hash);
    keepTab(active);
    return;
  }
  toast("No closed tab to reopen.");
}
/** A tab whose tool is running is not replaced by the next thing opened. */
function tabBusy(t) {
  const st = t.name === "tool" ? toolSteps[t.route.id]?.state : t.name === "compare" ? compareStep?.state : null;
  return st === "running" || st === "queued";
}
function saveTabs() {
  const open = tabs.filter((t) => !t.preview || t === active || (ws.st.two && front.includes(t)));
  const { two, down, size } = ws.st;
  pref.set("tabs." + projectNow.id, { open: open.map((t) => t.hash), active: active?.hash,
    // side by side: the other side's tabs, the tab in front on each side, and the splitter
    two, down, size, side: two ? open.filter((t) => sideOf(t) === 1).map((t) => t.hash) : [], front: front.map((t) => t?.hash || null) });
}
const sampleOf = (id) => project.samples.find((s) => s.id === id) || null;
/** A result's name as shown (with its date when another has the same name). */
const resultName = (rec) => results.displayName(rec, results.list);
function tabTitle(t) {
  if (t.name === "samples") return "Samples";
  if (t.name === "sample") return sampleOf(t.route.id)?.name || "Sample";
  if (t.name === "tool") return toolById(t.route.id).name;
  if (t.name === "report" && t.route.id) return `${sampleOf(t.route.id)?.name || "Sample"} · Report`;
  if (t.name === "result") { const rec = results.get(t.route.id); return rec ? resultName(rec) : "Result"; }
  if (t.name === "browser") return "Genome browser · your files";
  if (t.name === "seq") return library.sequences.find((x) => x.id === t.route.id)?.name || "Sequence";
  if (t.name === "align" && t.route.id) return library.alignments.find((a) => a.id === t.route.id)?.name || "Alignment";
  if (t.name === "traces") return library.traceSets.find((x) => x.id === t.route.id)?.name || "Sanger traces";
  if (t.name === "genome") return genomeTitle(t.route.id);
  if (t.name === "protein") return proteinTitle(t.route.id);
  return PAGES[t.name][0];
}
/** The long form of a tab's title, for its tooltip. */
function tabTip(t) {
  if (t.name === "result") {
    const rec = results.get(t.route.id);
    return rec ? `${rec.name}\n${rec.toolName || rec.tool} · made from ${madeFromText(rec) || "files"} · ${results.shortDate(rec.when)}` : "Result";
  }
  if (t.name === "sample") { const s = sampleOf(t.route.id); return s ? `${s.name} · ${STATE_LABEL[sampleState(s)]}` : tabTitle(t); }
  if (t.name === "tool") return `${toolById(t.route.id).name}: set up and run. Each finished run is kept under Results.`;
  if (t.name === "browser") return "The genome browser, with files you opened yourself (a sample's genome opens in a tab of its own)";
  return tabTitle(t);
}
const RESULT_ICON = { compare: "tree", phylo: "tree", wga: "compare", variants: "compare", pangenome: "compare", annotate: "dna", plasmids: "plasmid", amr: "report", quality: "report" };
const resultIcon = (rec) => icon(RESULT_ICON[rec?.tool] || "tool");
function tabIcon(t) {
  if (t.name === "sample") { const s = project.samples.find((x) => x.id === t.route.id); return s ? sampleDot(s) : null; }
  if (t.name === "result") return resultIcon(results.get(t.route.id));
  if (t.name === "tool") return toolSteps[t.route.id]?.state === "running" ? h("span.dot", { "data-st": "running" }) : icon("tool");
  if (t.name === "seq") return icon(library.sequences.find((x) => x.id === t.route.id)?.circular ? "plasmid" : "dna");
  if (t.name === "traces") return icon("trace");
  if (t.name === "genome") return icon("browser");
  return icon(t.name === "samples" ? "samples" : PAGES[t.name][1]);
}

// --- where a page is: the trail above it ("<project> › Samples › ecoli › Annotation") -------------
const WORKBENCH = ["compare", "browser", "variants", "find", "oligos", "cloning", "protein", "align"];
function crumbsOf(t) {
  const r = t.route;
  const top = [projectNow.name, "#/start"];
  const sampleTrail = (id, last) => { const s = sampleOf(id); return [top, ["Samples", "#/"], [s?.name || "Sample", `#/s/${id}`], last && [last]]; };
  if (r.name === "start") return null;
  if (r.name === "samples") return [top, ["Samples"]];
  if (r.name === "sample") {
    const s = sampleOf(r.id);
    return sampleTrail(r.id, s && r.key && r.key !== "overview" ? project.stepDefs(s).find((d) => d.key === r.key)?.label || r.key : null);
  }
  if (r.name === "report" && r.id) return sampleTrail(r.id, "Report");
  if (r.name === "result") return [top, ["Results", "#/results"], [results.get(r.id)?.name || "Result"]];
  if (r.name === "results") return [top, ["Results"]];
  if (r.name === "genome") {
    const [kind, id, ...rest] = String(r.id).split(":");
    if (kind === "s") return sampleTrail(id, rest.length ? genomeTitle(r.id).split(" · ").pop() : "Genome");
    if (kind === "r") return [top, ["Results", "#/results"], [results.get(id)?.name || "Result", `#/result/${id}`], [rest.length ? rest.join(":") : "Genome"]];
    return [top, ["Tools"], [toolById(id)?.name || id, `#/tool/${id}`], ["Genome"]];
  }
  if (r.name === "tool") return [top, ["Tools"], [toolById(r.id).name]];
  if (r.name === "seq" || r.name === "traces" || (r.name === "align" && r.id)) return [top, ["Sequences", "#/library"], [tabTitle(t)]];
  if (r.name === "library") return [top, ["Sequences"], ["Library"]];
  if (WORKBENCH.includes(r.name)) return [top, ["Workbenches"], [PAGES[r.name][0]]];
  if (r.name === "data" || r.name === "about") return [top, ["Resources"], [PAGES[r.name][0]]];
  return [top, [PAGES[r.name]?.[0] || tabTitle(t)]];
}
function renderCrumbs(t) {
  if (!t.crumbs) return;
  const list = (crumbsOf(t) || []).filter(Boolean);
  t.crumbs.hidden = !list.length;
  const out = [];
  list.forEach(([label, hash], i) => {
    if (i) out.push(h("span.crumb-sep", { "aria-hidden": "true" }, "›"));
    out.push(hash && i < list.length - 1 ? h("a.crumb", { href: hash }, label) : h("span.crumb" + (i === list.length - 1 ? ".here" : ""), label));
  });
  fill(t.crumbs, out);
}

// --- tool steps (one per tool, shared by its tab and "open with") ------------------------
const toolSteps = {};
const watching = new Map(); // a tool page's step -> what its runs are kept as: the tool id, or "compare"
function toolStep(id) {
  if (!toolSteps[id]) { toolSteps[id] = createStep(toolById(id)); watching.set(toolSteps[id], id); }
  return toolSteps[id];
}
let compareStep = null;
function getCompareStep() {
  if (!compareStep) { compareStep = createStep(WORKFLOWS.find((w) => w.id === "phylo"), { fromSample: false }); watching.set(compareStep, "compare"); }
  return compareStep;
}
const kindName = (id) => (id === "compare" ? "Core-genome tree" : WORKFLOWS.find((w) => w.id === id)?.name || id);
const wfOfResult = (rec) => WORKFLOWS.find((w) => w.id === (rec.tool === "compare" ? "phylo" : rec.tool));
const resultHash = (rec) => `#/result/${results.uidOf(rec)}`;

// --- saved results (core/results.js) -----------------------------------------------------------
// A run that finishes on a tool's page (or the tree on the Compare page) is kept as a result,
// and the tab it ran in becomes that result's tab: the step itself moves there, so nothing is
// worked out or read again, and the tool gets a fresh form. A run that fails stays where it is.
onStepChange((step) => {
  const id = step && watching.get(step);
  if (!id) return;
  if (step.state === "running") step.ranHere = true;
  if (step.state === "failed") step.ranHere = false;
  if (step.state !== "done" || !step.ranHere || !step.ok || !step.outputs) return;
  step.ranHere = false;
  keepRun(id, step);
});
const resultSteps = new Map(); // uid -> { step, ready }: the results open now (made when a tab shows one)
const saving = new Set(); // uids whose files are being stored
function keepRun(id, step) {
  const inputs = step.inputs || [];
  const { rec, done } = results.add({ tool: id, toolName: kindName(id), inputs, origins: inputs.map((f) => project.originOf(f)),
    outputs: step.outputs, ok: step.ok, seconds: step.seconds, snap: step.snap ?? null, values: step.values(),
    sampleName: (sid) => sampleOf(sid)?.name || null });
  const uid = results.uidOf(rec);
  // the step is the result's now; the tool's page gets a fresh one
  watching.delete(step);
  if (id === "compare") compareStep = null; else delete toolSteps[id];
  step.resultId = uid;
  step.toolKey = null;
  resultSteps.set(uid, { step, ready: Promise.resolve("") });
  saving.add(uid);
  done.then(() => { saving.delete(uid); sweepResultSteps(); refreshReportTools(); refreshStorage(); },
    (err) => { saving.delete(uid); console.warn("result not kept:", err); toast(`${rec.name} could not be kept in this browser: ${err.message || err}`); });
  const hash = resultHash(rec);
  const from = tabs.find((t) => t.id === (id === "compare" ? "compare" : "tool:" + id));
  if (from && (id !== "compare" || pref.get("compare.tab", "genes") === "tree")) replaceTab(from, hash);
  else if (from) {
    // (the Compare page is showing its gene table: the tree opens beside it)
    tabs.splice(tabs.indexOf(from) + 1, 0, newTab(hash, sideOf(from)));
    from.view?.update?.();
    saveTabs(); renderChrome();
    toast(`The tree is done: ${rec.name}`, { label: "Open", run: () => go(hash) });
  } else toast(`Kept under Results: ${rec.name}`, { label: "Open", run: () => go(hash) });
}
function newTab(hash, pane = 0) {
  const route = parseRoute(hash);
  return { id: tabIdOf(route), name: route.name, route, hash, el: null, view: null, preview: false, seen: 0, pane };
}
/** Put another page in a tab's place (its position, its side, in front if it was). */
function replaceTab(t, hash) {
  const n = newTab(hash, sideOf(t));
  n.seen = t.seen;
  tabs.splice(tabs.indexOf(t), 1, n);
  for (const p of [0, 1]) if (front[p] === t) front[p] = n;
  const wasActive = active === t;
  if (wasActive) { shownHash = null; go(hash); }
  t.view?.closed?.();
  t.el?.remove();
  if (!wasActive) { placeViews(); saveTabs(); renderChrome(); }
}
/** The step that shows a result: made (and its stored files read) the first time it is asked for. */
function resultStep(uid) {
  if (resultSteps.has(uid)) return resultSteps.get(uid);
  const rec = results.get(uid);
  const wf = rec && wfOfResult(rec);
  if (!wf) return { step: null, ready: Promise.resolve(rec ? "The tool that made this result is not in this version." : "This result is no longer in the project.") };
  const step = createStep(wf, { fromSample: false });
  step.resultId = uid;
  const ready = (async () => {
    if (!rec.outputs?.length) {
      return rec.tooBig?.length ? `Its files (${rec.tooBig.map((f) => f.name).join(", ")}) were too large to keep in this browser. Run it again to see them.`
        : "Nothing of this result was kept.";
    }
    const outputs = await results.outputsOf(rec);
    if (!Object.keys(outputs).length) return "Its files are no longer in this browser's storage.";
    const { files } = await inputsOf(rec);
    await step.setFiles(files);
    step.root.dataset.source = rec.inputs?.[0]?.name || "";
    await step.revive({ outputs, ok: rec.ok, seconds: rec.seconds, snap: rec.snap, values: rec.values });
    return "";
  })();
  const entry = { step, ready };
  resultSteps.set(uid, entry);
  return entry;
}
/** Let go of the steps of results no tab shows (a result's genome document counts). */
function sweepResultSteps() {
  for (const uid of [...resultSteps.keys()]) {
    if (saving.has(uid)) continue;
    const used = tabs.some((t) => (t.name === "result" && t.route.id === uid) || (t.name === "genome" && String(t.route.id).split(":").slice(0, 2).join(":") === "r:" + uid));
    if (!used) resultSteps.delete(uid);
  }
}
/** A result's input files, read again from where they are: its samples, another result, or its own copy. */
async function inputsOf(rec) {
  const files = [], missing = [];
  const asFile = (b, name) => (b instanceof File && b.name === name ? b : new File([b], name, { lastModified: 0 }));
  for (const i of rec.inputs || []) {
    let f = null;
    if (i.sampleId) { const s = sampleOf(i.sampleId); f = s ? project.fileFor(s, i) : null; }
    if (!f && i.resultId) {
      const src = results.get(i.resultId);
      const b = src ? await store.getBlob(results.outKey(src, i.outName)) : null;
      if (b) f = results.tagOrigin([asFile(b, i.name)], { resultId: i.resultId, outName: i.outName })[0];
    }
    if (!f && i.kept) { const b = await store.getBlob(results.inKey(rec, i.name)); if (b) f = asFile(b, i.name); }
    if (f) files.push(f); else missing.push(i.name);
  }
  return { files, missing };
}
/** The tool's page again, with this result's files and settings, ready to run. */
async function runAgain(rec) {
  const id = rec.tool === "compare" ? null : rec.tool;
  const step = id ? (toolById(id) ? toolStep(id) : null) : getCompareStep();
  if (!step) return toast("The tool that made this result is not in this version.");
  if (step.state === "running" || step.state === "queued") return toast(`${step.wf.name} is running. Wait for it to finish.`);
  const { files, missing } = await inputsOf(rec);
  if (id) go(`#/tool/${id}`);
  else { pref.set("compare.tab", "tree"); go("#/compare"); active?.view?.showTree?.(); }
  keepTab(active);
  await step.setFiles(files);
  const els = [];
  for (const [k, v] of Object.entries(rec.values || {})) {
    const el = step.root.querySelector("#" + CSS.escape(k));
    if (!el || el.type === "file") continue;
    if (el.type === "checkbox") el.checked = !!v; else el.value = v;
    els.push(el);
  }
  for (const el of els) el.dispatchEvent(new Event("change", { bubbles: true }));
  if (missing.length) toast(`Not kept in this browser, so add ${missing.length === 1 ? "it" : "them"} again: ${missing.join(", ")}`);
}
async function renameResult(rec) {
  const name = await ask({ title: "Rename result", label: "Name", value: rec.name, action: "Rename" });
  if (name) results.rename(rec, name);
}
function deleteResults(list) {
  const e = results.remove(list);
  if (e) toast(list.length === 1 ? `Deleted ${list[0].name}` : `Deleted ${list.length} results`, { label: "Undo", run: () => undo.revert(e) });
}
/** Open a result on the other side of the split (splitting the window if need be). */
function openBeside(rec) {
  const was = active;
  go(resultHash(rec));
  keepTab(active);
  const t = active;
  if (ws.isNarrow() || t === was) return;
  if (!ws.st.two) { ws.st.down = false; moveTab(t, 1); } else if (sideOf(t) === sideOf(was)) moveTab(t, 1 - sideOf(was));
}
/** What can be done with results: the sidebar's, the table's and the result page's menu. */
function resultItems(list) {
  const one = list.length === 1 ? list[0] : null;
  return [
    { label: "Open", key: "enter", disabled: !one, run: () => go(resultHash(one)) },
    { label: "Open to the side", disabled: !one || ws.isNarrow(), run: () => openBeside(one) },
    "-",
    { label: "Rename…", key: "F2", disabled: !one, run: () => renameResult(one) },
    { label: "Run again", disabled: !one, run: () => runAgain(one) },
    "-",
    { label: list.length > 1 ? `Delete ${list.length} results` : "Delete", key: "delete", run: () => deleteResults(list) },
  ];
}
const resultMenu = (rec, at) => menu(at, resultItems([rec]));

/**
 * The comparison tools' last good results, for reports and exports: { variants, tree }, each
 * shaped like a finished step ({ state, ok, outputs, inputs, values(), seconds, startedAt }), or null.
 * Kept ready (their files are read when the latest result changes), as the report asks often.
 */
let reportCache = { variants: null, tree: null };
let reportFor = "";
async function refreshReportTools() {
  const v = results.latest(results.list, "variants");
  const t = results.latest(results.list, ["compare", "phylo"]);
  const sig = `${v?.id || ""}|${t?.id || ""}`;
  if (sig === reportFor) return;
  reportFor = sig;
  const like = async (rec) => (rec ? { wf: wfOfResult(rec), state: "done", ok: true, outputs: await results.outputsOf(rec),
    inputs: (rec.inputs || []).map((i) => ({ name: i.name, size: i.size })), values: () => rec.values || {},
    seconds: rec.seconds || 0, startedAt: rec.when || 0 } : null);
  const next = { variants: await like(v), tree: await like(t) };
  if (sig === reportFor) { reportCache = next; schedule(); }
}
const reportTools = () => reportCache;

function routeOf(step) {
  if (step.resultId) return `#/result/${step.resultId}`;
  if (step.owner) return `#/s/${step.owner.sample.id}/${step.owner.key}`;
  if (step === compareStep) return "#/compare";
  return `#/tool/${step.wf.id}`;
}
function jobLabel(step) {
  const o = step.owner;
  if (o) return [project.stepDefs(o.sample).find((d) => d.key === o.key)?.label || step.wf.name, o.sample.name];
  if (step.resultId) { const rec = results.get(step.resultId); return [rec?.toolName || step.wf.name, rec ? rec.name : "Results"]; }
  return [step === compareStep ? "Core-genome tree" : step.wf.name, step === compareStep ? "Compare" : "Tools"];
}

// --- refresh on change (throttled; a timer so background tabs keep up) -----------------
let dirty = false;
function schedule() {
  if (dirty) return;
  dirty = true;
  setTimeout(() => {
    dirty = false;
    // a removed sample takes its tab with it
    for (const t of tabs.filter((x) => (x.name === "sample" || (x.name === "report" && x.route.id)) && !project.samples.some((s) => s.id === x.route.id))) closeTab(t);
    // a sequence, alignment or trace set taken out of the library takes its tab with it
    for (const t of tabs.filter((x) => (x.name === "seq" && !library.sequences.some((r) => r.id === x.route.id))
      || (x.name === "align" && x.route.id && !library.alignments.some((r) => r.id === x.route.id))
      || (x.name === "traces" && !library.traceSets.some((r) => r.id === x.route.id)))) closeTab(t);
    // a genome document goes with its sample (or result); a deleted result takes its tab
    for (const t of tabs.filter((x) => (x.name === "genome" && !genomeKnown(x.route.id)) || (x.name === "result" && !results.get(x.route.id)))) closeTab(t);
    renderChrome();
    for (const t of new Set([active, ...(ws.shown() ? front : [])])) t?.view?.update?.();
  }, 80);
}
project.subscribe(schedule);
library.subscribe(schedule);
results.subscribe(() => { schedule(); refreshReportTools(); });
undo.subscribe(schedule);
onStepChange(schedule);

// --- navigator --------------------------------------------------------------------------
const expanded = new Set(pref.get("nav.open", []));
const collapsed = new Set(pref.get("nav.closed", []));
function toggle(set, key, name) {
  set.has(key) ? set.delete(key) : set.add(key);
  pref.set(name, [...set]);
  renderChrome();
}

// --- the section rail: the few places a project has, always in view ---------------------------
const RAIL = [
  ["samples", "Samples", "sample", "#/", ["samples", "sample", "pipeline", "pipelines"], "Every sample in this project"],
  ["results", "Results", "folder", "#/results", ["results", "result"], "Every saved result, with what it was made from"],
  ["compare", "Compare", "tree", "#/compare", ["compare", "variants"], "Samples side by side, and a core-genome tree"],
  ["sequences", "Sequences", "dna", "#/library", ["library", "seq", "traces", "align", "cloning", "oligos", "protein", "find"], "The sequence library, cloning, primers and alignments"],
  ["tools", "Tools", "tool", "#/start", ["start", "tool", "browser", "genome"], "Tasks by what they are for, and every tool"],
  ["report", "Report", "report", "#/report", ["report"], "The project report"],
];
/** The rail's section a route belongs to. */
const railSection = (r) => (["data", "about"].includes(r.name) ? "data" : RAIL.find((x) => x[4].includes(r.name))?.[0] || "samples");
function renderRail() {
  const r = active?.route || { name: "samples" };
  const busy = Object.values(toolSteps).some((st) => st.state === "running");
  const btn = (label, ic, attrs, extra) => h("a.rail-btn", { title: attrs.title, ...attrs }, icon(ic), h("span", label), extra);
  fill($("#siderail"),
    RAIL.map(([id, label, ic, hash, names, title]) => btn(label, ic, { href: hash, title, "aria-current": names.includes(r.name) ? "page" : null },
      id === "samples" && project.samples.some((s) => s.pipeline) ? h("span.dot", { "data-st": "running" }) : id === "tools" && busy ? h("span.dot", { "data-st": "running" }) : null)),
    h("span.rail-space"),
    btn("Data", "data", { href: "#/data", title: "Databases and storage", "aria-current": r.name === "data" || r.name === "about" ? "page" : null }),
    h("button.rail-btn", { type: "button", title: `${navShown() ? "Hide" : "Show"} the navigator: every sample, result and tool as a list (${keyLabel("mod+B")})`,
      "aria-pressed": String(navShown()), onclick: () => setNav(!navShown()) }, icon("side"), h("span", "List")));
}

function renderNav() {
  const r = active?.route || { name: "samples" };
  const twisty = (open, onclick) => h("button.twisty", { type: "button", "aria-expanded": String(open), "aria-label": open ? "Collapse" : "Expand",
    onclick: (e) => { e.preventDefault(); e.stopPropagation(); onclick(); } }, icon("chev"));
  // (Tools starts closed: they are also in the Tools menu, on the Start page and in the command search)
  const isOpen = (key) => (key === "tools" ? pref.get("nav.tools", false) : !collapsed.has(key));
  const flip = (key) => { if (key === "tools") { pref.set("nav.tools", !isOpen("tools")); renderChrome(); } else toggle(collapsed, key, "nav.closed"); };
  const section = (key, label, extra, kids) => {
    const open = isOpen(key);
    return h("div.tree-section",
      h("div.tree-head", { onclick: () => flip(key) }, twisty(open, () => flip(key)), h("span.tree-title", label), extra),
      open ? h("div.tree-kids", kids) : null);
  };
  const leaf = (hash, label, { ic, current, sub, cls = "", title, oncontextmenu, lead } = {}) => h("a.tree-item" + cls,
    { href: hash, title: title || null, "aria-current": current ? "page" : null, oncontextmenu },
    lead, ic, h("span.tree-label", label), sub);
  const page = (name, hash = "#/" + name, extra = {}) => leaf(hash, extra.label || PAGES[name][0], { ic: icon(PAGES[name][1]), current: r.name === name && !r.id, ...extra });
  const resultLeaf = (rec, cls = "") => leaf(resultHash(rec), resultName(rec), { cls, ic: resultIcon(rec),
    title: `${rec.toolName || rec.tool} · made from ${madeFromText(rec) || "files"} · ${results.shortDate(rec.when)}`,
    current: r.name === "result" && r.id === results.uidOf(rec),
    oncontextmenu: (e) => { e.preventDefault(); menu({ x: e.clientX, y: e.clientY }, resultItems([rec])); } });

  // a sample opens to its steps, then the results it is part of
  const sampleNode = (s) => {
    const open = expanded.has(s.id);
    const row = leaf(`#/s/${s.id}`, s.name, { cls: ".tree-sample", title: `${s.name} · ${STATE_LABEL[sampleState(s)]} · pipeline: ${project.pipelineOf(s).name}`,
      current: r.name === "sample" && r.id === s.id && (!open || r.key === "overview"),
      lead: twisty(open, () => toggle(expanded, s.id, "nav.open")), ic: sampleDot(s),
      oncontextmenu: (e) => { e.preventDefault(); menu({ x: e.clientX, y: e.clientY }, sampleMenu([s])); } });
    if (!open) return row;
    const used = results.usedIn(results.list, s.id);
    return [row, h("div.tree-steps", project.stepDefs(s).map((d) => {
      const st = project.statusOf(s, d.key);
      return leaf(`#/s/${s.id}/${d.key}`, d.label, { cls: ".tree-step", ic: h("span.dot", { "data-st": st }),
        current: r.name === "sample" && r.id === s.id && r.key === d.key });
    }), used.length ? [h("div.tree-group.tree-used", "Used in"), used.slice(0, 8).map((rec) => resultLeaf(rec, ".tree-step")),
      used.length > 8 ? h("a.tree-empty.tree-more", { href: `#/s/${s.id}` }, `${used.length - 8} more on its overview`) : null] : null)];
  };
  // samples with a group set sit under their group's heading; the others last
  const groups = project.groups();
  const folder = (name, list, key) => {
    const open = !collapsed.has(key);
    return [h("div.tree-item.tree-folder", { tabIndex: 0, role: "button", "aria-expanded": String(open), title: name ? `Group: ${name}` : "Samples with no group set",
      onclick: () => toggle(collapsed, key, "nav.closed"),
      onkeydown: (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); toggle(collapsed, key, "nav.closed"); } } },
    twisty(open, () => toggle(collapsed, key, "nav.closed")), icon("folder"), h("span.tree-label", name || "No group"), h("span.count", String(list.length))),
    open ? h("div.tree-in", list.map(sampleNode)) : null];
  };
  const samples = !project.samples.length ? h("p.tree-empty", "Drop FASTQ or FASTA files on the window.")
    : !groups.length ? project.samples.map(sampleNode)
      : [...groups.map((g) => folder(g, project.samples.filter((s) => s.meta?.group === g), "grp:" + g)),
        (() => { const rest = project.samples.filter((s) => !s.meta?.group); return rest.length ? folder("", rest, "grp:") : null; })()];

  const saved = results.newestFirst(results.list);
  const busy = Object.values(toolSteps).map((st) => st.state);
  const toolDot = busy.includes("running") ? "running" : busy.includes("queued") ? "queued" : null;
  // the list is the section's own: what the rail has lit, with everything in it one click away
  const sec = railSection(r);
  const head = (label, extra) => h("div.tree-head.tree-top", h("span.tree-title", label), extra);
  const group = (label) => h("div.tree-group", label);
  const toolList = TOOL_GROUPS.map(([g, ids]) => {
    const list = ids.map(toolById).filter(Boolean);
    if (!list.length) return null;
    return [group(g), list.map((w) => leaf(`#/tool/${w.id}`, w.name, { cls: ".tree-tool", title: w.sub,
      current: r.name === "tool" && r.id === w.id,
      sub: toolSteps[w.id]?.state === "running" ? h("span.dot", { "data-st": "running" }) : null }))];
  });
  const parts = {
    samples: () => [
      head("Samples", [h("span.count", String(project.samples.length || "")),
        h("button.icon-btn.mini", { type: "button", title: "Add files", "aria-label": "Add files", onclick: () => chooseFiles() }, icon("plus"))]),
      leaf("#/", "All samples", { ic: icon("samples"), current: r.name === "samples" }),
      samples,
      group("Pipeline"),
      page("pipeline", "#/pipeline", { label: "Pipeline board" }),
      page("pipelines", "#/pipelines", { title: "The steps, assembler and settings a sample runs: the built-in pipelines and your own" })],
    results: () => [
      head("Results", h("span.count", String(saved.length || ""))),
      page("results", "#/results", { label: "All results", title: "Every saved result, with what it was made from" }),
      saved.length ? saved.slice(0, 60).map((rec) => resultLeaf(rec))
        : h("p.tree-empty", "Each finished tool run is kept here, with the samples it was made from.")],
    compare: () => [
      head("Compare"),
      page("compare", "#/compare", { label: "Compare samples", ic: icon("tree"), title: "Resistance genes side by side, and a core-genome tree" }),
      page("variants"),
      (() => { const made = saved.filter((rec) => ["compare", "phylo"].includes(rec.tool)); return made.length ? [group("Trees made"), made.slice(0, 30).map((rec) => resultLeaf(rec))] : null; })()],
    sequences: () => [
      head("Sequences", [h("span.count", String(library.sequences.length || "")),
        h("button.icon-btn.mini", { type: "button", title: "Import sequences", "aria-label": "Import sequences", onclick: () => importSequences() }, icon("plus"))]),
      page("library"),
      // the lab's oligos have a book of their own; a hundred of them in the list help nobody
      ...(() => {
        const main = library.sequences.filter((x) => !isOligo(x));
        return [...main.slice(0, 40).map((x) => leaf(`#/seq/${x.id}`, x.name, { cls: ".tree-step", title: `${x.name} · ${bp(x.length)}`,
          ic: icon(x.circular ? "plasmid" : x.type === "protein" ? "protein" : "dna"), current: r.name === "seq" && r.id === x.id })),
        main.length > 40 ? h("p.tree-empty", `and ${main.length - 40} more in the library`) : null];
      })(),
      ...library.traceSets.map((x) => leaf(`#/traces/${x.id}`, x.name, { cls: ".tree-step", ic: icon("trace"), current: r.name === "traces" && r.id === x.id })),
      group("Workbenches"),
      page("find"), page("oligos"), page("cloning"),
      page("protein", "#/protein", { title: "Mass, pI, hydropathy, peptides, motifs and a structure file" }),
      page("align")],
    tools: () => [
      head("Tools"),
      page("start", "#/start", { label: "What do you want to do?", title: "Tasks by what they are for, and recent work" }),
      page("browser", "#/browser", { title: "Open your own files: BAM, VCF, GFF, FASTA" }),
      toolList],
    report: () => [
      head("Report"),
      page("report", "#/report"),
      project.samples.length ? [group("One sample"), project.samples.map((s) => leaf(`#/report/${s.id}`, s.name, { ic: icon("report"), current: r.name === "report" && r.id === s.id }))] : null],
    data: () => [head("Data"), page("data"), page("about")],
  };
  fill($("#tree"), h("div.tree-section", parts[sec]().flat(Infinity).filter(Boolean)));
}

// --- tab strip ---------------------------------------------------------------------------
// (one strip per side; on one side, or a narrow window, all the tabs are in the first)
function renderTabs() {
  const two = ws.shown();
  for (const p of [0, 1]) {
    const strip = ws.strips[p];
    if (p === 1 && !two) { strip.replaceChildren(); continue; }
    renderStrip(strip, two ? tabs.filter((t) => sideOf(t) === p) : tabs, two ? front[p] : active);
  }
}
function renderStrip(strip, list, inFront) {
  fill(strip, list.map((t) => h("div.tab" + (t.preview ? ".preview" : ""), { role: "tab", "aria-selected": String(t === inFront), "data-tab": t.id,
    title: tabTip(t) + (t.preview ? " (double-click to keep it open)" : ""),
    onclick: () => { if (!tabDragged) go(t.hash); },
    ondblclick: () => keepTab(t),
    onpointerdown: (e) => dragTab(e, t),
    onauxclick: (e) => { if (e.button === 1) { e.preventDefault(); closeTab(t); } },
    oncontextmenu: (e) => {
      e.preventDefault();
      menu({ x: e.clientX, y: e.clientY }, [
        { label: "Keep open", disabled: !t.preview, run: () => keepTab(t) },
        { label: "Close", key: "alt+W", disabled: t.id === "samples", run: () => closeTab(t) },
        { label: "Close the others", disabled: tabs.length < 3 && (tabs.length < 2 || t.id !== "samples"),
          run: () => { for (const x of tabs.filter((y) => y !== t)) closeTab(x); go(t.hash); } },
        { label: "Close all", disabled: tabs.length < 2, run: () => { for (const x of tabs.slice()) closeTab(x); } },
        "-", ...sideItems(t),
        "-", { label: "Reopen closed tab", key: "alt+shift+T", disabled: !closedTabs.length, run: reopenTab }]);
    } },
  h("span.tab-icon", tabIcon(t)), h("span.tab-label", tabTitle(t)),
  t.id === "samples" ? null : h("button.tab-x", { type: "button", "aria-label": `Close ${tabTitle(t)}`, title: `Close (${keyLabel("alt+W")})`,
    onpointerdown: (e) => e.stopPropagation(),
    onclick: (e) => { e.stopPropagation(); closeTab(t); } }, icon("x")))));
  // the tab in front is always in sight, however many are open
  const on = strip.querySelector('.tab[aria-selected="true"]');
  if (on && (on.offsetLeft < strip.scrollLeft || on.offsetLeft + on.offsetWidth > strip.scrollLeft + strip.clientWidth)) {
    strip.scrollLeft = Math.max(0, on.offsetLeft - 24);
  }
}

// Drag a tab along its strip to move it (Samples stays first), onto the other side,
// or to the right or bottom edge of the documents to show it beside the others.
let tabDragged = false;
function dragTab(e, t) {
  if (e.button !== 0 || t.id === "samples") return;
  const x0 = e.clientX, y0 = e.clientY;
  let target = null;
  const mark = () => {
    for (const n of document.querySelectorAll(".tab.drop-before, .tab.drop-after")) n.classList.remove("drop-before", "drop-after");
    ws.markDrop(null);
  };
  const move = (ev) => {
    if (!tabDragged && Math.hypot(ev.clientX - x0, ev.clientY - y0) < 6) return;
    tabDragged = true;
    mark();
    target = null;
    for (const strip of ws.strips) {
      const sb = strip.getBoundingClientRect();
      if (!sb.height || ev.clientY < sb.top || ev.clientY > sb.bottom) continue;
      for (const n of strip.querySelectorAll(".tab")) {
        const b = n.getBoundingClientRect();
        if (ev.clientX < b.left || ev.clientX > b.right) continue;
        const other = tabs.find((x) => x.id === n.dataset.tab);
        if (!other || other === t) break;
        const after = other.id === "samples" || ev.clientX > b.left + b.width / 2;
        n.classList.add(after ? "drop-after" : "drop-before");
        target = { other, after };
      }
      if (target) return;
    }
    const at = ws.dropAt(ev.clientX, ev.clientY, ws.shown() ? sideOf(t) : 0, !aloneOnSide(t));
    if (at) { ws.markDrop(at.rect); target = at; }
  };
  const up = (ev) => {
    removeEventListener("pointermove", move); removeEventListener("pointerup", up); removeEventListener("pointercancel", up);
    mark();
    if (tabDragged && target && ev.type === "pointerup") {
      if (target.split) { ws.st.down = target.split === "down"; moveTab(t, 1); }
      else if (target.side != null) moveTab(t, target.side);
      else if (ws.shown() && sideOf(target.other) !== sideOf(t)) moveTab(t, sideOf(target.other), target);
      else {
        tabs.splice(tabs.indexOf(t), 1);
        tabs.splice(tabs.indexOf(target.other) + (target.after ? 1 : 0), 0, t);
        t.preview = false;
        saveTabs();
        renderTabs();
      }
    }
    setTimeout(() => { tabDragged = false; }, 0);
  };
  addEventListener("pointermove", move); addEventListener("pointerup", up); addEventListener("pointercancel", up);
}

// --- activity (jobs and their logs) --------------------------------------------------------
let actOpen = pref.get("activity.open", false);
let actTouched = false;
let selectedJob = null; // a job the user picked; otherwise the running one
let logShown = null;
let logPending = "";
const JOB_STATE = { queued: "Queued", running: "Running", done: "Done", failed: "Failed", stopped: "Stopped", cancelled: "Cancelled" };
const jobDot = { queued: "queued", running: "running", done: "done", failed: "failed", stopped: "skipped", cancelled: "skipped" };

function setActivity(open, byUser = true) {
  actOpen = open;
  if (byUser) { actTouched = true; pref.set("activity.open", open); }
  $("#activity").classList.toggle("closed", !open);
  $("#act-split").hidden = !open;
  renderActivity();
}
function shownJob() {
  const all = jobs();
  if (selectedJob && all.includes(selectedJob)) return selectedJob;
  return all.find((j) => j.state === "running") || all.at(-1) || null;
}
function renderActivity() {
  const all = jobs();
  const running = all.filter((j) => j.state === "running").length;
  const waiting = all.filter((j) => j.state === "queued").length;
  const done = all.length - running - waiting;
  fill($("#act-summary"), running || waiting ? [running ? "1 running" : null, waiting ? `${waiting} queued` : null].filter(Boolean).join(" · ")
    : all.length ? `${plural(done, "run")} this session` : "Nothing has run yet");
  $("#act-clear").hidden = !done || !actOpen;
  $("#act-toggle").setAttribute("aria-expanded", String(actOpen));
  $("#act-toggle").title = `${actOpen ? "Hide" : "Show"} activity (${keyLabel("mod+J")})`;
  if (!actOpen) return;

  const cur = shownJob();
  const order = queued();
  const rows = all.slice().reverse().map((j) => {
    const [what, where] = jobLabel(j.step);
    const pos = j.state === "queued" ? order.findIndex((q) => q.step === j.step) : -1;
    const acts = j.state === "running" ? [h("button.icon-btn.mini", { type: "button", title: "Stop", "aria-label": "Stop", onclick: (e) => { e.stopPropagation(); j.step.stop(); } }, icon("stop"))]
      : j.state === "queued" ? [
        pos > 0 ? h("button.icon-btn.mini", { type: "button", title: "Run sooner", "aria-label": "Run sooner", onclick: (e) => { e.stopPropagation(); moveUp(j.step); } }, icon("up")) : null,
        h("button.icon-btn.mini", { type: "button", title: "Take out of the queue", "aria-label": "Take out of the queue", onclick: (e) => { e.stopPropagation(); cancelQueued(j.step); } }, icon("x"))]
        : [];
    return h("tr", { class: j === cur ? "sel" : "", "data-st": j.state,
      onclick: () => { selectedJob = j; renderActivity(); },
      ondblclick: () => go(routeOf(j.step)),
      oncontextmenu: (e) => {
        e.preventDefault();
        selectedJob = j;
        renderActivity();
        menu({ x: e.clientX, y: e.clientY }, [
          { label: "Open", run: () => go(routeOf(j.step)) },
          j.state === "running" && { label: "Stop", run: () => j.step.stop() },
          j.state === "queued" && { label: "Run next", disabled: pos <= 0, run: () => moveUp(j.step, true) },
          j.state === "queued" && { label: "Take out of the queue", run: () => cancelQueued(j.step) },
          "-",
          { label: "Save the log…", disabled: !j.log.length, run: () => download(`${what}-${where}.log`.replace(/[^\w.-]+/g, "_"), j.log.join("\n") + "\n") }]);
      } },
    h("td.job-st", h("span.dot", { "data-st": jobDot[j.state] }), JOB_STATE[j.state]),
    h("td.job-what", what), h("td.job-where", where),
    h("td.job-stage", j.state === "running" ? (j.step.stage || "Starting") : j.state === "queued" ? (pos === 0 ? "Next" : `${pos + 1} in the queue`) : ""),
    h("td.job-time.mono", j.state === "queued" || j.state === "cancelled" ? "" : clock(j.state === "running" ? j.step.seconds : j.seconds)),
    h("td.job-acts", acts));
  });
  fill($("#act-jobs"), all.length ? h("table.jobs", h("thead", h("tr", h("th", "Status"), h("th", "Step"), h("th", "For"), h("th", "Stage"), h("th.num", "Time"), h("th"))),
    h("tbody", rows)) : h("p.act-empty", "Runs appear here with their progress and log. Steps run one at a time, in the order they were started."));

  if (cur !== logShown) {
    logShown = cur;
    logPending = "";
    $("#act-log").textContent = cur ? cur.log.slice(-4000).join("\n") + (cur.log.length ? "\n" : "") : "";
    $("#act-log").scrollTop = $("#act-log").scrollHeight;
  }
  const [what, where] = cur ? jobLabel(cur.step) : ["", ""];
  fill($("#act-log-title"), cur ? `${what} · ${where}` : "Log");
}
let logTimer = 0;
onLog((job, text) => {
  if (!actOpen || job !== logShown) return;
  logPending += text + "\n";
  logTimer ||= setTimeout(() => {
    logTimer = 0;
    const el = $("#act-log");
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
    el.append(logPending);
    logPending = "";
    if (el.childNodes.length > 800) { el.textContent = job.log.slice(-4000).join("\n") + "\n"; }
    if (atBottom) el.scrollTop = el.scrollHeight;
  }, 150);
});

// --- status bar, window title, notifications ----------------------------------------------------
let storageText = "";
function refreshStorage() {
  datastore.quota().then(({ quota, usage }) => {
    storageText = quota ? `${(usage / 1e9).toFixed(usage < 1e10 ? 1 : 0)} of ${(quota / 1e9).toFixed(0)} GB` : "";
    renderStatus();
  }, () => {});
}
function renderStatus() {
  const cur = currentStep();
  const q = queued().length;
  const [what, where] = cur ? jobLabel(cur) : [];
  fill($("#statusbar"),
    h("span.sb-item.sb-where", { title: caps.map((c) => `${c.ok ? "✓" : "✗"} ${c.label}${c.ok ? "" : ": " + c.help}`).join("\n") },
      h("span.dot", { "data-st": missing.length ? "failed" : "done" }),
      h("span", missing.length ? "This browser can't run the tools" : "Runs on this computer. Nothing is uploaded.")),
    cur ? h("button.sb-item.sb-run", { type: "button", title: "Show this run", onclick: () => { selectedJob = null; setActivity(true); go(routeOf(cur)); } },
      h("span.dot", { "data-st": "running" }), h("b", what), ` · ${where}`, cur.stage ? ` · ${cur.stage}` : "", h("span.mono", clock(cur.seconds)),
      q ? h("span.sb-more", `+${q} queued`) : null) : null,
    h("span.sb-space"),
    project.samples.length ? h("span.sb-item.sb-opt", plural(project.samples.length, "sample")) : null,
    h("button.sb-item.sb-opt", { type: "button", title: "Processor threads for new runs", onclick: preferences }, `${defaultThreads()} threads`),
    storageText ? h("a.sb-item", { href: "#/data", title: "Storage used by this browser for databases and results" }, storageText) : null);
  document.title = (cur ? `${what} ${clock(cur.seconds)} · ` : "") + (active && active.name !== "samples" ? tabTitle(active) + " · " : "") + BRAND.name;
}
const seenDone = new WeakSet();
onStepChange((step) => {
  const j = step?.job;
  if (!j) return;
  if (j.state === "running" && !actTouched && !actOpen) setActivity(true, false);
  // a tab something was run in stays open
  if (j.state === "running" || j.state === "queued") { const hash = routeOf(step); keepTab(tabs.find((t) => t.hash === hash || t.id === tabIdOf(parseRoute(hash)))); }
  if (!["done", "failed"].includes(j.state) || seenDone.has(j)) return;
  seenDone.add(j);
  refreshStorage();
  if (!document.hidden || !pref.get("notify", false) || globalThis.Notification?.permission !== "granted") return;
  if (currentStep() || queued().length) return; // only when everything has finished
  const [what, where] = jobLabel(step);
  new Notification(j.state === "done" ? `${BRAND.name}: runs finished` : `${BRAND.name}: a run failed`, { body: `${what} · ${where}`, tag: "bioscry-run" });
});

function renderChrome() {
  renderRail();
  renderNav();
  renderTabs();
  for (const t of tabs) if (t.el && !t.el.hidden) renderCrumbs(t);
  renderActivity();
  renderStatus();
  fill($("#project-name"), projectNow.name);
}

const VIEW_RE = /\.(bam|bai|csi|vcf|gff3?|gbk|gbff|gb|bed|wig|bedgraph|bdg)(\.gz)?$/i;
// --- adding files -----------------------------------------------------------------------
async function addFiles(files, into = null) {
  if (!files.length) return;
  const saved = files.find((f) => PROJECT_FILE.test(f.name));
  if (saved) return importProjectFile(saved);
  // a GenBank, SnapGene or .ab1 file is a sequence to work on, not reads to assemble
  // (a .gb next to a BAM or a VCF is annotation for the genome browser, so it stays here)
  const browserToo = files.some((f) => VIEW_RE.test(f.name) && !/\.(gbk?|gbff)(\.gz)?$/i.test(f.name));
  const seqs = files.filter((f) => !into && ["genbank", "snapgene", "abif"].includes(seqFileKind(f.name)) && !(browserToo && VIEW_RE.test(f.name)));
  if (seqs.length) {
    files = files.filter((f) => !seqs.includes(f));
    await openLibrary(seqs);
    if (!files.length) return;
  }
  // alignments, variants and annotation are for the genome browser, not a sample
  const view = files.filter((f) => VIEW_RE.test(f.name));
  if (view.length) {
    files = files.filter((f) => !view.includes(f));
    hooks.openBrowser(view);
    if (!files.length) return;
  }
  const { added, updated, ignored } = await project.addFiles(files, into);
  const bits = [];
  if (added.length) bits.push(added.length === 1 ? `Added ${added[0].name}` : `Added ${added.length} samples`);
  if (updated.length) bits.push(updated.length === 1 ? `Added files to ${updated[0].name}` : `Added files to ${updated.length} samples`);
  if (ignored.length) bits.push(`Not reads or an assembly: ${ignored.join(", ")}`);
  toast(bits.join(". ") || "Nothing to add");
  if (!into && added.length === 1 && !updated.length && project.samples.length === 1) go(`#/s/${added[0].id}`);
  else if (!into && !view.length && active?.name !== "samples") go("#/");
}
/** Hand sequence or trace files to the library page, making it if it is not open yet. */
async function openLibrary(files) {
  go("#/library");
  keepTab(active);
  if (app.libraryAddFiles) await app.libraryAddFiles(files);
}
function importSequences() {
  const input = h("input", { type: "file", multiple: true, accept: ".gb,.gbk,.gbff,.genbank,.ape,.dna,.ab1,.abi,.fa,.fasta,.fna,.faa,.seq,.txt", hidden: true });
  input.onchange = () => { const list = Array.from(input.files); input.remove(); if (list.length) openLibrary(list); };
  document.body.append(input);
  input.click();
}
function chooseFiles(into = null) {
  const input = $("#add-files");
  input.onchange = () => { addFiles(Array.from(input.files), into); input.value = ""; };
  input.click();
}
let loadingExample = false;
async function loadExample() {
  if (loadingExample) return;
  loadingExample = true;
  const note = toast("Loading the example…", null, 60000);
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
  } catch (err) {
    toast("The example could not be loaded: " + (err.message || err));
  }
  note.remove();
  loadingExample = false;
}

// whole-window drop
{
  const veil = $("#dropveil");
  let depth = 0;
  const hasFiles = (e) => Array.from(e.dataTransfer?.types || []).includes("Files");
  const here = (e) => ["samples", "sample", "start"].includes(active?.name) && !e.target.closest?.(".drop, dialog");
  const target = () => (active?.name === "sample" ? project.samples.find((s) => s.id === active.route.id) : null);
  addEventListener("dragenter", (e) => {
    if (!hasFiles(e) || !here(e)) return;
    depth++;
    veil.firstElementChild.textContent = target() ? `Drop to add files to ${target().name}` : pref.get("drop.direct", false) ? "Drop to add samples" : "Drop to choose what to do with these files";
    veil.hidden = false;
  });
  addEventListener("dragleave", () => { if (depth && --depth === 0) veil.hidden = true; });
  addEventListener("dragover", (e) => { if (hasFiles(e)) e.preventDefault(); });
  addEventListener("drop", (e) => {
    if (!hasFiles(e)) return;
    const claimed = e.defaultPrevented; // (a page's own drop area has taken them)
    e.preventDefault();
    depth = 0;
    veil.hidden = true;
    const files = Array.from(e.dataTransfer.files);
    // a saved project opens from any page; files dropped on a sample go to it; other files
    // that nothing else took: the tasks that fit them (views/start.js), or add them as before
    const saved = files.find((f) => PROJECT_FILE.test(f.name));
    if (saved && !e.target.closest?.("dialog")) importProjectFile(saved);
    else if (claimed || !files.length || e.target.closest?.(".drop, dialog")) return;
    else if (target() && here(e)) addFiles(files, target());
    else offerFiles(files, { direct: (list) => addFiles(list) });
  });
}

// --- dialogs ---------------------------------------------------------------------------------
function preferences() {
  const most = Math.max(1, Math.min(16, (navigator.hardwareConcurrency || 4) - 1));
  const theme = h("div.seg", ["system", "light", "dark"].map((t) => h("button", { type: "button", "aria-pressed": String(themePref() === t),
    onclick: (e) => { setTheme(t); for (const b of e.currentTarget.parentNode.children) b.setAttribute("aria-pressed", String(b === e.currentTarget)); } },
  t[0].toUpperCase() + t.slice(1))));
  const threads = h("input", { type: "number", min: 1, max: most, value: defaultThreads(), onchange: () => {
    pref.set("threads", Math.max(1, Math.min(most, Number(threads.value) || most)));
    threads.value = defaultThreads();
    renderStatus();
  } });
  const notify = h("input", { type: "checkbox", checked: pref.get("notify", false) && globalThis.Notification?.permission === "granted",
    onchange: async () => {
      if (notify.checked && globalThis.Notification && Notification.permission !== "granted") {
        notify.checked = (await Notification.requestPermission()) === "granted";
        if (!notify.checked) toast("Notifications are blocked for this site in the browser's settings.");
      }
      pref.set("notify", notify.checked);
    } });
  // the size above which a file is not kept in the browser with the project
  const capHint = h("p.hint");
  const caps = [128, 256, 512, 1024, 2048, 4096, 8192];
  const cap = h("select", { onchange: () => { setKeepMax(Number(cap.value) * (1 << 20)); showCap(); refreshStorage(); } },
    caps.map((mb) => h("option", { value: String(mb) }, mb >= 1024 ? `${mb / 1024} GB` : `${mb} MB`)));
  function showCap() {
    const mb = Math.round(keepMax() / (1 << 20));
    cap.value = String(caps.reduce((a, b) => (Math.abs(b - mb) < Math.abs(a - mb) ? b : a), caps[0]));
    fill(capHint, `Reads and results larger than this are not kept in this browser, so they are not in a saved project file either. A sample can be set to keep its own files whatever their size. Storage used now: ${storageText || "unknown"}.`);
  }
  showCap();
  dialog({ title: "Preferences", body: h("div.form-rows",
    h("div.form-row", h("div", h("span.label", "Appearance"), h("p.hint", "System follows this computer's light or dark setting.")), theme),
    h("label.form-row", h("div", h("span.label", "Processor threads"), h("p.hint", `What new runs start with. This computer offers ${most}; fewer keeps it responsive for other work.`)), threads),
    h("label.form-row", h("div", h("span.label", "Tell me when runs finish"), h("p.hint", "A notification when the queue is done and this window is in the background.")), notify),
    h("label.form-row", h("div", h("span.label", "Largest file to keep"), capHint), cap)),
  buttons: [{ label: "Done", primary: true }] });
}

/** What "Run pipeline" does: the pipelines, and which is this project's default (views/pipelines.js). */
function pipelineSettings() { go("#/pipelines"); }

function busyNote() {
  if (!currentStep() && !queued().length) return false;
  toast("A run is in progress. Stop it or wait for it to finish first.");
  return true;
}
function openProject(id) {
  if (id === projectNow.id || busyNote()) return;
  undo.clear();
  project.projects.open(id);
  location.hash = "#/";
  location.reload();
}
async function newProject() {
  if (busyNote()) return;
  const name = await ask({ title: "New project", label: "Name", value: "", action: "Create" });
  if (name) openProject(project.projects.create(name).id);
}
/** Save a project (the open one by default) as one .bioscry file. */
async function saveProjectFile(p = projectNow) {
  if (p.id === projectNow.id && busyNote()) return;
  await exportDialog(p);
}
/** Read a .bioscry file into a new project, then offer to open it. */
async function importProjectFile(file) {
  await importDialog(file, { open: openProject, current: projectNow, busy: busyNote, stored: refreshStorage,
    reload: () => { location.hash = "#/"; location.reload(); } });
}
function chooseProjectFile() {
  const input = h("input", { type: "file", accept: `.${BRAND.ext},.bioscry,.zip`, onchange: () => { if (input.files[0]) importProjectFile(input.files[0]); } });
  input.click();
}
function manageProjects() {
  const list = h("div.proj-list");
  const d = dialog({ title: "Projects", body: [
    h("p.dialog-lede", "A project keeps its own samples and results in this browser. Nothing leaves this computer."), list],
  buttons: [{ label: "New project…", run: () => { newProject(); } }, { label: "Open a project file…", run: () => { chooseProjectFile(); } }, { label: "Done", primary: true }] });
  function render() {
    fill(list, project.projects.list().map((p) => h("div.proj", { class: p.id === projectNow.id ? "current" : "" },
      h("span.proj-name", p.name, p.id === projectNow.id ? h("small", " open now") : null),
      p.id !== projectNow.id ? h("button.btn.quiet", { type: "button", onclick: () => { d.close(); openProject(p.id); } }, "Open") : null,
      h("button.btn.quiet", { type: "button", onclick: async () => {
        const name = await ask({ title: "Rename project", label: "Name", value: p.name, action: "Rename" });
        if (!name) return;
        project.projects.rename(p.id, name);
        if (p.id === projectNow.id) { projectNow.name = name; renderChrome(); }
        render();
      } }, "Rename"),
      h("button.btn.quiet", { type: "button", title: `One .${BRAND.ext} file with the samples, their results and settings: a backup, or to open on another computer`,
        onclick: () => saveProjectFile(p) }, "Save to file"),
      h("button.btn.quiet.danger", { type: "button", onclick: async () => {
        if (p.id === projectNow.id && busyNote()) return;
        if (!(await confirm({ title: `Delete ${p.name}?`, text: "Its samples and results are removed from this browser. This cannot be undone.", action: "Delete", danger: true }))) return;
        await project.projects.remove(p.id);
        if (p.id === projectNow.id) { location.hash = "#/"; location.reload(); } else { render(); refreshStorage(); }
      } }, "Delete"))));
  }
  render();
}

// --- undo and redo (core/undo.js); the sequence editor keeps its own ---------------------------
const REDO_KEY = isMac ? "mod+shift+Z" : "mod+Y";
async function undoOrRedo(which) {
  try {
    const label = await (which === "undo" ? undo.undo() : undo.redo());
    toast(label ? `${which === "undo" ? "Undid" : "Redid"}: ${label}` : `Nothing to ${which}`);
  } catch (err) { toast(String(err.message || err)); }
}
/** A view with its own undo (the sequence editor) takes Ctrl+Z itself. */
const ownUndo = () => active?.name === "seq" || !!active?.view?.ownUndo;

const SHORTCUTS = [
  ["General", [["mod+K", "Search and commands"], ["mod+O", "Add files"], ["mod+enter", "Run (the step, or the pipeline)"], ["mod+,", "Preferences"], ["?", "This list"]]],
  ["Edit", [["mod+Z", "Undo"], [REDO_KEY, "Redo"]]],
  ["Window", [["mod+B", "Show or hide the navigator"], ["mod+J", "Show or hide activity"], ["[", "Previous tab"], ["]", "Next tab"],
    ["alt+1", "Go to tab 1 (to 9)"], ["alt+W", "Close the tab"], ["alt+shift+T", "Reopen the closed tab"],
    ["alt+\\", "Split right, or move the tab to the other side"], ["alt+O", "Go to the other side"]]],
  ["Samples table", [["/", "Filter"], ["↑ ↓", "Move"], ["shift+↑ ↓", "Extend the selection"], ["mod+A", "Select all"], ["enter", "Open"],
    ["F2", "Rename"], ["delete", "Remove"]]],
];
function shortcutsHelp() {
  dialog({ title: "Keyboard shortcuts", wide: true, body: h("div.keys", SHORTCUTS.map(([g, list]) => h("section", h("h3", g),
    h("dl", list.map(([k, what]) => [h("dt", k.split(" ").map((x) => h("kbd", /^[↑↓]$/.test(x) ? x : keyLabel(x)))), h("dd", what)]))))),
  buttons: [{ label: "Done", primary: true }] });
}

// --- commands (menu bar, palette, shortcuts) --------------------------------------------------
const selection = () => app.selectedSamples?.() || [];
const currentSample = () => (active?.name === "sample" ? project.samples.find((s) => s.id === active.route.id) : null);
/** The samples a command applies to: the open one, the selected ones, or all. */
const targets = () => (currentSample() ? [currentSample()] : selection().length ? selection() : project.samples);
function runPrimary() {
  if (active?.view?.primary) return active.view.primary();
  runPipelines(targets());
}
function stopAllRuns() {
  for (const s of project.samples) stopSample(s);
  for (const q of queued()) cancelQueued(q.step);
  currentStep()?.stop();
}
// On a narrow window (a phone) the navigator is a drawer over the page, and the menus sit at its top.
const narrow = matchMedia("(max-width: 900px)");
function setDrawer(open) {
  $("#app").classList.toggle("nav-open", open);
  $("#nav-scrim").hidden = !open;
  $("#nav-btn").setAttribute("aria-expanded", String(open));
}
const navShown = () => $("#app").classList.contains(narrow.matches ? "nav-open" : "nav-hidden") === narrow.matches;
/** The report of these samples: one sample's own, or the project report for several. */
function openReport(list) {
  if (list.length === 1) return go(`#/report/${list[0].id}`);
  app.reportScope = list.length && list.length < project.samples.length ? list.map((s) => s.id) : null;
  go("#/report");
  active?.view?.update?.();
}
function setNav(open) {
  if (narrow.matches) return setDrawer(open);
  pref.set("nav.listHidden", !open);
  $("#app").classList.toggle("nav-hidden", !open);
  renderRail();
}

const MENUS = {
  File: () => [
    { label: "Start…", run: () => go("#/start") },
    "-",
    { label: "Add files…", key: "mod+O", run: () => chooseFiles(currentSample()) },
    { label: "Import sequences…", run: importSequences },
    { label: "Load the example", run: loadExample },
    "-",
    { label: "New project…", run: newProject },
    ...project.projects.list().filter((p) => p.id !== projectNow.id).slice(0, 8).map((p) => ({ label: `Open ${p.name}`, run: () => openProject(p.id) })),
    { label: "Projects…", run: manageProjects },
    { label: "Save the project to a file…", disabled: !project.samples.length, run: () => saveProjectFile() },
    { label: "Open a project file…", run: chooseProjectFile },
    "-",
    { label: currentSample() ? `Report for ${currentSample().name}` : selection().length > 1 ? `Report for ${selection().length} samples` : "Project report", disabled: !project.samples.length, run: () => openReport(targets()) },
    { label: "Export results (.zip)…", disabled: !project.samples.length, run: () => exportResults(targets(), currentSample()?.name) },
    { label: "Export the samples table (.tsv)", disabled: !project.samples.length, run: () => download(projectNow.name.replace(/[^\w.-]+/g, "_") + "-samples.tsv", project.summaryTsv()) },
    "-",
    { label: "Preferences…", key: "mod+,", run: preferences },
  ],
  Edit: () => [
    { label: undo.canUndo() ? `Undo ${undo.undoLabel()}` : "Undo", key: "mod+Z", disabled: !undo.canUndo(), run: () => undoOrRedo("undo") },
    { label: undo.canRedo() ? `Redo ${undo.redoLabel()}` : "Redo", key: REDO_KEY, disabled: !undo.canRedo(), run: () => undoOrRedo("redo") },
    ownUndo() && { label: "The sequence editor has its own undo", disabled: true, run() {} },
  ],
  View: () => [
    { label: "Navigator", key: "mod+B", checked: navShown(), run: () => setNav(!navShown()) },
    { label: "Activity", key: "mod+J", checked: actOpen, run: () => setActivity(!actOpen) },
    "-",
    ...["system", "light", "dark"].map((t) => ({ label: `${t[0].toUpperCase() + t.slice(1)} appearance`, checked: themePref() === t, run: () => setTheme(t) })),
    "-",
    { label: "Close tab", key: "alt+W", disabled: active?.id === "samples", run: () => closeTab(active) },
    { label: "Reopen closed tab", key: "alt+shift+T", disabled: !closedTabs.length, run: reopenTab },
    { label: "Close the other tabs", disabled: tabs.length < 2, run: () => { for (const x of tabs.filter((y) => y !== active)) closeTab(x); } },
    "-",
    ...sideItems(active),
    { label: "Go to the other side", key: "alt+O", disabled: !ws.shown(), run: focusOther },
  ],
  Run: () => {
    const t = targets();
    return [
      { label: currentSample() ? `Run the pipeline for ${currentSample().name}` : selection().length ? `Run the pipeline for ${plural(t.length, "selected sample")}` : "Run all pipelines",
        disabled: !t.length || missing.length > 0, run: () => runPipelines(t) },
      active?.view?.primaryLabel?.() && { label: active.view.primaryLabel(), key: "mod+enter", run: runPrimary },
      "-",
      { label: "Stop the current run", disabled: !currentStep(), run: () => currentStep()?.stop() },
      { label: "Stop everything", disabled: !currentStep() && !queued().length, run: stopAllRuns },
      "-",
      { label: "Pipeline board", run: () => go("#/pipeline") },
      { label: "Pipelines…", run: pipelineSettings },
    ];
  },
  Tools: () => [
    { label: "Results", run: () => go("#/results") },
    "-",
    { label: "Sequence library", run: () => go("#/library") },
    { label: "Protein", run: () => go("#/protein") },
    { label: "Cloning", run: () => go("#/cloning") },
    { label: "Alignment", run: () => go("#/align") },
    "-",
    { label: "Pipeline", run: () => go("#/pipeline") },
    { label: "Compare samples", run: () => go("#/compare") },
    { label: "Compare variants", run: () => go("#/variants") },
    { label: "Genome browser", run: () => go("#/browser") },
    ...TOOL_GROUPS.flatMap(([, ids]) => ["-", ...ids.map(toolById).filter(Boolean).map((w) => ({ label: w.name, run: () => go(`#/tool/${w.id}`) }))]),
  ],
  Help: () => [
    { label: "What do you want to do? (Start)", run: () => go("#/start") },
    "-",
    { label: "Keyboard shortcuts", key: "?", run: shortcutsHelp },
    { label: "Search and commands…", key: "mod+K", run: openPalette },
    "-",
    { label: "Databases & storage", run: () => go("#/data") },
    { label: "Licences & references", run: () => go("#/about") },
    ...(globalThis.BENCHTOP_CONFIG?.sourceUrl ? [{ label: "Source code", run: () => window.open(globalThis.BENCHTOP_CONFIG.sourceUrl, "_blank", "noopener") }] : []),
  ],
};
{
  let openName = null;
  const bar = $("#menubar");
  const open = (btn, name) => {
    openName = name;
    for (const b of bar.children) b.classList.toggle("open", b === btn);
    const m = menu(btn, MENUS[name]());
    new MutationObserver((_, o) => { if (!m.isConnected) { o.disconnect(); if (openName === name) { openName = null; btn.classList.remove("open"); } } })
      .observe(document.body, { childList: true });
  };
  for (const name of Object.keys(MENUS)) {
    const btn = h("button.menu-btn", { type: "button", "aria-haspopup": "menu",
      onpointerdown: (e) => { e.stopPropagation(); if (openName === name) { closeMenu(); } else open(btn, name); },
      onpointerenter: () => { if (openName && openName !== name) open(btn, name); },
      onkeydown: (e) => { if (e.key === "Enter" || e.key === " " || e.key === "ArrowDown") { e.preventDefault(); open(btn, name); } } }, name);
    bar.append(btn);
  }
}

function openPalette() {
  palette(() => {
    const items = [];
    const s = currentSample() || (active?.name === "samples" && selection().length === 1 ? selection()[0] : null);
    if (s) {
      for (const d of project.stepDefs(s)) items.push({ group: s.name, label: `Go to ${d.label}`, run: () => go(`#/s/${s.id}/${d.key}`) });
      items.push({ group: s.name, label: "Run pipeline", run: () => runPipelines([s]) });
      for (const it of sampleMenu([s])) {
        if (it && it !== "-" && !it.disabled && !["Open", "Run pipeline", "Open in tool…", "Remove"].includes(it.label)) items.push({ group: s.name, label: it.label.replace(/…$/, ""), run: it.run });
      }
      for (const { id, files } of project.toolsFor(s)) {
        items.push({ group: s.name, label: `Open in ${toolById(id).name}`, hint: files.map((f) => f.name).join(", "), keywords: toolById(id).sub || "", run: () => globalThis.bioOpenWith(id, files) });
      }
    }
    const picked = selection();
    if (!s && picked.length > 1) {
      const g = `${picked.length} selected samples`;
      items.push({ group: g, label: "Run pipeline", run: () => runPipelines(picked) },
        { group: g, label: "Compare", run: () => { app.compareScope = picked.map((x) => x.id); go("#/compare"); } },
        { group: g, label: "Report", run: () => openReport(picked) },
        { group: g, label: "Export results (.zip)", run: () => exportResults(picked) });
    }
    for (const x of project.samples) items.push({ group: "Samples", label: x.name, hint: STATE_LABEL[sampleState(x)], keywords: x.facts.species?.name || "", run: () => go(`#/s/${x.id}`) });
    for (const [name, make] of Object.entries(MENUS)) {
      if (name === "Tools") continue;
      for (const it of make()) if (it && it !== "-" && !it.disabled) items.push({ group: name, label: it.label.replace(/…$/, ""), key: it.key, run: it.run });
    }
    for (const x of library.sequences) {
      items.push({ group: "Sequences", label: x.name, hint: bp(x.length) + (x.circular ? " · circular" : ""), run: () => go(`#/seq/${x.id}`) });
      if (x.type === "protein") items.push({ group: "Sequences", label: `${x.name}: protein document`, hint: "mass, pI, hydropathy, peptides", run: () => go(`#/protein/${x.id}`) });
    }
    for (const x of library.traceSets) items.push({ group: "Sequences", label: x.name, hint: "Sanger traces", run: () => go(`#/traces/${x.id}`) });
    for (const rec of results.newestFirst(results.list)) items.push({ group: "Results", label: resultName(rec), hint: `${rec.toolName || rec.tool} · ${results.shortDate(rec.when)}`, keywords: madeFromText(rec), run: () => go(resultHash(rec)) });
    items.push({ group: "Go to", label: "Sequence library", run: () => go("#/library") }, { group: "Go to", label: "Cloning", run: () => go("#/cloning") },
      { group: "Go to", label: "Alignment", run: () => go("#/align") },
      { group: "Go to", label: "Protein document", keywords: "protean mass pI hydropathy peptide digest motif helical wheel PDB structure antigenic", run: () => go("#/protein") });
    items.push({ group: "Go to", label: "All samples", run: () => go("#/") }, { group: "Go to", label: "Results", keywords: "saved runs history", run: () => go("#/results") }, { group: "Go to", label: "Compare samples", run: () => go("#/compare") },
      { group: "Go to", label: "Compare variants", keywords: "VCF SNP matrix distances", run: () => go("#/variants") },
      { group: "Go to", label: "Genome browser", run: () => go("#/browser") }, { group: "Go to", label: "Pipeline board", run: () => go("#/pipeline") },
      { group: "Go to", label: "Pipelines", hint: `Default: ${project.defaultPipeline().name}`, keywords: "pipeline steps settings assembler default import export", run: () => go("#/pipelines") }, { group: "Go to", label: "Project report", run: () => openReport(project.samples) });
    for (const w of TOOLS) items.push({ group: "Tools", label: w.name, hint: w.sub, run: () => go(`#/tool/${w.id}`) });
    items.push(...goalItems()); // (the Start page's tasks, each with its set-up)
    return items;
  });
}

addEventListener("keydown", (e) => {
  const mod = isMac ? e.metaKey : e.ctrlKey;
  const typing = e.target.closest?.("input, textarea, select, [contenteditable]");
  const inDialog = !!document.querySelector("dialog[open]");
  const k = e.key.toLowerCase();
  if (mod && k === "k") { e.preventDefault(); if (!document.querySelector("dialog.palette")) openPalette(); return; }
  if (inDialog) return;
  // undo and redo: not while typing (the field's own undo) or in a view with its own
  if (mod && !e.altKey && (k === "z" || (k === "y" && !isMac)) && !typing && !e.defaultPrevented && !ownUndo()) {
    e.preventDefault();
    undoOrRedo(k === "y" || e.shiftKey ? "redo" : "undo");
    return;
  }
  if (e.altKey && e.shiftKey && !mod && e.code === "KeyT" && !typing) { e.preventDefault(); reopenTab(); return; }
  if (mod && k === "j") { e.preventDefault(); setActivity(!actOpen); }
  else if (mod && k === "b" && !typing) { e.preventDefault(); setNav(!navShown()); }
  else if (mod && k === "o") { e.preventDefault(); chooseFiles(currentSample()); }
  else if (mod && k === ",") { e.preventDefault(); preferences(); }
  else if (mod && e.key === "Enter") { e.preventDefault(); runPrimary(); }
  else if (e.altKey && e.code === "KeyW") { e.preventDefault(); if (active) closeTab(active); }
  else if (e.altKey && /^Digit[1-9]$/.test(e.code)) { e.preventDefault(); const t = sideTabs()[Number(e.code.slice(5)) - 1]; if (t) go(t.hash); }
  // side by side: Alt+\ splits (or moves the tab across), Alt+O goes to the other side
  else if (e.altKey && !mod && !e.shiftKey && e.code === "Backslash") { e.preventDefault(); if (ws.st.two) { if (active && !ws.isNarrow()) moveTab(active, 1 - sideOf(active)); } else splitWith(active, false); }
  else if (e.altKey && !mod && !e.shiftKey && e.code === "KeyO") { e.preventDefault(); focusOther(); }
  else if (!typing && !mod && !e.altKey) {
    if (e.key === "?") { e.preventDefault(); shortcutsHelp(); }
    else if (e.key === "[" || e.key === "]") {
      e.preventDefault();
      const list = sideTabs();
      const i = list.indexOf(active) + (e.key === "]" ? 1 : -1);
      go(list[(i + list.length) % list.length].hash);
    } else active?.view?.key?.(e);
  } else if (!typing) active?.view?.key?.(e);
});

// --- frame controls ---------------------------------------------------------------------------
{
  const place = () => {
    if (narrow.matches) $("#nav").prepend($("#menubar"));
    else { $(".titlebar .brand").after($("#menubar")); setDrawer(false); }
  };
  narrow.addEventListener("change", place);
  place();
  $("#nav-btn").append(icon("menu"));
  $("#nav-btn").addEventListener("click", () => setDrawer(!$("#app").classList.contains("nav-open")));
  $("#nav-scrim").addEventListener("click", () => setDrawer(false));
  $("#nav").addEventListener("click", (e) => { if (e.target.closest("a.tree-item")) setDrawer(false); });
  addEventListener("hashchange", () => setDrawer(false));
  addEventListener("click", (e) => { if (e.target.closest?.(".menu-item")) setDrawer(false); }, true);
  addEventListener("keydown", (e) => { if (e.key === "Escape" && $("#app").classList.contains("nav-open")) setDrawer(false); });
}
$("#brand-mark").innerHTML = MARK;
$("#cmd").addEventListener("click", openPalette);
$("#cmd kbd").textContent = keyLabel("mod+K");
$("#project-btn").addEventListener("click", (e) => menu(e.currentTarget, [
  ...project.projects.list().map((p) => ({ label: p.name, checked: p.id === projectNow.id, run: () => openProject(p.id) })),
  "-", { label: "New project…", run: newProject }, { label: "Projects…", run: manageProjects }, { label: "Pipelines…", run: pipelineSettings }]));
$("#prefs-btn").append(icon("gear"));
$("#prefs-btn").addEventListener("click", preferences);
$("#help-btn").append(icon("help"));
$("#help-btn").addEventListener("click", shortcutsHelp);
$("#act-toggle").append(icon("down"));
$("#act-toggle").addEventListener("click", () => setActivity(!actOpen));
$("#act-head").addEventListener("dblclick", (e) => { if (!e.target.closest("button")) setActivity(!actOpen); });
$("#act-clear").addEventListener("click", () => { selectedJob = null; clearHistory(); });
$("#act-log-save").append(icon("download"));
$("#act-log-save").addEventListener("click", () => {
  const j = shownJob();
  if (j?.log.length) download(jobLabel(j.step).join("-").replace(/[^\w.-]+/g, "_") + ".log", j.log.join("\n") + "\n");
});
{
  const root = document.documentElement;
  root.style.setProperty("--nav-w", pref.get("nav.w", 248) + "px");
  root.style.setProperty("--act-h", pref.get("activity.h", 220) + "px");
  dragHandle($("#nav-split"), () => $("#nav").offsetWidth, (w0, dx) => root.style.setProperty("--nav-w", Math.max(180, Math.min(460, w0 + dx)) + "px"),
    () => pref.set("nav.w", $("#nav").offsetWidth));
  dragHandle($("#act-split"), () => $("#activity").offsetHeight, (h0, _dx, dy) => root.style.setProperty("--act-h", Math.max(110, Math.min(innerHeight - 220, h0 - dy)) + "px"),
    () => pref.set("activity.h", $("#activity").offsetHeight));
  $("#nav-split").addEventListener("dblclick", () => { root.style.setProperty("--nav-w", "248px"); pref.set("nav.w", 248); });
  if (pref.get("nav.listHidden", false)) $("#app").classList.add("nav-hidden");
  setActivity(actOpen, false);
}

// --- what the views use ------------------------------------------------------------------------
Object.assign(app, { go, openReport, reportTools, chooseFiles, addFiles, loadExample, toolStep, getCompareStep, pipelineSettings, openPalette,
  resultStep, releaseResult: sweepResultSteps, resultItems, resultMenu, runAgain, renameResult, deleteResults,
  showCompare: (ids, tab) => { app.compareScope = ids; pref.set("compare.tab", tab); go("#/compare"); if (tab === "tree") active?.view?.showTree?.(); else active?.view?.showGenes?.(); },
  importSequences, openSample: (s, key) => go(`#/s/${s.id}${key && key !== "overview" ? "/" + key : ""}`), isDark });
app.pages = Object.keys(PAGES); // (the Start page offers only the pages this copy has)
app.refreshStorage = () => refreshStorage(); // (a view that stores more files asks the status bar to catch up)
app.startGoal = startGoal;

// A tool's page: the samples' files as input.
hooks.fromSample = (btn, wf, add) => {
  const src = project.sourcesFor(wf.id);
  const fromTools = toolResultsFor(wf);
  if (!src.length && !fromTools.length) {
    return menu(btn, [{ label: project.samples.length ? "No sample has files this tool takes" : "No samples in this project yet", disabled: true, run() {} }]);
  }
  const items = [];
  let last = null;
  for (const x of src) {
    if (last && last !== x.sample) items.push("-");
    last = x.sample;
    items.push({ label: `${x.sample.name}: ${x.label}`, run: () => add(x.files) });
  }
  const all = src.filter((x) => x.kind === "assembly");
  if (all.length > 1 && (wf.id === "amr" || wf.id === "phylo" || wf.id === "wga")) {
    items.unshift({ label: `Every sample's assembly (${all.length})`, run: () => add(all.flatMap((x) => x.files)) }, "-");
  }
  const annotated = src.filter((x) => x.kind === "gff3");
  if (annotated.length > 1 && wf.id === "pangenome") {
    items.unshift({ label: `Every annotated genome (${annotated.length})`, run: () => add(annotated.flatMap((x) => x.files)) }, "-");
  }
  // (and the files of saved results this tool takes: read when picked)
  if (fromTools.length && items.length) items.push("-");
  for (const x of fromTools) items.push({ label: `${x.result}: ${x.label}`, title: x.name, run: async () => add([await x.file()]) });
  menu(btn, items);
};

// --- a finished run's files as the next tool's input ---------------------------------------------
// What a result file is, by its name: the kinds core/project.js sorts a sample's files into.
const RESULT_KINDS = [
  [/\.(fasta|fna|fa|fas|fsa)$/i, ["assembly"]], [/\.gff3?$/i, ["gff3"]], [/\.(gbff|gbk|gb)$/i, ["genbank"]],
  [/\.(fastq|fq)(\.gz)?$/i, ["short", "long"]],
];
/** The files of a run another tool can take: [{ kinds, label, name, file }], named after the run's input. */
function resultFiles(wf, outputs, inputs = [], source = "") {
  const from = inputs[0]?.name || source;
  const stem = from ? project.stemOf(from) : "";
  const out = [];
  for (const spec of wf.listOutputs ? wf.listOutputs(outputs) : wf.outputs) {
    const name = outputName(spec, outputs);
    const blob = name && outputs[name];
    const hit = blob && RESULT_KINDS.find(([re]) => re.test(name));
    if (!hit) continue;
    // "assembly.fasta" says nothing in the next tool or as a sample: "<input>.assembly.fasta"
    const given = !stem || name.includes(stem) ? name : `${stem}.${name}`;
    out.push({ kinds: hit[1], label: spec.label, name, file: new File([blob], given, { lastModified: 0 }) });
  }
  return out;
}
/**
 * The files of saved results (other tools', newest first) this tool takes: [{ result, label, name, file() }].
 * Only the records are read here; file() reads the one picked, tagged with the result it came from.
 */
function toolResultsFor(wf) {
  const kinds = project.takes(wf.id);
  const out = [];
  for (const rec of results.newestFirst(results.list)) {
    if (rec.tool === wf.id || rec.ok === false) continue;
    const from = rec.inputs?.[0]?.name || "";
    const stem = from ? project.stemOf(from) : "";
    for (const name of rec.outputs || []) {
      const hit = RESULT_KINDS.find(([re]) => re.test(name));
      if (!hit || !hit[1].some((k) => kinds.includes(k))) continue;
      const given = !stem || name.includes(stem) ? name : `${stem}.${name}`;
      out.push({ result: resultName(rec), label: name, name: given, file: async () => {
        const b = await store.getBlob(results.outKey(rec, name));
        return results.tagOrigin([new File([b], given, { lastModified: 0 })], { resultId: rec.id, outName: name })[0];
      } });
    }
    if (out.length >= 12) break;
  }
  return out;
}
hooks.resultActions = (wf, downloads, outputs, inputs, { ok, ownPage }) => {
  downloads.parentNode.querySelector(":scope > .keep-note")?.remove();
  const big = Object.entries(outputs).filter(([, b]) => b.size > keepMax()).map(([n]) => n);
  if (big.length) {
    downloads.after(h("p.hint.keep-note", `${big.join(", ")} ${big.length === 1 ? "is" : "are"} over ${fileSize(keepMax())}, too large to keep in this browser. `
      + `Download ${big.length === 1 ? "it" : "them"} before closing this page.`));
  }
  if (!ok || !ownPage) return; // (a sample's steps already pass their files on)
  const stepRoot = downloads.closest(".step");
  if (inputs[0] && stepRoot) stepRoot.dataset.source = inputs[0].name;
  const files = resultFiles(wf, outputs, inputs, stepRoot?.dataset.source);
  if (!files.length) return;
  const many = files.length > 1;
  const use = h("button.browse", { type: "button", title: "Open another tool with this result as its input" }, "Use in…");
  use.addEventListener("click", () => {
    const items = [];
    for (const r of files) {
      const tools = project.toolsTaking(r.kinds).filter((id) => id !== wf.id && toolById(id));
      if (!tools.length) continue;
      if (items.length) items.push("-");
      for (const id of tools) {
        items.push({ label: many ? `${toolById(id).name}: ${r.label}` : toolById(id).name, title: r.file.name,
          run: () => globalThis.bioOpenWith(id, [r.file]) });
      }
    }
    menu(use, items.length ? items : [{ label: "No other tool takes these files", disabled: true, run() {} }]);
  });
  downloads.prepend(use);
  const keep = files.filter((r) => !r.kinds.includes("gff3") && !r.kinds.includes("genbank"));
  if (!keep.length) return;
  const save = h("button.browse", { type: "button", title: "Add this result to the project as a sample, so its steps carry on from it" }, "Save as sample");
  const saveOne = async (r) => {
    const { added, updated } = await project.addFiles([r.file]);
    const s = added[0] || updated[0];
    if (!s) return toast("This file can't be saved as a sample.");
    toast(added.length ? `Saved as sample ${s.name}.` : `Added to sample ${s.name}.`);
  };
  save.addEventListener("click", () => (keep.length === 1 ? saveOne(keep[0])
    : menu(save, keep.map((r) => ({ label: r.label, title: r.file.name, run: () => saveOne(r) })))));
  use.after(save);
};
// A sample's files in a tool on its own page.
let lastPoint = { x: 200, y: 200 };
addEventListener("pointerdown", (e) => { lastPoint = { x: e.clientX, y: e.clientY }; app.lastPoint = lastPoint; }, true);
app.lastPoint = lastPoint;
app.openInTool = (s) => {
  menu(lastPoint, project.toolsFor(s).map(({ id, files }) => ({
    label: toolById(id).name, title: files.map((f) => f.name).join(", "), run: () => globalThis.bioOpenWith(id, files),
  })));
};

// A genome of its own (a sample's, a tool run's) opens as a document, in its own tab.
hooks.openGenome = (key, region = null) => {
  setGenomePlace(key, region);
  go("#/genome/" + encodeURIComponent(key).replace(/%3A/gi, ":"));
  keepTab(active);
};
hooks.genomeOpener = genomeOpener;
let browserFiles = null; // the set of files last handed to the browser
hooks.openBrowser = (files, region = null, step = null) => {
  const key = keyOfStep(step);
  if (key && genomeKnown(key)) return hooks.openGenome(key, region);
  genomeBrowser.mount(browserHost);
  go("#/browser");
  keepTab(active);
  // the same results again (another row of a table): go there, without loading them twice
  const there = files === browserFiles && genomeBrowser.view?.tracks?.length > 0;
  browserFiles = files;
  const ready = there ? Promise.resolve() : genomeBrowser.open(files);
  if (region) ready.then(() => genomeBrowser.view?.goTo(region, { animate: false }));
};
// Open a tool with files and settings (Bakta's results -> AMR screening).
globalThis.bioOpenWith = (id, files, settings = {}) => {
  if (!toolById(id)) return;
  const step = toolStep(id);
  if (step.state === "running" || step.state === "queued") return toast(`${step.wf.name} is running. Wait for it to finish.`);
  go(`#/tool/${id}`);
  keepTab(active);
  step.setFiles(files).then(() => {
    for (const [k, v] of Object.entries(settings)) { const el = $("#" + k, step.root); if (el) el.value = v; }
  });
};
addEventListener("beforeunload", (e) => {
  if (currentStep()) e.preventDefault(); // (finished work is kept; a run in progress is not)
});

// --- start ---------------------------------------------------------------------------------------
tabs.push({ id: "samples", name: "samples", route: { name: "samples" }, hash: "#/", el: null, view: null, preview: false, seen: 0, pane: 0 });
const wanted = location.hash;
// (read before the first page is shown, which saves the tabs as they are then)
const savedTabs = pref.get("tabs." + projectNow.id, null);
show(true);
refreshStorage();
// (a result names its samples: they are read first)
const resultsRead = () => results.load({ toolName: kindName, match: (i) => project.matchOrigin(i), sampleName: (id) => sampleOf(id)?.name || null });
Promise.all([project.restore().then(resultsRead), library.restore()]).then(() => {
  // the tabs that were open last time (their views are made when first shown), on their sides
  const saved = savedTabs;
  const side = new Set(saved?.side || []);
  for (const hash of saved?.open || []) {
    const r = parseRoute(hash);
    const id = tabIdOf(r);
    if (r.name !== "samples" && !tabs.some((t) => t.id === id)) tabs.push({ id, name: r.name, route: r, hash, el: null, view: null, preview: false, seen: 0, pane: side.has(hash) ? 1 : 0 });
    else if (hash === "#/" && side.has(hash)) tabs[0].pane = 1;
  }
  Object.assign(ws.st, { two: !!saved?.two && tabs.some((t) => sideOf(t) === 1) && tabs.some((t) => sideOf(t) === 0),
    down: !!saved?.down, size: Math.max(0.15, Math.min(0.85, Number(saved?.size) || 0.5)) });
  if (!ws.st.two) for (const t of tabs) t.pane = 0;
  (saved?.front || []).forEach((hh, p) => { const t = tabs.find((x) => x.hash === hh && sideOf(x) === p); if (t) { front[p] = t; t.seen = ++seenTick; } });
  const asked = wanted && wanted !== "#/" ? wanted : saved?.active || "#/";
  // a project with nothing in it opens on the Start page: what do you want to do?
  const empty = !project.samples.length && !library.sequences.length && !library.traceSets.length;
  const target = asked === "#/" && empty ? "#/start" : asked;
  if (target !== location.hash) location.hash = target;
  shownHash = null;
  show(true);
  refreshReportTools();
});

// Local development only.
if (["localhost", "127.0.0.1"].includes(location.hostname)) {
  globalThis.bioscry = { project, go, jobs, tabs, results, resultSteps };
  globalThis.bioscryDebug = {
    showResults: (outputs, id = "flye", inputs = []) => {
      go(`#/tool/${id}`);
      return showResults(toolById(id), toolStep(id).root, outputs, true, inputs);
    },
  };
  import("./dev-autorun.js").then((m) => m.autorun({ go, toolStep, toolById }), () => {});
}
