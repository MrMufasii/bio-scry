// Tests of the genome browser's sequence tools against known answers.
//   node web/js/browser/test/seqtools.test.mjs      (or tools/browser/test.sh)
//
// Reference data (test/data): phage lambda NC_001416.1 (48,502 bp) and pUC19
// M77789.2 (2,686 bp), from GenBank. Published answers used here:
//   - lambda HindIII, EcoRI and BstEII fragment sizes: New England Biolabs' lambda
//     DNA digest markers (the classic size ladders)
//   - pUC19: the polylinker enzymes cut once; PvuII cuts twice (2,364 + 322 bp);
//     15 GATC (MboI/DpnII) sites (NEB's pUC19 map)
//   - lambda Cro (38041..38241) and cI repressor (complement 37227..37940)
//     protein sequences (UniProt P03040, P03034)
// With E. coli K-12 MG1655 in the build cache ($BUILD_ROOT/data/MG1655.fasta) the
// whole-genome scans are also run and timed, and thrL is translated.
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import * as S from "../seqtools.js";
import { ENZYMES, enzymeByName, parseEnzyme, findSites, digest, summarize } from "../enzymes.js";
import * as P from "../primers.js";
import { createScanner } from "../scan.js";

const here = dirname(fileURLToPath(import.meta.url));
const lambda = S.parseFasta(readFileSync(join(here, "data/lambda.fasta"), "utf8"))[0];
const puc19 = S.parseFasta(readFileSync(join(here, "data/pUC19.fasta"), "utf8"))[0];
let passed = 0;
const test = (name, fn) => {
  try { fn(); passed++; } catch (e) { console.error(`FAIL ${name}\n`, e); process.exitCode = 1; }
};
const sizes = (seq, name, circular = false) => {
  const sites = findSites(seq, [enzymeByName(name)], { circular });
  return digest(seq.length, sites.map((s) => s.cut), circular).map((f) => f.size).sort((a, b) => b - a);
};

// --- basics --------------------------------------------------------------------------------
test("fasta", () => {
  assert.equal(lambda.name, "NC_001416.1");
  assert.equal(lambda.seq.length, 48502);
  assert.equal(puc19.seq.length, 2686);
  const again = S.parseFasta(S.formatFasta("x y z", lambda.seq, 70))[0];
  assert.equal(again.name, "x");
  assert.equal(again.desc, "y z");
  assert.equal(again.seq, lambda.seq);
  assert.deepEqual(S.parseFasta(">a\r\nAC\r\ngt\r\n>b desc\r\n\r\nNN\r\n").map((r) => [r.name, r.seq]), [["a", "ACGT"], ["b", "NN"]]);
});

test("reverse complement", () => {
  assert.equal(S.revcomp("ATGC"), "GCAT");
  assert.equal(S.revcomp("AACGTRYKMSWBDHVN"), "NBDHVWSKMRYACGTT");
  assert.equal(S.revcomp("acgTn-"), "-nAcgt");
  assert.equal(S.revcomp(S.revcomp(lambda.seq)), lambda.seq);
});

test("regions", () => {
  const contigs = [{ name: "chr", length: 5000 }, { name: "p:1", length: 300 }];
  assert.deepEqual(S.parseRegion("chr:1,001-2,000", contigs), { chr: "chr", start: 1000, end: 2000 });
  assert.deepEqual(S.parseRegion("chr:1001..2000", contigs), { chr: "chr", start: 1000, end: 2000 });
  assert.deepEqual(S.parseRegion("chr", contigs), { chr: "chr", start: 0, end: 5000 });
  assert.deepEqual(S.parseRegion("chr:7", contigs), { chr: "chr", start: 6, end: 7 });
  assert.deepEqual(S.parseRegion("200-100", contigs, "p:1"), { chr: "p:1", start: 99, end: 200 });
  assert.deepEqual(S.parseRegion("p:1:10-9999", contigs), { chr: "p:1", start: 9, end: 300 });
  assert.deepEqual(S.parseRegion("chr:100-200 (-)", contigs), { chr: "chr", start: 99, end: 200 });
  assert.equal(S.parseRegion("dnaK", contigs), null);
  assert.equal(S.parseRegion("", contigs), null);
  assert.equal(S.formatRegion({ chr: "chr", start: 1000, end: 2000 }), "chr:1,001-2,000");
});

