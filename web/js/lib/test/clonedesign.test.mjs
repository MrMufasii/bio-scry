// node --test web/js/lib/test/clonedesign.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { overlapPrimers, growJunction, overhangFidelity, internalSites, domesticationFor,
  bluntEnd, bluntBoth, taEnds, orientations, dephosphorylationNote, protocol, lineage, lineageLines, oligo } from "../clonedesign.js";
import { cut, ligate, gibson, goldenGate, pcr, pcrMismatch, asFragment, endsMatch } from "../cloning.js";
import { edit, backToBackPrimers, describeEdit } from "../mutagenesis.js";
import { tm } from "../tm.js";
import { enzymeByName, findSites } from "../../browser/enzymes.js";
import { revcomp, translate } from "../../browser/seqtools.js";

const rec = (seq, { name = "x", circular = false, features = [] } = {}) => ({ name, type: "dna", seq, circular, features, description: "" });

// a bit of sequence that is not all one base, so melting temperatures are reasonable
function made(n, seed = 7) {
  const bases = "ACGT";
  let x = seed;
  let out = "";
  for (let i = 0; i < n; i++) { x = (x * 1103515245 + 12345) & 0x7fffffff; out += bases[(x >>> 16) % 4]; }
  return out;
}

// --- overlap assembly --------------------------------------------------------------------
test("an overlap is grown from both sides until it is hot enough", () => {
  const a = made(300, 1);
  const b = made(300, 2);
  const j = growJunction(a, b, { overlapTm: 60, minOverlap: 15, maxOverlap: 40 });
  assert.ok(j.tm >= 60, `${j.tm.toFixed(1)} °C`);
  assert.equal(j.overlap, j.left + j.right);
  assert.ok(j.left.length > 0 && j.right.length > 0, "both fragments give part of the overlap");
  assert.ok(a.endsWith(j.left), "the left half comes off the end of the fragment before");
  assert.ok(b.startsWith(j.right), "the right half comes off the start of the one after");
  // one base shorter is not hot enough
  assert.ok(tm(j.overlap.slice(1)) < 60 || j.overlap.length === 15);
});

test("overlap primers really do assemble: design them, amplify, then Gibson the products", () => {
  const parts = [rec(made(600, 11), { name: "backbone" }), rec(made(500, 22), { name: "gene" }), rec(made(400, 33), { name: "tag" })];
  const { pieces, junctions, warnings } = overlapPrimers(parts, { overlapTm: 60, circular: true });
  assert.equal(pieces.length, 3);
  assert.equal(junctions.length, 3, "a circle has as many joins as fragments");
  assert.deepEqual(warnings, []);
  // every primer has two melting temperatures and the anneal one is the lower
  for (const p of pieces) {
    for (const o of [p.forward, p.reverse]) {
      assert.ok(o.annealTm >= 55 && o.annealTm <= 70, `annealing Tm ${o.annealTm.toFixed(1)}`);
      assert.ok(o.fullTm > o.annealTm, "the whole primer is hotter than the part that anneals");
      assert.equal(o.seq, o.tail + o.anneal);
    }
  }
  // amplify each fragment with its own pair, off its own template
  const products = parts.map((part, i) => {
    const made = pcr(part, pieces[i].forward.seq, pieces[i].reverse.seq, { name: part.name });
    assert.equal(made.seq, pieces[i].product, `${part.name}: the simulated product is what the design said`);
    return asFragment(made);
  });
  // the products assemble into the circle, and it is the right size
  const { product, joins } = gibson(products, { minOverlap: 15, circular: true, name: "assembled" });
  assert.equal(joins.length, 3);
  assert.equal(product.circular, true);
  assert.equal(product.seq.length, 600 + 500 + 400, "no sequence is gained or lost at the joins");
  // and it really is the three parts in order, read from the start of the backbone
  const at = product.seq.indexOf(parts[0].seq.slice(0, 50));
  const rotated = product.seq.slice(at) + product.seq.slice(0, at);
  assert.equal(rotated, parts[0].seq + parts[1].seq + parts[2].seq);
});

