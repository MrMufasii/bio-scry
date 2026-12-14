// The simpler tabs: one tool on its own, the genome browser, databases, licences.
import { $, h, fill, download } from "../ui/dom.js";
import { app } from "../ui/ctx.js";
import { BRAND } from "../core/brand.js";
import { WORKFLOWS } from "../workflows/index.js";
import { genomeBrowser } from "../browser/genome-browser.js";
import * as datastore from "../engine/datastore.js";
import { qc } from "../workflows/qc.js";
import { setupData } from "../core/runner.js";
import * as databases from "../core/databases.js";

const TOOLS = WORKFLOWS.filter((w) => !w.mount);
export const browserHost = h("div.browser-host");

export function toolView(main, r) {
  // (a finished run moves to a result tab of its own; the page then shows the tool's fresh form)
  let step = app.toolStep(r.id);
  fill(main, step.root);
  const update = () => { const now = app.toolStep(r.id); if (now !== step) { step = now; fill(main, step.root); } };
  return { update, shown: update, primary: () => step.submit(), primaryLabel: () => `Run ${step.wf.name}` };
}

export function browserView(main) {
  genomeBrowser.mount(browserHost);
  fill(main, browserHost);
  return {};
}

export function dataView(main) {
  const usage = h("p.muted", "Checking storage…");
  const list = h("div.data-list");
  fill(main, h("div.doc-head", h("div", h("h1", "Databases & storage"),
    h("p.step-sub", "Some tools need a reference database. Each is downloaded once and kept in this browser's storage on this computer; nothing is uploaded."))),
  usage, databases.card(h, { title: "All of them at once" }), list);
  const showUsage = () => datastore.quota().then(({ quota, usage: used }) => {
    usage.textContent = quota ? `Using ${(used / 1e9).toFixed(1)} GB of the ${(quota / 1e9).toFixed(0)} GB this browser allows.` : "";
  }, () => { usage.textContent = ""; });
  showUsage();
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
  return { shown: showUsage };
}

export function aboutView(main) {
  const body = h("div");
  const search = h("input", { type: "search", placeholder: "Find a tool, licence or author", "aria-label": "Filter" });
  let refsText = "";
  fill(main, h("div.about",
    h("div.doc-head", h("h1", "Licences & references")),
    h("div.about-intro",
      BRAND.notice ? h("p.about-notice", h("b", BRAND.notice[0] + ". "), BRAND.notice[1]) : null,
      h("p", BRAND.name + " runs established open-source bioinformatics tools, compiled to WebAssembly, inside this browser. Each tool keeps its own licence and authors. The app adds the interface and the glue between tools; it does not change their methods."),
      h("p", "If you publish results, cite the tools that produced them, with the versions listed here. The citation each author asks for is given with its tool."),
      h("p.about-links",
        globalThis.BENCHTOP_CONFIG?.sourceUrl ? h("a", { href: globalThis.BENCHTOP_CONFIG.sourceUrl, target: "_blank", rel: "noopener" }, "Source code, build scripts and patches") : null,
        globalThis.BENCHTOP_CONFIG?.legal ? [h("a", { href: "/app-privacy" }, "Privacy"), h("a", { href: "/app-terms" }, "Terms of use")] : null)),
    h("div.about-tools", search,
      h("button.btn.quiet", { type: "button", onclick: () => download(BRAND.slug + "-references.txt", refsText) }, "Download the reference list")),
    body));
  import("../core/credits.js").then(({ CREDITS, DATABASES = [], NOTES = [] }) => {
    const doi = (c) => (c.doi ? h("a", { href: "https://doi.org/" + c.doi, target: "_blank", rel: "noopener" }, "doi:" + c.doi) : null);
    const entry = (c, isDb) => h("div.credit", { "data-text": JSON.stringify(c).toLowerCase() },
      h("div", h("div.credit-name", c.name, c.version ? h("small", String(c.version)) : null),
        h("div.credit-lic",
          c.licence ? (c.licenceUrl ? h("a", { href: c.licenceUrl, target: "_blank", rel: "noopener" }, c.licence) : h("span", c.licence))
            : h("span.warn", "licence to be confirmed"),
          c.modified ? h("span.tag", { title: c.changes || "" }, "patched") : null,
          c.verify ? h("span.tag.unsure", { title: typeof c.verify === "string" ? c.verify : "" }, "to be confirmed") : null,
          c.termsUrl ? h("a", { href: c.termsUrl, target: "_blank", rel: "noopener" }, "terms") : null,
          c.source ? h("a", { href: c.source, target: "_blank", rel: "noopener" }, "source") : null)),
      h("div.credit-body",
        h("div.role", c.role || c.use || ""),
        isDb && c.terms ? h("div.terms", c.terms) : null,
        c.licenceNote ? h("div.changes", c.licenceNote) : null,
        c.note ? h("div.changes", c.note) : null,
        typeof c.verify === "string" ? h("div.changes.unsure", "Not yet confirmed: " + c.verify) : null,
        c.bundled?.length ? h("div.changes", "Includes: ", c.bundled.map((b) => (typeof b === "string" ? b : `${b.name}${b.version ? " " + b.version : ""}${b.licence ? " (" + b.licence + ")" : ""}`)).join("; ")) : null,
        c.modified && c.changes ? h("div.changes", "Changes in this build: " + c.changes) : null,
        (c.cite || []).map((r) => h("div.ref", r.text, r.doi ? " " : "", doi(r), r.note ? h("small", " " + r.note) : null))));
    const groups = new Map();
    for (const c of CREDITS) { if (!groups.has(c.group)) groups.set(c.group, []); groups.get(c.group).push(c); }
    fill(body,
      NOTES.length ? [h("h2", "What to know before you use or share results"), h("div.about-notes", NOTES.map((n) => (typeof n === "string" ? h("p", n)
        : h("section", n.title ? h("h3", n.title) : null, h("p", n.text || ""),
          typeof n.verify === "string" ? h("p.unsure", "Not yet confirmed: " + n.verify) : null,
          n.links?.length ? h("p.note-links", n.links.map((l) => h("a", { href: l.url || l.href || l, target: "_blank", rel: "noopener" }, l.label || l.text || l.url || l))) : null))))] : null,
      [...groups].flatMap(([g, list]) => [h("h2", g), h("div.credit-list", list.map((c) => entry(c, false)))]),
      DATABASES.length ? [h("h2", "Reference data"), h("div.credit-list", DATABASES.map((c) => entry(c, true)))] : null);
    refsText = [...CREDITS, ...DATABASES].flatMap((c) => (c.cite || []).map((r) =>
      `${c.name}${c.version ? " " + c.version : ""}: ${r.text}${r.doi ? " https://doi.org/" + r.doi : ""}`)).join("\n") + "\n";
    search.oninput = () => {
      const q = search.value.trim().toLowerCase();
      for (const el of body.querySelectorAll(".credit")) el.hidden = !!q && !el.dataset.text.includes(q);
    };
  }, () => fill(body, h("p.muted", "The list of tools and references could not be loaded.")));
  return {};
}
