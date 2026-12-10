// Undo and redo for the whole project: renaming, details, notes, removing samples or
// library entries, adding files. (The sequence editor keeps its own stack.)
//
// An action is { label, undo(), redo() } (either may be async), with two optional
// fields: drop(), called when the action leaves the stack for good (a removal then
// deletes for real what it was only hiding), and heavy, for an action that keeps
// something large alive (a removed sample): only a few of those are kept.
// Actions hold references, never copies of files or results.
//
// The data modules push their own actions, so an edit is undoable wherever it is
// made. While an undo or redo runs, pushes are ignored (they are its own edits).

export const MAX = 100;
export const MAX_HEAVY = 3;

let past = [];
let future = [];
let applying = false;
let group = null;
let owner = null;
let queue = Promise.resolve();

const listeners = new Set();
/** Called (no arguments) whenever the stack changes. */
export function subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); }
function changed() { for (const fn of listeners) { try { fn(); } catch (err) { console.warn(err); } } }

function discard(e) { try { e.drop?.(); } catch (err) { console.warn("undo entry not dropped:", err); } }

function trim() {
  while (past.length > MAX) discard(past.shift());
  // too many large things kept alive: forget the oldest undo, and everything before it,
  // then the furthest redo
  let heavy = past.filter((e) => e.heavy).length + future.filter((e) => e.heavy).length;
  while (heavy > MAX_HEAVY) {
    const e = past.length && past.some((x) => x.heavy) ? past.shift() : future.shift();
    discard(e);
    if (e.heavy) heavy--;
  }
}

/** Record an action that has just been done. Returns the entry (or null while undoing). */
export function push(action) {
  if (applying || !action) return null;
  const e = { label: action.label || "change", undo: action.undo, redo: action.redo, drop: action.drop, heavy: !!action.heavy };
  if (group) { group.push(e); return e; }
  for (const f of future) discard(f);
  future = [];
  past.push(e);
  trim();
  changed();
  return e;
}

/**
 * Run fn (may be async); every action it pushes becomes one entry, undone together.
 * Returns what fn returns.
 */
export async function batch(label, fn) {
  if (group || applying) return fn();
  const mine = [];
  group = mine;
  try { return await fn(); } finally {
    group = null;
    // (what was done before a failure is still undoable)
    if (mine.length === 1) push({ ...mine[0], label: label || mine[0].label });
    else if (mine.length) {
      push({ label, heavy: mine.some((e) => e.heavy),
        undo: async () => { for (const e of mine.slice().reverse()) await e.undo(); },
        redo: async () => { for (const e of mine) await e.redo(); },
        drop: () => mine.forEach(discard) });
    }
  }
}

// one at a time: a second Ctrl+Z waits for the first to finish
function serial(fn) {
  const run = queue.then(fn, fn);
  queue = run.catch(() => {});
  return run;
}
async function apply(e, how) {
  applying = true;
  try { await e[how](); } finally { applying = false; }
}

/**
 * Undo the last action. Resolves its label, or null if there was nothing to undo.
 * If the action refuses (it throws, e.g. "X is running"), it stays where it was and
 * the error is passed on.
 */
export function undo() {
  return serial(async () => {
    const e = past.pop();
    if (!e) return null;
    try { await apply(e, "undo"); } catch (err) { past.push(e); changed(); throw err; }
    future.push(e);
    trim();
    changed();
    return e.label;
  });
}

/** Redo the last undone action. Resolves its label, or null. */
export function redo() {
  return serial(async () => {
    const e = future.pop();
    if (!e) return null;
    try { await apply(e, "redo"); } catch (err) { future.push(e); changed(); throw err; }
    past.push(e);
    trim();
    changed();
    return e.label;
  });
}

/**
 * Undo one particular entry (an Undo button in a message): the last one is undone as
 * usual; an older one is undone on its own and leaves the stack. Resolves true if done.
 */
export function revert(entry) {
  return serial(async () => {
    const i = past.indexOf(entry);
    if (i < 0) return false;
    await apply(entry, "undo");
    past.splice(i, 1);
    if (i === past.length) future.push(entry); else discard(entry);
    trim();
    changed();
    return true;
  });
}

/** Whether an undo or redo is running now. */
export const isApplying = () => applying;
export const canUndo = () => past.length > 0;
export const canRedo = () => future.length > 0;
export const undoLabel = () => past.at(-1)?.label ?? null;
export const redoLabel = () => future.at(-1)?.label ?? null;

/** Forget everything (each entry's drop() runs). */
export function clear() {
  const all = [...past, ...future];
  past = [];
  future = [];
  for (const e of all) discard(e);
  changed();
}

/** The stack belongs to one project: a different id clears it. */
export function forProject(id) {
  if (owner !== null && owner !== id) clear();
  owner = id;
}