test("two junctions that look the same are called out", () => {
  const shared = made(60, 44);
  const a = rec(made(200, 5) + shared, { name: "a" });
  const b = rec(shared + made(200, 6), { name: "b" });   // b ends where a ends: same overlap
  const c = rec(made(200, 7) + shared, { name: "c" });
  const { warnings } = overlapPrimers([a, b, c], { circular: true });
  assert.ok(warnings.some((w) => /share/.test(w)), warnings.join(" | "));
});

// --- Golden Gate overhangs ----------------------------------------------------------------
test("a good overhang set passes and a bad one is explained", () => {
  const good = overhangFidelity([{ name: "1", overhang: "AATG" }, { name: "2", overhang: "GCTT" },
    { name: "3", overhang: "TACA" }, { name: "4", overhang: "CGCT" }]);
  assert.equal(good.problems.length, 0, JSON.stringify(good.problems));
  assert.equal(good.score, 1);

  const bad = overhangFidelity([
    { name: "same a", overhang: "AATG" }, { name: "same b", overhang: "AATG" },
    { name: "palindrome", overhang: "GGCC" },
    { name: "near", overhang: "AATC" },
    { name: "all AT", overhang: "ATAT" }]);
  const kinds = new Set(bad.problems.map((p) => p.kind));
  assert.ok(kinds.has("same"), "two identical overhangs");
  assert.ok(kinds.has("palindrome"), "an overhang that is its own reverse complement");
  assert.ok(kinds.has("near"), "two that differ in one base");
  assert.ok(kinds.has("composition"), "an all-AT overhang");
  assert.ok(bad.score < 1);
  // a reverse-complement pair is caught too
  const rcPair = overhangFidelity([{ name: "f", overhang: "AATG" }, { name: "r", overhang: "CATT" }]);
  assert.ok(rcPair.problems.some((p) => p.kind === "revcomp"), JSON.stringify(rcPair.problems));
});

test("a site inside a part is found, and a silent change gets rid of it", () => {
  const bsa = enzymeByName("BsaI");
  // a coding sequence with one BsaI site inside it, in frame
  const body = "ATG" + "GGTCTC" + "AAACGATCGATCGATCGATCGATCGATCG" + "TAA";
  const part = rec(body, { name: "insert", features: [{ name: "cds", type: "CDS", start: 0, end: body.length, strand: 1 }] });
  const sites = findSites(body, [bsa], { circular: false });
  assert.equal(sites.length, 1, "the test sequence has exactly one BsaI site");
  const fix = domesticationFor(part, sites[0], bsa);
  assert.ok(fix.seq, fix.text);
  assert.equal(findSites(fix.seq, [bsa], { circular: false }).length, 0, "the site is gone");
  assert.equal(fix.seq.length, body.length, "nothing was added or removed");
  assert.equal(fix.silent, true, "and the change is silent, because the site is in a coding sequence");
  assert.equal(translate(fix.seq), translate(body), "the protein is unchanged");

  // outside a coding sequence there is no frame to keep, and it says so
  const plain = rec("AAAA" + "GGTCTC" + "CGATCGATCG", { name: "p" });
  const bare = domesticationFor(plain, findSites(plain.seq, [bsa], { circular: false })[0], bsa);
  assert.equal(bare.silent, false);
  assert.equal(findSites(bare.seq, [bsa], { circular: false }).length, 0);
});