// --- translation ---------------------------------------------------------------------------
const CRO = "MEQRITLKDYAMRFGQTKTAKDLGVYQSAINKAIHAGRKIFLTINADGSVYAEEVKPFPSNKKTTA";
const CI = "MSTKKKPLTQEQLEDARRLKAIYEKKKNELGLSQESVADKMGMGQSGVGALFNGINALNAYNAALLAKILKVSVEEFSPSIAREIYEMYEAVSMQPSLRSEYEYPVFSHVQAGMFSPELRTFTKGDAERWVSTTKKASDSAFWLEVEGNSMTAPTGSKPSFPDGMLILVDPEQAVEPGDFCIARLGGDEFTFKKLIRDSGQVFLQPLNPQYPMIPCNESCSVVGKVIASQWPEETFG";
test("translation (table 11) of lambda cro and cI", () => {
  assert.equal(S.translate(lambda.seq.slice(38040, 38241)), CRO + "*");
  assert.equal(S.translate(S.revcomp(lambda.seq.slice(37226, 37940))), CI + "*");
  assert.equal(S.translate("GTGAAATAA", { cds: true }), "MK*");
  assert.equal(S.translate("GTGAAATAA"), "VK*");
  assert.equal(S.translate("TTGAAATAAGG", { cds: true, toStop: true }), "MK");
  assert.equal(S.translate("GCNACNTGAATHNNN"), "AT*IX"); // ambiguity resolved where the amino acid is certain
  assert.equal(S.translate("augaaa"), "MK");
  // every codon of the standard table
  const expect = "FFLLSSSSYY**CC*WLLLLPPPPHHQQRRRRIIIMTTTTNNKKSSRRVVVVAAAADDEEGGGG";
  let all = "";
  for (const a of "TCAG") for (const b of "TCAG") for (const c of "TCAG") all += a + b + c;
  assert.equal(S.translate(all), expect);
  const six = S.sixFrames(lambda.seq.slice(38040, 38241));
  assert.equal(six.length, 6);
  assert.equal(six[0].protein, CRO + "*");
  assert.equal(S.sixFrames(S.revcomp(lambda.seq.slice(38040, 38241)))[3].protein, CRO + "*");
  assert.ok(Math.abs(S.proteinMass(CRO) - 7363) < 15, "Cro is about 7.36 kDa: " + S.proteinMass(CRO));
});

// --- composition ---------------------------------------------------------------------------
test("base composition and GC windows", () => {
  const c = S.composition(lambda.seq);
  assert.equal(c.A + c.C + c.G + c.T, 48502);
  assert.ok(Math.abs(c.gc - 0.4986) < 0.0005, "lambda is 49.86% GC: " + c.gc);
  assert.deepEqual(S.composition("acgtNNx"), { A: 1, C: 1, G: 1, T: 1, other: 3, length: 7, gc: 0.5, skew: 0 });
  const w = S.gcWindows(lambda.seq, 1000, 1000);
  assert.equal(w.starts.length, 49);
  assert.equal(w.ends[48], 48502);
  // the drawn intervals tile the sequence; their base-weighted mean is the overall GC
  // (not exactly: the last, short interval takes the value of the last full window)
  let gc = 0;
  for (let i = 0; i < 49; i++) { gc += w.gc[i] * (w.ends[i] - w.starts[i]); assert.equal(w.starts[i], i ? w.ends[i - 1] : 0); }
  assert.ok(Math.abs(gc / 48502 - c.gc) < 1e-3);
  assert.equal(w.gc[48], Math.fround(S.composition(lambda.seq.slice(47502)).gc));
  assert.ok(Math.abs(w.meanGc - c.gc) < 1e-12);
  const t = S.gcWindows("GGGGCCCCAATT", 4, 4);
  assert.deepEqual([...t.gc], [1, 1, 0]);
  assert.deepEqual([...t.skew], [1, -1, 0]);
  assert.deepEqual([...t.cumSkew], [1, 0, 0]);
  // overlapping windows
  const o = S.gcWindows("GGGGCCCCAATT", 8, 4);
  assert.deepEqual([...o.gc], [1, 0.5, 0.5]);
  // a sequence with G-rich then C-rich halves: cumulative skew peaks at the switch
  const sw = S.gcWindows("G".repeat(5000) + "C".repeat(5000), 100, 100);
  assert.ok(Math.abs(sw.maxAt - 5000) <= 100);
});

