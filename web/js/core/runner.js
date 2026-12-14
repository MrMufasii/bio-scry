// Running a workflow: a "step" is one workflow's form, progress and results, built
// from its template. Steps run one at a time through a queue (the tools share the
// page's tool hosts), whether the step is on screen or not.
import { checkCapabilities } from "../lib/compat.js";
import { summarize, formatBp } from "../lib/assembly.js";
import { register as registerTool, registerScript, serveTools, clearFileCache, setDataFiles, stopAll } from "../engine/tools.js";
import * as datastore from "../engine/datastore.js";
import { servePython } from "../engine/pool.js";
import { chartsHost, figure, cumulativeChart, scatter, shortBp } from "../ui/charts.js";
import { dataTable } from "../ui/table.js";

const $ = (sel, root = document) => root.querySelector(sel);

export const caps = checkCapabilities();
export const missing = caps.filter((c) => !c.ok);

/**
 * Set by the app: { openBrowser(files, region, step), fromSample(button, wf, addFiles),
 * resultActions(wf, downloads, outputs, inputs, { ok, ownPage }), genomeOpener(step, inputs) }
 * (resultActions adds what can be done with a finished run's files, next to its downloads;
 * openBrowser shows the run's genome as a document of its own when the step is known;
 * genomeOpener gives root.showInGenome to results whose rows are places on the input genome).
 */
export const hooks = { openBrowser() {}, fromSample: null, resultActions: null, genomeOpener: null };

// --- events -------------------------------------------------------------------------
const listeners = new Set();
/** Called with (step) whenever a step's state changes (queued, running, stage, done). */
export function onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); }
function emit(step) { for (const fn of listeners) fn(step); }

// --- queue --------------------------------------------------------------------------
const queue = [];
let active = null;
export const currentStep = () => active;
export const queued = () => queue.slice();
function pump() {
  if (active || !queue.length) return;
  const job = queue.shift();
  active = job.step;
  job.step.execute().then((r) => {
    active = null;
    job.resolve(r);
    pump();
  });
}
// --- job records (the Activity panel: what ran this session, with its log) -------------
const history = [];
const logListeners = new Set();
let jobSeq = 0;
/** Every run of this session, oldest first: { id, step, state, queuedAt, startedAt, seconds, log[] }. */
export const jobs = () => history.slice();
/** Called with (job, text) for each chunk of log output. */
export function onLog(fn) { logListeners.add(fn); return () => logListeners.delete(fn); }
/** Forget finished runs (running and queued ones stay). */
export function clearHistory() {
  for (let i = history.length - 1; i >= 0; i--) if (!["queued", "running"].includes(history[i].state)) history.splice(i, 1);
  emit(null);
}
function newJob(step) {
  const job = { id: ++jobSeq, step, state: "queued", queuedAt: Date.now(), startedAt: 0, seconds: 0, log: [] };
  history.push(job);
  if (history.length > 200) history.splice(history.findIndex((j) => !["queued", "running"].includes(j.state)), 1);
  step.job = job;
  return job;
}
/** Move a queued step one place earlier (or to the front). */
export function moveUp(step, toFront = false) {
  const i = queue.findIndex((j) => j.step === step);
  if (i <= 0) return;
  const [job] = queue.splice(i, 1);
  queue.splice(toFront ? 0 : i - 1, 0, job);
  emit(step);
}
/** Threads a new form starts with (Preferences can lower it). */
export function defaultThreads() {
  const most = Math.max(1, Math.min(16, (navigator.hardwareConcurrency || 4) - 1));
  let pref = 0;
  try { pref = Number(localStorage.getItem("bioscry.threads")) || 0; } catch { /* private mode */ }
  return pref ? Math.max(1, Math.min(most, pref)) : most;
}

/** Take a queued step out of the queue. */
export function cancelQueued(step) {
  const i = queue.findIndex((j) => j.step === step);
  if (i < 0) return;
  const [job] = queue.splice(i, 1);
  if (step.job) step.job.state = "cancelled";
  step.setState("idle");
  job.resolve({ ok: false, cancelled: true, outputs: {} });
}

export const fileSize = (n) => formatBp(n).join(" ").replace("bp", "B").replace("kb", "kB").replace("Mb", "MB").replace("Gb", "GB");
const clock = (s) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;

/**
 * A step: one workflow instance. `fixedInputs` hides the file picker (the app
 * supplies the files, e.g. from a sample); `fromSample: false` leaves out the
 * button that offers the project's samples as input.
 */
