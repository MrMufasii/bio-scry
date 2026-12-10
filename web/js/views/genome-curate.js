// Correcting a sample's genome in place, in its genome document (views/genome.js): rename a
// gene, change its fields, drag its ends, remove it or add one, mark it reviewed; rename,
// turn round, reorder or mark a contig, or start a circular one at a gene. Every change is
// one step of the project's Undo (core/undo.js) and is kept as a small list of changes with
// the sample (browser/curation.js, project.setCuration), applied whenever the genome is read:
// the annotation and assembly the tools made are never rewritten.
import { h, fill, toast, download, plural } from "../ui/dom.js";
import { dialog, confirm, ask, menu } from "../ui/overlay.js";
import * as project from "../core/project.js";
import { WORKFLOWS } from "../workflows/index.js";
import { readFeatures } from "../browser/view/sources.js";
import { openReference } from "../browser/data/reference.js";
import { revcomp, translate } from "../browser/seqtools.js";
import * as C from "../browser/curation.js";

const nf = (n) => Number(n).toLocaleString("en-GB");
const nameOf = (f) => f.display || f.gene || f.locusTag || f.product || f.name || f.id || "feature";
const STATUS = { edited: "Edited", added: "Added", deleted: "Removed" };
export const statusText = (f) => STATUS[f.cur] || (f.reviewed ? "Reviewed" : "");
const TYPES = ["CDS", "gene", "tRNA", "rRNA", "tmRNA", "ncRNA", "ncRNA-region", "regulatory_region", "repeat_region", "mobile_element", "misc_feature", "pseudogene", "sORF", "oriC", "oriT"];
const ROLES = [["", "Not set"], ["chromosome", "Chromosome"], ["plasmid", "Plasmid"], ["exclude", "Leave out of exports"]];
const when = (t) => new Date(t).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

/**
 * The corrections of one sample's genome document.
 *   inst     the document's genome browser (browser/genome-browser.js)
 *   sample   the sample
 *   ref      the reference FASTA (the annotation's own copy of the sequences)
 *   gff      the annotation (GFF3)
 *   host     { listChanged(), pick(key) }: the document's list is drawn again; a feature is picked
 */