// --- motifs --------------------------------------------------------------------------------
test("DNA motifs", () => {
  assert.deepEqual(S.findMotif("AAGAATTCTT", "GAATTC"), [{ start: 2, end: 8, strand: "+", mismatches: 0 }]); // palindrome: once
  assert.deepEqual(S.findMotif("AAGGATGAACATCCTT", "GGATG"), [
    { start: 2, end: 7, strand: "+", mismatches: 0 }, { start: 9, end: 14, strand: "-", mismatches: 0 }]);
  assert.equal(S.findMotif("AAGGATGAACATCCTT", "GGATG", { strands: "+" }).length, 1);
  assert.equal(S.findMotif("AAGGATGAACATCCTT", "GGATG", { strands: "-" })[0].strand, "-");
  // IUPAC in the pattern; N in the sequence matches only N
  assert.equal(S.findMotif("GATAAAAATC", "GATNNNNATC").length, 1);
  assert.equal(S.findMotif("ACGTNACGT", "ACGTAACGT").length, 0);
  assert.equal(S.findMotif("ACGTNACGT", "ACGTNACGT").length, 1);
  assert.equal(S.findMotif("AARAA", "AAGAA").length, 0);
  assert.equal(S.findMotif("AAGAA", "AARAA", { strands: "+" }).length, 1);
  // mismatches
  assert.deepEqual(S.findMotif("TTGACCTT", "TTGACA", { mismatches: 1, strands: "+" }), [{ start: 0, end: 6, strand: "+", mismatches: 1 }]);
  assert.equal(S.findMotif("TTGACCTT", "TTGACA", { mismatches: 0, strands: "+" }).length, 0);
  // a mismatch at the 3' end is not allowed with exact3
  assert.equal(S.findMotif("TTGACCTT", "TTGACA", { mismatches: 1, exact3: 2, strands: "+" }).length, 0);
  assert.equal(S.findMotif("TAGACATT", "TTGACA", { mismatches: 1, exact3: 2, strands: "+" }).length, 1);
  // ... and on the reverse strand the 3' end is the left end of the site
  assert.equal(S.findMotif(S.revcomp("TTGACCTT"), "TTGACA", { mismatches: 1, exact3: 2, strands: "-" }).length, 0);
  assert.equal(S.findMotif(S.revcomp("TAGACATT"), "TTGACA", { mismatches: 1, exact3: 2, strands: "-" }).length, 1);
  assert.equal(S.findMotif("AAGAATTCTT", "GAATTC", { offset: 100 })[0].start, 102);
  // against a regular expression on a real sequence, both strands
  const fwd = [...lambda.seq.matchAll(/(?=GG[AT]CC)/g)].length; // AvaII, GGWCC, its own reverse complement
  assert.equal(S.findMotif(lambda.seq, "GGWCC").length, fwd);
  const a = [...lambda.seq.matchAll(/(?=GGTCTC)/g)].length;
  const b = [...lambda.seq.matchAll(/(?=GAGACC)/g)].length;
  const hits = S.findMotif(lambda.seq, "GGTCTC");
  assert.equal(hits.filter((x) => x.strand === "+").length, a);
  assert.equal(hits.filter((x) => x.strand === "-").length, b);
  assert.equal(S.findMotif(puc19.seq, "GATC").length, 15);
  assert.throws(() => S.findMotif("ACGT", "AXGT"), /not a DNA letter/);
  assert.equal(S.findMotif(lambda.seq, "GGWCC", { max: 5 }).length, 5);
});

test("protein motifs", () => {
  const hits = S.findProteinMotif(lambda.seq, "QRITLKDY");
  assert.deepEqual(hits, [{ start: 38046, end: 38070, strand: "+", frame: (38046 % 3) + 1, match: "QRITLKDY" }]);
  const ci = S.findProteinMotif(lambda.seq, "MSTKKKPLTQ");
  assert.equal(ci.length, 1);
  assert.deepEqual([ci[0].start, ci[0].end, ci[0].strand], [37940 - 30, 37940, "-"]);
  assert.equal(S.translate(S.revcomp(lambda.seq.slice(ci[0].start, ci[0].end))), "MSTKKKPLTQ");
  // wildcards and PROSITE notation
  assert.equal(S.findProteinMotif(lambda.seq.slice(38040, 38241), "QRIXLKDY", {})[0].match, "QRITLKDY");
  assert.equal(S.findProteinMotif(lambda.seq.slice(38040, 38241), "Q-R-I-x-[LM]-K-{P}-Y")[0].start, 6);
  assert.equal(S.findProteinMotif(lambda.seq.slice(38040, 38241), "<M-E-Q-x(2,4)-L").length, 1);
  assert.equal(String(S.proteinPatternToRegExp("C-x(2,4)-C-x(3)-[LIVMFYWC]").source), "C[^*]{2,4}C[^*]{3}[LIVMFYWC]");
  assert.throws(() => S.proteinPatternToRegExp("C-x(2"), /Repeats/);
  assert.throws(() => S.proteinPatternToRegExp("AC$"), /protein motif/);
});