export function createStep(wf, { fixedInputs = false, fromSample = true } = {}) {
  const root = document.createElement("div");
  root.className = "step" + (fixedInputs ? " fixed-inputs" : "");
  root.append($("#" + wf.template).content.cloneNode(true));
  if (missing.length) {
    const n = document.createElement("div");
    n.className = "notice";
    n.innerHTML = "<strong>This browser can't run the tools yet.</strong> ";
    n.append(missing.map((m) => `${m.label}: ${m.help}`).join(" "));
    root.prepend(n);
  }

  const form = $("form", root);
  const fileInput = $("#reads", root);
  const drop = $("#drop", root);
  const picked = $("#picked", root);
  const runBtn = $("#run", root);
  const hint = $("#run-hint", root);
  const idleLabel = runBtn.textContent;
  let files = [];
  let dataReady = !wf.data;
  let settled = Promise.resolve();

  const step = {
    wf, root,
    state: "idle", // idle | queued | running | done | failed
    stage: null, outputs: null, ok: false, seconds: 0, inputs: [],
    get files() { return files; },
    get dataReady() { return dataReady; },
    /** Resolves when the files and the database check have been applied to the form. */
    get settled() { return Promise.all([settled, dataChecked]); },
    /** Why the step cannot run now, or "" if it can. */
    blocker() {
      if (missing.length) return "Unsupported browser";
      if (!dataReady) return "Install the database first";
      if (!files.length) return wf.addHint || "Add reads to start";
      return "";
    },
    setState(s) { step.state = s; root.dataset.state = s; markStale(); refresh(); emit(step); },
    setFiles(list) {
      files = Array.from(list);
      renderPicked();
      markStale();
      settled = Promise.resolve(wf.onFiles?.(files, root)).catch(() => {}).then(refresh);
      refresh();
      return step.settled;
    },
    /** Form values by control id (checkboxes as booleans). */
    values() {
      const values = {};
      for (const el of form.querySelectorAll("input[id], select[id]")) {
        if (el.type === "file") continue;
        values[el.id] = el.type === "checkbox" ? el.checked : el.value.trim();
      }
      values.threads = Number(values.threads) || 1;
      return values;
    },
    /** Queue the step; resolves with { ok, outputs } when it has run. */
    submit() {
      if (step.state === "queued" || step.state === "running") return Promise.resolve({ ok: false, outputs: {} });
      if (step.blocker() || !form.checkValidity()) {
        form.reportValidity();
        return Promise.resolve({ ok: false, blocked: step.blocker() || "Check the settings", outputs: {} });
      }
      return new Promise((resolve) => {
        queue.push({ step, resolve });
        newJob(step);
        step.setState("queued");
        pump();
      });
    },
    execute: () => execute(step),
    /** Show a finished run again from its stored results. */
    async revive({ outputs, ok, seconds, snap, values }) {
      for (const [id, v] of Object.entries(values || {})) {
        const el = form.querySelector("#" + CSS.escape(id));
        if (!el || el.type === "file") continue;
        if (el.type === "checkbox") el.checked = !!v; else el.value = v;
      }
      Object.assign(step, { outputs, ok, seconds, snap, inputs: files });
      if (snap != null) wf.restore?.(snap);
      try { await showResults(wf, root, outputs, ok, files); } catch (err) { console.warn("results of", wf.id, err); }
      step.setState(ok ? "done" : "failed");
    },
    /** Stop the step: out of the queue, or end the run (its partial results are dropped). */
    stop() {
      if (step.state === "queued") cancelQueued(step);
      else if (step.state === "running") step.abort?.();
    },
  };
  // (the results know their step: which sample or tool page their genome belongs to)
  root.step = step;
  // a tool on its own page (not a sample's step, not the comparison): its runs open as "t:<tool id>"
  step.toolKey = !fixedInputs && fromSample ? wf.id : null;

  // A tool's own page: results on show that came from other files than the ones now chosen.
  const fileSig = (list) => list.map((f) => `${f.name}:${f.size}`).sort().join("|");
  function markStale() {
    if (fixedInputs) return;
    const results = $("#results", root);
    const shown = (step.state === "done" || step.state === "failed") && results && !results.hidden;
    const stale = shown && fileSig(step.inputs || []) !== fileSig(files);
    let note = $(".stale-note", root);
    if (!stale) { note?.remove(); delete root.dataset.stale; return; }
    if (!note) {
      note = document.createElement("p");
      note.className = "stale-note";
      results.prepend(note);
    }
    const from = (step.inputs || []).map((f) => f.name).join(", ");
    note.textContent = `These results are from ${from || "files that are no longer chosen"}. The files above have changed: run again to update them.`;
    root.dataset.stale = "1";
  }
  function renderPicked() {
    picked.hidden = files.length === 0;
    picked.replaceChildren(...files.map((f) => {
      const s = document.createElement("span");
      s.textContent = `${f.name} · ${fileSize(f.size)}`;
      if (!fixedInputs) {
        const x = document.createElement("button");
        x.type = "button";
        x.className = "x";
        x.title = "Remove";
        x.setAttribute("aria-label", `Remove ${f.name}`);
        x.addEventListener("click", () => step.setFiles(files.filter((g) => g !== f)));
        s.append(x);
      }
      return s;
    }));
  }
  function refresh() {
    const busy = step.state === "queued" || step.state === "running";
    const why = step.blocker();
    runBtn.disabled = busy || !!why;
    runBtn.textContent = step.state === "running" ? (wf.busyLabel || "Running…")
      : step.state === "queued" ? "Queued…"
        : step.state === "done" || step.state === "failed" ? (wf.againLabel || "Run again") : idleLabel;
    hint.textContent = busy ? (step.state === "queued" ? "Waiting for the run before it to finish" : "") : why;
  }
  // Choosing or dropping files adds to the list (same name replaces).
  function addFiles(list) {
    const next = files.slice();
    for (const f of list) {
      const i = next.findIndex((g) => g.name === f.name);
      if (i >= 0) next[i] = f; else next.push(f);
    }
    step.setFiles(next);
  }

  if (!fixedInputs && fromSample) {
    // the project's samples as a source of files, next to choosing them from disk
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "link from-sample";
    btn.textContent = "Use a sample's files or another tool's result";
    btn.addEventListener("click", () => hooks.fromSample?.(btn, wf, addFiles));
    picked.after(btn);
  }
  $("#threads", root).value = defaultThreads();
  const dataChecked = wf.data ? setupData(wf, root, (ready) => { dataReady = ready; refresh(); emit(step); }) : Promise.resolve();
  wf.setup?.(root); // workflow-specific controls (e.g. an optional database)

  fileInput.addEventListener("change", () => { addFiles(fileInput.files); fileInput.value = ""; });
  for (const ev of ["dragenter", "dragover"]) drop.addEventListener(ev, (e) => { e.preventDefault(); e.stopPropagation(); drop.classList.add("over"); });
  for (const ev of ["dragleave", "drop"]) drop.addEventListener(ev, () => drop.classList.remove("over"));
  drop.addEventListener("drop", (e) => { e.preventDefault(); e.stopPropagation(); addFiles(e.dataTransfer.files); });

  $("#use-example", root)?.addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    btn.textContent = "Loading example…";
    const examples = wf.example.files || [wf.example];
    await step.setFiles(await Promise.all(examples.map(async (x) =>
      new File([await fetch(x.url).then((r) => r.blob())], x.name))));
    for (const [id, v] of Object.entries(wf.example.settings)) $("#" + id, root).value = v;
    btn.textContent = "Example loaded";
  });
  form.addEventListener("submit", (e) => { e.preventDefault(); step.submit(); });
  refresh();
  return step;
}

