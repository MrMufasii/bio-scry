// The pipeline board: every sample against every step, so a batch can be started,
// watched and picked up where it stopped from one place.
import { h, fill, icon, clock, plural, toast, STATUS } from "../ui/dom.js";
import { app } from "../ui/ctx.js";
import * as project from "../core/project.js";
import { missing } from "../core/runner.js";
import { menu } from "../ui/overlay.js";
import { runPipelines, stopSample, sampleDot, dataText, sampleMenu, choosePipeline, pipelineText } from "./common.js";

/** The board's columns: [id, label, the step keys that fall in it]. */
const COLUMNS = [
  ["qc", "Read QC", ["qc-short", "qc-long"]],
  ["assemble", "Assembly", ["assemble"]],
  ["polish", "Polish", ["polish"]],
  ["quality", "Quality", ["quality"]],
  ["annotate", "Annotation", ["annotate"]],
  ["amr", "Resistance", ["amr"]],
  ["plasmids", "Plasmids", ["plasmids"]],
];
const RUNNABLE = new Set(["ready", "stale", "failed", "skipped"]);

/** A pipeline as a row of linked steps (used on the board's legend and the sample page). */
export function flow(s, { compact = false } = {}) {
  const defs = project.stepDefs(s);
  const node = (d) => {
    const st = project.statusOf(s, d.key);
    const step = project.peekStep(s, d.key);
    const off = project.isOff(s, d.key) && st !== "done";
    const sub = st === "running" ? `${step.stage || "starting"} · ${clock(step.seconds)}`
      : st === "done" ? clock(step.seconds)
        : st === "skipped" ? s.skipped[d.key] : st === "waiting" ? project.waitingOn(s, d.key) || STATUS[st]
          : st === "failed" && step?.stopped ? "Stopped" : off ? "Off in this pipeline" : STATUS[st] || "";
    return h("a.flow-node", { href: `#/s/${s.id}/${d.key}`, "data-st": st, "data-off": off ? "" : null, title: `${d.label}: ${sub || STATUS[st] || st}` },
      h("span.dot", { "data-st": st }), h("span.flow-label", d.label), compact ? null : h("span.flow-sub", sub));
  };
  const group = (keys) => defs.filter((d) => keys.includes(d.key));
  const files = [...s.short, ...s.long];
  const input = h("div.flow-node.flow-input", h("span.flow-label", files.length ? "Reads" : "Assembly"),
    compact ? null : h("span.flow-sub", dataText(s) || "no files"));
  const cols = [[input], group(["qc-short", "qc-long"]).map(node), group(["assemble"]).map(node), group(["polish"]).map(node),
    group(["quality", "annotate", "amr", "plasmids"]).map(node)].filter((c) => c.length);
  return h("div.flow" + (compact ? ".compact" : ""), { role: "group", "aria-label": "Pipeline" },
    cols.flatMap((c, i) => [i ? h("span.flow-link", { "aria-hidden": "true" }) : null, h("div.flow-col" + (c.length > 2 ? ".fan" : ""), c)]));
}

