// Reading a structure file: PDB (the fixed-column format) and mmCIF (the atom_site
// loop). Only what a viewer needs is kept: atoms with their element, coordinates and
// B-factor, grouped into residues and chains, plus the helix and strand records where
// the file carries them.
//
// Formats:
//   PDB      wwPDB File Format v3.3, ATOM/HETATM/HELIX/SHEET/TER/MODEL records
//   mmCIF    PDBx/mmCIF _atom_site and _struct_conf categories
//
// Everything is read in the browser; nothing is fetched.

const THREE_TO_ONE = { ALA: "A", ARG: "R", ASN: "N", ASP: "D", CYS: "C", GLN: "Q", GLU: "E", GLY: "G",
  HIS: "H", ILE: "I", LEU: "L", LYS: "K", MET: "M", PHE: "F", PRO: "P", SER: "S", THR: "T", TRP: "W",
  TYR: "Y", VAL: "V", MSE: "M", SEC: "U", PYL: "O", HSD: "H", HSE: "H", HSP: "H", CSO: "C", PTR: "Y",
  SEP: "S", TPO: "T", UNK: "X" };
const WATERS = new Set(["HOH", "WAT", "DOD", "H2O", "SOL"]);
const NUCLEIC = new Set(["A", "C", "G", "T", "U", "DA", "DC", "DG", "DT", "DU"]);

export const oneLetter = (resName) => THREE_TO_ONE[String(resName).toUpperCase()] || "X";
export const isWater = (resName) => WATERS.has(String(resName).toUpperCase());

/** Van der Waals radii in angstrom, for the sphere view (Bondi 1964 where known). */
export const VDW = { H: 1.2, C: 1.7, N: 1.55, O: 1.52, S: 1.8, P: 1.8, SE: 1.9, F: 1.47, CL: 1.75,
  BR: 1.85, I: 1.98, FE: 2.0, ZN: 1.39, MG: 1.73, CA: 2.31, NA: 2.27, K: 2.75, MN: 2.0, CU: 1.4 };
/** Element colours, the usual ones in a molecule viewer (Corey-Pauling-Koltun style). */
export const ELEMENT_COLOUR = { C: "#9aa3ad", N: "#3a63d8", O: "#d6453b", S: "#d8bb2a", P: "#e08a2a",
  SE: "#f08c2a", FE: "#c9631f", ZN: "#7a7a9a", MG: "#2aa87a", CA: "#4f9b4f", CL: "#38a35a", NA: "#7b68c8",
  H: "#e6e9ec" };

const num = (s) => { const v = Number(String(s).trim()); return Number.isFinite(v) ? v : 0; };

/** Guess an element from a PDB atom name when the element column is blank. */
function guessElement(atomName) {
  const t = String(atomName).trim().replace(/[^A-Za-z]/g, "");
  if (!t) return "C";
  if (t.length > 1 && VDW[t.slice(0, 2).toUpperCase()]) return t.slice(0, 2).toUpperCase();
  return t[0].toUpperCase();
}

/** Is this a file we can read, by its first lines? */
export function looksLikeStructure(text) {
  const head = String(text).slice(0, 4000);
  return /^(ATOM  |HETATM|HEADER|MODEL |REMARK|CRYST1)/m.test(head) || /_atom_site\./.test(head) || /^data_/m.test(head);
}

function parsePdb(text) {
  const atoms = [];
  const ss = [];
  let title = "";
  let model = 0;
  for (const line of String(text).split(/\r?\n/)) {
    const tag = line.slice(0, 6);
    if (tag === "MODEL ") { model++; continue; }
    if (tag === "ENDMDL") { if (model >= 1) break; continue; }      // the first model only
    if (tag === "TITLE ") { title += (title ? " " : "") + line.slice(10).trim(); continue; }
    if (tag === "HEADER") { if (!title) title = line.slice(10, 50).trim(); continue; }
    if (tag === "HELIX ") {
      ss.push({ kind: "helix", chain: line[19] || "A", start: num(line.slice(21, 25)), end: num(line.slice(33, 37)) });
      continue;
    }
    if (tag === "SHEET ") {
      ss.push({ kind: "sheet", chain: line[21] || "A", start: num(line.slice(22, 26)), end: num(line.slice(33, 37)) });
      continue;
    }
    if (tag !== "ATOM  " && tag !== "HETATM") continue;
    const alt = line[16] === " " ? "" : line[16];
    if (alt && alt !== "A") continue;                                 // one conformer
    const resName = line.slice(17, 20).trim().toUpperCase();
    const el = (line.slice(76, 78).trim() || guessElement(line.slice(12, 16))).toUpperCase();
    atoms.push({ serial: num(line.slice(6, 11)), name: line.slice(12, 16).trim(), resName,
      chain: (line[21] || "A").trim() || "A", resSeq: num(line.slice(22, 26)), icode: line[26].trim(),
      x: num(line.slice(30, 38)), y: num(line.slice(38, 46)), z: num(line.slice(46, 54)),
      b: num(line.slice(60, 66)), element: el, het: tag === "HETATM" });
  }
  return { atoms, ss, title };
}

