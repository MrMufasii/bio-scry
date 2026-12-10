// Side by side: the document area as one side or two (left and right, or top and bottom),
// each with its own tab strip, divided by a splitter. Which tab is on which side is
// app.js's business; this keeps the frame: the two sides, the splitter, the focus mark
// and where a dragged tab would land.
import { $, h, dragHandle } from "./dom.js";

// (a narrow window shows one side; the tabs keep their sides for when it is wide again)
const narrow = matchMedia("(max-width: 900px)");

/**
 * onFocus(side): the other side was clicked. onResized(): the splitter was let go.
 * onNarrow(): the window became narrow or wide.
 */
export function workspace({ onFocus, onResized, onNarrow }) {
  const strips = [$("#tabs"), h("div.tabs", { role: "tablist", "aria-label": "Tabs on the other side" })];
  const bodies = [$("#panes"), h("div.panes")];
  const panes = [h("div.dpane"), h("div.dpane")];
  const bar = h("div.split.doc-split", { role: "separator", title: "Drag to resize. Double-click to share evenly." });
  const mark = h("div.doc-drop", { hidden: true });
  const docs = h("div.docs");
  strips[0].before(docs);
  panes[0].append(strips[0], bodies[0]);
  panes[1].append(strips[1], bodies[1]);
  docs.append(panes[0], bar, panes[1]);
  document.body.append(mark);

  // two: split; down: top and bottom; size: the first side's share; focus: the side worked in
  const st = { two: false, down: false, size: 0.5, focus: 0 };
  const shown = () => st.two && !narrow.matches;

  function apply() {
    const two = shown();
    docs.classList.toggle("two", two);
    docs.classList.toggle("down", st.down);
    panes[1].hidden = bar.hidden = !two;
    panes[0].style.flexBasis = two ? `${(st.size * 100).toFixed(2)}%` : "";
    bar.setAttribute("aria-orientation", st.down ? "horizontal" : "vertical");
    panes.forEach((p, i) => p.classList.toggle("focus", two && i === st.focus));
  }

  dragHandle(bar, () => ({ total: st.down ? docs.clientHeight : docs.clientWidth, size: st.size }),
    (s, dx, dy) => { st.size = Math.max(0.15, Math.min(0.85, s.size + (st.down ? dy : dx) / Math.max(1, s.total))); apply(); },
    () => onResized?.());
  bar.addEventListener("dblclick", () => { st.size = 0.5; apply(); onResized?.(); });

  // a click on the other side moves the focus there (a tab's own click does that itself)
  panes.forEach((p, i) => p.addEventListener("pointerdown", (e) => {
    if (shown() && i !== st.focus && !e.target.closest?.(".tab")) onFocus?.(i);
  }, true));

  narrow.addEventListener("change", () => { apply(); onNarrow?.(); });

  const inside = (b, x, y) => x >= b.left && x <= b.right && y >= b.top && y <= b.bottom;
  /**
   * Where a tab dragged from side `from` would land at (x, y): { side, rect } (the other
   * side), { split: "right" | "down", rect } (an edge of a single side), or null.
   * canSplit: the tab is not alone on its side.
   */
  function dropAt(x, y, from, canSplit) {
    const r = docs.getBoundingClientRect();
    if (!inside(r, x, y)) return null;
    if (shown()) {
      const other = 1 - from;
      const b = panes[other].getBoundingClientRect();
      return inside(b, x, y) ? { side: other, rect: b } : null;
    }
    if (!canSplit || narrow.matches) return null;
    const top = strips[0].getBoundingClientRect().bottom;
    if (y < top) return null;
    const w = r.width, hh = r.bottom - top;
    if (x > r.right - Math.max(80, w * 0.25)) return { split: "right", rect: { left: r.left + w / 2, top, width: w / 2, height: hh } };
    if (y > r.bottom - Math.max(60, hh * 0.25)) return { split: "down", rect: { left: r.left, top: top + hh / 2, width: w, height: hh / 2 } };
    return null;
  }
  /** Show where a dragged tab would land (null hides it). */
  function markDrop(rect) {
    mark.hidden = !rect;
    if (!rect) return;
    Object.assign(mark.style, { left: rect.left + "px", top: rect.top + "px", width: rect.width + "px", height: rect.height + "px" });
  }

  apply();
  return { st, strips, bodies, panes, shown, apply, dropAt, markDrop, isNarrow: () => narrow.matches };
}