// --- ORFs ----------------------------------------------------------------------------------
test("ORF finder", () => {
  assert.deepEqual(S.findOrfs("CCATGAAATTTGGGTAACC", { minLength: 9 }),
    [{ start: 2, end: 17, strand: "+", frame: 3, length: 15, aa: 4, startCodon: "ATG", partial: false }]);
  // the longest ORF for a stop: the first start codon, not a later one
  assert.equal(S.findOrfs("ATGAAAATGAAATAA", { minLength: 6, strands: "+" }).length, 1);
  assert.equal(S.findOrfs("ATGAAAATGAAATAA", { minLength: 6, strands: "+" })[0].start, 0);
  // start codon choice
  assert.equal(S.findOrfs("GTGAAAAAATAA", { minLength: 6, strands: "+", starts: ["ATG"] }).length, 0);
  assert.equal(S.findOrfs("GTGAAAAAATAA", { minLength: 6, strands: "+", starts: ["ATG", "GTG"] })[0].startCodon, "GTG");
  // reverse strand coordinates
  const rc = S.findOrfs(S.revcomp("CCATGAAATTTGGGTAACC"), { minLength: 9 });
  assert.deepEqual([rc[0].start, rc[0].end, rc[0].strand], [2, 17, "-"]);
  // open ends
  assert.equal(S.findOrfs("ATGAAAAAAAAA", { minLength: 6, strands: "+" }).length, 0);
  const part = S.findOrfs("ATGAAAAAAAAA", { minLength: 6, strands: "+", partial: true });
  assert.ok(part.some((o) => o.start === 0 && o.end === 12 && o.partial));
  // lambda: cro and cI are found exactly, on the right strands
  const orfs = S.findOrfs(lambda.seq, { minLength: 150 });
  const cro = orfs.find((o) => o.end === 38241 && o.strand === "+");
  assert.ok(cro && cro.start === 38040 && cro.aa === 66 && cro.startCodon === "ATG", JSON.stringify(cro));
  const ci = orfs.find((o) => o.start === 37226 && o.strand === "-");
  assert.ok(ci && ci.end === 37940 && ci.aa === 237, JSON.stringify(ci));
  for (const o of orfs) {
    const dna = o.strand === "+" ? lambda.seq.slice(o.start, o.end) : S.revcomp(lambda.seq.slice(o.start, o.end));
    const prot = S.translate(dna);
    assert.equal(prot.indexOf("*"), prot.length - 1, "one stop, at the end");
    assert.equal(prot.length - 1, o.aa);
    assert.ok(["ATG", "GTG", "TTG"].includes(dna.slice(0, 3)));
    assert.ok(o.length >= 150 && o.length % 3 === 0);
  }
  assert.ok(orfs.length > 100);
  assert.equal(S.findOrfs(lambda.seq.slice(30000, 40000), { minLength: 150, offset: 30000 }).filter((o) => o.start === 38040).length, 1);
});

// --- restriction enzymes -------------------------------------------------------------------
test("enzyme table", () => {
  assert.ok(ENZYMES.length >= 100);
  assert.equal(new Set(ENZYMES.map((e) => e.name)).size, ENZYMES.length);
  const eco = enzymeByName("ecori");
  assert.deepEqual([eco.site, eco.cut, eco.cutBottom, eco.end, eco.overhang, eco.palindromic], ["GAATTC", 1, 5, "5'", 4, true]);
  const pst = enzymeByName("PstI");
  assert.deepEqual([pst.cut, pst.cutBottom, pst.end, pst.overhang], [5, 1, "3'", 4]);
  assert.deepEqual([enzymeByName("SmaI").end, enzymeByName("EcoRV").overhang], ["blunt", 0]);
  const bsa = enzymeByName("BsaI");
  assert.deepEqual([bsa.site, bsa.cut, bsa.cutBottom, bsa.end, bsa.overhang, bsa.palindromic], ["GGTCTC", 7, 11, "5'", 4, false]);
  const bsm = enzymeByName("BsmI");
  assert.deepEqual([bsm.cut, bsm.cutBottom, bsm.end, bsm.overhang], [7, 5, "3'", 2]);
  assert.throws(() => parseEnzyme("X", "GGTCTC^"), /not symmetric/);
});

test("restriction maps: lambda digests (NEB markers)", () => {
  // HindIII: the marker's 6,557 and 125 bp fragments are one 6,682 bp fragment here. The
  // marker is made from lambda cI857 ind1 Sam7, whose ind1 mutation makes a HindIII site
  // (at 37,584) that the wild-type sequence NC_001416 does not have.
  assert.deepEqual(sizes(lambda.seq, "HindIII"), [23130, 9416, 6557 + 125, 4361, 2322, 2027, 564]);
  assert.deepEqual(findSites(lambda.seq, [enzymeByName("HindIII")]).map((s) => s.cut), [23130, 25157, 27479, 36895, 37459, 44141]);
  assert.deepEqual(sizes(lambda.seq, "EcoRI"), [21226, 7421, 5804, 5643, 4878, 3530]);
  // BstEII: the twelve internal fragments are the marker's exactly. Its two end fragments
  // are listed as 8,454 and 5,686 bp; cutting G^GTNACC in NC_001416 gives 8,453 and 5,687
  // (the same 14,140 bp in total: the first site is GGTAACC at 5,687-5,693).
  const bst = sizes(lambda.seq, "BstEII");
  assert.deepEqual(bst.filter((x) => x !== 8453 && x !== 5687), [7242, 6369, 4822, 4324, 3675, 2323, 1929, 1371, 1264, 702, 224, 117]);
  assert.deepEqual([bst[0], bst[3], bst[0] + bst[3]], [8453, 5687, 8454 + 5686]);
  // enzymes known not to cut lambda (NEB: no sites for these)
  for (const name of ["NotI", "SfiI", "PacI"]) assert.equal(findSites(lambda.seq, [enzymeByName(name)]).length, 0, name);
  // XhoI, XbaI and SalI cut lambda once, once and twice
  assert.deepEqual(["XhoI", "XbaI", "SalI"].map((n) => findSites(lambda.seq, [enzymeByName(n)]).length), [1, 1, 2]);
  assert.deepEqual(sizes(lambda.seq, "XhoI"), [33498, 15004]);
});

