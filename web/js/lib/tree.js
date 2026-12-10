// Phylogenetic trees: Newick parsing, midpoint rooting, and a rectangular
// phylogram drawn as SVG (branch lengths to scale, support values on nodes).

/** Parse Newick into { name, length, support, children[] }. */
export function parseNewick(text) {
  const s = text.trim().replace(/;$/, "");
  let i = 0;
  function label() {
    if (s[i] === "'") { // quoted label
      const j = s.indexOf("'", i + 1);
      const v = s.slice(i + 1, j);
      i = j + 1;
      return v;
    }
    const j = i;
    while (i < s.length && !",():;".includes(s[i])) i++;
    return s.slice(j, i).trim();
  }
  function node() {
    const n = { name: "", length: 0, support: null, children: [] };
    if (s[i] === "(") {
      i++;
      for (;;) {
        n.children.push(node());
        if (s[i] === ",") { i++; continue; }
        if (s[i] !== ")") throw new Error("Bad Newick near position " + i);
        i++;
        break;
      }
      const l = label();
      // FastTree writes local support values as internal-node labels
      if (l && !isNaN(Number(l))) n.support = Number(l);
      else n.name = l;
    } else {
      n.name = label();
    }
    if (s[i] === ":") {
      i++;
      const j = i;
      while (i < s.length && !",();".includes(s[i])) i++;
      n.length = Math.max(0, Number(s.slice(j, i)) || 0);
    }
    return n;
  }
  const root = node();
  if (i < s.length) throw new Error("Unexpected text after the tree");
  return root;
}

export function leaves(n, out = []) {
  if (!n.children.length) out.push(n);
  for (const c of n.children) leaves(c, out);
  return out;
}

/** The tree as an undirected graph: nodes (each with `ref`, its node in the tree) and edges [to, length, support]. */
function graphOf(tree) {
  let id = 0;
  const nodes = [];
  const adj = new Map();
  (function add(n, parent) {
    const me = { id: id++, name: n.name, support: n.support, ref: n };
    nodes.push(me);
    adj.set(me.id, []);
    if (parent) {
      adj.get(me.id).push([parent.id, n.length, n.support]);
      adj.get(parent.id).push([me.id, n.length, n.support]);
    }
    for (const c of n.children) add(c, me);
  })(tree, null);
  return { nodes, adj };
}

/** A new tree rooted on the edge u-v, `toU` along it from u. */
function rootOnEdge({ nodes, adj }, u, v, toU) {
  const [, edgeLen, support] = adj.get(v).find(([w]) => w === u);
  function build(x, from, length, sup) {
    const n = { name: nodes[x].name, length, support: sup, children: [] };
    for (const [w, len, s] of adj.get(x)) {
      if (w === from) continue;
      n.children.push(build(w, x, len, s));
    }
    // a former internal node keeps its support on the edge above it
    if (n.children.length === 0) n.support = null;
    // a former root with one child left: join its two edges into one
    if (n.children.length === 1 && x !== u && x !== v) {
      const only = n.children[0];
      only.length += n.length;
      return only;
    }
    return n;
  }
  const a = build(u, v, toU, support);
  const b = build(v, u, Math.max(0, edgeLen - toU), support);
  return { name: "", length: 0, support: null, children: [a, b] };
}

/**
 * Re-root at the midpoint of the longest leaf-to-leaf path (the usual choice for
 * an unrooted tree when there is no outgroup). Returns a new tree.
 */
export function midpointRoot(tree) {
  const g = graphOf(tree);
  const { nodes, adj } = g;
  if (nodes.length < 3) return tree;
  const isLeaf = (v) => adj.get(v).length === 1;
  function farthest(src) {
    const dist = new Map([[src, 0]]);
    const prev = new Map();
    const stack = [src];
    while (stack.length) {
      const v = stack.pop();
      for (const [w, len] of adj.get(v)) {
        if (dist.has(w)) continue;
        dist.set(w, dist.get(v) + len);
        prev.set(w, v);
        stack.push(w);
      }
    }
    let best = src;
    for (const [v, d] of dist) if (isLeaf(v) && d > dist.get(best)) best = v;
    return { best, dist, prev };
  }
  const a = farthest(nodes.find((n) => isLeaf(n.id)).id).best;
  const { best: b, dist, prev } = farthest(a);
  const half = dist.get(b) / 2;
  if (half === 0) return tree;
  // walk back from b to the edge containing the midpoint
  let v = b;
  while (dist.get(prev.get(v)) > half) v = prev.get(v);
  const u = prev.get(v); // dist(u) <= half < dist(v)
  return rootOnEdge(g, u, v, half - dist.get(u));
}

/**
 * Re-root on the branch above `node` (a node of `tree`), halfway along it: the
 * clade under `node` becomes one side of the root. Returns a new tree.
 */
export function rerootAbove(tree, node) {
  if (node === tree) return tree;
  const g = graphOf(tree);
  const me = g.nodes.find((n) => n.ref === node);
  if (!me) return tree;
  const [up, len] = g.adj.get(me.id)[0]; // (the first edge of a non-root node is to its parent)
  return rootOnEdge(g, me.id, up, len / 2);
}