function parseCif(text) {
  const lines = String(text).split(/\r?\n/);
  const atoms = [];
  const ss = [];
  let title = "";
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    if (t.startsWith("_struct.title")) {
      const rest = t.slice("_struct.title".length).trim();
      title = rest.replace(/^['"]|['"]$/g, "") || title;
    }
    if (t !== "loop_") continue;
    const tags = [];
    let k = i + 1;
    while (k < lines.length && lines[k].trim().startsWith("_")) { tags.push(lines[k].trim().split(/\s+/)[0]); k++; }
    const rows = [];
    while (k < lines.length) {
      const line = lines[k];
      const s = line.trim();
      if (!s || s === "#" || s === "loop_" || s.startsWith("_") || s.startsWith("data_")) break;
      rows.push(s);
      k++;
    }
    i = k - 1;
    if (!tags.length) continue;
    const col = (name) => tags.indexOf(name);
    const split = (row) => row.match(/'[^']*'|"[^"]*"|\S+/g)?.map((v) => v.replace(/^['"]|['"]$/g, "")) || [];
    if (tags[0].startsWith("_atom_site.")) {
      const c = { group: col("_atom_site.group_PDB"), name: col("_atom_site.label_atom_id"),
        res: col("_atom_site.label_comp_id"), chain: col("_atom_site.auth_asym_id") >= 0 ? col("_atom_site.auth_asym_id") : col("_atom_site.label_asym_id"),
        seq: col("_atom_site.auth_seq_id") >= 0 ? col("_atom_site.auth_seq_id") : col("_atom_site.label_seq_id"),
        x: col("_atom_site.Cartn_x"), y: col("_atom_site.Cartn_y"), z: col("_atom_site.Cartn_z"),
        b: col("_atom_site.B_iso_or_equiv"), el: col("_atom_site.type_symbol"),
        alt: col("_atom_site.label_alt_id"), model: col("_atom_site.pdbx_PDB_model_num") };
      if (c.x < 0 || c.y < 0 || c.z < 0) continue;
      let serial = 0;
      for (const row of rows) {
        const f = split(row);
        if (c.model >= 0 && f[c.model] && f[c.model] !== "1") continue;
        const alt = c.alt >= 0 ? f[c.alt] : ".";
        if (alt && alt !== "." && alt !== "?" && alt !== "A") continue;
        atoms.push({ serial: ++serial, name: (f[c.name] || "").replace(/"/g, ""), resName: (f[c.res] || "").toUpperCase(),
          chain: f[c.chain] || "A", resSeq: num(f[c.seq]), icode: "",
          x: num(f[c.x]), y: num(f[c.y]), z: num(f[c.z]), b: c.b >= 0 ? num(f[c.b]) : 0,
          element: (c.el >= 0 ? f[c.el] : guessElement(f[c.name])).toUpperCase(),
          het: (c.group >= 0 ? f[c.group] : "ATOM") === "HETATM" });
      }
    } else if (tags[0].startsWith("_struct_conf.")) {
      const c = { chain: col("_struct_conf.beg_auth_asym_id"), start: col("_struct_conf.beg_auth_seq_id"),
        end: col("_struct_conf.end_auth_seq_id"), type: col("_struct_conf.conf_type_id") };
      for (const row of rows) {
        const f = split(row);
        if (c.start < 0 || c.end < 0) break;
        const kind = /STRN|SHEET/i.test(f[c.type] || "") ? "sheet" : "helix";
        ss.push({ kind, chain: f[c.chain] || "A", start: num(f[c.start]), end: num(f[c.end]) });
      }
    } else if (tags[0].startsWith("_struct_sheet_range.")) {
      const c = { chain: col("_struct_sheet_range.beg_auth_asym_id"), start: col("_struct_sheet_range.beg_auth_seq_id"),
        end: col("_struct_sheet_range.end_auth_seq_id") };
      if (c.start < 0 || c.end < 0) continue;
      for (const row of rows) {
        const f = split(row);
        ss.push({ kind: "sheet", chain: f[c.chain] || "A", start: num(f[c.start]), end: num(f[c.end]) });
      }
    }
  }
  return { atoms, ss, title };
}

/**
 * Read a structure file. Returns
 *   { format, title, atoms, chains: [{ id, kind, residues }], ligands, waters, centre, radius }
 * where a residue is { chain, resSeq, icode, resName, letter, kind, atoms, ss, index }
 * and `index` is its position in that chain's residue list (0-based).
 */
