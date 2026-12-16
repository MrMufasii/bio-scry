// Things that float above the window: context menus, dialogs and the command palette.
import { h, fill, icon, keyLabel } from "./dom.js";

let openMenu = null;
export function closeMenu() { openMenu?.remove(); openMenu = null; }

/**
 * A menu at a point or under an element. items: { label, run, key, disabled, danger,
 * checked } or "-" for a separator; null entries are skipped.
 */
export function menu(at, items) {
  closeMenu();
  items = items.filter(Boolean);
  while (items[0] === "-") items.shift();
  while (items.at(-1) === "-") items.pop();
  const el = h("div.menu", { role: "menu", tabIndex: -1 }, items.map((it) => (it === "-" ? h("div.menu-sep")
    : h("button.menu-item" + (it.danger ? ".danger" : ""), { type: "button", role: "menuitem", disabled: !!it.disabled, title: it.title || null,
      onclick: () => { closeMenu(); it.run(); } },
    h("span.menu-check", it.checked ? "✓" : ""), h("span.menu-label", it.label), it.key ? h("kbd", keyLabel(it.key)) : null))));
  document.body.append(el);
  const r = at instanceof Element ? at.getBoundingClientRect() : null;
  let x = r ? r.left : at.x, y = r ? r.bottom + 4 : at.y;
  const b = el.getBoundingClientRect();
  if (x + b.width > innerWidth - 8) x = Math.max(8, (r ? r.right : x) - b.width);
  if (y + b.height > innerHeight - 8) y = Math.max(8, (r ? r.top - 4 : y) - b.height);
  el.style.left = x + "px";
  el.style.top = y + "px";
  openMenu = el;
  el.focus();
  el.addEventListener("keydown", (e) => {
    const btns = [...el.querySelectorAll("button:not(:disabled)")];
    const i = btns.indexOf(document.activeElement);
    if (e.key === "ArrowDown") { e.preventDefault(); btns[(i + 1) % btns.length]?.focus(); }
    else if (e.key === "ArrowUp") { e.preventDefault(); btns[(i - 1 + btns.length) % btns.length]?.focus(); }
    else if (e.key === "Escape") { e.preventDefault(); closeMenu(); }
  });
  return el;
}
addEventListener("pointerdown", (e) => { if (openMenu && !openMenu.contains(e.target)) closeMenu(); }, true);
addEventListener("blur", closeMenu);
addEventListener("resize", closeMenu);

/**
 * A modal dialog. body: nodes; buttons: [{ label, primary, danger, run }] (run may
 * return false to keep the dialog open). Returns { close, el }.
 */
export function dialog({ title, body, buttons = [], wide = false, cls = "" }) {
  const dlg = h("dialog.dialog" + (wide ? ".wide" : "") + (cls ? "." + cls : ""));
  const close = () => { dlg.close(); dlg.remove(); };
  fill(dlg,
    h("header.dialog-head", h("h2", title),
      h("button.icon-btn", { type: "button", "aria-label": "Close", onclick: close }, icon("x"))),
    h("div.dialog-body", body),
    buttons.length ? h("footer.dialog-foot", buttons.map((b) => h("button.btn" + (b.primary ? ".primary" : "") + (b.danger ? ".danger" : ""),
      { type: "button", autofocus: !!b.primary, onclick: async () => { if ((await b.run?.()) !== false) close(); } }, b.label))) : null);
  dlg.addEventListener("cancel", (e) => { e.preventDefault(); close(); });
  dlg.addEventListener("pointerdown", (e) => { if (e.target === dlg) close(); });
  document.body.append(dlg);
  dlg.showModal();
  return { close, el: dlg };
}

/** Ask before something that cannot be undone. Resolves true or false. */
export function confirm({ title, text, action = "OK", danger = false }) {
  return new Promise((resolve) => {
    let answered = false;
    const d = dialog({ title, body: h("p", text), buttons: [
      { label: "Cancel", run: () => { answered = true; resolve(false); } },
      { label: action, primary: !danger, danger, run: () => { answered = true; resolve(true); } }] });
    d.el.addEventListener("close", () => { if (!answered) resolve(false); });
  });
}

/** Ask for one line of text. Resolves the text or null. */
export function ask({ title, label, value = "", action = "OK", allowEmpty = false }) {
  return new Promise((resolve) => {
    let out = null;
    const input = h("input", { type: "text", value, spellcheck: false });
    const d = dialog({ title, body: h("label.field", h("span.label", label), input), buttons: [
      { label: "Cancel" },
      { label: action, primary: true, run: () => { out = input.value.trim() || (allowEmpty ? "" : null); } }] });
    input.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); out = input.value.trim() || (allowEmpty ? "" : null); d.close(); } });
    d.el.addEventListener("close", () => resolve(out));
    input.focus();
    input.select();
  });
}

/**
 * The command palette. getItems() -> [{ label, hint, group, key, run, keywords }].
 * Typing filters by every word; Enter runs the highlighted item.
 */
export function palette(getItems, placeholder = "Search samples, tools and commands") {
  const items = getItems();
  const input = h("input", { type: "text", placeholder, spellcheck: false, "aria-label": placeholder });
  const list = h("div.pal-list", { role: "listbox" });
  const dlg = h("dialog.palette", h("div.pal-input", icon("search"), input), list);
  const close = () => { dlg.close(); dlg.remove(); };
  let shown = [];
  let at = 0;
  function render() {
    const words = input.value.toLowerCase().split(/\s+/).filter(Boolean);
    const score = (it) => {
      const text = `${it.label} ${it.group || ""} ${it.hint || ""} ${it.keywords || ""}`.toLowerCase();
      if (!words.every((w) => text.includes(w))) return -1;
      const l = it.label.toLowerCase();
      return words.length && l.startsWith(words[0]) ? 2 : words.length && l.includes(words[0]) ? 1 : 0;
    };
    shown = items.map((it, i) => ({ it, s: score(it), i })).filter((x) => x.s >= 0)
      .sort((a, b) => (words.length ? b.s - a.s : 0) || a.i - b.i).map((x) => x.it).slice(0, 60);
    at = Math.min(at, Math.max(0, shown.length - 1));
    let group = null;
    fill(list, shown.length ? shown.map((it, i) => {
      const head = !words.length && it.group !== group ? h("div.pal-group", it.group) : null;
      group = it.group;
      return [head, h("button.pal-item", { type: "button", role: "option", "aria-selected": String(i === at),
        onclick: () => { close(); it.run(); }, onpointermove: () => { if (at !== i) { at = i; mark(); } } },
      h("span.pal-label", it.label), it.hint ? h("span.pal-hint", it.hint) : null,
      words.length && it.group ? h("span.pal-kind", it.group) : null, it.key ? h("kbd", keyLabel(it.key)) : null)];
    }) : h("div.pal-empty", "Nothing matches."));
  }
  function mark() {
    [...list.querySelectorAll(".pal-item")].forEach((el, i) => el.setAttribute("aria-selected", String(i === at)));
  }
  input.addEventListener("input", () => { at = 0; render(); });
  input.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      at = (at + (e.key === "ArrowDown" ? 1 : -1) + shown.length) % Math.max(1, shown.length);
      mark();
      list.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
    } else if (e.key === "Enter") {
      e.preventDefault();
      const it = shown[at];
      if (it) { close(); it.run(); }
    }
  });
  dlg.addEventListener("cancel", (e) => { e.preventDefault(); close(); });
  dlg.addEventListener("pointerdown", (e) => { if (e.target === dlg) close(); });
  document.body.append(dlg);
  render();
  dlg.showModal();
  input.focus();
}
