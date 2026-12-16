// A results table that behaves like one in desktop software: sort by any column, filter,
// resize columns, select rows (shift and ctrl/cmd), copy them, open a row with Enter or a
// double-click, and a context menu. Only the rows in view are in the page, so a table of
// 100,000 genes costs what one of 40 does: rows have one fixed height, and the rows shown
// are worked out from the scroll position. The caller's rows are not copied; the table
// keeps a list of their indexes in the order shown.
import { h, fill, icon, toast, pref, download, dragHandle, isMac } from "./dom.js";
// (overlay.js is loaded when a menu opens: workflow modules that import this one are also
// loaded by tests in Node, where overlay.js cannot run)

const ROW = 28;  // px, every row (and the CSS: .dt-row)
const OVER = 10; // rows drawn beyond each edge, so a fast scroll shows no blank band
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
let uid = 0;

/** Text to the clipboard (with the old way for a browser that refuses the new one). */
export async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch { /* below */ }
  const ta = h("textarea", { value: text, readOnly: true, style: "position:fixed;left:-9999px;top:0" });
  document.body.append(ta);
  ta.select();
  let ok = false;
  try { ok = document.execCommand("copy"); } catch { /* not allowed */ }
  ta.remove();
  return ok;
}

/** "chr:start-end", 1-based and inclusive, as people write a place on a genome. */
export const locusText = (l) => (l.start != null && l.end != null ? `${l.chr}:${l.start}-${l.end}` : l.chr);

/**
 * A data table in `host` (its children are replaced).
 *   id         remembers the sort and the column widths (pref "table.<id>")
 *   columns    [{ key, label, num, value(r), text(r), sort(r), copy(r), title(r), cls, cellCls(r), width }]
 *              value: the cell's value (sorting, copying); text: what is shown (default: value)
 *   rows       the rows (any objects); the array is kept, not copied
 *   filter     placeholder of the filter box, or false for none
 *   where(r)   the caller's own filter (a select above the table); call api.refresh() when it changes
 *   locus(r)   { chr, start, end } (1-based, inclusive; start and end may be left out for a
 *              whole sequence) or null: adds "Copy location", and with browse, opening the row
 *              shows it in the genome browser
 *   browse(region)  open the genome browser at { chr, start, end } (0-based): root.showInBrowser
 *   activate(r)     Enter or a double-click on a row (default: show its locus in the browser)
 *   activateLabel   the menu label for activate
 *   canActivate(r)  whether activate does anything for this row (else its menu item is greyed)
 *   menu(rows, r)   extra context menu items for the selected rows ({ label, run } or "-")
 *   select(rows)    the user changed the selection (a click, the keys): the rows now selected
 *   rowCls(r)       a class for a row
 *   save       file name for "Save table" (TSV of the rows shown, in their order), or false
 *   empty      text when there are no rows; none: text when the filter leaves none
 *   tools      elements for the bar, before the count
 * Returns { el, refresh(), setRows(rows), selected(), reveal(row) } (reveal: select one row and scroll
 * it into view, without calling select; false when the row is not shown).
 */