test("internalSites leaves the two sites that release the part alone", () => {
  const bsa = enzymeByName("BsaI");
  const flank = (x) => x;
  // two outward-facing sites and one in the middle
  const seq = "GGTCTCA" + made(60, 3) + "GGTCTCT" + made(60, 4) + "GAGACC";
  const part = rec(flank(seq), { name: "p" });
  const got = internalSites(part, "BsaI");
  assert.ok(got.all.length >= 3, `${got.all.length} sites`);
  assert.equal(got.internal.length, got.all.length - 2, "the outermost two are the ones meant to be there");
  assert.equal(got.suggestions.length, got.internal.length);
});

// --- ends at the bench ---------------------------------------------------------------------
test("filling in a 5' overhang keeps every base; chewing a 3' one back loses them", () => {
  // EcoRI leaves a 5' AATT overhang
  const { fragments } = cut(rec("TTTT" + "GAATTC" + "AAAAAAAA" + "GAATTC" + "CCCC"), ["EcoRI"]);
  const mid = fragments[1];
  assert.equal(mid.left.kind, "5'");
  const filled = bluntEnd(mid, "left", { method: "fill" });
  assert.equal(filled.fragment.seq, mid.seq, "fill-in changes no bases");
  assert.equal(filled.fragment.left.kind, "blunt");
  assert.match(filled.note, /Klenow/);
  const trimmed = bluntEnd(mid, "left", { method: "trim" });
  assert.equal(trimmed.fragment.seq, mid.seq.slice(4), "mung bean takes the four bases off");
  assert.equal(trimmed.fragment.left.kind, "blunt");

  // KpnI leaves a 3' overhang; it can only be chewed back
  const k = cut(rec("TTTT" + "GGTACC" + "AAAAAAAA" + "GGTACC" + "CCCC"), ["KpnI"]);
  const kmid = k.fragments[1];
  assert.equal(kmid.left.kind, "3'");
  const chewed = bluntBoth(kmid);
  assert.equal(chewed.fragment.seq.length, kmid.seq.length - 8, "four bases off each end");
  assert.equal(chewed.fragment.left.kind, "blunt");
  assert.equal(chewed.fragment.right.kind, "blunt");
  assert.equal(chewed.notes.length, 2);
  // two blunt ends ligate
  assert.ok(endsMatch(chewed.fragment.left, chewed.fragment.right));
});

test("TA cloning: an A-tailed insert goes into a T-vector either way round", () => {
  const insert = taEnds(asFragment(rec(made(200, 12), { name: "insert" })), { base: "A" });
  const vector = taEnds(asFragment(rec(made(2000, 13), { name: "vector" })), { base: "T" });
  assert.equal(insert.right.overhang, "A");
  assert.equal(insert.left.overhang, "T");
  assert.equal(vector.right.overhang, "T");
  assert.equal(vector.left.overhang, "A");
  const o = orientations(vector, insert);
  assert.equal(o.forward, true);
  assert.equal(o.reverse, true);
  assert.equal(o.directional, false);
  assert.match(o.text, /either way round/);
  // and the ligation really works, with one base at each join
  const joined = ligate([vector, insert], { circular: true, name: "TA product" });
  assert.equal(joined.seq.length, 2000 + 200 + 2, "the two added bases stay, one at each join");
  assert.equal(joined.circular, true);
});

test("a directional digest is called directional, and a self-closing vector asks for a phosphatase", () => {
  const plasmid = rec("AAAA" + "GAATTC" + made(500, 21) + "AAGCTT" + "TTTT", { name: "v", circular: true });
  const { fragments } = cut(plasmid, ["EcoRI", "HindIII"]);
  const vector = fragments.reduce((a, b) => (b.seq.length > a.seq.length ? b : a));
  const insert = fragments.reduce((a, b) => (b.seq.length < a.seq.length ? b : a));
  const o = orientations(vector, insert);
  assert.equal(o.directional, true, o.text);
  assert.match(dephosphorylationNote(vector), /No phosphatase/);
  // the same vector cut with one enzyme closes on itself
  const one = cut(plasmid, ["EcoRI"]).fragments[0];
  assert.match(dephosphorylationNote(one), /phosphatase/);
});