test("restriction maps: pUC19", () => {
  for (const name of ["EcoRI", "SacI", "KpnI", "SmaI", "XmaI", "BamHI", "XbaI", "SalI", "PstI", "SphI", "HindIII", "NdeI", "ScaI", "AatII", "SspI"]) {
    assert.equal(findSites(puc19.seq, [enzymeByName(name)], { circular: true }).length, 1, name + " cuts pUC19 once");
  }
  assert.deepEqual(sizes(puc19.seq, "PvuII", true), [2364, 322]);
  assert.deepEqual(sizes(puc19.seq, "PvuI", true), [1790, 896]);
  assert.deepEqual(sizes(puc19.seq, "EcoRI", true), [2686]); // a circle cut once: one full-length fragment
  assert.deepEqual(sizes(puc19.seq, "EcoRI", false).reduce((a, b) => a + b, 0), 2686);
  for (const name of ["XhoI", "NcoI", "NotI", "BglII", "EcoRV", "ClaI"]) assert.equal(findSites(puc19.seq, [enzymeByName(name)], { circular: true }).length, 0, name);
  // the polylinker, in order: HindIII ... EcoRI within 60 bp
  const mcs = findSites(puc19.seq, ["HindIII", "SphI", "PstI", "SalI", "XbaI", "BamHI", "SmaI", "KpnI", "SacI", "EcoRI"].map(enzymeByName));
  assert.ok(mcs[mcs.length - 1].cut - mcs[0].cut < 60);
  const sum = summarize(findSites(puc19.seq, ENZYMES, { circular: true }), ENZYMES);
  assert.equal(sum.length, ENZYMES.length);
  assert.equal(sum.find((r) => r.enzyme.name === "MboI").count, 15);
});

test("cut positions and circular molecules", () => {
  //            0123456789
  const seq = "AAGAATTCTTGGTCTCAAAAAAAAAAAAGAGACCTT";
  const eco = findSites(seq, [enzymeByName("EcoRI")])[0];
  assert.deepEqual([eco.start, eco.end, eco.cut], [2, 8, 3]); // G^AATTC
  const bsa = findSites(seq, [enzymeByName("BsaI")]);
  // forward site at 10: cuts 1 nt after it (17); reverse site at 28..34: the forward strand is cut 5 nt before it
  assert.deepEqual(bsa.map((s) => [s.start, s.strand, s.cut]), [[10, "+", 17], [28, "-", 23]]);
  // a site across the join of a circle
  const circ = "TTCAAAAAAAAAAGAA";
  assert.equal(findSites(circ, [enzymeByName("EcoRI")]).length, 0);
  const c = findSites(circ, [enzymeByName("EcoRI")], { circular: true });
  assert.deepEqual([c.length, c[0].start, c[0].cut], [1, 13, 14]);
  assert.deepEqual(digest(100, [10, 40], false).map((f) => f.size), [10, 30, 60]);
  assert.deepEqual(digest(100, [10, 40], true).map((f) => f.size), [30, 70]);
  assert.deepEqual(digest(100, [], true).map((f) => f.size), [100]);
  assert.deepEqual(digest(100, [], false).map((f) => f.size), [100]);
});

// --- annotations ---------------------------------------------------------------------------
test("GFF3 features and feature search", () => {
  const gff = ["##gff-version 3", "c1\tx\tregion\t1\t5000\t.\t+\t.\tID=c1",
    "c1\tx\tgene\t11\t310\t.\t+\t.\tID=g1;Name=dnaK;gene=dnaK;locus_tag=B_0001",
    "c1\tx\tCDS\t11\t310\t.\t+\t0\tID=c1.1;Parent=g1;gene=dnaK;locus_tag=B_0001;product=chaperone protein DnaK%2C Hsp70",
    "c1\tx\tCDS\t400\t900\t.\t-\t0\tID=c1.2;locus_tag=B_0002;product=hypothetical protein",
    "c1\tx\ttRNA\t1000\t1076\t.\t+\t.\tID=t1;gene=trnA;product=tRNA-Ala",
    "##FASTA", ">c1", "c1\tx\tCDS\t1\t2\t.\t+\t0\tID=never"].join("\n");
  const f = S.parseGff3(gff);
  assert.equal(f.length, 4);
  assert.deepEqual([f[1].chr, f[1].start, f[1].end, f[1].strand, f[1].gene, f[1].locusTag, f[1].product],
    ["c1", 10, 310, "+", "dnaK", "B_0001", "chaperone protein DnaK, Hsp70"]);
  assert.deepEqual(S.searchFeatures(f, "dnak").map((x) => x.type), ["CDS"]); // gene and CDS at one place: listed once
  assert.equal(S.searchFeatures(f, "hsp70 chaperone")[0].gene, "dnaK");
  assert.equal(S.searchFeatures(f, "B_0002")[0].start, 399);
  assert.equal(S.searchFeatures(f, "trna")[0].gene, "trnA");
  assert.equal(S.searchFeatures(f, "nothing").length, 0);
  assert.equal(S.featureLabel(f[2]), "B_0002");
});

