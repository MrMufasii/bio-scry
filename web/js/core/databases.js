// Every reference database the tools use, and one job that downloads all the missing
// ones in turn (the Start page and the databases page offer it). One job at a time; it
// keeps going when its page is left, and whoever is listening shows where it has got to.
import { WORKFLOWS } from "../workflows/index.js";
import { GTDB } from "../workflows/qc.js";
import * as datastore from "../engine/datastore.js";
import { refreshDataPanels } from "./runner.js";

/** The databases: { name, label, bytes, mirror, version }, each once. */
export function all() {
  const by = new Map();
  const add = (d, label) => {
    if (!d?.name || !d.mirror) return;
    const was = by.get(d.name);
    by.set(d.name, { name: d.name, label: was?.label || label, bytes: d.bytes || was?.bytes || 0, mirror: d.mirror, version: d.version || d.label || was?.version });
  };
  for (const wf of WORKFLOWS) {
    if (!wf.data) continue;
    add(wf.data, wf.name);
    for (const x of wf.data.extras || []) add(x, x.label || wf.name);
  }
  add(GTDB, "Species check");
  return [...by.values()];
}

/** Those not installed that their mirror offers: the same shape, `bytes` from the mirror. */
export async function missing() {
  const out = [];
  await Promise.all(all().map(async (d) => {
    try {
      if (await datastore.status(d.name)) return;
      const r = await fetch(d.mirror.replace(/\/$/, "") + "/manifest.json");
      if (!r.ok) return;
      const m = await r.json();
      out.push({ ...d, bytes: m.files.reduce((a, f) => a + f.size, 0) || d.bytes });
    } catch { /* no mirror here: nothing to offer */ }
  }));
  return all().map((d) => out.find((x) => x.name === d.name)).filter(Boolean);
}

/** The running job, or null: { list, at, done, total, label, error }. */
export let job = null;
const listeners = new Set();
/** Hear the job move (and end, with job null or job.error set). Returns the way to stop hearing. */
export function subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); }
const tell = () => { for (const fn of listeners) fn(job); };

/** Download every missing database, one after another. Resolves to "" or what went wrong. */
export async function installAll() {
  if (job && !job.error) return "";
  const list = await missing();
  if (!list.length) { job = null; tell(); return ""; }
  const total = list.reduce((a, d) => a + d.bytes, 0);
  const { quota, usage } = await datastore.quota().catch(() => ({}));
  if (quota && quota - usage < total * 1.05) {
    job = { list, at: 0, done: 0, total, label: "", error: `Not enough browser storage: ${gb(total)} needed, ${gb(Math.max(0, quota - usage))} free. Free up disk space and try again.` };
    tell();
    return job.error;
  }
  datastore.persist(); // not awaited: Firefox asks, and the answer may never come
  job = { list, at: 0, done: 0, total, label: list[0].label, error: "" };
  tell();
  let before = 0;
  try {
    for (let i = 0; i < list.length; i++) {
      const d = list[i];
      job.at = i; job.label = d.label;
      await datastore.installFromUrl(d.name, d.mirror, { version: d.version, onProgress: ({ done }) => { job.done = before + done; tell(); } });
      before += d.bytes;
      job.done = before;
      refreshDataPanels();
      tell();
    }
  } catch (err) {
    job.error = `${job.label} did not download: ${err.message || err}`;
    refreshDataPanels();
    tell();
    return job.error;
  }
  job = null;
  tell();
  return "";
}

export const gb = (n) => (n >= 1e9 ? (n / 1e9).toFixed(1) + " GB" : Math.max(1, Math.round(n / 1e6)) + " MB");

/**
 * A card offering the download: what is missing and how big, one button, then progress.
 * Empty (and hidden) when every database is installed or no mirror offers any.
 */
export function card(h, { title = "Reference databases" } = {}) {
  const el = h("div.db-all", { hidden: true });
  const draw = async () => {
    if (!el.isConnected && el.dataset.seen) return off();
    el.dataset.seen = "1";
    if (job && !job.error) {
      const bar = h("progress", { max: 1, value: job.total ? job.done / job.total : 0 });
      el.hidden = false;
      return el.replaceChildren(h("strong", title),
        h("span", `Downloading ${job.at + 1} of ${job.list.length}: ${job.label}. ${gb(job.done)} of ${gb(job.total)}.`), bar,
        h("span.muted", "You can carry on working. Keep this tab open until it finishes."));
    }
    const list = await missing();
    if (!list.length) { el.hidden = true; return el.replaceChildren(); }
    const n = all().length;
    el.hidden = false;
    el.replaceChildren(...[h("strong", title),
      h("span", `${list.length} of ${n} not downloaded yet (${gb(list.reduce((a, d) => a + d.bytes, 0))}): ${list.map((d) => d.label).join(", ")}. Annotation, resistance genes, plasmids, quality and the species check need them.`),
      job?.error ? h("span.need", job.error) : null,
      h("div", h("button.btn.primary", { type: "button", onclick: () => { installAll(); } }, job?.error ? "Try again" : "Download all databases"),
        h("a.btn.quiet", { href: "#/data" }, "Choose which"))].filter(Boolean));
  };
  const off = subscribe(() => { draw(); });
  draw();
  return el;
}