// --- run ---------------------------------------------------------------------------
function execute(step) {
  const { wf, root } = step;
  const files = step.files;
  const values = step.values();
  const progress = $("#progress", root);
  const results = $("#results", root);
  const gel = $("#gel", root);
  const logEl = $("#log", root);
  const elapsed = $("#elapsed", root);
  let resolve;
  const finished = new Promise((r) => { resolve = r; });

  results.hidden = true;
  progress.hidden = false;
  progress.classList.remove("ok", "bad");
  document.body.dataset.running = "1";
  logEl.textContent = "";
  $(".log-wrap", progress)?.removeAttribute("open");
  $("h3", progress).textContent = "Running";
  step.inputs = files;
  step.outputs = null;
  step.ok = false;
  step.stage = null;
  step.startedAt = Date.now();
  const job = step.job?.state === "queued" ? step.job : newJob(step);
  job.state = "running";
  job.startedAt = step.startedAt;
  step.setState("running");

  let stopBtn = $(".stop", progress);
  if (!stopBtn) {
    stopBtn = document.createElement("button");
    stopBtn.type = "button";
    stopBtn.className = "stop";
    stopBtn.textContent = "Stop";
    stopBtn.addEventListener("click", () => step.stop());
    elapsed.before(stopBtn);
  }
  stopBtn.hidden = false;

  gel.style.setProperty("--lanes", wf.stages.length);
  gel.replaceChildren(...wf.stages.map((s) => {
    const li = document.createElement("li");
    li.dataset.stage = s.id;
    li.innerHTML = '<span class="bar"></span><span class="lane-name"></span><span class="lane-time"></span>';
    li.querySelector(".lane-name").textContent = s.label;
    return li;
  }));
  const t0 = performance.now();
  let current = null;
  let stageT0 = t0;
  const stamp = (id) => {
    const li = id && gel.querySelector(`[data-stage="${id}"]`);
    if (li) li.querySelector(".lane-time").textContent = clock(Math.round((performance.now() - stageT0) / 1000));
  };
  function setStage(id) {
    const lanes = [...gel.children];
    const idx = lanes.findIndex((l) => l.dataset.stage === id);
    if (idx < 0 || id === current) return;
    stamp(current);
    stageT0 = performance.now();
    lanes.forEach((l, i) => {
      l.classList.toggle("done", i < idx);
      l.classList.toggle("active", i === idx);
    });
    current = id;
    step.stage = wf.stages[idx].label;
    emit(step);
  }

  let pending = "";
  let flushQueued = false;
  function appendLog(text) {
    // timestamped copy for timing runs (autorun-result "log")
    if (globalThis.bioTimings) (globalThis.bioLog ||= []).push(((performance.now() / 1000) | 0) + " " + text);
    pending += text + "\n";
    job.log.push(text);
    if (job.log.length > 20000) job.log.splice(0, 5000);
    for (const fn of logListeners) fn(job, text);
    if (!flushQueued) {
      flushQueued = true;
      // a timer, not requestAnimationFrame: keeps flushing while the tab is in the background
      setTimeout(() => {
        const atBottom = logEl.scrollHeight - logEl.scrollTop - logEl.clientHeight < 40;
        const frag = document.createDocumentFragment();
        for (const line of pending.split("\n")) {
          if (!line) continue;
          const span = document.createElement("span");
          if (line.startsWith("$ ")) span.className = "cmd";
          else if (/ERROR|Traceback|aborted/i.test(line)) span.className = "err";
          span.textContent = line + "\n";
          frag.append(span);
        }
        logEl.append(frag);
        if (atBottom) logEl.scrollTop = logEl.scrollHeight;
        pending = "";
        flushQueued = false;
      }, 100);
    }
  }

  const tick = () => {
    step.seconds = Math.round((performance.now() - t0) / 1000);
    elapsed.textContent = clock(step.seconds);
  };
  const timer = setInterval(() => { tick(); job.seconds = step.seconds; job.stage = step.stage; emit(step); }, 1000);

  registerTools(wf.tools);
  // Reference data for the tools (read from the browser's storage on demand).
  const dataReady = wf.data ? datastore.filesFor(wf.data).then(setDataFiles) : Promise.resolve();
  const inputPaths = files.map((f) => "/input/" + f.name);
  let worker = null;
  let pool = { terminate() {} };

  let over = false; // a stopped run's late results are ignored
  function finish() {
    over = true;
    step.abort = null;
    stopBtn.hidden = true;
    clearInterval(timer);
    tick();
    stamp(current);
    worker?.terminate();
    pool.terminate();
    clearFileCache();
    delete document.body.dataset.running;
  }
  async function done(code, outputs) {
    if (over) return;
    finish();
    const ok = code === 0 && !!outputName(wf.outputs.find((o) => o.primary), outputs);
    [...gel.children].forEach((l) => {
      l.classList.remove("active");
      if (ok) l.classList.add("done");
    });
    if (!ok && current) gel.querySelector(`[data-stage="${current}"]`)?.classList.add("failed");
    $("h3", progress).textContent = ok ? `Finished in ${elapsed.textContent}` : "Stopped with an error";
    progress.classList.add(ok ? "ok" : "bad");
    if (!ok) $(".log-wrap", progress)?.setAttribute("open", "");
    step.outputs = outputs;
    step.ok = ok;
    step.snap = wf.snapshot?.() ?? null; // what the results screen needs besides the files
    job.state = ok ? "done" : "failed";
    job.seconds = step.seconds;
    try { await showResults(wf, root, outputs, ok, files); } catch (err) { appendLog(String(err && err.stack ? (String(err.stack).includes(String(err.message)) ? err.stack : `${err}\n${err.stack}`) : err)); }
    step.setState(ok ? "done" : "failed");
    // a tool's own page keeps its form on top: bring the results into view if it is showing
    // (not when the finished run has just moved to a result tab of its own: that opens at its top)
    if (ok && !root.classList.contains("fixed-inputs") && root.isConnected && !step.resultId) {
      $("#results", root)?.scrollIntoView({ block: "start", behavior: "smooth" });
    }
    resolve({ ok, outputs });
  }
  function failed(message, stopped = false) {
    if (over) return;
    finish();
    appendLog(message);
    $("h3", progress).textContent = stopped ? "Stopped" : "Stopped with an error";
    progress.classList.add("bad");
    if (!stopped) $(".log-wrap", progress)?.setAttribute("open", "");
    if (current) gel.querySelector(`[data-stage="${current}"]`)?.classList.add("failed");
    step.outputs = {};
    step.stopped = stopped;
    job.state = stopped ? "stopped" : "failed";
    job.seconds = step.seconds;
    step.setState("failed");
    resolve({ ok: false, outputs: {} });
  }

  step.stopped = false;
  step.abort = () => {
    const w = worker;
    failed("Stopped.", true); // (ends the driver and the helper Pythons)
    w?.terminate();
    stopAll(); // the tools themselves
  };

  // Drivers that are themselves page tools (Snippy: Perl) run here, no worker.
  if (wf.runOnPage) {
    const onLine = (line) => {
      appendLog(line);
      const st = wf.stageFromLine?.(line);
      if (st) setStage(st);
    };
    dataReady
      .then(() => wf.runOnPage({ files, inputPaths, values, onLine, env: wf.buildEnv(values) }))
      .then(({ code, outputs }) => done(code, outputs), (err) => failed(String(err && err.stack ? (String(err.stack).includes(String(err.message)) ? err.stack : `${err}\n${err.stack}`) : err)));
    return finished;
  }

  let args;
  try { args = wf.buildArgs(values, inputPaths); } catch (err) { failed(String(err.message || err)); return finished; }
  worker = new Worker(wf.worker, { type: "module" });
  serveTools(worker, { inputs: files, onLine: appendLog });
  // Helper Pythons for parallel Python stages (Flye), started on demand.
  if (wf.python?.helperSetup) {
    pool = servePython(worker, { inputs: files, onLine: appendLog,
      packages: wf.python.packages, setup: wf.python.helperSetup });
  }
  worker.onmessage = (e) => {
    const m = e.data;
    if (m.type === "log") appendLog(m.text);
    else if (m.type === "stage") setStage(wf.stageFor ? wf.stageFor(m.name) : m.name);
    else if (m.type === "done") done(m.code, m.outputs);
    else if (m.type === "error") failed(m.message);
  };
  worker.onerror = (e) => failed(`Worker error: ${e.message}${e.filename ? ` (${e.filename.split("/").pop()}:${e.lineno})` : ""}`);
  dataReady.then(() => worker.postMessage({
    type: "run", files, args, env: wf.buildEnv(values),
    data: wf.data ? { name: wf.data.name, extras: (wf.data.extras || []).map(({ name, mount }) => ({ name, mount })) } : null,
    // helper Pythons for parallel stages; each holds a full Pyodide, so cap the count
    pythonWorkers: Math.min(values.threads, 8),
  }), (err) => failed("Database not readable: " + err));
  return finished;
}

