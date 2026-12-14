// A structure viewer drawn on a plain 2D canvas: no WebGL, no library, nothing to
// download. Atoms are turned by a rotation matrix, sorted back to front and painted.
// That is enough for the few thousand residues a microbiology group looks at, and it
// behaves the same in every browser, including ones where WebGL is turned off.
//
// Styles: ribbon (a tube through the alpha carbons, thicker where the file says
// helix or strand), backbone, sticks (bonds from distance) and spheres (van der
// Waals radii). Picking, measuring and the PNG export all read the same projection.
import { h } from "../ui/dom.js";
import { VDW, ELEMENT_COLOUR, bondsOf, distance } from "../lib/structure.js";

const CHAIN_COLOURS = ["#3d7fd1", "#d9541f", "#1c8257", "#8064a2", "#b5890f", "#c5352b", "#2a9d9b", "#8a6d3b"];
/** The picked residues: a colour no other scheme here uses. */
export const PICK = "#f2c200";
const SS_COLOUR = { helix: "#d9541f", sheet: "#3d7fd1", coil: "#8b949e" };
/** Kyte-Doolittle, mapped blue (hydrophilic) to orange (hydrophobic). */
function hydroColour(letter, KD) {
  const v = Math.max(-4.5, Math.min(4.5, KD[letter] ?? 0));
  const t = (v + 4.5) / 9;
  return mix("#3d7fd1", "#d9541f", t);
}
function mix(a, b, t) {
  const pa = [1, 3, 5].map((i) => parseInt(a.substr(i, 2), 16));
  const pb = [1, 3, 5].map((i) => parseInt(b.substr(i, 2), 16));
  return "#" + pa.map((v, i) => Math.round(v + (pb[i] - v) * Math.max(0, Math.min(1, t))).toString(16).padStart(2, "0")).join("");
}

const identity = () => [1, 0, 0, 0, 1, 0, 0, 0, 1];
function multiply(a, b) {
  const o = new Array(9);
  for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) {
    o[r * 3 + c] = a[r * 3] * b[c] + a[r * 3 + 1] * b[3 + c] + a[r * 3 + 2] * b[6 + c];
  }
  return o;
}
function rotation(axis, angle) {
  const [x, y, z] = axis;
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  const t = 1 - c;
  return [t * x * x + c, t * x * y - s * z, t * x * z + s * y,
    t * x * y + s * z, t * y * y + c, t * y * z - s * x,
    t * x * z - s * y, t * y * z + s * x, t * z * z + c];
}

export const STYLES = { ribbon: "Ribbon", backbone: "Backbone", sticks: "Sticks", spheres: "Spheres" };
export const COLOURINGS = { chain: "Chain", ss: "Secondary structure", bfactor: "B-factor", hydro: "Hydrophobicity", track: "Analysis track" };

/**
 * Make a viewer inside `host`.
 *   onPick(residue, atom)   a click on an atom (null when the click hits nothing)
 *   onMeasure(text)         a distance was measured, or cleared (null)
 *   trackColour(residue)    a colour for "Analysis track" colouring, or null
 * Returns { el, setStructure, setStyle, setColouring, setShow, setSelection, focus,
 *           setMeasuring, clearMeasure, toPng, redraw, state, destroy }.
 */