test("tables", () => {
  assert.equal(S.toTsv(["a", "b"], [[1, "x\ty"], [null, 2]]), "a\tb\n1\tx y\n\t2\n");
  assert.equal(S.toBed([{ chr: "c", start: 5, end: 9, name: "my hit", strand: "-", score: 500 }]), "c\t5\t9\tmy_hit\t500\t-\n");
  const bed12 = S.toBed([{ chr: "c", start: 100, end: 600, name: "p", strand: "+", blocks: [{ start: 580, end: 600 }, { start: 100, end: 120 }] }], "t").split("\n");
  assert.equal(bed12[0], 'track name="t"');
  assert.equal(bed12[1], "c\t100\t600\tp\t0\t+\t100\t600\t0\t2\t20,20\t0,480");
});

// --- primers -------------------------------------------------------------------------------
test("in-silico PCR", () => {
  const fwd = lambda.seq.slice(7130, 7150);
  const rev = S.revcomp(lambda.seq.slice(7610, 7630));
  const contigs = [{ name: "lambda", seq: lambda.seq }];
  const r = P.inSilicoPcr(contigs, [{ name: "forward", seq: fwd }, { name: "reverse", seq: rev }], { mismatches: 0 });
  assert.equal(r.products.length, 1);
  assert.deepEqual([r.products[0].start, r.products[0].end, r.products[0].size, r.products[0].forward, r.products[0].reverse], [7130, 7630, 500, "forward", "reverse"]);
  assert.equal(r.sites.length, 2);
  // primers given the other way round amplify the same product
  const swapped = P.inSilicoPcr(contigs, [{ name: "forward", seq: rev }, { name: "reverse", seq: fwd }], { mismatches: 0 });
  assert.deepEqual([swapped.products[0].start, swapped.products[0].end, swapped.products[0].forward], [7130, 7630, "reverse"]);
  // a mismatch in the middle is tolerated; one at the 3' end is not (exact3)
  const mid = fwd.slice(0, 8) + (fwd[8] === "A" ? "C" : "A") + fwd.slice(9);
  assert.equal(P.inSilicoPcr(contigs, [{ name: "f", seq: mid }, { name: "r", seq: rev }], { mismatches: 0 }).products.length, 0);
  const m1 = P.inSilicoPcr(contigs, [{ name: "f", seq: mid }, { name: "r", seq: rev }], { mismatches: 1 });
  assert.equal(m1.products.length, 1);
  assert.equal(m1.products[0].forwardMismatches, 1);
  const end = fwd.slice(0, 19) + (fwd[19] === "A" ? "C" : "A");
  assert.equal(P.inSilicoPcr(contigs, [{ name: "f", seq: end }, { name: "r", seq: rev }], { mismatches: 2, exact3: 3 }).products.length, 0);
  assert.equal(P.inSilicoPcr(contigs, [{ name: "f", seq: end }, { name: "r", seq: rev }], { mismatches: 2, exact3: 0 }).products.length, 1);
  // size limit
  assert.equal(P.inSilicoPcr(contigs, [{ name: "f", seq: fwd }, { name: "r", seq: rev }], { maxSize: 400 }).products.length, 0);
  // two primers that do not face each other give nothing
  assert.equal(P.inSilicoPcr(contigs, [{ name: "f", seq: fwd }, { name: "r", seq: lambda.seq.slice(7610, 7630) }], {}).products.length, 0);
  assert.equal(P.cleanPrimer("5'-acg tac gta cgt acg-3'"), "ACGTACGTACGTACG");
  assert.throws(() => P.cleanPrimer("ACGTXX"), /not a DNA letter/);
  assert.throws(() => P.cleanPrimer("ACGT"), /at least 10/);
});