// --- mismatch-tolerant PCR -------------------------------------------------------------------
test("PCR with mismatched primers gives the primers' own bases in the product", () => {
  const template = made(600, 31);
  const r = rec(template, { name: "t" });
  const fwdSite = template.slice(100, 122);
  const revSite = template.slice(400, 422);
  // one mismatch in the middle of each primer, none near the 3' end
  const swap = (s, i) => s.slice(0, i) + (s[i] === "A" ? "C" : "A") + s.slice(i + 1);
  // the mismatch sits five bases from the 3' end, so there is no long exact stretch there
  const fwd = swap(fwdSite, fwdSite.length - 5);
  const rev = swap(revcomp(revSite), 22 - 5);
  assert.throws(() => pcr(r, fwd, rev), /not in the template|bind/, "the exact simulation refuses it");
  const out = pcrMismatch(r, fwd, rev, { mismatches: 2 });
  assert.equal(out.seq.length, 422 - 100);
  assert.equal(out.forwardMismatches, 1);
  assert.equal(out.reverseMismatches, 1);
  assert.ok(out.seq.startsWith(fwd), "the forward primer's own bases are at the 5' end");
  assert.ok(out.seq.endsWith(revcomp(rev)), "and the reverse primer's at the other");
  assert.notEqual(out.seq, template.slice(100, 422), "the product is not the template");

  // a mismatch in the last three bases means no binding at all
  const bad = fwdSite.slice(0, -1) + (fwdSite.slice(-1) === "A" ? "C" : "A");
  assert.throws(() => pcrMismatch(r, bad, rev, { mismatches: 3, exact3: 3 }), /does not bind/);
});

// --- mutagenesis: insertion, deletion and back-to-back primers ------------------------------
test("edit describes a substitution, an insertion and a deletion the same way", () => {
  const r = rec("AAAACCCCGGGGTTTT", { circular: true });
  const sub = edit(r, 4, 8, "TTTT");
  assert.equal(sub.kind, "substitution");
  assert.equal(sub.seq, "AAAATTTTGGGGTTTT");
  assert.equal(sub.mismatches, 4);
  const ins = edit(r, 8, 8, "GG");
  assert.equal(ins.kind, "insertion");
  assert.equal(ins.seq, "AAAACCCCGGGGGGTTTT");
  const del = edit(r, 4, 8, "");
  assert.equal(del.kind, "deletion");
  assert.equal(del.seq, "AAAAGGGGTTTT");
  assert.match(describeEdit(del), /4 bases deleted/);
});

test("back-to-back primers amplify the plasmid and close it on the edit", () => {
  const plasmid = rec(made(3000, 41), { name: "p", circular: true });
  for (const [start, end, text, kind] of [[1000, 1000, "GGATCC", "insertion"], [1000, 1060, "", "deletion"], [1000, 1003, "TAA", "substitution"]]) {
    const d = backToBackPrimers(plasmid, start, end, text);
    assert.equal(d.kind, kind);
    assert.deepEqual(d.warnings, [], `${kind}: ${d.warnings.join(" | ")}`);
    assert.ok(d.forwardTm >= 57 && d.reverseTm >= 57, `${kind}: ${d.forwardTm.toFixed(1)} / ${d.reverseTm.toFixed(1)}`);
    assert.ok(d.forward.startsWith(text), "whatever goes in sits at the 5' end of the forward primer");
    // the linear product, closed into a circle, is the plasmid with the edit in it
    const closed = d.product;
    const wanted = edit(plasmid, start, end, text).seq;
    // the product starts at the edit, so turn the wanted sequence to the same place
    const rotated = wanted.slice(start) + wanted.slice(0, start);
    assert.equal(closed.length, wanted.length, `${kind}: the product is the right length`);
    assert.equal(closed, rotated, `${kind}: and the right sequence`);
  }
});