/** The node whose tips are exactly `names` (or, unrooted, the rest of the tips), or null. */
export function cladeOf(tree, names) {
  const want = new Set(names);
  const all = leaves(tree).length;
  let found = null;
  (function walk(n) {
    if (found) return [];
    const tips = n.children.length ? n.children.flatMap(walk) : [n.name];
    if (!found && n !== tree && tips.length === want.size && tips.every((t) => want.has(t))) found = { node: n, flip: false };
    if (!found && n !== tree && tips.length === all - want.size && tips.every((t) => !want.has(t))) found = { node: n, flip: true };
    return tips;
  })(tree);
  return found;
}

/** The tree as Newick text (branch lengths, support values as inner labels). */
export function toNewick(tree) {
  const label = (s) => (/[\s,():;'\[\]]/.test(s) ? `'${s.replace(/'/g, "''")}'` : s);
  const num = (x) => String(Number(x.toPrecision(8)));
  function out(n, root) {
    let s = n.children.length ? `(${n.children.map((c) => out(c, false)).join(",")})` : "";
    if (n.children.length) { if (n.support != null) s += num(n.support); else if (n.name) s += label(n.name); }
    else s += label(n.name);
    if (!root) s += ":" + num(n.length || 0);
    return s;
  }
  return out(tree, true) + ";\n";
}

/** Sort children so the larger clade comes last (a "ladderised" tree reads better); dir -1: first. */
export function ladderize(n, dir = 1) {
  for (const c of n.children) ladderize(c, dir);
  n.children.sort((x, y) => dir * (leaves(x).length - leaves(y).length));
  return n;
}

/**
 * Draw a rectangular phylogram into an <svg>. Leaf labels at the tips, a scale bar
 * in substitutions per site, and support values (from 0.70, or 70 out of 100) on internal nodes.
 */
export function drawTree(svg, tree, { highlight = null } = {}) {
  const NS = "http://www.w3.org/2000/svg";
  const el = (tag, attrs, text) => {
    const e = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
    if (text != null) e.textContent = text;
    return e;
  };
  const tips = leaves(tree);
  const ROW = 22, PAD = 16, W = 760;
  const labelW = Math.min(260, Math.max(...tips.map((t) => t.name.length)) * 7.4 + 12);
  // depth from the root
  let maxDepth = 0;
  (function depth(n, d) {
    n._d = d + n.length;
    if (n === tree) n._d = 0;
    maxDepth = Math.max(maxDepth, n._d);
    for (const c of n.children) depth(c, n._d);
  })(tree, 0);
  const plotW = W - 2 * PAD - labelW;
  const x = (d) => PAD + (maxDepth ? (d / maxDepth) * plotW : 0);
  let row = 0;
  (function place(n) {
    if (!n.children.length) { n._y = PAD + row++ * ROW + ROW / 2; return; }
    for (const c of n.children) place(c);
    n._y = (n.children[0]._y + n.children[n.children.length - 1]._y) / 2;
  })(tree);
  const H = PAD * 2 + tips.length * ROW + 34;

  svg.replaceChildren();
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  svg.setAttribute("class", "tree");
  const g = el("g", {});
  svg.append(g);
  (function edges(n, parentD) {
    const nx = x(n._d);
    if (n !== tree) g.append(el("line", { x1: x(parentD), y1: n._y, x2: nx, y2: n._y, class: "branch" }));
    if (n.children.length) {
      const ys = n.children.map((c) => c._y);
      g.append(el("line", { x1: nx, y1: Math.min(...ys), x2: nx, y2: Math.max(...ys), class: "branch" }));
      // FastTree writes 0–1, IQ-TREE 0–100: in both, show the well-supported ones
      if (n !== tree && n.support != null && n.support >= (n.support <= 1 ? 0.7 : 70)) {
        g.append(el("text", { x: nx - 4, y: n._y - 4, "text-anchor": "end", class: "support" },
          n.support <= 1 ? n.support.toFixed(2) : String(n.support)));
      }
      for (const c of n.children) edges(c, n._d);
    } else {
      g.append(el("circle", { cx: nx, cy: n._y, r: 3, class: n.name === highlight ? "tip ref" : "tip" }));
      g.append(el("text", { x: nx + 8, y: n._y + 4, class: n.name === highlight ? "tip-label ref" : "tip-label" }, n.name));
    }
  })(tree, 0);

  // scale bar: a round number near a fifth of the tree depth
  if (maxDepth > 0) {
    const raw = maxDepth / 5;
    const p = 10 ** Math.floor(Math.log10(raw));
    const step = [1, 2, 5, 10].map((m) => m * p).find((v) => v >= raw * 0.75) || p;
    const y = H - PAD - 10;
    g.append(el("line", { x1: x(0), y1: y, x2: x(step), y2: y, class: "scale" }));
    g.append(el("text", { x: x(0), y: y + 16, class: "scale-label" },
      `${Number(step.toPrecision(2))} substitutions per site`));
  }
  return svg;
}