test("Primer3 input and output", () => {
  const region = { start: 38040, end: 38241 }; // cro
  const w = P.designWindow(region, lambda.seq.length, { productMin: 250, productMax: 600 });
  assert.deepEqual(w, { tplStart: 38040 - 399, tplEnd: 38241 + 399, target: [399, 201] });
  assert.deepEqual(P.designWindow({ start: 0, end: 100 }, 5000, {}).tplStart, 0);
  assert.throws(() => P.designWindow({ start: 0, end: 5000 }, 9000, { productMax: 1000 }), /too long/);
  assert.throws(() => P.designWindow({ start: 0, end: 50 }, 9000, { mode: "inside" }), /shorter/);
  assert.deepEqual(P.designWindow({ start: 10, end: 2010 }, 9000, { mode: "inside" }), { tplStart: 10, tplEnd: 2010, target: null });
  const input = P.designInput(lambda.seq.slice(w.tplStart, w.tplEnd), { id: "cro", target: w.target, productMin: 250, productMax: 600 });
  assert.match(input, /^SEQUENCE_ID=cro\nSEQUENCE_TEMPLATE=[ACGT]{999}\nSEQUENCE_TARGET=399,201\n/);
  assert.match(input, /\nPRIMER_PRODUCT_SIZE_RANGE=250-600\n/);
  assert.ok(input.endsWith("\n=\n"));
  // a canned Primer3 record
  const rec = P.parseBoulder("SEQUENCE_ID=x\nPRIMER_PAIR_NUM_RETURNED=1\nPRIMER_PAIR_0_PENALTY=0.5\nPRIMER_LEFT_0_SEQUENCE=AAAA\nPRIMER_RIGHT_0_SEQUENCE=CCCCC\n" +
    "PRIMER_LEFT_0=10,4\nPRIMER_RIGHT_0=109,5\nPRIMER_LEFT_0_TM=60.1\nPRIMER_RIGHT_0_TM=59.9\nPRIMER_LEFT_0_GC_PERCENT=50.0\nPRIMER_PAIR_0_PRODUCT_SIZE=100\n=\n");
  const pairs = P.primerPairs(rec[0], { chr: "c", tplStart: 1000 });
  assert.deepEqual([pairs[0].start, pairs[0].end, pairs[0].left.start, pairs[0].left.end, pairs[0].right.start, pairs[0].right.end, pairs[0].productSize],
    [1010, 1110, 1010, 1014, 1105, 1110, 100]);
  assert.equal(P.pairsToBed(pairs, "p").split("\n")[1], "c\t1010\t1110\tpair_1_(100_bp)\t0\t+\t1010\t1110\t0\t2\t4,5\t0,95");
  assert.equal(P.pairsToTsv(pairs).split("\n")[1].split("\t").slice(0, 5).join(" "), "1 c 1011 1110 100");

  // the real thing, when the native Primer3 has been built (tools/primer3/build.sh)
  const exe = join(process.env.BUILD_ROOT || join(process.env.HOME || "", ".cache/bioinfo-universal"), "native/primer3/primer3_core");
  if (!existsSync(exe)) { console.log("  (native primer3_core not built: skipping the live design)"); return; }
  const outText = execFileSync(exe, { input, encoding: "utf8" });
  const live = P.primerPairs(P.parseBoulder(outText)[0], { chr: lambda.name, tplStart: w.tplStart });
  assert.equal(live.length, 5);
  for (const p of live) {
    assert.equal(lambda.seq.slice(p.left.start, p.left.end), p.left.seq);
    assert.equal(S.revcomp(lambda.seq.slice(p.right.start, p.right.end)), p.right.seq);
    assert.ok(p.left.end <= region.start && p.right.start >= region.end, "the product contains cro");
    assert.ok(p.productSize >= 250 && p.productSize <= 600 && p.productSize === p.end - p.start);
    assert.ok(p.left.tm >= 57 && p.left.tm <= 63 && p.right.tm >= 57 && p.right.tm <= 63);
    // and in-silico PCR with the designed pair gives back exactly that product
    const pcr = P.inSilicoPcr([{ name: lambda.name, seq: lambda.seq }], [{ name: "f", seq: p.left.seq }, { name: "r", seq: p.right.seq }], { mismatches: 0 });
    assert.deepEqual(pcr.products.map((x) => [x.start, x.end]), [[p.start, p.end]]);
  }
  const chk = P.parseBoulder(execFileSync(exe, { input: P.checkInput(live[0].left.seq, live[0].right.seq), encoding: "utf8" }))[0];
  assert.equal(Number(chk.PRIMER_LEFT_0_TM).toFixed(2), live[0].left.tm.toFixed(2));
  assert.equal(Number(chk.PRIMER_RIGHT_0_TM).toFixed(2), live[0].right.tm.toFixed(2));
});

// --- the scanner (what the worker runs) ----------------------------------------------------
test("scanner", () => {
  const sc = createScanner();
  assert.deepEqual(sc.run("setGenome", { contigs: [{ name: "lambda", seq: lambda.seq }, { name: "pUC19", seq: puc19.seq }] }), { contigs: 2, bases: 51188 });
  const all = sc.run("motif", { pattern: "GAATTC" });
  assert.equal(all.hits.filter((x) => x.chr === "lambda").length, 5);
  assert.equal(all.hits.filter((x) => x.chr === "pUC19").length, 1);
  const part = sc.run("motif", { pattern: "GAATTC", scope: { chr: "lambda", start: 20000, end: 30000 } });
  assert.deepEqual(part.hits.map((x) => x.start), [21225, 26103]);
  assert.equal(sc.run("protein", { pattern: "QRITLKDY" }).hits[0].start, 38046);
  assert.equal(sc.run("protein", { pattern: "QRITLKDY", scope: { chr: "lambda", start: 38000, end: 38300 } }).hits[0].start, 38046);
  const orfs = sc.run("orfs", { minLength: 150, scope: { chr: "lambda", start: 37000, end: 39000 } }).orfs;
  assert.ok(orfs.some((o) => o.start === 38040 && o.end === 38241 && o.chr === "lambda"));
  const sites = sc.run("sites", { enzymes: ["HindIII", "PvuII"], scope: { chr: "pUC19" }, circular: true });
  assert.equal(sites.circular, true);
  assert.deepEqual(sites.enzymes.map((e) => [e.name, e.cuts.length]), [["HindIII", 1], ["PvuII", 2]]);
  const reg = sc.run("sites", { enzymes: ["EcoRI"], scope: { chr: "lambda", start: 20000, end: 30000 } });
  assert.deepEqual([...reg.enzymes[0].cuts], [21226, 26104]);
  const gc = sc.run("gc", { window: 1000, step: 500 }).tracks;
  assert.deepEqual(gc.map((t) => [t.chr, t.starts.length]), [["lambda", 98], ["pUC19", 6]]);
  const pcr = sc.run("pcr", { primers: [{ name: "forward", seq: lambda.seq.slice(7130, 7150) }, { name: "reverse", seq: S.revcomp(lambda.seq.slice(7610, 7630)) }], mismatches: 1 });
  assert.deepEqual(pcr.products.map((p) => [p.chr, p.size]), [["lambda", 500]]);
  assert.throws(() => sc.run("motif", { pattern: "ACGT", scope: { chr: "nope" } }), /No sequence named/);
});