export function pipelineView(main) {
  const sub = h("p.step-sub");
  const actions = h("div.toolbar");
  const body = h("div.board-wrap");
  fill(main, h("div.doc-head", h("div", h("h1", "Pipeline"), sub), actions), body);

  function runColumn(keys, label) {
    if (missing.length) return toast("This browser can't run the tools.");
    let n = 0;
    for (const s of project.samples) {
      for (const d of project.stepDefs(s)) {
        if (!keys.includes(d.key) || !RUNNABLE.has(project.statusOf(s, d.key)) || project.waitingOn(s, d.key)) continue;
        project.runStep(s, d.key);
        n++;
      }
    }
    toast(n ? `Queued ${label} for ${plural(n, "sample")}` : `No sample is ready for ${label}`);
  }

  function update() {
    const list = project.samples;
    const states = list.map((s) => project.stepDefs(s).filter((d) => !project.isOff(s, d.key)).map((d) => project.statusOf(s, d.key))); // steps turned off do not count
    const complete = states.filter((sts) => sts.length && sts.every((x) => x === "done")).length;
    const partial = states.filter((sts) => sts.includes("skipped")).length;
    const seconds = list.reduce((a, s) => a + project.stepDefs(s).reduce((b, d) => { const st = project.peekStep(s, d.key); return b + (st?.state === "done" ? st.seconds || 0 : 0); }, 0), 0);
    const running = list.filter(project.isBusy).length;
    const todo = list.filter((s) => !s.pipeline && project.stepDefs(s).some((d) => !["done", "running", "queued"].includes(project.statusOf(s, d.key)) && !project.isOff(s, d.key)));
    const def = project.defaultPipeline();
    fill(sub, list.length ? [`${complete} of ${plural(list.length, "sample")} complete`, partial ? ` · ${partial} with skipped steps` : "", running ? ` · ${running} running or queued` : "", seconds ? ` · ${clock(seconds)} of computing so far` : "",
      ` · default pipeline: `, h("a", { href: "#/pipelines" }, def.name), "."] : "Each sample's steps, side by side.");
    fill(actions,
      h("a.btn", { href: "#/pipelines", title: "The steps, assembler and settings each pipeline uses" }, "Pipelines"),
      running ? h("button.btn", { type: "button", onclick: () => list.forEach(stopSample) }, icon("stop"), "Stop all") : null,
      h("button.btn.primary", { type: "button", disabled: !todo.length || missing.length > 0, onclick: () => runPipelines(todo) }, icon("play"),
        todo.length && todo.length < list.length ? `Run ${plural(todo.length, "unfinished sample")}` : "Run all pipelines"));
    if (!list.length) {
      return fill(body, h("div.blank", h("h2", "No samples yet"),
        h("p", "Add reads or assemblies and each becomes a row here, with a column for every step of the pipeline."),
        h("button.btn.primary", { type: "button", onclick: () => app.chooseFiles() }, icon("plus"), "Add files")));
    }
    const used = COLUMNS.filter(([, , keys]) => list.some((s) => project.stepDefs(s).some((d) => keys.includes(d.key))));
    const cell = (s, keys) => {
      const defs = project.stepDefs(s).filter((d) => keys.includes(d.key));
      if (!defs.length) return h("td.board-none", { title: "Not part of this sample's pipeline" }, "–");
      return h("td", defs.map((d) => {
        const st = project.statusOf(s, d.key);
        const step = project.peekStep(s, d.key);
        const off = project.isOff(s, d.key) && st !== "done";
        const text = st === "running" ? clock(step.seconds) : st === "done" ? clock(step.seconds) : st === "failed" && step?.stopped ? "stopped"
          : off ? "off" : st === "waiting" ? "waiting" : st === "ready" ? "to run" : (STATUS[st] || st).toLowerCase();
        const why = st === "skipped" ? s.skipped[d.key] : st === "waiting" ? project.waitingOn(s, d.key) : st === "done" ? s.facts.notes?.[d.key] : st === "running" ? step.stage : "";
        return h("a.board-cell", { href: `#/s/${s.id}/${d.key}`, "data-st": st, "data-off": off ? "" : null, title: [d.label, why].filter(Boolean).join(": ") },
          h("span.dot", { "data-st": st }), h("span", text), defs.length > 1 ? h("small", d.key === "qc-short" ? "short" : "long") : null);
      }));
    };
    fill(body, h("table.board",
      h("thead", h("tr", h("th", "Sample"), used.map(([, label, keys]) => {
        const n = list.reduce((a, s) => a + project.stepDefs(s).filter((d) => keys.includes(d.key) && RUNNABLE.has(project.statusOf(s, d.key)) && !project.waitingOn(s, d.key)).length, 0);
        return h("th", h("span", label), n ? h("button.link", { type: "button", title: `Run ${label} for the ${plural(n, "sample")} ready for it`, onclick: () => runColumn(keys, label) }, `Run ${n}`) : null);
      }), h("th.board-act"))),
      h("tbody", list.map((s) => h("tr", { oncontextmenu: (e) => { e.preventDefault(); menu({ x: e.clientX, y: e.clientY }, sampleMenu([s])); } },
        h("th", h("a", { href: `#/s/${s.id}` }, sampleDot(s), h("span.board-name", s.name)), h("small", [s.meta?.group, dataText(s)].filter(Boolean).join(" · "),
          // a sample with a pipeline of its own says which (click to change)
          pipelineText(s) ? h("button.tag.pipe-tag", { type: "button", title: `Pipeline: ${pipelineText(s)}. Click to change`, disabled: project.isBusy(s), onclick: () => choosePipeline([s]) }, pipelineText(s)) : null)),
        used.map(([, , keys]) => cell(s, keys)),
        h("td.board-act", s.pipeline || project.isBusy(s)
          ? h("button.btn.quiet", { type: "button", title: `Stop ${s.name}`, "aria-label": `Stop ${s.name}`, onclick: () => stopSample(s) }, icon("stop"))
          : h("button.btn.quiet", { type: "button", title: `Run the pipeline for ${s.name}`, "aria-label": `Run the pipeline for ${s.name}`, disabled: missing.length > 0,
            onclick: () => runPipelines([s]) }, icon("play"))))))),
    h("p.muted.board-key", "A step takes its input from the one before it: reads are cleaned, assembled, then the assembly is checked, annotated and screened. Click a cell to open that step."));
  }
  update();
  return { update, primary: () => runPipelines(project.samples), primaryLabel: () => "Run all pipelines" };
}