/**
 * A workflow's tools: name -> "url base" (WebAssembly tool), or { base, preload,
 * spawn } (with packages / running other programs), or { runner, path } (a script).
 */
export function registerTools(tools) {
  for (const [name, spec] of Object.entries(tools)) {
    if (typeof spec === "string") registerTool(name, spec);
    else if (spec.runner) registerScript(name, spec.runner, spec.path);
    else registerTool(name, spec.base, spec);
  }
}

/** An output's file name: fixed (`name`) or the produced file ending in `suffix`. */
export function outputName(out, outputs) {
  if (out.name) return outputs[out.name] ? out.name : null;
  return Object.keys(outputs).find((k) => k.endsWith(out.suffix)) || null;
}

/**
 * The files a workflow names in wf.browse, each an output spec ({ name } or { suffix },
 * as in wf.outputs) or { input: RegExp } for one of the files the user gave (Snippy's
 * reference). The outputs are not copied: each File is a view of the stored result.
 */
export function browseFiles(wf, outputs, inputs = []) {
  const files = [];
  for (const spec of wf.browse || []) {
    if (spec.input) {
      const f = inputs.find((x) => spec.input.test(x.name));
      if (f) files.push(f);
      continue;
    }
    const name = outputName(spec, outputs);
    if (name) files.push(new File([outputs[name]], name));
  }
  return files;
}

