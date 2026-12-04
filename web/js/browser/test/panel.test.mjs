// A run through the genome browser's tool panel (browser-tools.js) without a
// browser: the forms of tpl-browser are read from web/index.html into a small
// stand-in DOM, igv.js is a stub that records the tracks it is given, and the
// tool runner starts the Node WebAssembly builds of Primer3 and BLAST+ from the
// build cache (the same programs the page runs). Every tool is used once on
// phage lambda with a two-gene annotation, as a user would: fill the form,
// submit, read the table, take the downloads.
//
//   node web/js/browser/test/panel.test.mjs      (or tools/browser/test.sh)
//
// This checks the wiring (ids, forms, tables, tracks, downloads); how the panel
// looks is for the browser.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, existsSync, openSync, closeSync, readdirSync, statSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { resolveObjectURL } from "node:buffer";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";

const here = dirname(fileURLToPath(import.meta.url));
const BUILD = process.env.BUILD_ROOT || join(process.env.HOME || "", ".cache/bioinfo-universal");

// --- a small DOM -----------------------------------------------------------------------------
class Node {}
class Text extends Node {
  constructor(t) { super(); this.nodeType = 3; this.text = String(t); this.parent = null; }
  get textContent() { return this.text; }
}
const VOID = new Set(["input", "br", "hr", "img", "meta", "link"]);
const saved = []; // downloads: { name, text }
class El extends Node {
  constructor(tag) {
    super();
    this.nodeType = 1;
    this.tagName = tag.toUpperCase();
    this.children_ = [];
    this.parent = null;
    this.attrs = {};
    this.listeners = {};
    this.style = {};
    this._value = undefined;
    this._checked = undefined;
  }
  get children() { return this.children_.filter((c) => c instanceof El); }
  get id() { return this.attrs.id || ""; }
  get className() { return this.attrs.class || ""; }
  set className(v) { this.attrs.class = v; }
  get classList() {
    const el = this;
    const get = () => (el.attrs.class || "").split(/\s+/).filter(Boolean);
    const set = (l) => { el.attrs.class = l.join(" "); };
    return {
      contains: (c) => get().includes(c),
      add: (...c) => set([...new Set([...get(), ...c])]),
      remove: (...c) => set(get().filter((x) => !c.includes(x))),
      toggle: (c, on) => { const has = get().includes(c); const want = on === undefined ? !has : !!on; set(want ? [...new Set([...get(), c])] : get().filter((x) => x !== c)); return want; },
    };
  }
  get dataset() { return new Proxy({}, { get: (_, k) => this.attrs["data-" + String(k)] }); }
  get hidden() { return "hidden" in this.attrs; }
  set hidden(v) { if (v) this.attrs.hidden = ""; else delete this.attrs.hidden; }
  get placeholder() { return this.attrs.placeholder || ""; }
  set placeholder(v) { this.attrs.placeholder = v; }
  get value() {
    if (this._value !== undefined) return this._value;
    if (this.tagName === "SELECT") {
      const opts = this.querySelectorAll("option");
      return (opts.find((o) => "selected" in o.attrs) || opts[0])?.attrs.value ?? "";
    }
    return this.attrs.value ?? "";
  }
  set value(v) {
    if (this.tagName === "SELECT" && !this.querySelectorAll("option").some((o) => o.attrs.value === v)) throw new Error(`no option "${v}" in #${this.id}`);
    this._value = String(v);
  }
  get checked() { return this._checked !== undefined ? this._checked : "checked" in this.attrs; }
  set checked(v) { this._checked = !!v; }
  get textContent() { return this.children_.map((c) => c.textContent).join(""); }
  set textContent(v) { this.replaceChildren(String(v)); }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
  append(...kids) {
    for (const k of kids) {
      const n = k instanceof Node ? k : new Text(k);
      if (n.parent) n.remove?.();
      n.parent = this;
      this.children_.push(n);
    }
  }
  replaceChildren(...kids) { for (const c of this.children_) c.parent = null; this.children_ = []; this.append(...kids); }
  remove() { if (this.parent) { this.parent.children_ = this.parent.children_.filter((c) => c !== this); this.parent = null; } }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  dispatch(type, extra = {}) {
    const ev = { type, target: this, preventDefault() {}, ...extra };
    for (const fn of this.listeners[type] || []) fn(ev);
  }
  click() {
    if (this.tagName === "A" && this.attrs.download && String(this.attrs.href).startsWith("blob:") && !(this.listeners.click || []).length) {
      const blob = resolveObjectURL(this.attrs.href);
      saved.push({ name: this.attrs.download, text: blob.text() });
      return;
    }
    this.dispatch("click");
  }
  select() {}
  all(out = []) { for (const c of this.children) { out.push(c); c.all(out); } return out; }
  matches(sel) {
    const m = /^([a-zA-Z0-9]+)?((?:[#.][\w-]+)*)(?:\[([\w-]+)(?:="([^"]*)")?\])?(:first-child)?$/.exec(sel);
    if (!m) throw new Error("selector not supported by the test DOM: " + sel);
    if (m[1] && this.tagName !== m[1].toUpperCase()) return false;
    for (const part of m[2].match(/[#.][\w-]+/g) || []) {
      if (part[0] === "#" ? this.id !== part.slice(1) : !this.classList.contains(part.slice(1))) return false;
    }
    if (m[3] && (!(m[3] in this.attrs) || (m[4] !== undefined && this.attrs[m[3]] !== m[4]))) return false;
    if (m[5] && this.parent?.children[0] !== this) return false;
    return true;
  }
  querySelectorAll(sel) {
    const parts = sel.trim().split(/\s+/);
    return this.all().filter((el) => {
      if (!el.matches(parts[parts.length - 1])) return false;
      let cur = el.parent;
      for (let i = parts.length - 2; i >= 0; i--) {
        while (cur && cur !== this.parent && !(cur instanceof El && cur.matches(parts[i]))) cur = cur.parent;
        if (!cur || cur === this.parent) return false;
        cur = cur.parent;
      }
      return true;
    });
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
}

const decode = (s) => s.replace(/&nbsp;/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
function parseHtml(html, root) {
  let cur = root;
  for (const tok of html.match(/<!--[\s\S]*?-->|<\/?[a-zA-Z][^>]*>|[^<]+/g) || []) {
    if (tok.startsWith("<!--")) continue;
    if (tok.startsWith("</")) { cur = cur.parent; continue; }
    if (tok.startsWith("<")) {
      const m = /^<([a-zA-Z0-9]+)([\s\S]*?)\/?>$/.exec(tok);
      const el = new El(m[1]);
      for (const a of m[2].matchAll(/([\w:-]+)(?:="([^"]*)")?/g)) el.attrs[a[1]] = decode(a[2] ?? "");
      cur.append(el);
      if (!VOID.has(m[1].toLowerCase())) cur = el;
      continue;
    }
    if (tok.trim()) cur.append(new Text(decode(tok)));
  }
  assert.equal(cur, root, "the template's tags are balanced");
  return root;
}

globalThis.Node = Node;
globalThis.document = { createElement: (t) => new El(t), body: new El("body"), execCommand: () => true };
let clipboard = "";
Object.defineProperty(globalThis, "navigator", { configurable: true, value: { hardwareConcurrency: 4, clipboard: { writeText: async (t) => { clipboard = t; } } } });

// --- the tool runner: Node WebAssembly builds from the build cache -----------------------------
const P3 = join(BUILD, "dist-node/primer3/primer3_core.js");
const BLAST = join(BUILD, "dist-node/blast");
const haveP3 = existsSync(P3);
const haveBlast = ["makeblastdb", "blastn", "tblastn"].every((t) => existsSync(join(BLAST, t + ".js")));
const registered = new Map();
const runs = [];
const listFiles = (dir, out = []) => {
  for (const f of readdirSync(dir)) { const p = join(dir, f); if (statSync(p).isDirectory()) listFiles(p, out); else out.push(p); }
  return out;
};
const engine = {
  register(name, base) { registered.set(name, base); },
  async run(name, args, stdin, bundle, inputs, onLine, env, opts = {}) {
    runs.push({ name, args });
    const base = registered.get(name);
    assert.ok(base, "tool was registered: " + name);
    const tool = base.split("/").pop();
    const js = tool === "primer3_core" ? P3 : join(BLAST, tool + ".js");
    const tmp = mkdtempSync(join(tmpdir(), "gbt-"));
    try {
      for (const d of bundle.dirs) mkdirSync(tmp + d, { recursive: true });
      const given = new Set();
      for (const [p, data] of bundle.files) { mkdirSync(dirname(tmp + p), { recursive: true }); writeFileSync(tmp + p, data); given.add(tmp + p); }
      writeFileSync(join(tmp, "stdin"), stdin || new Uint8Array(0));
      const fds = [openSync(join(tmp, "stdin"), "r"), openSync(join(tmp, "stdout"), "w"), openSync(join(tmp, "stderr"), "w")];
      const r = spawnSync("node", [js, ...args.map((a) => (a.startsWith("/work") ? tmp + a : a))], { cwd: tmp + (opts.cwd || ""), stdio: fds });
      fds.forEach(closeSync);
      for (const line of readFileSync(join(tmp, "stderr"), "utf8").split("\n").filter(Boolean)) onLine?.(line);
      const changed = existsSync(tmp + "/work") ? listFiles(tmp + "/work").filter((p) => !given.has(p)).map((p) => [p.slice(tmp.length), new Uint8Array(readFileSync(p))]) : [];
      return { code: r.status, stdout: new Uint8Array(readFileSync(join(tmp, "stdout"))), stderr: new Uint8Array(0), changed };
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  },
};

// --- igv.js stand-in ----------------------------------------------------------------------------
const igv = {
  referenceFrameList: [{ chr: "NC_001416.1", start: 37000.4, end: 39000.2 }],
  trackViews: [],
  handlers: {},
  searches: [],
  saved: [],
  on(ev, fn) { this.handlers[ev] = fn; },
  async search(l) { this.searches.push(l); const m = /^(.+):(\d+)-(\d+)$/.exec(l); this.referenceFrameList = [{ chr: m[1], start: Number(m[2]) - 1, end: Number(m[3]) }]; this.handlers.locuschange?.(); },
  async loadTrack(c) {
    assert.ok(c.name && c.type, "a track has a name and a type");
    for (const f of c.features || []) assert.ok(typeof f.chr === "string" && Number.isFinite(f.start) && f.end > f.start, "track features have chr, start < end");
    const track = { name: c.name, type: c.type, config: c };
    this.trackViews.push({ track });
  },
  removeTrackByName(n) { this.trackViews = this.trackViews.filter((tv) => tv.track.name !== n); },
  removeTrack(t) { this.trackViews = this.trackViews.filter((tv) => tv.track !== t); },
  saveSVGtoFile(n) { this.saved.push(n); },
  savePNGtoFile(n) { this.saved.push(n); },
  track(n) { return this.trackViews.find((tv) => tv.track.name === n)?.track; },
};

// --- the panel ----------------------------------------------------------------------------------
const html = readFileSync(join(here, "../../../index.html"), "utf8");
const tpl = /<template id="tpl-browser">([\s\S]*?)<\/template>/.exec(html);
assert.ok(tpl, "tpl-browser is in index.html");
const root = parseHtml(tpl[1], new El("div"));
const $ = (sel) => { const el = root.querySelector(sel); assert.ok(el, "in the template: " + sel); return el; };

const { browserTools } = await import("../browser-tools.js");
const { parseFasta, revcomp, translate } = await import("../seqtools.js");
const lambdaText = readFileSync(join(here, "data/lambda.fasta"), "utf8");
const lambda = parseFasta(lambdaText)[0];
const gff = ["##gff-version 3",
  "NC_001416.1\tt\tCDS\t38041\t38241\t.\t+\t0\tID=cds1;gene=cro;locus_tag=lambdap57;product=Cro repressor",
  "NC_001416.1\tt\tCDS\t37227\t37940\t.\t-\t0\tID=cds2;gene=cI;locus_tag=lambdap88;product=repressor protein CI", ""].join("\n");

browserTools.setup(root, () => igv, engine);
browserTools.setReference(new File([lambdaText], "lambda.fasta"), "lambda.fasta");
await browserTools.addAnnotation(new File([gff], "lambda.gff3"));
assert.equal($("#gb-tools").hidden, false);
assert.equal(root.querySelectorAll("#gbt-genes option").length, 2);

const statusEl = $("#gbt-status");
/** Wait for the action in progress; returns the status line. */
async function settle(expectError = false) {
  for (let i = 0; i < 60000; i++) {
    await new Promise((r) => setTimeout(r, 5));
    if (!statusEl.textContent.endsWith("…")) break;
  }
  const text = statusEl.textContent;
  assert.ok(!text.endsWith("…"), "the action finished");
  assert.equal(statusEl.classList.contains("err"), expectError, (expectError ? "expected an error, got: " : "unexpected error: ") + text);
  return text;
}
const submit = (id, err) => { $(id).dispatch("submit"); return settle(err); };
const click = (id, err) => { $(id).click(); return settle(err); };
const tab = (name) => { const b = root.querySelectorAll("#gbt-tabs button").find((x) => x.dataset.tab === name); assert.ok(b, "tab " + name); b.click(); };
const rowsOf = (id) => root.querySelectorAll(`${id} tbody tr`).map((tr) => tr.children.map((td) => td.textContent));
const verdictOf = (id) => root.querySelector(`${id} .gbt-verdict`)?.textContent || "";
async function download(id, label) {
  const a = root.querySelectorAll(`${id} .downloads a`).find((x) => x.textContent.startsWith(label));
  assert.ok(a, `download "${label}" in ${id}`);
  const before = saved.length;
  a.click();
  assert.equal(saved.length, before + 1, "a file was saved");
  return saved[saved.length - 1].text;
}
const setRegion = (v) => { $("#gbt-region").value = v; $("#gbt-region").dispatch("input"); };
let done = 0;
const step = async (name, fn) => {
  try { await fn(); done++; console.log("  ok   " + name); } catch (e) { process.exitCode = 1; console.error("  FAIL " + name + "\n", e); }
};

await step("tabs open and close their panes", async () => {
  for (const b of root.querySelectorAll("#gbt-tabs button")) {
    b.click();
    const open = root.querySelectorAll(".gbt-pane").filter((p) => !p.hidden);
    assert.deepEqual(open.map((p) => p.dataset.pane), [b.dataset.tab]);
  }
  tab("tracks"); // again: closes
  assert.equal(root.querySelectorAll(".gbt-pane").filter((p) => !p.hidden).length, 0);
});

await step("region box: view, typed region, gene name, errors", async () => {
  assert.deepEqual(await browserTools.target(), { chr: "NC_001416.1", start: 37000, end: 39001, label: "" });
  setRegion("NC_001416.1:38,041-38,241");
  assert.deepEqual([(await browserTools.target()).start, (await browserTools.target()).end], [38040, 38241]);
  setRegion("100-200");
  assert.deepEqual([(await browserTools.target()).chr, (await browserTools.target()).start], ["NC_001416.1", 99]);
  setRegion("cI");
  const t = await browserTools.target();
  assert.deepEqual([t.start, t.end, t.strand, t.label], [37226, 37940, "-", "cI"]);
  await click("#gbt-go");
  assert.match(igv.searches.at(-1), /^NC_001416\.1:\d+-\d+$/);
  const [, a, b] = /:(\d+)-(\d+)$/.exec(igv.searches.at(-1)).map(Number);
  assert.ok(a < 37227 && b > 37940, "the view contains the gene with a margin");
  await new Promise((r) => setTimeout(r, 200));
  assert.match($("#gbt-resolved").textContent, /37,227-37,940 · 714 bp · reverse strand · cI · repressor protein CI/);
  setRegion("nonsense");
  await assert.rejects(browserTools.target(), /not a sequence name, a position or a gene/);
  $("#gbt-use-view").click();
  assert.equal($("#gbt-region").value, "");
});

await step("clicking a feature in the browser selects it", async () => {
  const r = igv.handlers.trackclick({ name: "x" }, [], 38100, [{ chr: "NC_001416.1", start: 38040, end: 38241, strand: "+", name: "cro" }]);
  assert.equal(r, undefined, "igv.js still shows its pop-up");
  assert.equal($("#gbt-region").value, "NC_001416.1:38,041-38,241 (+)");
  const t = await browserTools.target();
  assert.deepEqual([t.start, t.end, t.strand, t.label], [38040, 38241, "+", "cro"]);
});

await step("sequence: show, copy, FASTA, translation", async () => {
  tab("seq");
  setRegion("cro");
  await click("#gbt-seq-show");
  const pres = root.querySelectorAll("#gbt-seq-out pre").map((p) => p.textContent);
  assert.equal(pres.length, 2);
  assert.equal(pres[0].replace(/[\s\d]/g, ""), lambda.seq.slice(38040, 38241));
  assert.equal(pres[1].replace(/[\s\d]/g, ""), translate(lambda.seq.slice(38040, 38241)).slice(0, -1));
  assert.match(root.querySelector("#gbt-seq-out").textContent, /66 amino acids, about 7\.4 kDa/);
  assert.match(await click("#gbt-seq-copy"), /Copied 201 bases/);
  assert.equal(clipboard, lambda.seq.slice(38040, 38241));
  // a gene on the reverse strand comes out as annotated
  setRegion("cI");
  await click("#gbt-seq-copy");
  assert.equal(clipboard, revcomp(lambda.seq.slice(37226, 37940)));
  await click("#gbt-seq-copy-aa");
  assert.ok(clipboard.startsWith("MSTKKKPLTQEQLEDARRLKAIYEKKKNELGLSQESVADKMG") && clipboard.length === 237);
  $("#gbt-seq-strand").value = "+";
  await click("#gbt-seq-copy");
  assert.equal(clipboard, lambda.seq.slice(37226, 37940));
  $("#gbt-seq-strand").value = "auto";
  await click("#gbt-seq-fasta");
  assert.equal(saved.at(-1).name, "cI.fasta");
  assert.match(await saved.at(-1).text, /^>cI NC_001416\.1:37227-37940 \(reverse complement\)\nATGAGCACAAAAAAGAAACCATTAACACAAGAGCAGCTTGAGGACGCACGTCGCCTTAAA/);
  $("#gbt-seq-frame").value = "six";
  await click("#gbt-seq-faa");
  assert.equal((await saved.at(-1).text).match(/^>/gm).length, 6);
  await click("#gbt-seq-show");
  assert.equal(root.querySelectorAll("#gbt-seq-out pre").length, 7);
  $("#gbt-seq-frame").value = "cds";
});

await step("find: features, DNA motif, protein motif", async () => {
  tab("find");
  $("#gbt-f-query").value = "repressor";
  await submit("#gbt-find");
  assert.deepEqual(rowsOf("#gbt-find-out").map((r) => r[0]), ["cI", "cro"]);
  assert.equal(igv.track("Found features").config.features.length, 2);
  assert.match(await download("#gbt-find-out", "BED"), /NC_001416\.1\t37226\t37940\tcI\t0\t-/);
  // a single match is shown at once
  $("#gbt-f-query").value = "lambdap57";
  await submit("#gbt-find");
  assert.equal($("#gbt-region").value, "NC_001416.1:38,041-38,241 (+)");
  $("#gbt-f-kind").value = "dna";
  $("#gbt-f-kind").dispatch("change");
  assert.equal($("#gbt-f-mm-field").hidden, false);
  $("#gbt-f-query").value = "GAATTC";
  $("#gbt-f-scope").value = "all";
  await submit("#gbt-find");
  assert.equal(rowsOf("#gbt-find-out").length, 5);
  assert.match(verdictOf("#gbt-find-out"), /^5 matches of GAATTC in the whole reference/);
  assert.deepEqual(igv.track("Motif").config.features.map((f) => f.start), [21225, 26103, 31746, 39167, 44971]);
  assert.equal((await download("#gbt-find-out", "Table")).split("\n")[1], "NC_001416.1\t21226\t21231\t+\t0\tGAATTC");
  $("#gbt-f-query").value = "GAATTC";
  $("#gbt-f-mm").value = "1";
  $("#gbt-f-scope").value = "region";
  setRegion("NC_001416.1:21000-22000");
  await submit("#gbt-find");
  assert.ok(rowsOf("#gbt-find-out").length > 1 && rowsOf("#gbt-find-out").some((r) => r[2] === "0") && rowsOf("#gbt-find-out").some((r) => r[2] === "1"));
  $("#gbt-f-query").value = "GAATTX";
  assert.match(await submit("#gbt-find", true), /not a DNA letter/);
  $("#gbt-f-kind").value = "protein";
  $("#gbt-f-kind").dispatch("change");
  $("#gbt-f-scope").value = "all";
  $("#gbt-f-query").value = "Q-R-I-x-L-K-D-Y";
  await submit("#gbt-find");
  assert.deepEqual(rowsOf("#gbt-find-out").map((r) => [r[1], r[3]]), [["+", "QRITLKDY"]]);
  assert.equal(igv.track("Protein motif").config.features[0].start, 38046);
});

await step("ORFs", async () => {
  tab("orfs");
  setRegion("NC_001416.1:37000-39000");
  $("#gbt-o-min").value = "60";
  await submit("#gbt-orfs");
  const rows = rowsOf("#gbt-orfs-out");
  assert.ok(rows.some((r) => r[0] === "NC_001416.1:38,041-38,241" && r[1] === "+" && r[4] === "66" && r[5] === "ATG"), "cro is an ORF");
  assert.ok(rows.some((r) => r[0] === "NC_001416.1:37,227-37,940" && r[1] === "-" && r[4] === "237"), "cI is an ORF");
  assert.equal(igv.track("ORFs").config.features.length, rows.length);
  assert.match(await download("#gbt-orfs-out", "Proteins"), />NC_001416\.1_38041_38241_fwd 66 aa\nMEQRITLKDYAMRFGQTKTAKDLGVYQSAINKAIHAGRKIFLTINADGSVYAEEVKPFPS\nNKKTTA\n/);
  // clicking a row's position selects that ORF for the other tools
  const link = root.querySelectorAll("#gbt-orfs-out tbody .gbt-loc").find((b) => b.textContent === "NC_001416.1:38,041-38,241");
  link.click();
  await new Promise((r) => setTimeout(r, 50));
  assert.equal($("#gbt-region").value, "NC_001416.1:38,041-38,241 (+)");
  $("#gbt-o-scope").value = "all";
  $("#gbt-o-min").value = "100";
  await submit("#gbt-orfs");
  assert.match(verdictOf("#gbt-orfs-out"), /^\d+ ORFs of 100 amino acids or more in the whole reference/);
  $("#gbt-o-atg").checked = false; $("#gbt-o-gtg").checked = false; $("#gbt-o-ttg").checked = false;
  assert.match(await submit("#gbt-orfs", true), /at least one start codon/);
  $("#gbt-o-atg").checked = true;
});

await step("restriction sites", async () => {
  tab("enzymes");
  $("#gbt-e-set").value = "named";
  $("#gbt-e-set").dispatch("change");
  assert.equal($("#gbt-e-names-field").hidden, false);
  $("#gbt-e-names").value = "EcoRI, hindiii BamHI NotI";
  $("#gbt-e-scope").value = "contig";
  await submit("#gbt-enz");
  const rows = Object.fromEntries(rowsOf("#gbt-enz-out").map((r) => [r[0], r]));
  assert.deepEqual(Object.keys(rows).sort(), ["BamHI", "EcoRI", "HindIII"]); // NotI does not cut lambda
  assert.equal(rows.EcoRI[3], "5");
  assert.equal(rows.EcoRI[5], "21,226, 7,421, 5,804, 5,643, 4,878, 3,530");
  assert.match(rows.EcoRI[4], /^21,226 26,104 31,747 39,168 44,972/);
  assert.equal(rows.HindIII[5], "23,130, 9,416, 6,682, 4,361, 2,322, 2,027, 564");
  assert.equal(igv.track("Restriction sites").config.features.length, 5 + 6 + 5);
  assert.match(await download("#gbt-enz-out", "Sites as BED"), /NC_001416\.1\t21225\t21231\tEcoRI\t0\t\+/);
  $("#gbt-e-show").value = "0";
  await submit("#gbt-enz");
  assert.deepEqual(rowsOf("#gbt-enz-out").map((r) => r[0]), ["NotI"]);
  $("#gbt-e-show").value = "cut";
  $("#gbt-e-names").value = "EcoRI, Foo1";
  assert.match(await submit("#gbt-enz", true), /Not in the enzyme table: Foo1/);
  // a region, single cutters among the 6+ cutters
  $("#gbt-e-set").value = "six";
  $("#gbt-e-show").value = "1";
  $("#gbt-e-scope").value = "region";
  setRegion("NC_001416.1:37000-39000");
  await submit("#gbt-enz");
  assert.ok(rowsOf("#gbt-enz-out").length > 3 && rowsOf("#gbt-enz-out").every((r) => r[3] === "1"));
  $("#gbt-e-list").click();
  assert.ok(rowsOf("#gbt-enz-out").length > 100, "the whole enzyme table is listed");
});

await step("GC tracks", async () => {
  tab("gc");
  $("#gbt-g-window").value = "1000";
  $("#gbt-g-step").value = "500";
  await submit("#gbt-gc");
  const names = igv.trackViews.map((tv) => tv.track.name).filter((n) => /GC/.test(n));
  assert.deepEqual(names, ["GC content % (1,000 bp windows)", "GC skew (1,000 bp windows)", "Cumulative GC skew (1,000 bp windows)"]);
  const gc = igv.track(names[0]).config;
  assert.equal(gc.type, "wig");
  assert.equal(gc.features.length, 98);
  assert.ok(gc.features.every((f) => f.value >= 20 && f.value <= 80));
  assert.match(verdictOf("#gbt-gc-out"), /Mean GC content 49\.86 %/);
  assert.equal((await download("#gbt-gc-out", "GC content")).split("\n").length, 99);
  // other window sizes replace the tracks rather than pile up
  $("#gbt-g-window").value = "2000";
  $("#gbt-g-cum").checked = false;
  await submit("#gbt-gc");
  assert.deepEqual(igv.trackViews.map((tv) => tv.track.name).filter((n) => /GC/.test(n)), ["GC content % (2,000 bp windows)", "GC skew (2,000 bp windows)"]);
});

await step("bookmarks, tracks, pictures", async () => {
  setRegion("cro");
  await click("#gbt-bookmark");
  tab("marks");
  setRegion("NC_001416.1:100-200");
  $("#gbt-m-name").value = "left end";
  await submit("#gbt-marks");
  assert.deepEqual(rowsOf("#gbt-marks-out").map((r) => [r[0], r[1]]), [["cro", "NC_001416.1:38,041-38,241"], ["left end", "NC_001416.1:100-200"]]);
  assert.equal(igv.track("Bookmarks").config.features.length, 2);
  assert.equal(await download("#gbt-marks-out", "Bookmarks"), 'track name="bookmarks"\nNC_001416.1\t38040\t38241\tcro\t0\t+\nNC_001416.1\t99\t200\tleft_end\t0\t.\n');
  root.querySelectorAll("#gbt-marks-out tbody button").find((b) => b.textContent === "Remove").click();
  assert.equal(rowsOf("#gbt-marks-out").length, 1);
  tab("tracks");
  const before = rowsOf("#gbt-tracks-out").length;
  assert.equal(before, igv.trackViews.length);
  const name = root.querySelector("#gbt-tracks-out input");
  name.value = "My track";
  name.dispatch("change");
  assert.equal(igv.trackViews[0].track.name, "My track");
  root.querySelector("#gbt-tracks-out tbody button").click();
  assert.equal(rowsOf("#gbt-tracks-out").length, before - 1);
  await click("#gbt-svg");
  await click("#gbt-png");
  assert.deepEqual(igv.saved, ["genome-browser.svg", "genome-browser.png"]);
});

if (haveP3) {
  await step("primers: design with Primer3, table, track, downloads", async () => {
    tab("primers");
    setRegion("cro");
    $("#gbt-p-prod-min").value = "250";
    $("#gbt-p-prod-max").value = "600";
    await submit("#gbt-design");
    const rows = rowsOf("#gbt-primers-out");
    assert.equal(rows.length, 10, "five pairs, two rows each");
    assert.match(verdictOf("#gbt-primers-out"), /^5 primer pairs around NC_001416\.1:38,041-38,241/);
    const pairs = browserTools.primerPairs;
    for (const p of pairs) {
      assert.equal(lambda.seq.slice(p.left.start, p.left.end), p.left.seq);
      assert.equal(revcomp(lambda.seq.slice(p.right.start, p.right.end)), p.right.seq);
      assert.ok(p.left.end <= 38040 && p.right.start >= 38241);
    }
    assert.equal(rows[0][2], pairs[0].left.seq);
    assert.equal(rows[1][2], pairs[0].right.seq);
    assert.equal(rows[0][11], `${pairs[0].productSize} bp`);
    assert.ok(Number(rows[0][5]) >= 57 && Number(rows[0][5]) <= 63, "Tm shown");
    const track = igv.track("Primers").config;
    assert.equal(track.features.length, 5);
    assert.deepEqual(track.features[0].exons.map((e) => e.end - e.start).length, 2);
    const bed = (await download("#gbt-primers-out", "Primers as BED")).split("\n");
    assert.equal(bed[1].split("\t").length, 12);
    assert.equal((await download("#gbt-primers-out", "Primer table")).split("\n").length, 7);
    assert.match(await download("#gbt-primers-out", "Primer sequences"), /^>pair1_F\n[ACGT]+\n>pair1_R\n/);
    // automatic placement: inside the view when nothing is typed
    $("#gbt-use-view").click();
    igv.referenceFrameList = [{ chr: "NC_001416.1", start: 30000, end: 33000 }];
    $("#gbt-p-prod-min").value = "100";
    await submit("#gbt-design");
    assert.match(verdictOf("#gbt-primers-out"), /^5 primer pairs inside NC_001416\.1:30,001-33,000/);
    assert.ok(browserTools.primerPairs.every((p) => p.start >= 30000 && p.end <= 33000));
    // primers inside a region, with a probe
    $("#gbt-p-mode").value = "inside";
    $("#gbt-p-prod-min").value = "80";
    $("#gbt-p-prod-max").value = "150";
    $("#gbt-p-probe").checked = true;
    setRegion("NC_001416.1:37000-39000");
    await submit("#gbt-design");
    assert.equal(rowsOf("#gbt-primers-out").length, 15, "five pairs with a probe each");
    assert.ok(browserTools.primerPairs.every((p) => p.internal && p.start >= 36999 && p.end <= 39000 && p.productSize <= 150));
    $("#gbt-p-probe").checked = false;
    // impossible settings are explained, not just failed
    $("#gbt-p-mode").value = "flank";
    $("#gbt-p-prod-max").value = "150";
    assert.match(await submit("#gbt-design", true), /too long to fit in a product of at most 150 bp/);
    $("#gbt-p-prod-max").value = "600";
    $("#gbt-p-tm-min").value = "70";
    assert.match(await submit("#gbt-design", true), /Melting temperatures must go from lowest/);
    $("#gbt-p-tm-min").value = "62.5"; $("#gbt-p-tm-opt").value = "63"; $("#gbt-p-tm-max").value = "63"; $("#gbt-p-gc-min").value = "68";
    setRegion("cro");
    await submit("#gbt-design");
    assert.match(verdictOf("#gbt-primers-out"), /found no primer pair/);
    assert.equal(igv.track("Primers"), undefined);
    $("#gbt-p-tm-min").value = "57"; $("#gbt-p-tm-opt").value = "60"; $("#gbt-p-gc-min").value = "30";
  });

  await step("primers: check my primers (in-silico PCR + Primer3 chemistry)", async () => {
    root.querySelectorAll("#gbt-primer-mode button").find((b) => b.dataset.sub === "check").click();
    assert.equal($("#gbt-check").hidden, false);
    assert.equal($("#gbt-design").hidden, true);
    $("#gbt-c-fwd").value = "5'-" + lambda.seq.slice(7130, 7150).toLowerCase() + "-3'";
    $("#gbt-c-rev").value = revcomp(lambda.seq.slice(7610, 7630));
    await submit("#gbt-check");
    assert.equal(verdictOf("#gbt-primers-out"), "One product of 500 bp.");
    const tables = root.querySelectorAll("#gbt-primers-out table");
    assert.equal(tables.length, 3);
    const primers = tables[0].querySelectorAll("tbody tr").map((tr) => tr.children.map((td) => td.textContent));
    assert.deepEqual(primers.map((r) => [r[0], r[2], r[8]]), [["forward", "20", "1"], ["reverse", "20", "1"]]);
    assert.ok(primers.every((r) => Number(r[4]) > 45 && Number(r[4]) < 75), "Primer3 gave melting temperatures: " + primers.map((r) => r[4]));
    assert.equal(igv.track("PCR products").config.features[0].start, 7130);
    assert.equal(igv.track("Primer binding sites").config.features.length, 2);
    assert.match(await download("#gbt-primers-out", "Product sequences"), /^>product1 NC_001416\.1:7131-7630 500bp\n/);
    $("#gbt-c-fwd").value = "ACGT";
    assert.match(await submit("#gbt-check", true), /at least 10/);
  });
} else {
  console.log("  (no Node build of Primer3 in the build cache: primer steps skipped)");
}

if (haveBlast) {
  await step("BLAST: blastn and tblastn against the reference", async () => {
    tab("blast");
    $("#gbt-b-query").value = ">cro_gene\n" + lambda.seq.slice(38040, 38241) + "\n>mutated\n" + lambda.seq.slice(10000, 10300).replace(/A/g, (m, i) => (i % 40 === 0 ? "C" : m));
    await submit("#gbt-blast");
    let rows = rowsOf("#gbt-blast-out");
    const cro = rows.find((r) => r[0] === "cro_gene");
    assert.deepEqual([cro[1], cro[2], cro[3], cro[4]], ["NC_001416.1:38,041-38,241", "+", "100.0", "100"]);
    const mut = rows.find((r) => r[0] === "mutated");
    assert.ok(mut[1].startsWith("NC_001416.1:10,001-10,300") && Number(mut[3]) < 100 && Number(mut[3]) > 90, String(mut));
    assert.ok(igv.track("BLAST hits").config.features.some((f) => f.start === 38040 && f.end === 38241));
    assert.deepEqual(runs.filter((r) => /blast/.test(r.name)).map((r) => r.name), ["gb-makeblastdb", "gb-blastn"]);
    // a reverse-strand hit, and the database is not built twice
    $("#gbt-b-query").value = revcomp(lambda.seq.slice(20000, 20400));
    await submit("#gbt-blast");
    rows = rowsOf("#gbt-blast-out");
    assert.deepEqual([rows[0][1], rows[0][2]], ["NC_001416.1:20,001-20,400", "-"]);
    assert.equal(runs.filter((r) => r.name === "gb-makeblastdb").length, 1);
    // a short DNA query uses the short task
    $("#gbt-b-query").value = lambda.seq.slice(30000, 30022);
    await submit("#gbt-blast");
    assert.ok(runs.at(-1).args.includes("blastn-short"));
    assert.ok(rowsOf("#gbt-blast-out").some((r) => r[1] === "NC_001416.1:30,001-30,022" && r[3] === "100.0"));
    // a protein: tblastn, found on the reverse strand where cI is
    $("#gbt-b-query").value = translate(revcomp(lambda.seq.slice(37226, 37940))).slice(0, -1);
    await submit("#gbt-blast");
    assert.equal(runs.at(-1).name, "gb-tblastn");
    rows = rowsOf("#gbt-blast-out");
    assert.deepEqual([rows[0][1], rows[0][2], rows[0][3]], ["NC_001416.1:37,230-37,940", "-", "100.0"]);
    assert.match(await download("#gbt-blast-out", "Hits as BED"), /NC_001416\.1\t37229\t37940\tquery\t1000\t-/);
    $("#gbt-b-query").value = "";
    assert.match(await submit("#gbt-blast", true), /Paste a DNA or protein sequence/);
    setRegion("cro");
    await click("#gbt-b-region");
    assert.match($("#gbt-b-query").value, /^>cro_NC_001416\.1:38041-38241\nATGGAACAACGCATAACCCTGAAAGATTATGCAATGCGCTTTGGGCAAACCAAGACAGCT\n/);
  });
} else {
  console.log("  (no Node build of BLAST+ in the build cache: BLAST step skipped)");
}

await step("a new reference clears the last one's results", async () => {
  browserTools.setReference(new File([">a\nACGTACGTAC\n"], "a.fa"), "a.fa");
  assert.equal(root.querySelectorAll(".gbt-out").every((o) => o.textContent === ""), true);
  assert.equal(browserTools.bookmarks.length, 0);
  igv.referenceFrameList = [{ chr: "a", start: 0, end: 10 }];
  assert.deepEqual(await browserTools.target(), { chr: "a", start: 0, end: 10, label: "" });
  browserTools.reset();
  assert.equal($("#gb-tools").hidden, true);
});

console.log(process.exitCode ? "FAILED" : `ok: ${done} steps passed`);