// --- protocol and lineage ---------------------------------------------------------------------
test("every method has a protocol and the product is named in it", () => {
  const product = rec(made(100, 51), { circular: true });
  for (const method of ["restriction", "gibson", "golden", "pcr", "ta"]) {
    const steps = protocol({ method, parts: [{ name: "a" }, { name: "b" }], enzymes: ["EcoRI", "HindIII"], enzyme: "BsaI", product });
    assert.ok(steps.length >= 3, `${method} has ${steps.length} steps`);
    assert.ok(steps.join(" ").includes("100"), `${method} says how big the product is`);
    for (const s of steps) assert.ok(!s.includes("—"), "no em dashes in the protocol");
  }
});

test("lineage records the parents and draws them", () => {
  const e = lineage({ method: "Golden Gate", parents: [rec("ACGT", { name: "a", circular: true }), rec("TTTT", { name: "b" })],
    enzymes: ["BsaI"], primers: [{ name: "f", seq: "ACGTACGTACGT" }] });
  assert.equal(e.parents.length, 2);
  assert.equal(e.parents[0].circular, true);
  const lines = lineageLines(e);
  assert.equal(lines.length, 3);
  assert.match(lines[2], /Golden Gate/);
  assert.match(lines[2], /BsaI/);
});

test("oligo gives a tailed primer its two melting temperatures", () => {
  const o = oligo("GGATCC", made(22, 61));
  assert.equal(o.seq.length, 28);
  assert.equal(o.tail, "GGATCC");
  assert.ok(o.fullTm > o.annealTm);
  assert.ok(o.hairpin && o.selfDimer);
});

// --- what the cloning bench actually does with these ------------------------------------
test("the overhangs a Golden Gate assembly ends up with are the ones checked for fidelity", () => {
  // the same path the cloning bench takes: assemble, then read each piece's right-hand
  // overhang and ask whether that set will sort itself out in one tube
  const OH = ["AATG", "TTCT", "GCAA"];
  const bsaI = "GGTCTCA";
  const part = (i, payload) => rec("TT" + bsaI + OH[i] + payload + OH[(i + 1) % 3] + revcomp(bsaI) + "TT",
    { name: "part " + (i + 1) });
  const parts = [made(120, 31), made(140, 32), made(160, 33)].map((p, i) => part(i, p));
  const { pieces } = goldenGate(parts, { enzyme: "BsaI" });
  const check = overhangFidelity(pieces.map((p) => ({ name: p.name, overhang: p.right.overhang })));
  assert.equal(pieces.length, 3);
  assert.deepEqual(pieces.map((p) => p.right.overhang).sort(), [...OH].sort());
  assert.equal(check.ok, true, JSON.stringify(check.problems));

  // and a set with two parts ending the same way is refused, which is the warning shown
  const clash = overhangFidelity([...pieces.map((p) => ({ name: p.name, overhang: p.right.overhang })),
    { name: "part 4", overhang: OH[0] }]);
  assert.ok(clash.problems.some((p) => p.kind === "same"), JSON.stringify(clash.problems));
});

test("TA cloning as the bench runs it: insert first, then the vector, and a protocol to match", () => {
  const insert = taEnds(asFragment(rec(made(300, 41), { name: "insert" })), { base: "A" });
  const vector = taEnds(asFragment(rec(made(2600, 42), { name: "pT" })), { base: "T" });
  const joined = ligate([vector, insert], { circular: true, name: "pT insert" });
  assert.equal(joined.circular, true);
  assert.equal(joined.seq.length, 2600 + 300 + 2);
  const steps = protocol({ method: "ta", parts: [insert, vector], product: joined });
  assert.ok(steps.some((s) => /Taq/.test(s)), steps.join(" | "));
  assert.ok(steps.some((s) => /either way round/.test(s)), steps.join(" | "));
  assert.ok(steps.at(-1).includes(joined.seq.length.toLocaleString("en")));
});
