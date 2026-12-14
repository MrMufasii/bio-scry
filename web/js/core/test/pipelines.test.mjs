// Pipelines: which steps, assembler and settings apply to a sample, what is kept of a form,
// when a finished step is out of date, reading a pipeline file (damaged ones too), moving an
// old project's switched-off steps into a pipeline, and taking a project's pipelines in.
import test from "node:test";
import assert from "node:assert/strict";
import * as pipes from "../pipelines.js";

const sample = (short, long) => ({ short: Array(short).fill({}), long: Array(long).fill({}) });

test("the built-in pipelines: Full is the default and runs everything", () => {
  const full = pipes.BUILT_IN.find((p) => p.id === pipes.DEFAULT_ID);
  assert.deepEqual(full.steps, pipes.STEPS);
  for (const key of ["qc-short", "qc-long", "assemble", "polish", "quality", "annotate", "amr", "plasmids"]) assert.ok(pipes.isOn(full, key), key);
  const quick = pipes.BUILT_IN.find((p) => p.id === "quick");
  assert.ok(pipes.isOn(quick, "qc-long"));
  assert.ok(!pipes.isOn(quick, "annotate"));
  assert.ok(pipes.BUILT_IN.every((p) => Object.isFrozen(p) && p.builtIn));
  // every step a built-in names exists, and every assembler it picks fits its kind of reads
  for (const p of pipes.BUILT_IN) {
    assert.ok(p.steps.every((x) => pipes.STEPS.includes(x)), p.id);
    for (const [k, m] of Object.entries(p.method)) assert.ok(pipes.METHODS[k].includes(m), `${p.id} ${k}`);
  }
});

test("the assembler: the pipeline's for the sample's kind of reads", () => {
  const quick = pipes.BUILT_IN.find((p) => p.id === "quick");
  assert.equal(pipes.kindOf(sample(2, 0)), "short");
  assert.equal(pipes.kindOf(sample(0, 1)), "long");
  assert.equal(pipes.kindOf(sample(2, 1)), "hybrid");
  assert.equal(pipes.kindOf(sample(0, 0)), null);
  assert.equal(pipes.methodFor(quick, "long"), "raven");
  assert.equal(pipes.methodFor(quick, "short"), null, "no choice: the usual one");
  assert.equal(pipes.methodFor({ method: { long: "short-asm" } }, "long"), null, "one that does not fit is not used");
  assert.equal(pipes.methodFor(quick, null), null);
});

test("only what differs from the form's defaults is kept, never the threads or the read type", () => {
  const defaults = { "min-len": "15", porechop: false, species: true, threads: 7, "qc-type": "short", "keep-percent": "90" };
  const values = { "min-len": "50", porechop: true, species: true, threads: 3, "qc-type": "long", "keep-percent": "90" };
  assert.deepEqual(pipes.diff(values, defaults), { "min-len": "50", porechop: true });
  assert.deepEqual(pipes.diff(defaults, defaults), {});
});

test("a finished step is out of date when its pipeline's settings for it changed, not when the user typed", () => {
  // ran under a pipeline with min-len 50, and ran with it
  assert.equal(pipes.settingsChanged({ "min-len": "50" }, { "min-len": "50" }, { "min-len": "50" }), false);
  // the pipeline now says 80
  assert.equal(pipes.settingsChanged({ "min-len": "50" }, { "min-len": "80" }, { "min-len": "50" }), true);
  // the pipeline no longer sets it (back to the default): the run used the pipeline's value
  assert.equal(pipes.settingsChanged({ "min-len": "50" }, {}, { "min-len": "50" }), true);
  // the user typed 50 into the step by hand, and the pipeline never set it
  assert.equal(pipes.settingsChanged({}, {}, { "min-len": "50" }), false);
  // a new pipeline sets what the run already used
  assert.equal(pipes.settingsChanged({}, { porechop: true }, { porechop: true }), false);
  assert.equal(pipes.settingsChanged({}, { porechop: true }, { porechop: false }), true);
});

test("duplicate and names: a copy is editable and named apart", () => {
  const full = pipes.BUILT_IN[0];
  const copy = pipes.duplicate(full, ["Full", "Full copy"]);
  assert.notEqual(copy.id, full.id);
  assert.equal(copy.name, "Full copy (2)");
  assert.ok(!copy.builtIn && !Object.isFrozen(copy));
  copy.steps.pop();
  assert.equal(full.steps.length, pipes.STEPS.length, "the built-in is untouched");
  assert.equal(pipes.uniqueName("", []), "Pipeline");
});

const FIELDS = { qc: { "min-len": { type: "number" }, porechop: { type: "checkbox" }, "long-filter": { type: "select", options: ["filtlong", "none"] } },
  flye: { "read-type": { type: "select", options: ["--nano-hq", "--pacbio-raw"] }, "genome-size": { type: "text" } } };
const fields = (wf) => FIELDS[wf] || {};

test("a pipeline file round-trips", () => {
  const p = { id: "p1", name: "Ward A routine", note: "No annotation", steps: ["qc", "assemble", "quality"], method: { long: "raven" },
    settings: { qc: { "min-len": "50", porechop: true }, flye: { "genome-size": "5m" } } };
  const file = pipes.toFile(p);
  assert.match(file.name, /^Ward_A_routine\.\w+-pipeline\.json$/);
  const back = pipes.fromFile(file.text, { fields });
  assert.deepEqual(back.ignored, []);
  assert.ok(pipes.sameContent(back.pipeline, p));
  assert.equal(back.pipeline.id, "p1");
});