export function createCurator({ inst, sample, ref, gff, host }) {
  let ctx = null;           // { features, contigs, ref } of the original
  let applied;              // the overlay the view shows
  let res = null;           // applyOverlay's result
  let track = null;         // the annotation track
  let pickedKey = null;
  const overlay = () => sample.curation || null;
  const shown = () => C.shownContigs(ctx.contigs, applied);
  const contigPart = (ov) => JSON.stringify([ov?.contigs || {}, ov?.order || null]);

  // --- loading -----------------------------------------------------------------------------------
  /** Open the genome as corrected: the sequences (turned, rotated, renamed) and the features. */
  async function load() {
    inst.status("Reading the annotation…");
    const [features, refInfo, circ] = await Promise.all([
      readFeatures(gff),
      openReference(ref),
      (async () => {
        const out = C.circularInGff(await gff.slice(0, Math.min(gff.size, 4 << 20)).text());
        // (only the headers are wanted; the whole file is a few MB at most for a bacterium)
        for (const n of C.circularInFasta(await ref.text())) out.add(n);
        return out;
      })(),
    ]);
    ctx = { features, ref: refInfo, contigs: refInfo.contigs.map((c) => ({ name: c.name, length: c.length, circular: circ.has(c.name) })) };
    applied = overlay();
    const stem = sample.name;
    let fasta = ref;
    if (Object.keys(applied?.contigs || {}).length || applied?.order?.length) {
      inst.status("Applying the sequence changes…");
      const parts = await C.curatedFasta(applied, ctx.contigs, seqOf, { all: true });
      fasta = new File(parts, stem + ".corrected.fna");
    }
    await inst.open([fasta]);
    if (!inst.view) return;
    res = C.applyOverlay(ctx.features, applied, ctx.contigs);
    track = inst.view.addTrack({ type: "features", name: gff.name, features: res.features });
    track.editable = true;
    track.curated = true;
    inst.view.on("resize", onResize);
    inst.view.on("pick", (p) => { if (p?.track === track) { pickedKey = p.item._key; drawInspector(); } else if (!p) { pickedKey = null; drawInspector(); } });
    // the tool panel's gene names, from the corrected annotation
    curatedGff(false).then((parts) => inst.tools.addAnnotation(new File(parts, gff.name))).catch((e) => console.warn(e));
    drawBanner();
    drawInspector();
  }
  /** A contig's sequence as shown (read from the original, turned and rotated). */
  async function seqOf(c) { return C.shownSequence(await ctx.ref.seq(c.orig, 0, c.length), c); }

  /**
   * The sample's corrections changed (an edit, Undo, Redo): the features are applied again.
   * Returns "reload" when a contig changed (the sequences themselves are then read again).
   */
  function sync() {
    if (!ctx || overlay() === applied) return "";
    if (contigPart(overlay()) !== contigPart(applied)) return "reload";
    applied = overlay();
    res = C.applyOverlay(ctx.features, applied, ctx.contigs);
    track.setFeatures(res.features);
    const item = pickedKey && res.byKey.get(pickedKey);
    if (item) inst.view.selectItem(track, item, { chr: item.chr, start: item.start, end: item.end });
    else { pickedKey = null; inst.view.invalidate(); }
    curatedGff(false).then((parts) => { if (applied === overlay()) inst.tools.addAnnotation(new File(parts, gff.name)); }).catch(() => {});
    host.listChanged();
    drawBanner();
    drawInspector();
    return "";
  }

  // --- places --------------------------------------------------------------------------------------
  const contigShown = (name) => shown().find((c) => c.name === name) || null;
  const contigOrig = (name) => shown().find((c) => c.orig === name) || null;
  /** A place on the original sequences (a resistance hit) -> as shown. */
  function place(chr, start, end, strand = ".") {
    const c = ctx && contigOrig(chr);
    if (!c) return { chr, start, end, strand };
    const p = C.toShown(c.length, c, start, end, strand);
    return { chr: c.name, start: p.start, end: Math.min(p.end, c.length), strand: p.strand };
  }
  /** A place as shown -> on the original: { chr, start, end, strand, contig }. */
  function original(chr, start, end, strand = ".") {
    const c = contigShown(chr);
    if (!c) return null;
    const p = C.toOriginal(c.length, c, start, end, strand);
    return { chr: c.orig, ...p, contig: c };
  }
  const contigOfOrig = (name) => ctx.contigs.find((c) => c.name === name);

  // --- changing ------------------------------------------------------------------------------------
  function commit(label, next) {
    project.setCuration(sample, C.isEmpty(next) ? null : next, label);
  }
  /** The feature an edit is filed under: the annotation's original, or the added one's record. */
  const target = (f) => (f._orig ? f._orig : { ...((overlay()?.added || []).find((a) => a.key === f._key) || {}), _key: f._key });
  function edit(f, patch, label) {
    if (f._tail) f = res.byKey.get(f._key) || f;
    commit(label, C.editFeature(overlay(), target(f), patch));
  }
  const rename = async (f) => {
    const v = await ask({ title: "Rename", label: "Gene name", value: f.gene || "", action: "Rename", allowEmpty: true });
    if (v == null || v === (f.gene || "")) return;
    edit(f, { gene: v }, v ? `rename ${nameOf(f)} to ${v}` : `clear the name of ${nameOf(f)}`);
  };
  const review = (f) => edit(f, { reviewed: !f.reviewed }, `${f.reviewed ? "unmark" : "mark"} ${nameOf(f)} as reviewed`);
  function remove(f) {
    if (f.cur === "deleted") commit(`put back ${nameOf(f)}`, C.restoreFeature(overlay(), target(f)));
    else commit(`remove ${nameOf(f)}`, C.deleteFeature(overlay(), target(f)));
  }
  const revert = (f) => commit(f.cur === "added" ? `remove ${nameOf(f)}` : `revert ${nameOf(f)}`, C.revertFeature(overlay(), f._key));
  async function revertAll() {
    const n = C.counts(overlay());
    if (C.isEmpty(overlay())) return toast("Nothing has been corrected.");
    const ok = await confirm({ title: "Revert all corrections", text: `Every correction to ${sample.name} goes: ${n.edited} edited, ${n.added} added and ${n.deleted} removed features, and ${n.contigs} sequence changes. Undo brings them back.`, action: "Revert all", danger: true });
    if (ok) commit("revert all corrections", null);
  }

  /** An end dragged in the browser. */
  function onResize({ track: t, item, start, end, side }) {
    if (t !== track) return;
    if (item._tail) { toast("Drag the other piece of this feature: it runs across the start of the sequence."); return; }
    const full = side === "end" ? end : item.fullEnd ?? item.end;
    const o = original(item.chr, start, full, item.strand);
    if (!o) return;
    edit(item, { start: o.start, end: o.end }, `move the ${side === "start" ? (item.strand === "-" ? "end" : "start") : item.strand === "-" ? "start" : "end"} of ${nameOf(item)}`);
  }

  /** A new feature from a range as shown (the user's selection, or an ORF). */
  async function addFrom(r, { from = "", strand = r.strand, type = "CDS", gene = "", product = "" } = {}) {
    const go = (vals) => {
      const o = original(r.chr, r.start, r.end, vals.strand === "-" ? "-" : "+");
      if (!o) return;
      const { ov, key } = C.addFeature(overlay(), { chr: o.chr, start: o.start, end: o.end, strand: o.strand, type: vals.type, gene: vals.gene, product: vals.product, from });
      pickedKey = key;
      commit(`add ${vals.gene || vals.product || vals.type}`, ov);
    };
    if (from) return go({ type, gene, product, strand });
    const typeIn = h("input", { type: "text", value: type, list: "gd-types", spellcheck: false });
    const strandIn = h("select", h("option", { value: "+" }, "Forward (+)"), h("option", { value: "-" }, "Reverse (−)"));
    strandIn.value = strand === "-" ? "-" : "+";
    const geneIn = h("input", { type: "text", value: gene, spellcheck: false });
    const productIn = h("input", { type: "text", value: product });
    dialog({ title: "Add a feature", body: [
      h("p.hint", `${r.chr}: ${nf(r.start + 1)}–${nf(r.end)} · ${nf(r.end - r.start)} bp`),
      h("div.gd-form", field("Type", typeIn), field("Strand", strandIn), field("Gene name", geneIn), field("Product", productIn)),
      typesList()],
    buttons: [{ label: "Cancel" }, { label: "Add", primary: true, run: () => go({ type: typeIn.value.trim() || "CDS", strand: strandIn.value, gene: geneIn.value.trim(), product: productIn.value.trim() }) }] });
  }

  // --- contigs ------------------------------------------------------------------------------------------
  function editContig(c, patch, label) {
    commit(label, C.editContig(overlay(), contigOfOrig(c.orig), patch));
  }
  async function renameContig(c) {
    const v = await ask({ title: "Rename sequence", label: "Name", value: c.name, action: "Rename" });
    if (!v) return;
    const name = v.replace(/\s+/g, "_");
    if (name === c.name) return;
    if (shown().some((x) => x !== c && x.name === name)) return toast(`There is a sequence called ${name} already.`);
    editContig(c, { name }, `rename ${c.name} to ${name}`);
  }
  const turnContig = (c) => { const r = C.reversed(c.length, c); editContig(c, { start: r.start, rc: r.rc }, `turn ${c.name} round`); };
  async function startContigAt(c, y, turn = false, what = "") {
    if (!c.circular && !(await confirm({ title: "Start the sequence here", text: `${c.name} is not marked circular. Moving the start of a linear sequence joins its two ends. Go on?`, action: "Move the start" }))) return;
    const r = C.startingAt(c.length, c, y, turn);
    editContig(c, { start: r.start, rc: r.rc }, `start ${c.name} at ${what || nf(y + 1)}`);
  }
  const roleLabel = (role) => ROLES.find((r) => r[0] === role)?.[1].toLowerCase() || "";

  function contigsDialog() {
    const body = h("div.gd-contigs");
    const draw = () => {
      if (!ctx) return;
      const list = C.shownContigs(ctx.contigs, overlay());
      const names = list.map((c) => c.orig);
      const move = (i, d) => {
        const next = names.slice();
        [next[i], next[i + d]] = [next[i + d], next[i]];
        commit("reorder sequences", C.setOrder(overlay(), next, ctx.contigs.map((c) => c.name)));
        setTimeout(draw, 0);
      };
      fill(body, h("table.gd-contig-table",
        h("thead", h("tr", h("th", "Order"), h("th", "Name"), h("th.num", "Length"), h("th", "Kind"), h("th", "Circular"), h("th", "Strand"), h("th", "Starts at"))),
        h("tbody", list.map((c, i) => {
          const role = h("select", { "aria-label": `Kind of ${c.name}`, onchange: () => { editContig(c, { role: role.value }, role.value ? `mark ${c.name} as ${roleLabel(role.value)}` : `clear the kind of ${c.name}`); setTimeout(draw, 0); } },
            ROLES.map(([v, l]) => h("option", { value: v }, l)));
          role.value = c.role || "";
          const circ = h("input", { type: "checkbox", checked: c.circular, "aria-label": `${c.name} is circular`, onchange: () => { editContig(c, { circular: circ.checked }, `mark ${c.name} ${circ.checked ? "circular" : "linear"}`); setTimeout(draw, 0); } });
          return h("tr" + (c.role === "exclude" ? ".gd-excluded" : ""),
            h("td.gd-order", h("button.btn.mini", { type: "button", disabled: i === 0, title: "Move up", onclick: () => move(i, -1) }, "↑"),
              h("button.btn.mini", { type: "button", disabled: i === list.length - 1, title: "Move down", onclick: () => move(i, 1) }, "↓")),
            h("td", h("button.link", { type: "button", title: "Rename", onclick: async () => { await renameContig(c); setTimeout(draw, 0); } }, c.name), c.name !== c.orig ? h("small.gd-was", ` was ${c.orig}`) : null),
            h("td.num", nf(c.length)), h("td", role), h("td", circ),
            h("td", h("button.btn.mini", { type: "button", title: "Show and export the other strand", onclick: () => { turnContig(c); setTimeout(draw, 0); } }, c.rc ? "Reverse ↺" : "Forward ↺")),
            h("td", c.start || c.rc ? `base ${nf(c.start + 1)}${c.rc ? ", other strand" : ""}` : "as made"));
        }))),
      h("p.hint", "Changes here are how the sequences are shown and exported. The sequence itself is not edited, and the tools' own files stay as they were. To start a circular sequence at a gene, right-click the gene and choose Start the sequence here."));
    };
    draw();
    dialog({ title: `Sequences of ${sample.name}`, body, wide: true, buttons: [{ label: "Done", primary: true }] });
  }

  // --- stale edits ----------------------------------------------------------------------------------
  const banner = h("div.gd-banner", { hidden: true });
  function staleList() {
    if (!ctx) return { features: [], contigs: [] };
    return { features: res?.stale || [], contigs: C.staleContigs(ctx.contigs, overlay()) };
  }
  function drawBanner() {
    const s = staleList();
    const n = s.features.length + s.contigs.length;
    banner.hidden = !n;
    if (!n) return;
    fill(banner, h("span", `${plural(n, "correction")} no longer ${n === 1 ? "fits" : "fit"} this genome: the annotation or assembly was made again. ${n === 1 ? "It is" : "They are"} kept, but not applied.`),
      h("button.btn.mini", { type: "button", onclick: staleDialog }, "Review"));
  }
  function staleDialog() {
    const s = staleList();
    const body = h("div");
    const desc = (e) => e.edit.at ? `${e.edit.at.chr}: ${nf(e.edit.at.start + 1)}–${nf(e.edit.at.end)} ${e.edit.at.type}` : `${e.edit.chr}: ${nf(e.edit.start + 1)}–${nf(e.edit.end)}`;
    const changes = (e) => (e.edit.deleted ? "removed" : Object.entries(e.edit.set || e.edit).filter(([k]) => C.FIELDS[k] && k !== "start" && k !== "end").map(([k, v]) => `${C.FIELDS[k]}: ${v}`).join(", ") || "added");
    fill(body, h("table.gd-contig-table", h("tbody",
      s.features.map((e) => h("tr", h("td", h("b", e.key)), h("td", desc(e)), h("td", changes(e)), h("td.hint", e.why),
        h("td", h("button.btn.mini", { type: "button", onclick: () => { commit(`drop the correction of ${e.key}`, C.dropEdits(overlay(), [e.key])); d.close(); } }, "Drop")))),
      s.contigs.map((e) => h("tr", h("td", h("b", e.name)), h("td", "sequence"), h("td", ""), h("td.hint", e.why),
        h("td", h("button.btn.mini", { type: "button", onclick: () => { commit(`drop the changes to ${e.name}`, C.dropEdits(overlay(), [], [e.name])); d.close(); } }, "Drop")))))),
    h("p.hint", "An edit is kept until you drop it, so nothing is lost when a step is run again. To carry an edit over, find the feature where it is now and make the change again."));
    const d = dialog({ title: "Corrections that no longer fit", body, wide: true, buttons: [
      { label: "Drop all of these", danger: true, run: () => commit("drop corrections that no longer fit", C.dropEdits(overlay(), s.features.map((e) => e.key), s.contigs.map((e) => e.name))) },
      { label: "Close", primary: true }] });
  }

  // --- the inspector -----------------------------------------------------------------------------------
  const inspector = h("aside.gd-insp", { "aria-label": "Feature" });
  const field = (label, input) => h("label.gd-field", h("span", label), input);
  const typesList = () => h("datalist", { id: "gd-types" }, TYPES.map((t) => h("option", { value: t })));
  let drawn = 0;
  function drawInspector() {
    const f = pickedKey && res?.byKey.get(pickedKey);
    const me = ++drawn;
    if (!f) {
      fill(inspector, h("p.hint", "Pick a feature in the browser or the list to see it here and change it. Right-click a range or an ORF to add a feature."));
      return;
    }
    const c = contigShown(f.chr);
    const len = (f.fullEnd ?? f.end) - f.start;
    const input = (key, label, value, attrs = {}) => {
      const el = h("input", { type: "text", value: value ?? "", spellcheck: false, ...attrs });
      el.addEventListener("change", () => {
        const v = el.value.trim();
        if (v === String(value ?? "")) return;
        edit(f, { [key]: v }, key === "gene" ? (v ? `rename ${nameOf(f)} to ${v}` : `clear the name of ${nameOf(f)}`) : `change the ${label.toLowerCase()} of ${nameOf(f)}`);
      });
      el.addEventListener("keydown", (e) => { if (e.key === "Enter") el.blur(); });
      return field(label, el);
    };
    const pos = (side) => {
      const el = h("input", { type: "text", inputMode: "numeric", value: nf(side === "start" ? f.start + 1 : f.fullEnd ?? f.end), spellcheck: false });
      el.addEventListener("change", () => {
        const n = Number(el.value.replace(/[,_\s]/g, ""));
        let start = f.start, end = f.fullEnd ?? f.end;
        if (side === "start") start = n - 1; else end = n;
        if (!Number.isInteger(n) || start < 0 || end <= start || (!c?.circular && end > (c?.length ?? Infinity))) { toast("That is not a place on this sequence."); el.value = nf(side === "start" ? f.start + 1 : f.fullEnd ?? f.end); return; }
        const o = original(f.chr, start, end, f.strand);
        if (o) edit(f, { start: o.start, end: o.end }, `move the ${side} of ${nameOf(f)}`);
      });
      el.addEventListener("keydown", (e) => { if (e.key === "Enter") el.blur(); });
      return field(side === "start" ? "Start" : "End", el);
    };
    const type = h("input", { type: "text", value: f.type || "", list: "gd-types", spellcheck: false });
    type.addEventListener("change", () => { const v = type.value.trim(); if (v && v !== f.type) edit(f, { type: v }, `make ${nameOf(f)} a ${v}`); });
    const strand = h("select", h("option", { value: "+" }, "Forward (+)"), h("option", { value: "-" }, "Reverse (−)"), h("option", { value: "." }, "None"));
    strand.value = f.strand === "-" ? "-" : f.strand === "+" ? "+" : ".";
    strand.addEventListener("change", () => {
      const s = c?.rc && strand.value !== "." ? (strand.value === "+" ? "-" : "+") : strand.value;
      edit(f, { strand: s }, `set the strand of ${nameOf(f)}`);
    });
    const colour = h("input", { type: "color", value: f.color && /^#[0-9a-f]{6}$/i.test(f.color) ? f.color : "#2563eb", "aria-label": "Colour" });
    colour.addEventListener("change", () => edit(f, { color: colour.value }, `colour ${nameOf(f)}`));
    const reviewed = h("input", { type: "checkbox", checked: !!f.reviewed });
    reviewed.addEventListener("change", () => review(f));
    const prot = h("pre.gd-prot.mono", "…");
    const status = statusText(f);
    const log = (f.log || []).slice().reverse();
    fill(inspector,
      h("div.gd-insp-head", h("h3", nameOf(f)), status ? h("span.gd-chip.gd-" + (f.cur || "reviewed"), status) : null),
      h("p.gd-insp-sub", `${f.chr}: ${nf(f.start + 1)}–${nf(f.fullEnd ?? f.end)}${f.wraps ? " (across the start)" : ""} · ${nf(len)} bp${f.type === "CDS" ? (len % 3 ? " · not whole codons" : ` · ${nf(len / 3 - 1)} aa`) : ""}`),
      f.cur === "deleted" ? h("p.gd-note", "Removed: it is shown faded here and left out of the corrected files.") : null,
      h("div.gd-form",
        input("gene", "Gene name", f.gene), input("locusTag", "Locus tag", f.locusTag), input("product", "Product", f.product),
        input("note", "Note", f.note), field("Type", type), field("Strand", strand), pos("start"), pos("end"),
        input("label", "Label on the track", f.display || "", { placeholder: "the gene name" }),
        h("div.gd-field.gd-inline", h("span", "Colour"), colour, f.color ? h("button.link", { type: "button", onclick: () => edit(f, { color: null }, `clear the colour of ${nameOf(f)}`) }, "Clear") : null),
        h("label.gd-field.gd-inline", reviewed, h("span", "Reviewed"))),
      typesList(),
      h("div.gd-insp-actions",
        h("button.btn.mini", { type: "button", onclick: () => remove(f) }, f.cur === "deleted" ? "Put back" : "Remove"),
        f.cur || (f.log || []).length ? h("button.btn.mini", { type: "button", onclick: () => revert(f) }, f.cur === "added" ? "Remove" : "Revert") : null,
        h("button.btn.mini", { type: "button", title: "Copy this stretch into the sequence library and open it, to edit its bases there", onclick: () => inst.openInEditor({ chr: f.chr, start: f.start, end: f.end, strand: f.strand }, f).catch((e) => toast(String(e.message || e))) }, "Open in sequence editor")),
      f.type === "CDS" || f.type === "sORF" ? [h("h4", "Translation"), prot] : null,
      h("h4", "History"),
      log.length ? h("ol.gd-log", log.map((x) => h("li", h("span", x.what), h("small", when(x.t))))) : h("p.hint", f.cur === "added" ? "" : "As the annotation made it."));
    if (f.type === "CDS" || f.type === "sORF") {
      sequenceOf(f).then((dna) => {
        if (me !== drawn) return;
        const p = translate(f.strand === "-" ? revcomp(dna) : dna, { cds: true });
        prot.textContent = p.replace(/\*$/, "") + (p.slice(0, -1).includes("*") ? "\n(stops inside: check the start and end)" : "");
      }).catch(() => { prot.textContent = ""; });
    }
  }
  async function sequenceOf(f) {
    const c = contigShown(f.chr);
    const end = f.fullEnd ?? f.end;
    if (c && end > c.length) return (await inst.tools.sequence({ chr: f.chr, start: f.start, end: c.length })) + (await inst.tools.sequence({ chr: f.chr, start: 0, end: end - c.length }));
    return inst.tools.sequence({ chr: f.chr, start: f.start, end });
  }

  // --- menus ----------------------------------------------------------------------------------------------
  /** Items for the browser's right-click menu. */
  function menuItems(what) {
    if (!ctx) return [];
    if (what.item && what.track === track) {
      const f = what.item._tail ? res.byKey.get(what.item._key) || what.item : what.item;
      const c = contigShown(f.chr);
      return ["-",
        { label: "Edit…", run: () => { pickedKey = f._key; host.pick(f._key); drawInspector(); host.showInspector(); } },
        { label: "Rename…", run: () => rename(f) },
        { label: f.reviewed ? "Take off the review mark" : "Mark as reviewed", run: () => review(f) },
        { label: f.cur === "deleted" ? "Put back" : "Remove feature", run: () => remove(f) },
        f.cur && f.cur !== "added" ? { label: "Revert changes", run: () => revert(f) } : null,
        c ? { label: "Start the sequence here", title: "Make this feature's first base position 1 (circular sequences)", run: () => startContigAt(c, f.strand === "-" ? (f.fullEnd ?? f.end) - 1 : f.start, f.strand === "-", nameOf(f)) } : null,
      ];
    }
    if (what.item && what.track?.name === "ORFs" && what.region) {
      const o = what.item;
      return ["-", { label: "Add as a gene", run: () => addFrom({ chr: o.chr, start: o.start, end: o.end, strand: o.strand }, { from: o.name || "an ORF", type: "CDS", product: "hypothetical protein" }) }];
    }
    if (what.sel) return ["-", { label: "Add a feature here…", run: () => addFrom(what.sel) }];
    if (!what.item) {
      const c = contigShown(what.chr);
      if (!c) return [];
      return ["-",
        { label: `Rename ${c.name}…`, run: () => renameContig(c) },
        { label: `Turn ${c.name} round`, title: "Show and export its reverse complement", run: () => turnContig(c) },
        { label: `Start ${c.name} at ${nf(what.bp + 1)}`, run: () => startContigAt(c, what.bp) },
        { label: "Sequences…", run: contigsDialog }];
    }
    return [];
  }
  /** Items for a row's menu in the list. */
  function rowMenu(rows, r) {
    if (rows.length > 1) {
      const all = rows.filter((x) => x._key);
      return ["-", { label: `Mark ${plural(all.length, "feature")} as reviewed`, run: () => {
        let ov = overlay();
        for (const f of all) if (!f.reviewed) ov = C.editFeature(ov, target(f), { reviewed: true });
        commit(`mark ${plural(all.length, "feature")} as reviewed`, ov);
      } }, { label: `Remove ${plural(all.length, "feature")}`, run: () => {
        let ov = overlay();
        for (const f of all) if (f.cur !== "deleted") ov = C.deleteFeature(ov, target(f));
        commit(`remove ${plural(all.length, "feature")}`, ov);
      } }];
    }
    return ["-", { label: "Rename…", run: () => rename(r) },
      { label: r.reviewed ? "Take off the review mark" : "Mark as reviewed", run: () => review(r) },
      { label: r.cur === "deleted" ? "Put back" : "Remove feature", run: () => remove(r) },
      r.cur && r.cur !== "added" ? { label: "Revert changes", run: () => revert(r) } : null];
  }

  // --- the corrected files -------------------------------------------------------------------------------
  async function curatedGff(withFasta = true) {
    return C.curatedGff3(await gff.text(), applied, ctx.features, ctx.contigs, { fasta: withFasta ? seqOf : null });
  }
  async function file(kind) {
    const stem = `${sample.name}.corrected`;
    if (kind === "gff3") return new File(await curatedGff(true), stem + ".gff3", { type: "text/plain" });
    if (kind === "genbank") return new File(await C.curatedGenbank(applied, ctx.features, ctx.contigs, seqOf, { organism: sample.facts?.species?.name || "" }), stem + ".gbff", { type: "text/plain" });
    return new File(await C.curatedFasta(applied, ctx.contigs, seqOf), stem + ".fasta", { type: "text/plain" });
  }
  const save = (kind) => async () => {
    try { const f = await file(kind); download(f.name, f); } catch (e) { console.warn(e); toast(String(e.message || e)); }
  };
  const KIND_WORDS = { gff3: "annotation (GFF3)", genbank: "GenBank", assembly: "sequences (FASTA)" };
  function fileMenu(anchor) {
    const kinds = ["gff3", "genbank", "assembly"];
    const tools = WORKFLOWS.filter((w) => !w.mount && project.takes(w.id).some((k) => kinds.includes(k)));
    const n = C.counts(overlay());
    menu(anchor, [
      { label: "Save corrected GFF3", run: save("gff3") },
      { label: "Save corrected GenBank", run: save("genbank") },
      { label: "Save corrected FASTA", run: save("assembly") },
      "-",
      { label: "Use the corrected files in…", disabled: !tools.length, run: () => setTimeout(() => menu(anchor, tools.map((w) => {
        const kind = project.takes(w.id).find((k) => kinds.includes(k));
        return { label: `${w.name}: corrected ${KIND_WORDS[kind]}`, run: async () => {
          try { globalThis.bioOpenWith(w.id, [await file(kind)]); } catch (e) { toast(String(e.message || e)); }
        } };
      })), 0) },
      "-",
      { label: "Sequences…", run: contigsDialog },
      { label: "Revert all corrections", danger: true, disabled: C.isEmpty(overlay()), run: revertAll },
      n.total ? { label: `${n.edited} edited, ${n.added} added, ${n.deleted} removed`, disabled: true, run() {} } : null,
    ]);
  }

  return {
    load, sync, place, menuItems, rowMenu, inspector, banner, fileMenu, contigsDialog, revertAll,
    get track() { return track; },
    get picked() { return pickedKey; },
    get counts() { return C.counts(overlay()); },
    /** The view's chosen feature (from the list). */
    pick(key) { pickedKey = key; drawInspector(); },
  };
}