export function readStructure(text, name = "") {
  const body = String(text);
  const isCif = /_atom_site\.(Cartn_x|group_PDB)/.test(body.slice(0, 200000)) || /^data_/m.test(body.slice(0, 200));
  const { atoms, ss, title } = isCif ? parseCif(body) : parsePdb(body);
  const byRes = new Map();
  for (const a of atoms) {
    const key = `${a.chain}|${a.resSeq}|${a.icode}|${a.resName}`;
    let r = byRes.get(key);
    if (!r) {
      const kind = isWater(a.resName) ? "water" : NUCLEIC.has(a.resName) ? "nucleic" : a.het || !THREE_TO_ONE[a.resName] ? "ligand" : "protein";
      r = { chain: a.chain, resSeq: a.resSeq, icode: a.icode, resName: a.resName, letter: oneLetter(a.resName),
        kind, atoms: [], ss: "coil", index: 0, key };
      byRes.set(key, r);
    }
    r.atoms.push(a);
    a.residue = r;
  }
  const residues = [...byRes.values()];
  // secondary structure from the file's own records
  for (const r of residues) {
    for (const s of ss) {
      if (s.chain !== r.chain) continue;
      if (r.resSeq >= Math.min(s.start, s.end) && r.resSeq <= Math.max(s.start, s.end)) { r.ss = s.kind; break; }
    }
  }
  const chainMap = new Map();
  for (const r of residues) {
    if (!chainMap.has(r.chain)) chainMap.set(r.chain, { id: r.chain, residues: [], kind: "protein" });
    chainMap.get(r.chain).residues.push(r);
  }
  const chains = [];
  for (const c of chainMap.values()) {
    c.residues.sort((a, b) => a.resSeq - b.resSeq || a.icode.localeCompare(b.icode));
    c.polymer = c.residues.filter((r) => r.kind === "protein" || r.kind === "nucleic");
    c.polymer.forEach((r, i) => { r.index = i; });
    c.kind = c.polymer.some((r) => r.kind === "nucleic") && !c.polymer.some((r) => r.kind === "protein") ? "nucleic" : "protein";
    c.seq = c.polymer.map((r) => r.letter).join("");
    chains.push(c);
  }
  chains.sort((a, b) => String(a.id).localeCompare(String(b.id)));
  const waters = residues.filter((r) => r.kind === "water");
  const ligands = residues.filter((r) => r.kind === "ligand");
  let cx = 0;
  let cy = 0;
  let cz = 0;
  for (const a of atoms) { cx += a.x; cy += a.y; cz += a.z; }
  const n = atoms.length || 1;
  const centre = { x: cx / n, y: cy / n, z: cz / n };
  let radius = 0;
  for (const a of atoms) radius = Math.max(radius, Math.hypot(a.x - centre.x, a.y - centre.y, a.z - centre.z));
  return { format: isCif ? "mmCIF" : "PDB", name, title: title || name, atoms, residues, chains,
    waters, ligands, centre, radius: radius || 10 };
}

/** The longest protein chain, which is what a viewer should open on. */
export function mainChain(st) {
  return st.chains.filter((c) => c.kind === "protein").sort((a, b) => b.polymer.length - a.polymer.length)[0] || st.chains[0] || null;
}

/** Distance in angstrom between two atoms. */
export const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);

/**
 * Bonds worked out from distance: atoms closer than the sum of their covalent radii
 * plus a little. A grid keeps it linear in the number of atoms.
 */
const COVALENT = { H: 0.31, C: 0.76, N: 0.71, O: 0.66, S: 1.05, P: 1.07, SE: 1.2, F: 0.57, CL: 1.02,
  BR: 1.2, I: 1.39, FE: 1.32, ZN: 1.22, MG: 1.41, CA: 1.76, NA: 1.66, K: 2.03, MN: 1.39, CU: 1.32 };
export function bondsOf(atoms, { tolerance = 0.45, max = 400000 } = {}) {
  const cell = 3.2;
  const grid = new Map();
  const keyOf = (x, y, z) => `${Math.floor(x / cell)},${Math.floor(y / cell)},${Math.floor(z / cell)}`;
  atoms.forEach((a, i) => {
    const k = keyOf(a.x, a.y, a.z);
    if (!grid.has(k)) grid.set(k, []);
    grid.get(k).push(i);
  });
  const out = [];
  for (let i = 0; i < atoms.length && out.length < max; i++) {
    const a = atoms[i];
    if (a.element === "H") continue;
    const gx = Math.floor(a.x / cell);
    const gy = Math.floor(a.y / cell);
    const gz = Math.floor(a.z / cell);
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) {
      const list = grid.get(`${gx + dx},${gy + dy},${gz + dz}`);
      if (!list) continue;
      for (const j of list) {
        if (j <= i) continue;
        const b = atoms[j];
        if (b.element === "H") continue;
        const limit = (COVALENT[a.element] || 0.8) + (COVALENT[b.element] || 0.8) + tolerance;
        const d2 = (a.x - b.x) ** 2 + (a.y - b.y) ** 2 + (a.z - b.z) ** 2;
        if (d2 < limit * limit && d2 > 0.16) out.push([i, j]);
      }
    }
  }
  return out;
}