export function structureViewer(host, { onPick, onMeasure, trackColour, KD } = {}) {
  const canvas = h("canvas.p3-canvas", { tabIndex: 0, "aria-label": "Structure" });
  const hint = h("p.p3-hint");
  const el = h("div.p3-view", canvas, hint);
  host.append(el);
  const ctx = canvas.getContext("2d");

  let st = null;
  let bonds = [];
  let bonded = new Set();             // atoms that have at least one bond
  let style = "ribbon";
  let colouring = "chain";
  const show = { waters: false, ligands: true, chains: new Set() };
  let selection = new Set();          // residue keys
  let measuring = false;
  let measurePair = [];
  let rot = identity();
  let zoom = 1;
  let pan = { x: 0, y: 0 };
  let projected = [];                 // { atom, x, y, z, r } from the last paint
  let heavy = false;                  // too many atoms for per-atom styles
  let raf = 0;

  const chainIndex = new Map();
  const colourOfChain = (id) => CHAIN_COLOURS[(chainIndex.get(id) ?? 0) % CHAIN_COLOURS.length];

  function atomColour(a) {
    const r = a.residue;
    if (selection.size && r && selection.has(r.key)) return PICK;
    if (colouring === "chain") return r && r.kind === "ligand" ? (ELEMENT_COLOUR[a.element] || "#9aa3ad") : colourOfChain(a.chain);
    if (colouring === "ss") return r ? SS_COLOUR[r.ss] || SS_COLOUR.coil : SS_COLOUR.coil;
    if (colouring === "bfactor") {
      const lo = st.bLow;
      const hi = st.bHigh;
      return mix("#3d7fd1", "#c5352b", hi > lo ? (a.b - lo) / (hi - lo) : 0.5);
    }
    if (colouring === "hydro") return r && r.kind === "protein" ? hydroColour(r.letter, KD || {}) : "#8b949e";
    if (colouring === "track") return (r && trackColour?.(r)) || "#8b949e";
    return ELEMENT_COLOUR[a.element] || "#9aa3ad";
  }

  const visible = (a) => {
    const r = a.residue;
    if (!r) return false;
    if (show.chains.size && !show.chains.has(a.chain)) return false;
    if (r.kind === "water") return show.waters;
    if (r.kind === "ligand") return show.ligands;
    return true;
  };

  function resize() {
    const box = el.getBoundingClientRect();
    const dpr = Math.min(2, globalThis.devicePixelRatio || 1);
    const w = Math.max(80, Math.round(box.width));
    const hh = Math.max(80, Math.round(box.height));
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(hh * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(hh * dpr);
      canvas.style.width = w + "px";
      canvas.style.height = hh + "px";
    }
    return { w, hh, dpr };
  }

  function paint({ opaque = false } = {}) {
    raf = 0;
    const { w, hh, dpr } = resize();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, hh);
    if (opaque) { ctx.fillStyle = "#ffffff"; ctx.fillRect(0, 0, w, hh); }   // a saved picture has a white ground
    if (!st || !st.atoms.length) {
      ctx.fillStyle = getComputedStyle(el).getPropertyValue("--ink-3") || "#888";
      ctx.font = "13px system-ui, sans-serif";
      ctx.textAlign = "center";
      ctx.fillText("No structure yet.", w / 2, hh / 2);
      return;
    }
    const scale = (Math.min(w, hh) / (2.4 * st.radius)) * zoom;
    const cx = w / 2 + pan.x;
    const cy = hh / 2 + pan.y;
    const c = st.centre;
    projected = [];
    const atoms = st.atoms;
    for (let i = 0; i < atoms.length; i++) {
      const a = atoms[i];
      if (!visible(a)) continue;
      const dx = a.x - c.x;
      const dy = a.y - c.y;
      const dz = a.z - c.z;
      projected.push({ a,
        x: cx + (rot[0] * dx + rot[1] * dy + rot[2] * dz) * scale,
        y: cy - (rot[3] * dx + rot[4] * dy + rot[5] * dz) * scale,
        z: rot[6] * dx + rot[7] * dy + rot[8] * dz });
    }
    const byAtom = new Map(projected.map((p) => [p.a, p]));
    ctx.lineCap = "round";
    ctx.lineJoin = "round";

    if (style === "spheres" || (style === "sticks" && !heavy)) {
      if (style === "spheres") {
        const sorted = projected.slice().sort((p, q) => p.z - q.z);
        for (const p of sorted) {
          const r = Math.max(1, (VDW[p.a.element] || 1.6) * scale * 0.9);
          ctx.globalAlpha = 1;
          ctx.fillStyle = shade(atomColour(p.a), p.z, st.radius);
          ctx.beginPath();
          ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
          ctx.fill();
        }
      } else {
        drawSticks(byAtom, scale);
      }
    } else if (style === "sticks") {
      drawSticks(byAtom, scale, true);
    }
    if (style === "ribbon" || style === "backbone") drawTrace(byAtom, scale);
    if (style === "ribbon" || style === "backbone") drawSticks(byAtom, scale, true); // ligands keep their sticks
    if (style !== "spheres") drawLoneAtoms(scale);

    // what is measured
    if (measurePair.length) {
      ctx.globalAlpha = 1;
      ctx.strokeStyle = "#d9541f";
      ctx.setLineDash([4, 3]);
      ctx.lineWidth = 1.5;
      const pts = measurePair.map((a) => byAtom.get(a)).filter(Boolean);
      if (pts.length === 2) {
        ctx.beginPath();
        ctx.moveTo(pts[0].x, pts[0].y);
        ctx.lineTo(pts[1].x, pts[1].y);
        ctx.stroke();
      }
      ctx.setLineDash([]);
      for (const p of pts) {
        ctx.beginPath();
        ctx.arc(p.x, p.y, 4, 0, Math.PI * 2);
        ctx.stroke();
      }
    }
    ctx.globalAlpha = 1;
  }

  /** Atoms with no bond (waters, metal ions) as dots, or they would not show at all. */
  function drawLoneAtoms(scale) {
    for (const p of projected) {
      if (bonded.has(p.a)) continue;
      const kind = p.a.residue?.kind;
      if (kind !== "water" && kind !== "ligand") continue;
      const r = kind === "water" ? Math.max(1.5, scale * 0.25) : Math.max(2.5, (VDW[p.a.element] || 1.6) * scale * 0.4);
      ctx.fillStyle = shade(kind === "water" ? (selection.size && selection.has(p.a.residue.key) ? PICK : "#d6453b") : atomColour(p.a), p.z, st.radius);
      ctx.beginPath();
      ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  const shade = (colour, z, radius) => mix("#111111", colour, 0.45 + 0.55 * ((z + radius) / (2 * radius || 1)));

  function drawSticks(byAtom, scale, ligandsOnly = false) {
    const list = [];
    for (const [i, j] of bonds) {
      const a = st.atoms[i];
      const b = st.atoms[j];
      if (ligandsOnly && !(a.residue?.kind === "ligand" || b.residue?.kind === "ligand")) continue;
      const pa = byAtom.get(a);
      const pb = byAtom.get(b);
      if (!pa || !pb) continue;
      list.push([pa, pb]);
    }
    list.sort((u, v) => (u[0].z + u[1].z) - (v[0].z + v[1].z));
    ctx.lineWidth = Math.max(1.2, scale * 0.28);
    for (const [pa, pb] of list) {
      const mx = (pa.x + pb.x) / 2;
      const my = (pa.y + pb.y) / 2;
      ctx.strokeStyle = shade(atomColour(pa.a), pa.z, st.radius);
      ctx.beginPath();
      ctx.moveTo(pa.x, pa.y);
      ctx.lineTo(mx, my);
      ctx.stroke();
      ctx.strokeStyle = shade(atomColour(pb.a), pb.z, st.radius);
      ctx.beginPath();
      ctx.moveTo(mx, my);
      ctx.lineTo(pb.x, pb.y);
      ctx.stroke();
    }
  }

  /** The chain traced through its alpha carbons, smoothed and drawn back to front. */
  function drawTrace(byAtom, scale) {
    const ribbon = style === "ribbon";
    const pieces = [];
    for (const chain of st.chains) {
      if (show.chains.size && !show.chains.has(chain.id)) continue;
      const pts = [];
      for (const r of chain.polymer) {
        const ca = r.atoms.find((a) => a.name === "CA" || a.name === "P");
        const p = ca && byAtom.get(ca);
        if (p) pts.push({ p, r });
        else if (pts.length) { pieces.push(pts.splice(0, pts.length)); }
      }
      if (pts.length) pieces.push(pts);
    }
    const segs = [];
    for (const pts of pieces) {
      if (pts.length < 2) continue;
      for (let i = 0; i < pts.length - 1; i++) {
        const a = pts[i];
        const b = pts[i + 1];
        // a break in the chain (a gap in the numbering far apart in space) is not drawn
        if (Math.hypot(a.p.x - b.p.x, a.p.y - b.p.y) > 12 * scale) continue;
        segs.push({ a, b, z: (a.p.z + b.p.z) / 2 });
      }
    }
    segs.sort((u, v) => u.z - v.z);
    const base = ribbon ? scale * 0.55 : scale * 0.22;
    for (const s of segs) {
      const r = s.a.r;
      const wide = ribbon ? (r.ss === "helix" ? 2.2 : r.ss === "sheet" ? 1.8 : 1) : 1;
      ctx.lineWidth = Math.max(1.5, base * wide);
      ctx.strokeStyle = shade(atomColour(r.atoms[0]), s.a.p.z, st.radius);
      ctx.beginPath();
      ctx.moveTo(s.a.p.x, s.a.p.y);
      ctx.lineTo(s.b.p.x, s.b.p.y);
      ctx.stroke();
    }
    // the picked residues get a ring, so they can be found in a crowded view
    if (selection.size) {
      ctx.lineWidth = 2;
      ctx.strokeStyle = PICK;
      for (const pts of pieces) for (const { p, r } of pts) {
        if (!selection.has(r.key)) continue;
        ctx.beginPath();
        ctx.arc(p.x, p.y, Math.max(3, scale * 0.9), 0, Math.PI * 2);
        ctx.stroke();
      }
    }
  }

  const redraw = () => { if (!raf) raf = requestAnimationFrame(paint); };

  // --- the mouse and the keys -------------------------------------------------------------
  let drag = null;
  canvas.addEventListener("pointerdown", (e) => {
    canvas.setPointerCapture(e.pointerId);
    drag = { x: e.clientX, y: e.clientY, moved: 0, pan: e.shiftKey || e.button === 1, rot, p: { ...pan } };
  });
  canvas.addEventListener("pointermove", (e) => {
    if (!drag) return;
    const dx = e.clientX - drag.x;
    const dy = e.clientY - drag.y;
    drag.moved = Math.max(drag.moved, Math.hypot(dx, dy));
    if (drag.pan) pan = { x: drag.p.x + dx, y: drag.p.y + dy };
    else rot = multiply(multiply(rotation([0, 1, 0], dx * 0.01), rotation([1, 0, 0], dy * 0.01)), drag.rot);
    redraw();
  });
  const endDrag = (e) => {
    if (drag && drag.moved < 4) pick(e);
    drag = null;
  };
  canvas.addEventListener("pointerup", endDrag);
  canvas.addEventListener("pointercancel", () => { drag = null; });
  canvas.addEventListener("wheel", (e) => {
    e.preventDefault();
    zoom = Math.max(0.2, Math.min(14, zoom * (e.deltaY < 0 ? 1.12 : 1 / 1.12)));
    redraw();
  }, { passive: false });
  canvas.addEventListener("keydown", (e) => {
    const step = e.shiftKey ? 0.25 : 0.08;
    if (e.key === "ArrowLeft") rot = multiply(rotation([0, 1, 0], -step), rot);
    else if (e.key === "ArrowRight") rot = multiply(rotation([0, 1, 0], step), rot);
    else if (e.key === "ArrowUp") rot = multiply(rotation([1, 0, 0], -step), rot);
    else if (e.key === "ArrowDown") rot = multiply(rotation([1, 0, 0], step), rot);
    else if (e.key === "+" || e.key === "=") zoom *= 1.15;
    else if (e.key === "-") zoom /= 1.15;
    else if (e.key === "0") { rot = identity(); zoom = 1; pan = { x: 0, y: 0 }; }
    else return;
    e.preventDefault();
    redraw();
  });

  function nearest(e) {
    const box = canvas.getBoundingClientRect();
    const x = e.clientX - box.left;
    const y = e.clientY - box.top;
    let best = null;
    for (const p of projected) {
      const d = Math.hypot(p.x - x, p.y - y);
      if (d > 9) continue;
      if (!best || d - p.z * 0.02 < best.d - best.p.z * 0.02) best = { p, d };
    }
    return best?.p || null;
  }
  function pick(e) {
    const p = nearest(e);
    if (measuring) {
      if (!p) return;
      measurePair = measurePair.length >= 2 ? [p.a] : [...measurePair, p.a];
      if (measurePair.length === 2) {
        const [a, b] = measurePair;
        onMeasure?.(`${label(a)} to ${label(b)}: ${distance(a, b).toFixed(2)} Å`);
      } else onMeasure?.(null);
      redraw();
      return;
    }
    onPick?.(p?.a?.residue || null, p?.a || null);
    redraw();
  }
  const label = (a) => `${a.chain} ${a.resName}${a.resSeq} ${a.name}`;

  const ro = typeof ResizeObserver === "function" ? new ResizeObserver(redraw) : null;
  ro?.observe(el);

  return {
    el,
    canvas,
    setStructure(next) {
      st = next;
      chainIndex.clear();
      bonds = [];
      measurePair = [];
      if (!st) return redraw();
      st.chains.forEach((c, i) => chainIndex.set(c.id, i));
      let lo = Infinity;
      let hi = -Infinity;
      for (const a of st.atoms) { if (a.b < lo) lo = a.b; if (a.b > hi) hi = a.b; }
      st.bLow = Number.isFinite(lo) ? lo : 0;
      st.bHigh = Number.isFinite(hi) ? hi : 1;
      heavy = st.atoms.length > 40000;
      // bonds cost time and memory: past a size only the ligands and the small molecules get them
      const where = new Map(st.atoms.map((a, i) => [a, i]));
      const forBonds = heavy ? st.atoms.filter((a) => a.residue?.kind === "ligand") : st.atoms;
      bonds = bondsOf(forBonds).map(([i, j]) => [where.get(forBonds[i]), where.get(forBonds[j])])
        .filter(([i, j]) => i != null && j != null);
      bonded = new Set();
      for (const [i, j] of bonds) { bonded.add(st.atoms[i]); bonded.add(st.atoms[j]); }
      if (heavy) { style = "ribbon"; hint.textContent = `${st.atoms.length.toLocaleString()} atoms: the ribbon is drawn, sticks and spheres are left off to keep it quick.`; }
      else hint.textContent = "";
      rot = identity();
      zoom = 1;
      pan = { x: 0, y: 0 };
      redraw();
    },
    setStyle(s) { style = s; redraw(); },
    setColouring(c) { colouring = c; redraw(); },
    setShow(patch) {
      if (patch.waters != null) show.waters = patch.waters;
      if (patch.ligands != null) show.ligands = patch.ligands;
      if (patch.chains) show.chains = new Set(patch.chains);
      redraw();
    },
    setSelection(keys) { selection = new Set(keys || []); redraw(); },
    setMeasuring(on) { measuring = on; measurePair = []; onMeasure?.(null); redraw(); },
    clearMeasure() { measurePair = []; onMeasure?.(null); redraw(); },
    focus(residue) {
      if (!residue || !st) return;
      const ca = residue.atoms.find((a) => a.name === "CA") || residue.atoms[0];
      if (!ca) return;
      const { w, hh } = resize();
      const scale = (Math.min(w, hh) / (2.4 * st.radius)) * zoom;
      const c = st.centre;
      const dx = ca.x - c.x;
      const dy = ca.y - c.y;
      const dz = ca.z - c.z;
      pan = { x: -(rot[0] * dx + rot[1] * dy + rot[2] * dz) * scale, y: (rot[3] * dx + rot[4] * dy + rot[5] * dz) * scale };
      redraw();
    },
    reset() { rot = identity(); zoom = 1; pan = { x: 0, y: 0 }; redraw(); },
    heavy: () => heavy,
    toPng() {
      paint({ opaque: true });
      return new Promise((ok) => canvas.toBlob((b) => { paint(); ok(b); }, "image/png"));
    },
    redraw,
    destroy() { ro?.disconnect(); cancelAnimationFrame(raf); el.remove(); },
  };
}

/** The little legend under the viewer, so a colour can be read without guessing. */
export function viewerLegend(colouring, st) {
  if (colouring === "ss") return [["helix", SS_COLOUR.helix], ["sheet", SS_COLOUR.sheet], ["coil", SS_COLOUR.coil]];
  if (colouring === "bfactor") return [[`low (${(st?.bLow ?? 0).toFixed(0)})`, "#3d7fd1"], [`high (${(st?.bHigh ?? 0).toFixed(0)})`, "#c5352b"]];
  if (colouring === "hydro") return [["hydrophilic", "#3d7fd1"], ["hydrophobic", "#d9541f"]];
  if (colouring === "chain") return (st?.chains || []).map((c, i) => [`chain ${c.id}`, CHAIN_COLOURS[i % CHAIN_COLOURS.length]]);
  return [];
}