test("a damaged pipeline file: what is unknown is left out and named, nothing breaks", () => {
  const text = JSON.stringify({ format: "pipeline", version: 1, pipeline: {
    id: "../../evil", name: 42, steps: ["qc", "teleport", "annotate"], method: { long: "megahit", short: "short-asm", tiny: "x" },
    settings: { qc: { "min-len": "40", threads: 64, bogus: "1", porechop: "maybe", "long-filter": "magic" }, nope: { a: 1 }, flye: "not an object" } } });
  const { pipeline, ignored } = pipes.fromFile(text, { fields });
  assert.deepEqual(pipeline.steps, ["qc", "annotate"]);
  assert.deepEqual(pipeline.method, { short: "short-asm" });
  assert.deepEqual(pipeline.settings, { qc: { "min-len": "40" } });
  assert.equal(pipeline.name, "Imported pipeline");
  assert.notEqual(pipeline.id, "../../evil");
  const said = ignored.join(" | ");
  for (const word of ["teleport", "megahit", "tiny", "threads", "bogus", "maybe", "magic", "nope", "flye"]) assert.ok(said.includes(word), word);
  // not a pipeline at all
  assert.throws(() => pipes.fromFile("{not json"), /not a pipeline/);
  assert.throws(() => pipes.fromFile(JSON.stringify({ hello: 1 })), /not a pipeline/);
  assert.throws(() => pipes.fromFile(JSON.stringify({ format: "pipeline", pipeline: [] })), /not a pipeline/);
  assert.throws(() => pipes.fromFile(JSON.stringify({ format: "pipeline", version: 99, pipeline: {} })), /newer version/);
  // a file without a list of steps runs them all, and says so
  const loose = pipes.fromFile(JSON.stringify({ format: "pipeline", pipeline: { name: "x", steps: "all" } }));
  assert.deepEqual(loose.pipeline.steps, pipes.STEPS);
  assert.equal(loose.ignored.length, 1);
});

test("an old project's switched-off steps become its own pipeline, set as its default", () => {
  const { settings, changed } = pipes.migrate({ off: ["annotate", "plasmids"] });
  assert.ok(changed);
  assert.ok(!("off" in settings));
  const p = settings.pipelines.find((x) => x.id === settings.pipeline);
  assert.ok(p.local);
  assert.equal(p.name, "This project's pipeline");
  assert.deepEqual(p.steps, ["qc", "assemble", "polish", "quality", "amr"]);
  assert.ok(!pipes.isOn(p, "annotate") && pipes.isOn(p, "qc-long"));
  // nothing off: no pipeline, the old setting goes
  assert.deepEqual(pipes.migrate({ off: [] }), { settings: {}, changed: true });
  // already moved: left as it is
  const again = pipes.migrate(settings);
  assert.equal(again.changed, false);
  assert.equal(again.settings, settings);
});

test("a project carries its own pipelines and copies of the saved ones it uses", () => {
  const lib = [{ id: "a", name: "A", steps: ["qc"] }, { id: "b", name: "B", steps: ["qc", "assemble"] }];
  const settings = { pipeline: "b", pipelines: [{ id: "here", name: "Mine", steps: ["qc"], local: true }, { id: "gone", name: "Gone", steps: [] }] };
  const out = pipes.carry(settings, lib, ["a", "gone", "full"]);
  assert.deepEqual(out.map((p) => p.id).sort(), ["a", "b", "gone", "here"]);
  assert.ok(out.find((p) => p.id === "here").local);
  assert.ok(!out.find((p) => p.id === "a").local);
  // not used any more: the copy goes, the project's own stays
  assert.deepEqual(pipes.carry({ pipelines: out }, lib, []).map((p) => p.id), ["here"]);
  assert.equal(pipes.lookup("b", lib, settings).name, "B");
  assert.equal(pipes.lookup("gone", lib, settings).name, "Gone");
  assert.equal(pipes.lookup("full", lib, settings).builtIn, true);
  assert.equal(pipes.lookup("nope", lib, settings), null);
});

test("taking a project's pipelines in: new ones added, the same left, a different one kept beside", () => {
  const lib = [{ id: "a", name: "A", note: "", steps: ["qc"], method: {}, settings: {} }, { id: "b", name: "B", note: "", steps: ["qc"], method: {}, settings: {} }];
  const carried = [
    { id: "a", name: "A", note: "", steps: ["qc"], method: {}, settings: {} }, // the same
    { id: "b", name: "B", note: "", steps: ["qc", "assemble"], method: {}, settings: {} }, // other contents
    { id: "c", name: "C", steps: ["qc"] }, // new here
    { id: "mine", name: "This project's pipeline", steps: ["qc"], local: true }, // the project's own
  ];
  const { library, map, added } = pipes.adopt(lib, carried, { from: "Ward A" });
  assert.equal(library.length, 4);
  assert.ok(library.find((p) => p.id === "c"));
  assert.ok(map.b && map.b !== "b");
  const b2 = library.find((p) => p.id === map.b);
  assert.equal(b2.name, "B (from Ward A)");
  assert.deepEqual(b2.steps, ["qc", "assemble"]);
  assert.deepEqual(library.find((p) => p.id === "b").steps, ["qc"], "the one here is left as it was");
  assert.deepEqual(added.sort(), ["B (from Ward A)", "C"]);
  assert.ok(!library.some((p) => p.id === "mine"), "a project's own stays with the project");
  // when its samples join another project, its own come too
  const joined = pipes.adopt(lib, carried, { from: "Ward A", withLocal: true });
  assert.ok(joined.map.mine);
  assert.equal(joined.library.find((p) => p.id === joined.map.mine).name, "Pipeline of Ward A");
});
