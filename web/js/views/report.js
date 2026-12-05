// The report tab: the report of one sample, or of several, as it will be saved or printed.
import { h, fill, icon, download, toast, plural } from "../ui/dom.js";
import { app } from "../ui/ctx.js";
import * as project from "../core/project.js";
import { buildReport, reportName } from "../core/report.js";

/** The samples a project report covers: the ones chosen (app.reportScope, ids), else all. */
function scopeOf(r) {
  if (r.id) return project.samples.filter((s) => s.id === r.id);
  const list = app.reportScope ? project.samples.filter((s) => app.reportScope.includes(s.id)) : [];
  if (app.reportScope && !list.length) app.reportScope = null; // (removed since)
  return list.length ? list : project.samples;
}
const hasResults = (s) => project.stepDefs(s).some((d) => project.statusOf(s, d.key) === "done") || !!project.currentAssembly(s);
const signature = (list) => list.map((s) => [s.id, s.name, s.notes, s.method, ...project.stepDefs(s).map((d) => {
  const st = project.peekStep(s, d.key);
  return d.key + ":" + (st?.state || "") + (st?.seconds ?? "");
})].join("|")).join("\n") + "\n" + Object.entries(app.reportTools()).map(([k, st]) => k + ":" + (st ? st.startedAt + "/" + st.seconds + "/" + Object.keys(st.outputs).length : "")).join("|")
  + "\n" + list.map((s) => Object.keys(s.checksums || {}).length + ":" + (s.history || []).length).join("|");

export function reportView(main, route) {
  let r = route, html = "", shown = null, building = false;
  const title = h("h1");
  const sub = h("p.step-sub");
  const actions = h("div.toolbar");
  const frame = h("iframe.report-frame", { title: "Report", sandbox: "allow-same-origin allow-modals" });
  const blank = h("div.blank", { hidden: true });
  fill(main, h("div.report-bar", h("div", title, sub), actions), frame, blank);

  async function update() {
    const all = scopeOf(r);
    const list = all.filter(hasResults);
    const one = r.id ? all[0] : null;
    fill(title, one ? `${one.name}: report` : "Project report");
    fill(sub, one ? "Everything this sample's steps found, with the methods and references."
      : [`${plural(list.length, "sample")} with results`, all.length > list.length ? `, ${all.length - list.length} without left out` : "",
        app.reportScope ? [". ", h("button.link", { type: "button", onclick: () => { app.reportScope = null; update(); } }, `Report on all ${project.samples.length}`)] : "."]);
    fill(actions,
      h("button.btn", { type: "button", disabled: !list.length, title: "One file with everything in it: open it in any browser, send it, archive it",
        onclick: () => html && download(reportName(list), new Blob([html], { type: "text/html" })) }, icon("download"), "Save as HTML"),
      h("button.btn.primary", { type: "button", disabled: !list.length, title: "Print it, or choose “Save as PDF” in the print dialog",
        onclick: () => { try { frame.contentWindow.focus(); frame.contentWindow.print(); } catch (err) { toast(String(err.message || err)); } } }, "Print or save as PDF"));
    frame.hidden = !list.length;
    blank.hidden = !!list.length;
    if (!list.length) {
      shown = null;
      fill(blank, h("h2", "Nothing to report yet"),
        h("p", one ? "Run this sample's pipeline, or one of its steps, and the report fills in." : "Run a pipeline and the report fills in: reads, assembly, quality, annotation, resistance genes and plasmids, with the methods and references."),
        h("button.btn", { type: "button", onclick: () => app.go(one ? `#/s/${one.id}` : "#/") }, one ? "Open the sample" : "Go to the samples"));
      return;
    }
    const sig = signature(list);
    if (sig === shown || building || list.some(project.isBusy)) return;
    building = true;
    try {
      html = await buildReport(list, { tools: app.reportTools() });
      shown = sig;
      const top = frame.contentWindow?.scrollY || 0;
      frame.srcdoc = html;
      frame.onload = () => frame.contentWindow.scrollTo(0, top);
    } catch (err) {
      console.error(err);
      toast("The report could not be made: " + String(err.message || err));
    } finally { building = false; }
  }
  update();
  return { update, navigate(next) { r = next; shown = null; update(); } };
}
