// The last finished run of each tool on its own page, kept in this browser with the
// project (core/store.js) and shown again when the page opens. Inputs over KEEP_INPUT
// are not kept (reads): the results still show, the files have to be added again to
// run it once more.
import * as store from "./store.js";
import { onChange } from "./runner.js";

const KEEP_INPUT = 64 << 20;
const watched = new Map(); // step -> tool id
const saving = new Map(); // tool id -> promise (saves of one tool run in order)

async function save(id, step) {
  const key = "tool:" + id;
  try {
    await store.dropBlobs(key + ":");
    const inputs = [];
    for (const f of step.inputs || []) {
      const kept = f.size <= KEEP_INPUT;
      inputs.push({ name: f.name, size: f.size, kept });
      if (kept) await store.putBlob(`${key}:in:${f.name}`, f);
    }
    const outputs = [];
    const cap = store.keepMax();
    for (const [name, blob] of Object.entries(step.outputs || {})) {
      if (blob.size > cap) continue;
      await store.putBlob(`${key}:out:${name}`, blob);
      outputs.push(name);
    }
    await store.saveSample({ id: key, ok: step.ok, seconds: step.seconds, snap: step.snap ?? null, values: step.values(), inputs, outputs });
  } catch (err) { console.warn("tool run not saved:", id, err); }
}

onChange((step) => {
  const id = watched.get(step);
  if (!id) return;
  if (step.state === "running") step.toolRan = true;
  if (step.state !== "done" || !step.toolRan || !step.outputs) return;
  step.toolRan = false;
  saving.set(id, (saving.get(id) || Promise.resolve()).then(() => save(id, step)));
});

/** Keep this tool step's finished runs. */
export function watch(id, step) { watched.set(step, id); }

/** Forget a tool's stored run. */
export function forget(id) { return store.dropSample("tool:" + id).catch(() => {}); }

/** Show the stored runs again. `stepFor(id)` gives the tool's step, or null if the tool is gone. */
export async function restore(stepFor) {
  let recs = [];
  try { recs = await store.loadTools(); } catch { return; }
  for (const rec of recs) {
    const id = rec.id.slice(5);
    try {
      const step = stepFor(id);
      if (!step || step.state !== "idle" || step.files.length) continue;
      const outputs = {};
      for (const name of rec.outputs || []) {
        const b = await store.getBlob(`${rec.id}:out:${name}`);
        if (b) outputs[name] = b;
      }
      if (!Object.keys(outputs).length) continue;
      const files = [];
      for (const f of rec.inputs || []) {
        const b = f.kept ? await store.getBlob(`${rec.id}:in:${f.name}`) : null;
        if (b) files.push(b instanceof File ? b : new File([b], f.name, { lastModified: 0 }));
      }
      await step.setFiles(files);
      // (the name its results go on under, when the input itself was too large to keep)
      step.root.dataset.source = rec.inputs?.[0]?.name || "";
      await step.revive({ outputs, ok: rec.ok, seconds: rec.seconds, snap: rec.snap, values: rec.values });
    } catch (err) { console.warn("tool run not restored:", id, err); }
  }
}