/** "Open in genome browser": the run's genome (see browseFiles), as a document of its own. */
function addBrowseButton(wf, downloads, outputs, inputs) {
  const files = browseFiles(wf, outputs, inputs);
  const root = downloads.closest(".step");
  // (a results table can open them at a place: root.showInBrowser({ chr, start, end }))
  root.showInBrowser = files.length ? (region) => hooks.openBrowser(files, region, root.step) : null;
  if (!files.length) return;
  const b = document.createElement("button");
  b.type = "button";
  b.className = "browse";
  b.textContent = "Open in genome browser";
  b.title = files.map((f) => f.name).join(", ");
  b.addEventListener("click", () => hooks.openBrowser(files, null, root.step));
  downloads.prepend(b);
}

// --- reference databases ----------------------------------------------------------------
/** Status and install controls for a workflow's database (wf.data). */
const dataPanels = new Set(); // every panel's refresh, so an install shows everywhere
/** Show every database panel as it now is (after an install made elsewhere). */
export function refreshDataPanels() { for (const s of dataPanels) s(); }
export function setupData(wf, root, onReady) {
  const panel = $("#data-panel", root);
  const state = $("#data-state", panel);
  const bar = $("#data-progress", panel);
  const folderInput = $("#data-folder", panel);
  const fmtGB = (b) => (b / 1e9).toFixed(b >= 1e10 ? 0 : 1) + " GB";

  const extras = wf.data.extras || [];
  async function missingExtras() {
    const out = [];
    for (const x of extras) if (!(await datastore.status(x.name))) out.push(x);
    return out;
  }
  async function show() {
    const st = await datastore.status(wf.data.name);
    const missing = st ? await missingExtras() : extras;
    const ready = !!st && !missing.length;
    panel.classList.toggle("ready", ready);
    state.textContent = ready
      ? `Installed (${fmtGB(st.bytes)}, ${st.files} files${extras.length ? " + " + extras.map((x) => x.label).join(", ") : ""}). Stored in this browser; nothing is uploaded.`
      : st
        ? `Also needs: ${missing.map((x) => x.label).join(", ")}.`
        : `Not installed yet. Needs about ${fmtGB(wf.data.bytes)} of browser storage, once.`;
    $("#data-remove", panel).hidden = !st;
    onReady(ready);
    return { st, missing };
  }
  // Extras (e.g. a current AMRFinderPlus database) always come from their mirror.
  async function installExtras(onProgress) {
    for (const x of await missingExtras()) {
      await datastore.installFromUrl(x.name, x.mirror, { onProgress, version: x.label });
    }
  }

  async function install(fn) {
    const { quota, usage } = await datastore.quota();
    if (fn && quota && quota - usage < wf.data.bytes * 1.05) {
      state.textContent = `Not enough browser storage: ${fmtGB(wf.data.bytes)} needed, ` +
        `${fmtGB(Math.max(0, quota - usage))} available. Free up disk space and try again.`;
      return;
    }
    // Not awaited: Firefox asks the user, and the answer may never come. The install
    // does not depend on it (it only stops the browser clearing the files under pressure).
    datastore.persist();
    panel.classList.add("busy");
    bar.hidden = false;
    const progress = ({ done, total, file }) => {
      bar.value = total ? done / total : 0;
      state.textContent = `Installing… ${fmtGB(done)} of ${fmtGB(total)} (${file})`;
    };
    try {
      if (fn) await fn(progress);
      await installExtras(progress);
    } catch (err) {
      state.textContent = "Install failed: " + (err.message || err);
      panel.classList.remove("busy");
      bar.hidden = true;
      return;
    }
    panel.classList.remove("busy");
    bar.hidden = true;
    for (const s of dataPanels) s();
  }

  folderInput.addEventListener("change", () => {
    if (!folderInput.files.length) return;
    install((onProgress) => datastore.installFromFolder(wf.data.name, folderInput.files, {
      onProgress, check: wf.data.check, version: wf.data.version,
    }));
  });
  const dl = $("#data-download", panel);
  dl.hidden = true;
  if (wf.data.mirror) { // offer the download only where a mirror answers
    fetch(wf.data.mirror.replace(/\/$/, "") + "/manifest.json", { method: "HEAD" })
      .then((r) => { dl.hidden = !r.ok; }, () => {});
  }
  dl.addEventListener("click", () =>
    install((onProgress) => datastore.installFromUrl(wf.data.name, wf.data.mirror, { onProgress, version: wf.data.version })));
  $("#data-remove", panel).addEventListener("click", async () => {
    await datastore.remove(wf.data.name);
    for (const x of extras) await datastore.remove(x.name);
    for (const s of dataPanels) s();
  });
  dataPanels.add(show);
  // An installed main database with a missing extra: fetch the extra now.
  return show().then(({ st, missing }) => { if (st && missing.length) install(null); }, () => {});
}