// --- a whole bacterial genome (when it is in the build cache) -----------------------------------
const mg = join(process.env.BUILD_ROOT || join(process.env.HOME || "", ".cache/bioinfo-universal"), "data/MG1655.fasta");
if (existsSync(mg)) {
  test("E. coli K-12 MG1655, whole genome", () => {
    const timed = (label, fn) => { const t = performance.now(); const r = fn(); console.log(`  ${label}: ${(performance.now() - t).toFixed(0)} ms`); return r; };
    const contigs = timed("read FASTA", () => S.parseFasta(readFileSync(mg, "utf8")));
    const seq = contigs[0].seq;
    assert.equal(seq.length, 4641652);
    assert.equal(S.translate(seq.slice(189, 255), { cds: true }), "MKRISTTITTTITITTGNGAG*"); // thrL, 190..255
    const sc = createScanner();
    timed("encode", () => sc.run("setGenome", { contigs }));
    const gatc = timed("motif GATC", () => sc.run("motif", { pattern: "GATC" })).hits.length;
    assert.equal(gatc, [...seq.matchAll(/GATC/g)].length);
    const chi = timed("motif GCTGGTGG, both strands", () => sc.run("motif", { pattern: "GCTGGTGG" })).hits; // Chi sites
    assert.equal(chi.length, [...seq.matchAll(/GCTGGTGG/g)].length + [...seq.matchAll(/CCACCAGC/g)].length);
    assert.ok(chi.length > 900 && chi.length < 1100, "about 1,000 Chi sites: " + chi.length);
    const mm = timed("motif 20-mer, 3 mismatches", () => sc.run("motif", { pattern: seq.slice(1000000, 1000020), mismatches: 3 })).hits;
    assert.ok(mm.some((x) => x.start === 1000000 && x.mismatches === 0));
    const orfs = timed("ORFs >= 100 aa", () => sc.run("orfs", { minLength: 303 })).orfs;
    assert.ok(orfs.some((o) => o.start === 336 && o.end === 2799 && o.strand === "+"), "thrA 337..2799");
    assert.ok(orfs.length > 5000 && orfs.length < 30000, String(orfs.length));
    const sites = timed(`restriction sites, ${ENZYMES.length} enzymes`, () => sc.run("sites", { scope: { chr: contigs[0].name }, circular: true }));
    const not = sites.enzymes.find((e) => e.name === "NotI").cuts.length;
    assert.equal(not, [...seq.matchAll(/GCGGCCGC/g)].length);
    assert.ok(not > 10 && not < 40, "NotI cuts K-12 about 20 times: " + not);
    const gc = timed("GC windows 1000/500", () => sc.run("gc", { window: 1000, step: 500 })).tracks[0];
    assert.ok(Math.abs(gc.meanGc - 0.5079) < 0.0005, "50.79% GC: " + gc.meanGc);
    // cumulative GC skew: lowest near oriC (3.92 Mb), highest near the terminus (about 1.6 Mb)
    assert.ok(Math.abs(gc.minAt - 3925000) < 100000, "origin near " + gc.minAt);
    assert.ok(Math.abs(gc.maxAt - 1590000) < 150000, "terminus near " + gc.maxAt);
    const pcr = timed("in-silico PCR, 2 mismatches", () => sc.run("pcr", {
      primers: [{ name: "forward", seq: seq.slice(336, 356) }, { name: "reverse", seq: S.revcomp(seq.slice(2779, 2799)) }], mismatches: 2, exact3: 3, maxSize: 5000 }));
    assert.deepEqual(pcr.products.map((p) => [p.start, p.end]), [[336, 2799]]);
  });
} else {
  console.log("(no MG1655.fasta in the build cache: whole-genome checks skipped)");
}

console.log(process.exitCode ? "FAILED" : `ok: ${passed} test groups passed`);
