// The project's undo stack: order, labels, redo, limits, groups, and what happens
// to removals that leave the stack (they are deleted for real then, and only then).
import test from "node:test";
import assert from "node:assert/strict";
import * as undo from "../undo.js";

/** A value with undoable sets, the way the data modules push them. */
function box(v) {
  const b = { v };
  b.set = (x, label = "set") => {
    const was = b.v;
    b.v = x;
    undo.push({ label, undo: () => b.set(was), redo: () => b.set(x) });
  };
  return b;
}

test("undo and redo walk back and forth, with their labels", async () => {
  undo.clear();
  const b = box(0);
  assert.equal(undo.canUndo(), false);
  b.set(1, "one");
  b.set(2, "two");
  assert.equal(undo.undoLabel(), "two");
  assert.equal(await undo.undo(), "two");
  assert.equal(b.v, 1);
  assert.equal(undo.redoLabel(), "two");
  assert.equal(await undo.undo(), "one");
  assert.equal(b.v, 0);
  assert.equal(await undo.undo(), null, "nothing left to undo");
  assert.equal(await undo.redo(), "one");
  assert.equal(await undo.redo(), "two");
  assert.equal(b.v, 2);
  assert.equal(await undo.redo(), null);
});

test("a new action after an undo forgets what could be redone", async () => {
  undo.clear();
  const b = box(0);
  b.set(1);
  b.set(2);
  await undo.undo();
  b.set(5);
  assert.equal(undo.canRedo(), false);
  await undo.undo();
  assert.equal(b.v, 1);
});

test("the change event fires, and undoing does not push its own edits", async () => {
  undo.clear();
  let n = 0;
  const off = undo.subscribe(() => n++);
  const b = box(0);
  b.set(1);
  await undo.undo();
  await undo.redo();
  off();
  assert.equal(n, 3);
  assert.equal(undo.undoLabel(), "set");
  await undo.undo();
  assert.equal(undo.canUndo(), false, "the undo's own set() was not recorded");
});

test("the stack is bounded, and dropped entries are told", async () => {
  undo.clear();
  const dropped = [];
  for (let i = 0; i < undo.MAX + 5; i++) undo.push({ label: "n" + i, undo() {}, redo() {}, drop: () => dropped.push(i) });
  assert.deepEqual(dropped, [0, 1, 2, 3, 4]);
  let k = 0;
  while (await undo.undo()) k++;
  assert.equal(k, undo.MAX);
});

test("only a few large things are kept alive", () => {
  undo.clear();
  const dropped = [];
  undo.push({ label: "small", undo() {}, redo() {}, drop: () => dropped.push("small") });
  for (let i = 0; i < undo.MAX_HEAVY + 1; i++) undo.push({ label: "big" + i, heavy: true, undo() {}, redo() {}, drop: () => dropped.push("big" + i) });
  // the oldest big one goes, and the small one under it
  assert.deepEqual(dropped, ["small", "big0"]);
});

test("a batch is one step", async () => {
  undo.clear();
  const a = box(0), b = box(0);
  await undo.batch("both", async () => { a.set(1); await null; b.set(1); });
  assert.equal(undo.undoLabel(), "both");
  await undo.undo();
  assert.deepEqual([a.v, b.v], [0, 0]);
  assert.equal(undo.canUndo(), false);
  await undo.redo();
  assert.deepEqual([a.v, b.v], [1, 1]);
});

test("revert undoes one entry from a message, even under newer ones", async () => {
  undo.clear();
  const a = box("a"), b = box("b");
  a.set("A", "rename a");
  const entry = undo.undoLabel() && undo.push({ label: "remove", undo: () => { a.removed = false; }, redo() {} });
  a.removed = true;
  b.set("B", "rename b");
  assert.equal(await undo.revert(entry), true);
  assert.equal(a.removed, false);
  assert.equal(undo.undoLabel(), "rename b", "the newer entry is still on top");
  assert.equal(await undo.revert(entry), false, "not twice");
});

test("a refused undo stays on the stack, and the reason is passed on", async () => {
  undo.clear();
  undo.push({ label: "x", undo: () => { throw new Error("busy"); }, redo() {} });
  await assert.rejects(undo.undo(), /busy/);
  assert.equal(undo.undoLabel(), "x");
});

test("a second undo waits for the first", async () => {
  undo.clear();
  const log = [];
  undo.push({ label: "a", undo: async () => { await new Promise((r) => setTimeout(r, 20)); log.push("a"); }, redo() {} });
  undo.push({ label: "b", undo: () => { log.push("b"); }, redo() {} });
  await Promise.all([undo.undo(), undo.undo()]);
  assert.deepEqual(log, ["b", "a"]);
});

test("another project starts with an empty stack", () => {
  undo.clear();
  undo.forProject("p1");
  let dropped = 0;
  undo.push({ label: "x", undo() {}, redo() {}, drop: () => dropped++ });
  undo.forProject("p1");
  assert.equal(undo.canUndo(), true);
  undo.forProject("p2");
  assert.equal(undo.canUndo(), false);
  assert.equal(dropped, 1);
});