// --- results ---------------------------------------------------------------------------
export async function showResults(wf, root, outputs, ok, inputs = []) {
  const results = $("#results", root);
  const downloads = $("#downloads", root);
  downloads.replaceChildren();
  for (const out of wf.listOutputs ? wf.listOutputs(outputs) : wf.outputs) {
    const name = outputName(out, outputs);
    if (!name) continue;
    const blob = outputs[name];
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = name;
    a.className = out.primary ? "primary" : "";
    a.innerHTML = `<span></span><small></small>`;
    a.querySelector("span").textContent = out.label;
    a.querySelector("small").textContent = name;
    downloads.append(a);
  }
  root.showInBrowser = null;
  if (ok && wf.browse) addBrowseButton(wf, downloads, outputs, inputs);
  // rows that are places on the genome that was screened (resistance genes, plasmid contigs)
  root.showInGenome = null;
  try { root.showInGenome = (ok && hooks.genomeOpener?.(root.step, inputs)) || null; } catch (err) { console.warn(err); }
  try { hooks.resultActions?.(wf, downloads, outputs, inputs, { ok, ownPage: !root.classList.contains("fixed-inputs") }); }
  catch (err) { console.warn("result actions of", wf.id, err); }
  results.hidden = false;
  const verdict = $("#verdict", root);
  if (wf.renderResults) {
    await wf.renderResults(root, outputs, ok, { outputName: (o) => outputName(o, outputs) });
    return;
  }

  const contigs = ok ? await wf.contigs(outputs) : null;
  if (!contigs || !contigs.length) {
    verdict.textContent = "No assembly was produced. Check the log for details.";
    verdict.className = "verdict partial";
    $("#stats", root).replaceChildren();
    $("#contig-table", root).replaceChildren();
    $("#contig-map", root).replaceChildren();
    const charts = $("#result-charts", root);
    if (charts) charts.hidden = true;
    return;
  }

  const s = summarize(contigs);
  // Short-read assemblers do not report circularity.
  const shapes = wf.circularity !== false;
  verdict.className = "verdict";
  verdict.textContent = !shapes
    ? `${s.count} contig${s.count === 1 ? "" : "s"}; half the assembly is in contigs of ${formatBp(s.n50).join(" ")} or longer.`
    : s.count === 1 && s.circular === 1
      ? "One circular contig: likely a complete chromosome."
      : `${s.count} contig${s.count === 1 ? "" : "s"}, ${s.circular} circular.`;

  const stat = (label, [v, unit]) => `<div><dt>${label}</dt><dd>${v}<small>${unit}</small></dd></div>`;
  $("#stats", root).innerHTML = [
    stat("Total length", formatBp(s.total)),
    stat("Contigs", [s.count, ""]),
    stat("N50", formatBp(s.n50)),
    stat("Largest", formatBp(s.largest)),
    shapes ? stat("Circular", [s.circular, ""]) : "",
    wf.coverage === false ? "" : stat(wf.coverageLabel || "Mean coverage", [s.meanCoverage.toFixed(0), "×"]),
  ].join("");

  // every contig (a fragmented short-read assembly has thousands): only the rows in view are drawn
  const cov = wf.coverage !== false;
  dataTable($("#contig-table", root), {
    id: "contigs" + (cov ? "" : "-nocov") + (shapes ? "" : "-noshape"), label: "Contigs", rows: contigs, filter: "Filter contigs",
    columns: [
      { key: "name", label: "Contig" },
      { key: "length", label: "Length", num: true, text: (c) => c.length.toLocaleString() },
      cov ? { key: "coverage", label: "Coverage", num: true, text: (c) => (Number.isInteger(c.coverage) ? c.coverage : c.coverage.toFixed(1)) + "×" } : null,
      shapes ? { key: "circular", label: "Shape", value: (c) => (c.circular ? "circular" : "linear"), cellCls: (c) => (c.circular ? "shape-circ" : "") } : null,
      shapes ? { key: "repeat", label: "Repeat", value: (c) => (c.repeat ? "yes" : "") } : null,
    ].filter(Boolean),
    locus: (c) => ({ chr: c.name, start: 1, end: c.length, pad: 0 }),
    browse: root.showInBrowser,
    save: "contigs.tsv", empty: "No contigs.", none: "No contig matches the filter.",
  });
  drawContigMap($("#contig-map", root), contigs);
  // charts: where the assembly's length sits, and which contigs stand apart in read depth
  const mapFigure = $("#contig-map", root).closest("figure");
  const charts = chartsHost(root, mapFigure);
  if (contigs.length >= 3) {
    charts.append(figure("Cumulative length", cumulativeChart(contigs.map((c) => c.length)),
      "Contigs added from the longest down. A curve that reaches the top at once means few, long contigs; a long shallow tail means many small ones."));
    const withDepth = cov ? contigs.filter((c) => c.coverage > 0) : [];
    if (withDepth.length >= 3) {
      charts.append(figure(wf.coverageLabel ? `${wf.coverageLabel} by contig length` : "Read depth by contig length",
        scatter(withDepth.map((c) => ({ x: c.length, y: c.coverage, cls: c.circular ? "ring" : "",
          title: `${c.name}: ${c.length.toLocaleString()} bp, ${Number(c.coverage).toFixed(0)}×${c.circular ? ", circular" : ""}` })),
        { logX: true, xLabel: "Contig length", yLabel: "Depth", xFmt: shortBp, yFmt: (v) => v + "×", label: "Read depth by contig length" }),
        "Each point is a contig. Small contigs well above the rest are usually plasmids or repeats; ones well below can be contamination."));
    }
  } else charts.hidden = true;
  $("#contig-map", root).closest("figure").querySelector("figcaption").textContent = shapes
    ? "Contigs to scale. Rings are circular (complete) sequences; bars are linear."
    : "The 40 longest contigs, to scale.";
}

