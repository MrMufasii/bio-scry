// Reading PDB and mmCIF: the columns, the grouping into residues and chains, and
// the things a viewer switches on and off (waters, ligands, helices).
import test from "node:test";
import assert from "node:assert/strict";
import { readStructure, mainChain, bondsOf, distance, oneLetter, isWater, looksLikeStructure } from "../structure.js";

// A hand-written tripeptide (Ala-Gly-Ser) with one water and one zinc, in the fixed
// columns of the wwPDB format. The coordinates are 1.5 A apart along x.
const PDB = [
  "HEADER    TEST STRUCTURE                          01-JAN-00   0TST",
  "HELIX    1   1 ALA A    1  GLY A    2  1                                   2",
  "ATOM      1  N   ALA A   1      -1.500   0.000   0.000  1.00 11.10           N",
  "ATOM      2  CA  ALA A   1       0.000   0.000   0.000  1.00 12.20           C",
  "ATOM      3  C   ALA A   1       1.500   0.000   0.000  1.00 13.30           C",
  "ATOM      4  O   ALA A   1       1.500   1.200   0.000  1.00 14.40           O",
  "ATOM      5  CB  ALA A   1       0.000  -1.500   0.000  1.00 15.50           C",
  "ATOM      6  N   GLY A   2       2.700   0.000   0.000  1.00 16.60           N",
  "ATOM      7  CA  GLY A   2       4.200   0.000   0.000  1.00 17.70           C",
  "ATOM      8  C   GLY A   2       5.700   0.000   0.000  1.00 18.80           C",
  "ATOM      9  N   SER B   5       9.000   0.000   0.000  1.00 19.90           N",
  "ATOM     10  CA  SER B   5      10.500   0.000   0.000  1.00 20.00           C",
  "HETATM   11 ZN    ZN A 101      20.000   0.000   0.000  1.00 30.00          ZN",
  "HETATM   12  O   HOH A 201      25.000   0.000   0.000  1.00 40.00           O",
  "END",
].join("\n");

const CIF = [
  "data_TEST",
  "_struct.title 'A tiny test structure'",
  "loop_",
  "_atom_site.group_PDB",
  "_atom_site.id",
  "_atom_site.type_symbol",
  "_atom_site.label_atom_id",
  "_atom_site.label_comp_id",
  "_atom_site.auth_asym_id",
  "_atom_site.auth_seq_id",
  "_atom_site.Cartn_x",
  "_atom_site.Cartn_y",
  "_atom_site.Cartn_z",
  "_atom_site.B_iso_or_equiv",
  "_atom_site.pdbx_PDB_model_num",
  "ATOM 1 N N ALA A 1 -1.500 0.000 0.000 11.10 1",
  "ATOM 2 C CA ALA A 1 0.000 0.000 0.000 12.20 1",
  "ATOM 3 C C ALA A 1 1.500 0.000 0.000 13.30 1",
  "ATOM 4 N N GLY A 2 2.700 0.000 0.000 16.60 1",
  "ATOM 5 C CA GLY A 2 4.200 0.000 0.000 17.70 1",
  "ATOM 6 C CA GLY A 2 4.200 9.000 0.000 17.70 2",
  "HETATM 7 O O HOH A 101 25.000 0.000 0.000 40.00 1",
  "#",
].join("\n");

test("a PDB file becomes chains, residues and atoms", () => {
  const st = readStructure(PDB, "test.pdb");
  assert.equal(st.format, "PDB");
  assert.equal(st.atoms.length, 12);
  assert.equal(st.chains.length, 2);
  const [a, b] = st.chains;
  assert.equal(a.id, "A");
  assert.equal(a.seq, "AG");                 // the zinc and the water are not polymer
  assert.equal(b.seq, "S");
  assert.equal(a.polymer[0].resName, "ALA");
  assert.equal(a.polymer[0].atoms.length, 5);
  assert.equal(st.waters.length, 1);
  assert.equal(st.ligands.length, 1);
  assert.equal(st.ligands[0].resName, "ZN");
  assert.equal(mainChain(st).id, "A");
});

test("the fixed columns are read where they fall", () => {
  const st = readStructure(PDB);
  const ca = st.atoms.find((x) => x.name === "CA" && x.resSeq === 1);
  assert.equal(ca.element, "C");
  assert.equal(ca.chain, "A");
  assert.deepEqual([ca.x, ca.y, ca.z], [0, 0, 0]);
  assert.equal(ca.b, 12.2);
  const n2 = st.atoms.find((x) => x.name === "N" && x.resSeq === 2);
  assert.equal(n2.x, 2.7);
  assert.equal(st.atoms.at(-1).het, true);
  assert.equal(st.atoms.at(-2).element, "ZN");
});

test("HELIX records mark the residues they cover", () => {
  const st = readStructure(PDB);
  const chain = mainChain(st);
  assert.equal(chain.polymer[0].ss, "helix");
  assert.equal(chain.polymer[1].ss, "helix");
  assert.equal(st.chains[1].polymer[0].ss, "coil");   // chain B has no record
});

test("an mmCIF atom_site loop is read, first model only", () => {
  const st = readStructure(CIF, "test.cif");
  assert.equal(st.format, "mmCIF");
  assert.equal(st.title, "A tiny test structure");
  assert.equal(st.atoms.length, 6);                    // the model 2 atom is left out
  assert.equal(mainChain(st).seq, "AG");
  assert.equal(st.waters.length, 1);
  assert.equal(st.atoms[1].b, 12.2);
});

test("the centre and radius cover every atom", () => {
  const st = readStructure(PDB);
  for (const a of st.atoms) assert.ok(distance(a, st.centre) <= st.radius + 1e-9);
  assert.ok(st.radius > 10);
});

test("bonds are found by distance and skip atoms far apart", () => {
  const st = readStructure(PDB);
  const bonds = bondsOf(st.atoms);
  const pairs = new Set(bonds.map(([i, j]) => `${st.atoms[i].serial}-${st.atoms[j].serial}`));
  assert.ok(pairs.has("1-2"), "N and CA of alanine, 1.5 A apart, are bonded");
  assert.ok(pairs.has("2-3"), "CA and C are bonded");
  assert.ok(!pairs.has("1-3"), "atoms 3 A apart are not bonded");
  // the zinc and the water sit alone
  assert.ok(![...pairs].some((p) => p.includes("11")) && ![...pairs].some((p) => p.endsWith("-12")));
});

test("the small helpers", () => {
  assert.equal(oneLetter("TRP"), "W");
  assert.equal(oneLetter("MSE"), "M");          // selenomethionine reads as methionine
  assert.equal(oneLetter("XYZ"), "X");
  assert.equal(isWater("HOH"), true);
  assert.equal(isWater("ALA"), false);
  assert.equal(looksLikeStructure(PDB), true);
  assert.equal(looksLikeStructure(CIF), true);
  assert.equal(looksLikeStructure(">a\nMQIFVKT\n"), false);
  assert.equal(readStructure("", "empty.pdb").chains.length, 0);
});
