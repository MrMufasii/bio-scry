// One sample: a strip of its pipeline's steps, an overview, and one pane per step.
import { h, fill, icon, clock, plural, toast, download, STATUS, keyLabel } from "../ui/dom.js";
import { menu, confirm } from "../ui/overlay.js";
import { app } from "../ui/ctx.js";
import * as project from "../core/project.js";
import { missing, cancelQueued, fileSize, hooks } from "../core/runner.js";
import { WORKFLOWS } from "../workflows/index.js";
import { seqFileKind } from "../lib/seqio.js";
import { dataChips, sampleMenu, viewGenome, runPipelines, stopSample, metaFields, choosePipeline } from "./common.js";
import { saveAsPipeline } from "./pipelines.js";
import { isolateHero } from "./isolate-overview.js";
import { freeRoom } from "./project-file.js";
import * as results from "../core/results.js";
import { resultRow } from "./results.js";

export function sampleView(main, r) {
  const s = project.samples.find((x) => x.id === r.id);
  const defs = () => project.stepDefs(s);
  let key = defs().some((d) => d.key === r.key) ? r.key : "overview";

  const name = h("input.sample-name", { value: s.name, "aria-label": "Sample name", spellcheck: false,
    onchange: (e) => { project.renameSample(s, e.target.value); e.target.value = s.name; },
    onkeydown: (e) => { if (e.key === "Enter") e.target.blur(); } });
  const chips = h("span.tags");
  const actions = h("div.toolbar");
  const rail = h("nav.iso-steps", { "aria-label": "Steps" });
  const content = h("div.step-pane");
  fill(main,
    h("div.doc-head", h("div.sample-title", name, chips), actions),
    h("div.sample-body.iso-body", rail, content));
  let railKey = null;
  // the overview: its map and panels stay put (and keep their choice) while the rest is redrawn
  let hero = null, ovRoot = null, lower = null;

  let mountedSlot = null;
  const dyn = h("div.step-notes");
  const next = h("div.step-next");

  function mountContent() {
    if (key === "overview") { mountedSlot = "overview"; return; }
    const def = defs().find((d) => d.key === key);
    const step = project.getStep(s, key);
    mountedSlot = key + ":" + def.wf.id;
    const methods = key === "assemble" ? project.methodsFor(s) : [];
    const head = h("div.step-head",
      h("div", h("h2", def.label), h("p.step-sub", def.wf.sub)),
      methods.length > 1 ? h("div.seg", { role: "group", "aria-label": "Assembly method" }, methods.map((m) =>
        h("button", { type: "button", "aria-pressed": String(m.id === project.methodOf(s)), title: m.note,
          onclick: () => {
            if (["running", "queued"].includes(project.statusOf(s, "assemble"))) return toast("Wait for the assembly to finish.");
            project.setMethod(s, m.id);
          } }, m.label))) : null);
    fill(content, head, next, dyn, step.root);
    content.scrollTop = 0;
    project.prepare(s, key).then(update);
  }

  // --- a file of the sample: Open sends it where it can be looked at, by what it is ------------------
  function fileKind(x) {
    if (s.short.includes(x)) return "short";
    if (s.long.includes(x)) return "long";
    return x === s.reference && seqFileKind(x.name) === "genbank" ? "genbank" : "assembly";
  }
  /** What Open does with a file, or null (nothing shows it). Nothing is read here. */
  function opener(x) {
    const kind = fileKind(x);
    if (kind === "short" || kind === "long") {
      // reads: their Read QC step, where their lengths and qualities are shown
      const qc = defs().find((d) => d.key === "qc-" + kind);
      return qc ? { label: `Open in ${qc.label}`, run: () => app.go(`#/s/${s.id}/${qc.key}`) } : null;
    }
    // a GenBank file goes to the sequence library, as when it is added (app.js addFiles)
    if (kind === "genbank") return { label: "Open in library", run: () => app.addFiles([x]) };
    if (x === project.currentAssembly(s)) return { label: "Open in genome browser", run: () => viewGenome(s) };
    return { label: "Open in genome browser", run: () => hooks.openBrowser([x]) };
  }
  function fileMenu(at, x) {
    const open = opener(x);
    const tools = project.toolsTaking([fileKind(x)]).map((id) => WORKFLOWS.find((w) => w.id === id && !w.mount)).filter(Boolean);
    menu(at, [
      open ? { label: open.label, key: "enter", run: open.run } : { label: "Open", disabled: true, run() {} },
      tools.length ? "-" : null,
      ...tools.map((w) => ({ label: `Use in ${w.name}`, title: x.name, run: () => globalThis.bioOpenWith(w.id, [x]) })),
      "-",
      { label: "Download", run: () => download(x.name, x) },
    ]);
  }
  function fileItem(x) {
    const open = () => opener(x)?.run();
    return h("li.file-item", { tabIndex: 0, title: opener(x) ? `${opener(x).label} (double-click)` : x.name,
      ondblclick: open,
      oncontextmenu: (e) => { e.preventDefault(); fileMenu({ x: e.clientX, y: e.clientY }, x); },
      onkeydown: (e) => {
        if (e.key === "Enter") { e.preventDefault(); open(); }
        else if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) {
          e.preventDefault();
          const r = e.currentTarget.getBoundingClientRect();
          fileMenu({ x: r.left + 24, y: r.bottom }, x);
        } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          e.preventDefault();
          (e.key === "ArrowDown" ? e.currentTarget.nextElementSibling : e.currentTarget.previousElementSibling)?.focus();
        }
      } },
    h("span.mono", x.name), h("span.size", fileSize(x.size)),
    project.isKept(s, x) ? null : h("span.size.warn", "not kept"));
  }

  /** What this sample keeps in the project, and the choice to keep its source files too. */
  function keepRow(files) {
    const cost = project.keepCost(s);
    const kept = files.filter((x) => project.isKept(s, x));
    const bytes = kept.reduce((a, x) => a + x.size, 0);
    const box = h("input", { type: "checkbox", checked: !!s.keep, onchange: async () => {
      const on = box.checked;
      if (on && cost.bytes) {
        // say so before it would pass the room the browser gives this site
        const room = await freeRoom();
        if (room != null && cost.bytes > room) {
          box.checked = false;
          return toast(`Keeping a copy needs ${fileSize(cost.bytes)}, and this browser has about ${fileSize(room)} free for this site. Free some space first.`);
        }
        const ok = await confirm({ title: "Keep a copy of the source files?", action: "Keep a copy",
          text: `${plural(cost.files, "file")} over the size limit, ${fileSize(cost.bytes)} in all, are copied into this project's storage in this browser. They then travel with a saved project file. The limit is in Preferences.` });
        if (!ok) { box.checked = false; return; }
      }
      await project.setKeepFiles(s, on);
      app.refreshStorage?.();
      update();
    } });
    return h("div.keep-choice",
      h("p.muted", `Kept in this project: ${kept.length} of ${plural(files.length, "file")}, ${fileSize(bytes)}.`
        + (s.dropped.length ? ` ${plural(s.dropped.length, "file")} not kept: ${s.dropped.map((d) => d.name).join(", ")}.` : "")),
      h("label.check-row", box, h("div", h("span.label", "Keep a copy of the source files"),
        h("p.hint", cost.bytes ? `Adds ${fileSize(cost.bytes)} here, so a saved project file carries ${cost.files === 1 ? "it" : "them"} too.`
          : "Every file of this sample is already small enough to keep."))));
  }

  function overview() {
    const f = s.facts;
    const card = (k, label, value, sub) => {
      const def = defs().find((d) => d.key === k);
      const st = def ? project.statusOf(s, k) : "";
      return h("a.fact", { href: def ? `#/s/${s.id}/${k}` : null, "data-st": st },
        h("span.fact-label", label, def ? h("span.dot", { "data-st": st }) : null),
        value ? h("span.fact-value", value) : h("span.fact-value.none", st === "running" ? "Running…" : st === "queued" ? "Queued" : st === "failed" ? "Failed" : st === "skipped" ? "Skipped" : "Not run yet"),
        h("span.fact-sub", sub || (st === "skipped" ? s.skipped[k] : "")));
    };
    const qcKey = defs().find((d) => d.key.startsWith("qc-"))?.key;
    const cards = [];
    if (qcKey) {
      const qcDone = project.statusOf(s, qcKey) === "done";
      cards.push(card(qcKey, "Species", f.species ? h("i", f.species.name) : qcDone && h("span.unknown", "Not checked"),
        f.species ? (f.species.mixed ? "Possible contamination: " + f.species.flags.join(", ") : `${f.species.share.toFixed(0)}% of identified k-mers`)
          : qcDone ? h("button.link", { type: "button", onclick: (e) => { e.preventDefault(); app.go("#/data"); } }, "Install the species database to identify it") : ""));
    }
    // (genome size, completeness, resistance and plasmids are the tiles at the top)
    cards.push(card("annotate", "Genes", f.annotation && f.annotation.cds.toLocaleString(),
      f.annotation ? `${f.annotation.trna} tRNA · ${f.annotation.rrna} rRNA` : ""));
    if (f.amr) cards.push(card("amr", "Drug classes", f.amr.classes.length ? String(f.amr.classes.length) : "None",
      [f.amr.classes.slice(0, 6).join(", "), f.amr.virulence ? plural(f.amr.virulence, "virulence gene") : ""].filter(Boolean).join(" · ")));
    if (f.notes?.plasmids) cards.push(card("plasmids", "Plasmids", f.plasmids && f.plasmids.text, f.notes.plasmids));

    const todo = defs().filter((d) => !["done", "running", "queued"].includes(project.statusOf(s, d.key)) && !project.isOff(s, d.key));
    const off = defs().filter((d) => project.isOff(s, d.key) && project.statusOf(s, d.key) !== "done");
    const pipe = project.pipelineOf(s);
    const ownPipe = !!(s.pipelineId && project.pipelineById(s.pipelineId));
    const files = [...s.short, ...s.long, ...(s.assembly ? [s.assembly] : []), ...(s.reference ? [s.reference] : [])];
    const runBox = h("div.run-box",
      h("div", h("h3", s.pipeline ? "Pipeline running" : todo.length ? "Run the pipeline" : "All steps are done"),
        h("p", s.pipeline ? "Steps run one after another. Progress and the log are in Activity; you can keep working in other tabs."
          : todo.length ? `Runs ${todo.length === 1 ? "one step" : todo.length + " steps"}: ${todo.map((d) => d.label).join(", ")}. Each uses the result of the one before.`
            : "Open a step to see its results and downloads."),
        h("p.pipe-line", "Pipeline: ", h("a", { href: "#/pipelines", title: pipe.note || null }, pipe.name), ownPipe ? "" : " (the project's default)", " · ",
          h("button.link", { type: "button", disabled: project.isBusy(s), onclick: () => choosePipeline([s]) }, "Change"), " · ",
          h("button.link", { type: "button", title: "A new pipeline from this sample's steps, assembler and settings, to use for other samples", onclick: () => saveAsPipeline(s) }, "Save as a pipeline…")),
        off.length && !s.pipeline ? h("p.need", `Off in this pipeline: ${off.map((d) => d.label).join(", ")}.`) : null),
      s.pipeline ? h("button.btn.big", { type: "button", onclick: () => stopSample(s) }, icon("stop"), "Stop")
        : todo.length ? h("button.btn.primary.big", { type: "button", disabled: missing.length > 0, title: keyLabel("mod+enter"),
          onclick: () => project.runPipeline(s) }, icon("play"), "Run pipeline") : null);
    const notes = h("textarea", { rows: 3, placeholder: "Strain, source, date, anything worth keeping with this sample", value: s.notes || "",
      onchange: () => project.setNotes(s, notes.value.trim()) });
    const runs = [...(s.history || [])].reverse();
    const when = (t) => new Date(t).toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
    const sums = files.filter((x) => project.checksumOf(s, x)).length;
    // the saved results this sample is part of (a tree, a comparison, a tool run on its files)
    const used = results.usedIn(results.list, s.id);
    const usedIn = h("div.files.used-in", h("h3", "Used in", used.length ? h("small", ` ${used.length}`) : null),
      used.length ? h("ul.used-list", used.map(resultRow))
        : h("p.muted", "Results made from this sample's files with a tool, or in Compare samples, are listed here."));
    hero ||= isolateHero(s);
    if (!ovRoot) { lower = h("div.overview.iso-lower"); ovRoot = h("div.iso-overview", hero.el, lower); }
    if (!content.contains(ovRoot)) fill(content, ovRoot);
    hero.update();
    const pane = h("div.iso-lower-in", runBox, h("div.facts.iso-facts", cards), usedIn,
      h("div.overview-cols",
        h("div.files", h("h3", "Files"), h("ul", { "aria-label": "Files (double-click or Enter opens one; right-click for more)" }, files.map(fileItem),
          s.dropped.map((x) => h("li.gone", h("span.mono", x.name), h("span.size", "too large to keep: add it again to re-run its steps")))),
        h("button.link", { type: "button", onclick: () => app.chooseFiles(s) }, "Add files to this sample"),
        files.length ? keepRow(files) : null),
        h("div.files", h("h3", "Details"), metaFields(s), h("h3", "Notes"), notes)),
      h("div.files.runs", h("h3", "Runs", runs.length ? h("small", ` ${runs.length}`) : null),
        runs.length ? h("div.table-wrap", h("table.contigs.run-log",
          h("thead", h("tr", h("th", "When"), h("th", "Step"), h("th", "Program"), h("th.num", "Time"), h("th", "Result"))),
          h("tbody", runs.slice(0, 50).map((r) => h("tr", { class: r.ok ? "" : "flag" },
            h("td", when(r.at)), h("td", h("a", { href: `#/s/${s.id}/${r.key}` }, r.label)), h("td", r.tool),
            h("td.num", clock(r.seconds)), h("td", r.ok ? "done" : r.stopped ? "stopped" : "failed"))))))
          : h("p.muted", "Every run of a step is recorded here from now on, with its settings: the report lists them, so a result can be traced to the run and the files that made it."),
        files.length ? h("p.muted", sums === files.length ? `SHA-256 checksums of the ${plural(files.length, "file")} are in the report.` : `Working out checksums (${sums} of ${files.length})…`) : null));
    if (lower.contains(document.activeElement) && /^(TEXTAREA|INPUT)$/.test(document.activeElement.tagName)) return; // typing notes or details
    fill(lower, pane);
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
    if (!project.samples.includes(s)) return;
    const ds = defs();
    if (key !== "overview" && !ds.some((d) => d.key === key)) return app.go(`#/s/${s.id}`);
    if (document.activeElement !== name) name.value = s.name;
    fill(chips, dataChips(s));
    fill(actions,
      h("button.btn.quiet", { type: "button", title: "More", "aria-label": "More actions", onclick: (e) => menu(e.currentTarget, [...sampleMenu([s]).slice(1),
        "-", { label: "Save as a pipeline…", run: () => saveAsPipeline(s) }]) }, icon("more")),
      project.currentAssembly(s) ? h("button.btn", { type: "button", title: "The assembly, with its annotation if there is one",
        onclick: () => viewGenome(s) }, icon("browser"), "View genome") : null,
      h("button.btn", { type: "button", title: "This sample's results as one document, to save or print", onclick: () => app.openReport([s]) }, icon("report"), "Report"),
      h("button.btn", { type: "button", onclick: () => app.chooseFiles(s) }, icon("plus"), "Add files"),
      s.pipeline ? h("button.btn", { type: "button", onclick: () => stopSample(s) }, icon("stop"), "Stop pipeline")
        : h("button.btn.primary", { type: "button", disabled: missing.length > 0, onclick: () => project.runPipeline(s) }, icon("play"), "Run pipeline"));

    const pipeName = `Pipeline: ${project.pipelineOf(s).name}`;
    fill(rail,
      h("a.iso-step", { href: `#/s/${s.id}`, "aria-current": key === "overview" ? "page" : null },
        h("span.iso-step-label", "Overview"), h("span.iso-step-sub", { title: pipeName }, pipeName)),
      ...ds.map((d) => {
        const st = project.statusOf(s, d.key);
        const step = project.peekStep(s, d.key);
        const sub = st === "running" ? `${step.stage || "starting"} · ${clock(step.seconds)}`
          : st === "skipped" ? s.skipped[d.key]
            : st === "done" ? (s.facts.notes?.[d.key] || "Done")
              : (st === "ready" || st === "waiting") && project.isOff(s, d.key) ? "Off in this pipeline" : st === "ready" ? ""
              : st === "failed" && step.stopped ? "Stopped" : STATUS[st];
        return h("a.iso-step", { href: `#/s/${s.id}/${d.key}`, "aria-current": key === d.key ? "page" : null, "data-st": st, title: sub ? `${d.label}: ${sub}` : d.label },
          h("span.iso-step-label", h("span.iso-step-name", d.label), h("span.dot", { "data-st": st, "aria-label": STATUS[st] || st })),
          h("span.iso-step-sub", sub || "\u00a0"));
      }));
    if (railKey !== key) {
      railKey = key;
      // (the open step in view, when the strip scrolls sideways)
      const on = rail.querySelector('[aria-current="page"]');
      if (on && rail.scrollWidth > rail.clientWidth) rail.scrollLeft = Math.max(0, on.offsetLeft - rail.clientWidth / 2 + on.offsetWidth / 2);
    }

    if (key === "overview") { mountedSlot = "overview"; overview(); return; }
    const def = ds.find((d) => d.key === key);
    if (mountedSlot !== key + ":" + def.wf.id) { mountContent(); return; }
    const step = project.getStep(s, key);
    const st = project.statusOf(s, key);
    const wait = project.waitingOn(s, key);
    content.classList.toggle("is-waiting", !!wait && !step.outputs);
    const notes = [];
    const pickReference = () => {
      const input = h("input", { type: "file", accept: ".fasta,.fa,.fna,.fas,.fsa,.gb,.gbk,.gbff,.fasta.gz,.fa.gz,.fna.gz",
        onchange: () => { if (input.files[0]) project.setReference(s, input.files[0]); } });
      input.click();
    };
    if (wait === "Needs a reference genome") {
      notes.push(h("div.callout",
        h("div", h("strong", "Add the reference genome."), " The reads are mapped to it and the consensus becomes this sample's assembly. Use a close relative: sequence the reference lacks is not recovered."),
        h("button.btn.primary", { type: "button", onclick: pickReference }, "Choose reference…")));
    } else if (wait) {
      const hasReads = s.short.length || s.long.length;
      notes.push(h("div.callout",
        h("div", h("strong", wait + "."), " ", hasReads ? "Run the assembly first; this step then uses its result." : "Add an assembly (FASTA) or reads to this sample."),
        hasReads ? h("a.btn", { href: `#/s/${s.id}/assemble` }, "Go to Assembly") : h("button.btn", { type: "button", onclick: () => app.chooseFiles(s) }, "Add files")));
    } else if (st === "stale") {
      notes.push(h("div.callout", h("div", h("strong", "Out of date."), project.settingsStale(s, key)
        ? (step.ranUnder.id === project.pipelineOf(s).id ? ` Made under the pipeline "${step.ranUnder.name}", whose settings for this step have changed since.`
          : ` Made under the pipeline "${step.ranUnder.name}". This sample now runs "${project.pipelineOf(s).name}", which has other settings for this step.`)
        : " An earlier step was run again since this result was made."),
        h("button.btn", { type: "button", onclick: () => project.runStep(s, key) }, "Run again")));
    } else if (st === "skipped") {
      notes.push(h("div.callout", h("div", h("strong", "Skipped by the pipeline."), " ", s.skipped[key] + ".")));
    } else if (st === "queued") {
      notes.push(h("div.callout", h("div", h("strong", "Queued."), " Starts when the run before it finishes."),
        h("button.btn", { type: "button", onclick: () => cancelQueued(step) }, "Take out of the queue")));
    }
    if ((key === "assemble" || key === "polish") && !wait && st !== "running") {
      const kinds = ["short", "long"].filter((k) => s[k].length && project.usesCleanedReads(s, k));
      if (kinds.length) notes.push(h("p.using", `Using the cleaned ${kinds.join(" and ")} reads from Read QC.`));
    }
    if (key === "assemble" && project.methodOf(s) === "ref-asm" && s.reference && st !== "running" && st !== "queued") {
      notes.push(h("p.using", `Reference: ${s.reference.name}. `, h("button.link", { type: "button", onclick: pickReference }, "Change")));
    }
    fill(dyn, ...notes);

    const i = ds.findIndex((d) => d.key === key);
    const nx = st === "done" ? ds.slice(i + 1).find((d) => project.statusOf(s, d.key) !== "done") : null;
    const rest = ds.filter((d) => !["done", "running", "queued"].includes(project.statusOf(s, d.key)) && !project.isOff(s, d.key));
    fill(next, ...(st !== "done" ? [] : [
      h("span.done-mark", h("span.dot", { "data-st": "done" }), `Done in ${clock(step.seconds)}`),
      nx ? h("a.btn.primary", { href: `#/s/${s.id}/${nx.key}` }, `Next: ${nx.label}`, icon("arrow"))
        : h("a.btn.primary", { href: `#/s/${s.id}` }, "Back to overview"),
      rest.length > 1 && !s.pipeline ? h("button.btn", { type: "button", onclick: () => project.runPipeline(s) },
        `Run the remaining ${rest.length} steps`) : null,
    ]));
  }
  update();
  return {
    update,
    navigate(route) { key = route.key; update(); },
    primary() {
      if (key === "overview") return runPipelines([s]);
      const st = project.statusOf(s, key);
      if (st === "running" || st === "queued") return;
      project.runStep(s, key).then((res) => { if (res.blocked) toast(res.blocked); });
    },
    primaryLabel: () => (key === "overview" ? null : `Run ${defs().find((d) => d.key === key)?.label || "this step"}`),
    key(e) {
      // j / k (or alt+arrows) walk the steps
      const order = ["overview", ...defs().map((d) => d.key)];
      const d = e.key === "j" || (e.altKey && e.key === "ArrowDown") ? 1 : e.key === "k" || (e.altKey && e.key === "ArrowUp") ? -1 : 0;
      if (!d) return;
      e.preventDefault();
      const to = order[Math.max(0, Math.min(order.length - 1, order.indexOf(key) + d))];
      app.openSample(s, to);
    },
  };
}