/** Circular contigs as rings (circumference ∝ length), linear contigs as bars. */
function drawContigMap(svg, contigs) {
  const NS = "http://www.w3.org/2000/svg";
  const W = 760;
  const PAD = 16;
  const LABEL = 22;
  const max = Math.max(...contigs.map((c) => c.length));
  const maxR = 70;
  const anyRing = contigs.some((c) => c.circular);
  const ringR = (c) => Math.max(6, maxR * Math.sqrt(c.length / max));
  // Lay items out in rows; a row is as tall as its tallest item.
  const rows = [];
  let row = { items: [], width: PAD, height: 0 };
  for (const c of contigs.slice(0, 40)) {
    // every slot is at least as wide as its label (12px monospace ≈ 7.3px/char)
    const labelW = `${c.name} · ${formatBp(c.length).join(" ")}`.length * 7.3 + 10;
    const item = c.circular
      ? { c, kind: "ring", r: ringR(c), w: Math.max(2 * ringR(c) + 24, labelW), h: 2 * ringR(c) + 8 }
      : { c, kind: "bar", len: Math.max(8, (W - 2 * PAD) * (c.length / max)), h: 10 };
    if (item.kind === "bar") item.w = Math.max(item.len, labelW);
    if (row.items.length && row.width + item.w > W - PAD) {
      rows.push(row);
      row = { items: [], width: PAD, height: 0 };
    }
    item.x = row.width;
    row.items.push(item);
    row.width += item.w + 16;
    row.height = Math.max(row.height, item.h);
  }
  if (row.items.length) rows.push(row);

  svg.replaceChildren();
  let y = PAD;
  for (const r of rows) {
    for (const it of r.items) {
      const label = document.createElementNS(NS, "text");
      label.textContent = `${it.c.name} · ${formatBp(it.c.length).join(" ")}`;
      if (it.kind === "ring") {
        const cx = it.x + it.w / 2;
        const cy = y + r.height / 2;
        const circle = document.createElementNS(NS, "circle");
        circle.setAttribute("class", "ring");
        circle.setAttribute("cx", cx);
        circle.setAttribute("cy", cy);
        circle.setAttribute("r", it.r);
        circle.setAttribute("stroke-width", Math.max(3, it.r / 7));
        svg.append(circle);
        label.setAttribute("x", cx);
        label.setAttribute("y", y + r.height + 16);
        label.setAttribute("text-anchor", "middle");
      } else {
        const by = y + (r.height - 10) / 2;
        const rect = document.createElementNS(NS, "rect");
        rect.setAttribute("class", "bar");
        rect.setAttribute("x", it.x);
        rect.setAttribute("y", by);
        rect.setAttribute("width", it.len);
        rect.setAttribute("height", 10);
        rect.setAttribute("rx", 3);
        svg.append(rect);
        label.setAttribute("x", it.x);
        label.setAttribute("y", y + r.height + 16);
      }
      svg.append(label);
    }
    y += r.height + LABEL + (anyRing ? 12 : 6);
  }
  svg.setAttribute("viewBox", `0 0 ${W} ${y + PAD / 2}`);
}