export function dataTable(host, opts) {
  const id = `dt${++uid}`;
  const cols = opts.columns;
  let rows = opts.rows || [];
  const key = opts.id ? "table." + opts.id : null;
  const saved = key ? pref.get(key, {}) : {};
  let sort = saved.sort && cols.some((c) => c.key === saved.sort.key) ? saved.sort : { key: null, dir: 1 };
  const widths = { ...(saved.widths || {}) };
  let query = "";
  let view = [];             // indexes into rows, in the order shown
  let sel = new Set();       // indexes into rows
  let cursor = -1;           // position in view of the keyboard row
  let anchor = -1;           // position in view a shift-click extends from
  const drawn = new Map();   // position in view -> row element

  const valueOf = (c, r) => (c.value ? c.value(r) : r[c.key]);
  const textOf = (c, r) => { const v = c.text ? c.text(r) : valueOf(c, r); return v == null ? "" : String(v); };
  const sortOf = (c, r) => (c.sort ? c.sort(r) : valueOf(c, r));
  const copyOf = (c, r) => {
    const v = c.copy ? c.copy(r) : c.num && typeof valueOf(c, r) === "number" ? valueOf(c, r) : textOf(c, r);
    return String(v ?? "").replace(/[\t\r\n]+/g, " ");
  };
  const mod = (e) => (isMac ? e.metaKey : e.ctrlKey);
  const canBrowse = () => !!(opts.locus && opts.browse);
  const activate = opts.activate || (canBrowse() ? (r) => showLocus(r) : null);

  // --- the parts -------------------------------------------------------------------------
  const input = opts.filter === false ? null : h("input", { type: "search", placeholder: opts.filter || "Filter", spellcheck: false,
    "aria-label": "Filter the table", "aria-controls": id });
  const count = h("span.dt-count", { "aria-live": "polite" });
  const saveBtn = opts.save ? h("button.btn.mini", { type: "button", title: "The rows shown, as a tab-separated file", onclick: saveTable }, icon("download"), "Save table") : null;
  const bar = h("div.dt-bar", input ? h("label.dt-filter", icon("search"), input) : null, opts.tools || null, count, h("span.dt-space"), saveBtn);
  const head = h("div.dt-head", { role: "row", "aria-rowindex": 1 });
  const body = h("div.dt-body", { role: "rowgroup" });
  const scroll = h("div.dt-scroll", { id, role: "grid", tabIndex: 0, "aria-multiselectable": "true", "aria-colcount": cols.length,
    "aria-label": opts.label || "Table" }, head, body);
  const el = h("div.dt", bar, scroll);
  fill(host, el);

  // --- column widths -----------------------------------------------------------------------
  function guessWidth(c) {
    if (widths[c.key]) return widths[c.key];
    if (c.width) return c.width;
    let n = c.label.length + 3;
    for (let i = 0; i < Math.min(rows.length, 300); i++) n = Math.max(n, textOf(c, rows[i]).length);
    return Math.round(Math.max(56, Math.min(380, n * 7.4 + 26)));
  }
  let colW = [];
  function applyWidths() {
    el.style.setProperty("--dt-cols", colW.map((w) => w + "px").join(" ") + " minmax(0, 1fr)");
    el.style.setProperty("--dt-w", colW.reduce((a, b) => a + b, 0) + "px");
  }
  function remember() {
    if (key) pref.set(key, { sort, widths });
  }

  // --- the header ----------------------------------------------------------------------------
  function drawHead() {
    fill(head, cols.map((c, i) => {
      const s = sort.key === c.key ? (sort.dir > 0 ? "ascending" : "descending") : "none";
      const grip = h("span.dt-grip", { "aria-hidden": "true", title: "Drag to resize" });
      const th = h("div.dt-th" + (c.num ? ".num" : ""), { role: "columnheader", "aria-colindex": i + 1, "aria-sort": s, tabIndex: -1,
        title: c.title && typeof c.title === "string" ? c.title : `Sort by ${c.label.toLowerCase()}`,
        onclick: (e) => { if (!e.target.closest(".dt-grip")) sortBy(c); },
        onkeydown: (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); e.stopPropagation(); sortBy(c); } } },
      h("span.dt-label", c.label), s !== "none" ? icon(s === "ascending" ? "up" : "down") : null, grip);
      dragHandle(grip, () => colW[i], (w0, dx) => { colW[i] = Math.max(40, Math.round(w0 + dx)); applyWidths(); },
        () => { widths[c.key] = colW[i]; remember(); });
      return th;
    }), h("div.dt-th.dt-fill", { "aria-hidden": "true" }));
    // the headers are reached with Tab from the table, one stop for all of them
    const ths = [...head.querySelectorAll('[role="columnheader"]')];
    ths.forEach((th, i) => th.addEventListener("keydown", (e) => {
      const d = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
      if (d) { e.preventDefault(); e.stopPropagation(); ths[Math.max(0, Math.min(ths.length - 1, i + d))].focus(); }
      else if (e.key === "ArrowDown") { e.preventDefault(); e.stopPropagation(); scroll.focus(); if (cursor < 0 && view.length) moveTo(0, false); }
    }));
    if (ths[0]) ths[0].tabIndex = 0;
  }
  function sortBy(c) {
    sort = sort.key !== c.key ? { key: c.key, dir: 1 } : sort.dir > 0 ? { key: c.key, dir: -1 } : { key: null, dir: 1 };
    remember();
    drawHead();
    order();
  }

  // --- which rows, in which order ------------------------------------------------------------
  function order() {
    const keep = cursor >= 0 ? view[cursor] : -1;
    const q = query.toLowerCase();
    const out = [];
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      if (opts.where && !opts.where(r)) continue;
      if (q && !cols.some((c) => textOf(c, r).toLowerCase().includes(q))) continue;
      out.push(i);
    }
    const c = sort.key && cols.find((x) => x.key === sort.key);
    if (c) {
      const k = new Map();
      for (const i of out) k.set(i, sortOf(c, rows[i]));
      const blank = (v) => v == null || v === "" || (typeof v === "number" && Number.isNaN(v));
      out.sort((a, b) => {
        const x = k.get(a), y = k.get(b);
        // empty cells go last whichever way it is sorted
        if (blank(x) || blank(y)) return blank(x) === blank(y) ? a - b : blank(x) ? 1 : -1;
        const d = typeof x === "number" && typeof y === "number" ? x - y : collator.compare(String(x), String(y));
        return d ? d * sort.dir : a - b;
      });
    }
    view = out;
    // the selection keeps only the rows still shown
    if (sel.size) { const shown = new Set(view); sel = new Set([...sel].filter((i) => shown.has(i))); }
    cursor = keep >= 0 ? view.indexOf(keep) : -1;
    anchor = cursor;
    scroll.setAttribute("aria-rowcount", view.length + 1);
    count.textContent = !rows.length ? "" : view.length === rows.length ? (rows.length === 1 ? "1 row" : `${rows.length.toLocaleString()} rows`)
      : `${view.length.toLocaleString()} of ${rows.length.toLocaleString()}`;
    paint(true);
  }

  // --- drawing the rows in view ------------------------------------------------------------------
  let empty = null;
  function rowEl(p) {
    const i = view[p];
    const r = rows[i];
    const tr = h("div.dt-row", { role: "row", id: `${id}-${i}`, "aria-rowindex": p + 2, "aria-selected": String(sel.has(i)),
      style: `transform: translateY(${p * ROW}px)` });
    if (opts.rowCls) { const k = opts.rowCls(r); if (k) tr.className += " " + k; }
    if (sel.has(i)) tr.classList.add("sel");
    if (p === cursor) tr.classList.add("cursor");
    tr.dataset.p = p;
    for (const [ci, c] of cols.entries()) {
      const td = document.createElement("div");
      td.className = "dt-td" + (c.num ? " num" : "") + (c.cls ? " " + c.cls : "");
      const extra = c.cellCls?.(r);
      if (extra) td.className += " " + extra;
      td.setAttribute("role", "gridcell");
      td.dataset.c = ci;
      td.textContent = textOf(c, r);
      const t = typeof c.title === "function" ? c.title(r) : "";
      if (t) td.title = t;
      tr.append(td);
    }
    return tr;
  }
  let raf = 0;
  function paint(force = false) {
    if (force) { for (const e of drawn.values()) e.remove(); drawn.clear(); }
    empty?.remove();
    empty = null;
    body.style.height = view.length * ROW + "px";
    if (!view.length) {
      empty = h("div.dt-empty", rows.length ? (opts.none || "No row matches the filter.") : (opts.empty || "Nothing to show."));
      body.style.height = "";
      body.append(empty);
      return;
    }
    const top = Math.max(0, scroll.scrollTop - head.offsetHeight);
    const seen = scroll.clientHeight || 480;
    const a = Math.max(0, Math.floor(top / ROW) - OVER);
    const b = Math.min(view.length, Math.ceil((top + seen) / ROW) + OVER);
    for (const [p, e] of drawn) if (p < a || p >= b) { e.remove(); drawn.delete(p); }
    for (let p = a; p < b; p++) if (!drawn.has(p)) { const e = rowEl(p); drawn.set(p, e); body.append(e); }
    scroll.setAttribute("aria-activedescendant", cursor >= 0 && drawn.has(cursor) ? `${id}-${view[cursor]}` : "");
    if (!scroll.getAttribute("aria-activedescendant")) scroll.removeAttribute("aria-activedescendant");
  }
  scroll.addEventListener("scroll", () => {
    if (raf) return;
    raf = requestAnimationFrame(() => { raf = 0; paint(); });
  }, { passive: true });
  // a table drawn while hidden (another tab) has no size yet: draw again once it has one
  // (and let go of it once the table is taken out of the page)
  if (globalThis.ResizeObserver) {
    const ro = new ResizeObserver(() => { if (!el.isConnected) ro.disconnect(); else paint(); });
    ro.observe(scroll);
  }

  function marks() {
    for (const [p, e] of drawn) {
      const on = sel.has(view[p]);
      e.classList.toggle("sel", on);
      e.classList.toggle("cursor", p === cursor);
      e.setAttribute("aria-selected", String(on));
    }
    scroll.setAttribute("aria-activedescendant", cursor >= 0 && drawn.has(cursor) ? `${id}-${view[cursor]}` : "");
    if (!scroll.getAttribute("aria-activedescendant")) scroll.removeAttribute("aria-activedescendant");
  }
  function reveal(p) {
    const seen = scroll.clientHeight - head.offsetHeight;
    const y = p * ROW;
    if (y < scroll.scrollTop) scroll.scrollTop = y;
    else if (y + ROW > scroll.scrollTop + seen) scroll.scrollTop = y + ROW - seen;
  }

  // --- selection ---------------------------------------------------------------------------------
  function range(a, b) {
    const out = new Set();
    for (let p = Math.min(a, b); p <= Math.max(a, b); p++) out.add(view[p]);
    return out;
  }
  /** Put the keyboard row at p; extend: shift is held. */
  function moveTo(p, extend) {
    if (!view.length) return;
    p = Math.max(0, Math.min(view.length - 1, p));
    if (extend && anchor >= 0) sel = range(anchor, p);
    else { sel = new Set([view[p]]); anchor = p; }
    cursor = p;
    reveal(p);
    paint();
    marks();
    told();
  }
  const told = () => { if (opts.select) { try { opts.select(selectedRows()); } catch (err) { console.warn(err); } } };
  function selectedRows() {
    // in the order shown
    if (!sel.size) return [];
    return view.filter((i) => sel.has(i)).map((i) => rows[i]);
  }

  body.addEventListener("mousedown", (e) => {
    const tr = e.target.closest(".dt-row");
    if (!tr || e.button > 0) return;
    const p = Number(tr.dataset.p);
    const i = view[p];
    e.preventDefault(); // no text selection; keep the focus on the table
    scroll.focus({ preventScroll: true });
    if (e.shiftKey && anchor >= 0) {
      const add = range(anchor, p);
      if (mod(e)) for (const x of add) sel.add(x);
      else sel = add;
    } else if (mod(e)) {
      if (sel.has(i)) sel.delete(i); else sel.add(i);
      anchor = p;
    } else {
      sel = new Set([i]);
      anchor = p;
    }
    cursor = p;
    marks();
    told();
  });
  body.addEventListener("dblclick", (e) => {
    const tr = e.target.closest(".dt-row");
    if (tr && activate) activate(rows[view[Number(tr.dataset.p)]]);
  });
  body.addEventListener("contextmenu", (e) => {
    const tr = e.target.closest(".dt-row");
    if (!tr) return;
    e.preventDefault();
    const p = Number(tr.dataset.p);
    if (!sel.has(view[p])) { sel = new Set([view[p]]); anchor = p; }
    cursor = p;
    marks();
    scroll.focus({ preventScroll: true });
    const td = e.target.closest(".dt-td");
    openMenu({ x: e.clientX, y: e.clientY }, rows[view[p]], td ? cols[Number(td.dataset.c)] : null);
  });

  scroll.addEventListener("keydown", (e) => {
    if (e.target !== scroll) return; // (a header has its own keys)
    const page = Math.max(1, Math.floor((scroll.clientHeight - head.offsetHeight) / ROW) - 1);
    const at = cursor < 0 ? -1 : cursor;
    let handled = true;
    if (e.key === "ArrowDown") moveTo(at + 1, e.shiftKey);
    else if (e.key === "ArrowUp") moveTo(at < 0 ? 0 : at - 1, e.shiftKey);
    else if (e.key === "PageDown") moveTo(at + page, e.shiftKey);
    else if (e.key === "PageUp") moveTo(Math.max(0, at) - page, e.shiftKey);
    else if (e.key === "Home") moveTo(0, e.shiftKey);
    else if (e.key === "End") moveTo(view.length - 1, e.shiftKey);
    else if (e.key === "Enter" && activate && cursor >= 0) activate(rows[view[cursor]]);
    else if (mod(e) && e.key.toLowerCase() === "a" && !e.shiftKey && !e.altKey) { sel = new Set(view); marks(); }
    else if (mod(e) && e.key.toLowerCase() === "c" && !e.shiftKey && !e.altKey) copyRows();
    else if (e.key === "Escape" && sel.size) { sel = new Set(); marks(); }
    else if ((e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) && cursor >= 0) {
      const tr = drawn.get(cursor);
      const r = tr ? tr.getBoundingClientRect() : scroll.getBoundingClientRect();
      openMenu({ x: r.left + 24, y: r.bottom }, rows[view[cursor]], null);
    } else handled = false;
    if (handled) { e.preventDefault(); e.stopPropagation(); }
  });
  scroll.addEventListener("focus", () => { if (cursor < 0 && view.length && !sel.size) { cursor = 0; marks(); } });

  // --- copy, save, the menu ------------------------------------------------------------------------
  const tsv = (list) => [cols.map((c) => c.label).join("\t"), ...list.map((r) => cols.map((c) => copyOf(c, r)).join("\t"))].join("\n") + "\n";
  async function copyRows(list = selectedRows()) {
    if (!list.length) return;
    if (await copyText(tsv(list))) toast(list.length === 1 ? "Copied 1 row" : `Copied ${list.length.toLocaleString()} rows`);
    else toast("Could not copy: the browser did not allow it.");
  }
  function saveTable() {
    download(opts.save, tsv(view.map((i) => rows[i])));
  }
  function region(r) {
    const l = opts.locus(r);
    if (!l) return null;
    if (l.start == null || l.end == null) return { chr: l.chr, start: 0, end: l.length || 1e12 };
    const s = Math.min(l.start, l.end), e = Math.max(l.start, l.end);
    const pad = l.pad ?? Math.max(60, Math.round((e - s + 1) * 0.1));
    return { chr: l.chr, start: Math.max(0, s - 1 - pad), end: e + pad };
  }
  function showLocus(r) {
    const g = region(r);
    if (g) opts.browse(g);
  }
  async function openMenu(at, r, col) {
    const { menu } = await import("./overlay.js");
    const list = selectedRows();
    const many = list.length > 1;
    const l = opts.locus ? opts.locus(r) : null;
    const own = opts.menu ? opts.menu(list, r).filter(Boolean) : [];
    menu(at, [
      opts.activate ? { label: opts.activateLabel || "Open", key: "enter", disabled: opts.canActivate ? !opts.canActivate(r) : false, run: () => activate(r) } : null,
      canBrowse() && l ? { label: "Show in genome browser", key: opts.activate ? null : "enter", run: () => showLocus(r) } : null,
      ...own,
      "-",
      l ? { label: "Copy location", title: locusText(l), run: () => copyText(locusText(l)).then((ok) => ok && toast(`Copied ${locusText(l)}`)) } : null,
      { label: many ? `Copy ${list.length.toLocaleString()} rows` : "Copy row", key: "mod+c", run: () => copyRows(list) },
      col ? { label: `Copy cell (${col.label})`, run: () => copyText(textOf(col, r)) } : null,
      "-",
      { label: "Select all", key: "mod+a", run: () => { sel = new Set(view); marks(); } },
      opts.save ? { label: "Save table…", run: saveTable } : null,
    ]);
  }

  // --- filter ------------------------------------------------------------------------------------
  let timer = 0;
  input?.addEventListener("input", () => {
    clearTimeout(timer);
    timer = setTimeout(() => { query = input.value.trim(); order(); }, rows.length > 20000 ? 200 : 60);
  });
  input?.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown") { e.preventDefault(); scroll.focus(); if (view.length) moveTo(0, false); }
  });

  function setRows(list) {
    rows = list || [];
    sel = new Set();
    cursor = anchor = -1;
    colW = cols.map(guessWidth);
    applyWidths();
    scroll.scrollTop = 0;
    order();
  }
  /** Select this row alone and bring it into view (from outside: a click on it elsewhere). */
  function revealRow(r) {
    const i = rows.indexOf(r);
    const p = i < 0 ? -1 : view.indexOf(i);
    if (p < 0) return false;
    sel = new Set([i]);
    cursor = anchor = p;
    // in the middle of the table, unless it is already in sight
    const seen = scroll.clientHeight - head.offsetHeight;
    const y = p * ROW;
    if (y < scroll.scrollTop || y + ROW > scroll.scrollTop + seen) scroll.scrollTop = Math.max(0, y - seen / 2);
    paint();
    marks();
    return true;
  }
  drawHead();
  setRows(rows);
  return { el, refresh: order, setRows, selected: selectedRows, reveal: revealRow };
}
