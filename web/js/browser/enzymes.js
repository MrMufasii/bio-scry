// Restriction enzymes for the genome browser: a table of common commercial
// Type II enzymes and the functions that map their sites and digest a sequence.
// Plain functions, no DOM (page, scan worker and Node).
//
// Source of the table: recognition sequences and cut positions as listed in
// REBASE, the Restriction Enzyme Database (Roberts RJ, Vincze T, Posfai J,
// Macelis D. Nucleic Acids Res. 2023;51:D629-D630, doi:10.1093/nar/gkac975;
// http://rebase.neb.com), for enzymes in common commercial use (the names are those
// of New England Biolabs' catalogue). Every entry is checked against REBASE's
// "bionet" file by tools/browser/verify-enzymes.mjs (REBASE version 612,
// November 2026: all 133 entries agree).
//
// Notation, as in REBASE: ^ marks the cut in the strand shown (5'->3'); for an
// enzyme that cuts outside its site, SITE(a/b) means the strand shown is cut a
// bases after the site and the other strand b bases after it (negative: inside
// or before the site). Enzymes that cut on both sides of their site (BcgI and
// the like) are not in the table.
import { IUPAC, revcomp, encode, findMotif } from "./seqtools.js";

const TABLE = `
AatII GACGT^C
Acc65I G^GTACC
AccI GT^MKAC
AclI AA^CGTT
AfeI AGC^GCT
AflII C^TTAAG
AflIII A^CRYGT
AgeI A^CCGGT
AhdI GACNNN^NNGTC
AluI AG^CT
ApaI GGGCC^C
ApaLI G^TGCAC
ApoI R^AATTY
AscI GG^CGCGCC
AseI AT^TAAT
AsiSI GCGAT^CGC
AvaI C^YCGRG
AvaII G^GWCC
AvrII C^CTAGG
BamHI G^GATCC
BanII GRGCY^C
BbsI GAAGAC(2/6)
BbvCI CCTCAGC(-5/-2)
BclI T^GATCA
BglI GCCNNNN^NGGC
BglII A^GATCT
BlpI GC^TNAGC
BmtI GCTAG^C
BpmI CTGGAG(16/14)
BsaI GGTCTC(1/5)
BsaBI GATNN^NNATC
BseRI GAGGAG(10/8)
BsgI GTGCAG(16/14)
BsiWI C^GTACG
BsmBI CGTCTC(1/5)
BsmFI GGGAC(10/14)
BsmI GAATGC(1/-1)
BspEI T^CCGGA
BspHI T^CATGA
BspQI GCTCTTC(1/4)
BsrGI T^GTACA
BsrI ACTGG(1/-1)
BssHII G^CGCGC
BstBI TT^CGAA
BstEII G^GTNACC
BstUI CG^CG
BstXI CCANNNNN^NTGG
BstZ17I GTA^TAC
Bsu36I CC^TNAGG
BtsI GCAGTG(2/0)
ClaI AT^CGAT
DpnI GA^TC
DpnII ^GATC
DraI TTT^AAA
DraIII CACNNN^GTG
EagI C^GGCCG
EarI CTCTTC(1/4)
Eco53kI GAG^CTC
EcoNI CCTNN^NNNAGG
EcoO109I RG^GNCCY
EcoRI G^AATTC
EcoRV GAT^ATC
Esp3I CGTCTC(1/5)
FokI GGATG(9/13)
FseI GGCCGG^CC
FspI TGC^GCA
HaeII RGCGC^Y
HaeIII GG^CC
HhaI GCG^C
HincII GTY^RAC
HindIII A^AGCTT
HinfI G^ANTC
HpaI GTT^AAC
HpaII C^CGG
KasI G^GCGCC
KpnI GGTAC^C
MboI ^GATC
MfeI C^AATTG
MluI A^CGCGT
MlyI GAGTC(5/5)
MscI TGG^CCA
MseI T^TAA
MspI C^CGG
NaeI GCC^GGC
NarI GG^CGCC
NciI CC^SGG
NcoI C^CATGG
NdeI CA^TATG
NgoMIV G^CCGGC
NheI G^CTAGC
NotI GC^GGCCGC
NruI TCG^CGA
NsiI ATGCA^T
NspI RCATG^Y
PacI TTAAT^TAA
PaqCI CACCTGC(4/8)
PciI A^CATGT
PflMI CCANNNN^NTGG
PmeI GTTT^AAAC
PmlI CAC^GTG
PshAI GACNN^NNGTC
PsiI TTA^TAA
PspOMI G^GGCCC
PstI CTGCA^G
PvuI CGAT^CG
PvuII CAG^CTG
RsaI GT^AC
SacI GAGCT^C
SacII CCGC^GG
SalI G^TCGAC
SapI GCTCTTC(1/4)
Sau3AI ^GATC
SbfI CCTGCA^GG
ScaI AGT^ACT
SfiI GGCCNNNN^NGGCC
SgrAI CR^CCGGYG
SmaI CCC^GGG
SnaBI TAC^GTA
SpeI A^CTAGT
SphI GCATG^C
SrfI GCCC^GGGC
SspI AAT^ATT
StuI AGG^CCT
StyI C^CWWGG
SwaI ATTT^AAAT
TaqI T^CGA
Tth111I GACN^NNGTC
XbaI T^CTAGA
XcmI CCANNNNN^NNNNTGG
XhoI C^TCGAG
XmaI C^CCGGG
XmnI GAANN^NNTTC
ZraI GAC^GTC
`;

/**
 * One enzyme from its REBASE notation.
 * cut / cutBottom: where the strand shown and the other strand are cut, as the
 * number of bases from the start of the site (0 = before its first base).
 * @returns {{ name, notation, site, length, cut, cutBottom, palindromic, overhang, end }}
 *   overhang: bases in the single-stranded end (0 for blunt); end: "5'", "3'" or "blunt"
 */
export function parseEnzyme(name, notation) {
  let site;
  let cut;
  let cutBottom;
  const outside = /^([A-Z]+)\((-?\d+)\/(-?\d+)\)$/.exec(notation);
  if (outside) {
    site = outside[1];
    cut = site.length + Number(outside[2]);
    cutBottom = site.length + Number(outside[3]);
  } else {
    const at = notation.indexOf("^");
    site = notation.replace("^", "");
    if (at < 0 || !/^[A-Z]+$/.test(site)) throw new Error(`bad enzyme notation: ${name} ${notation}`);
    if (revcomp(site) !== site) throw new Error(`${name}: a site that is not symmetric needs the SITE(a/b) notation`);
    cut = at;
    cutBottom = site.length - at;
  }
  for (const ch of site) if (!IUPAC[ch]) throw new Error(`bad base in ${name}: ${ch}`);
  const d = cutBottom - cut;
  return {
    name, notation, site, length: site.length, cut, cutBottom,
    palindromic: revcomp(site) === site,
    overhang: Math.abs(d), end: d > 0 ? "5'" : d < 0 ? "3'" : "blunt",
  };
}

/** The built-in enzymes, by name. */
export const ENZYMES = TABLE.trim().split("\n").map((l) => {
  const [name, notation] = l.trim().split(/\s+/);
  return parseEnzyme(name, notation);
});
const BY_NAME = new Map(ENZYMES.map((e) => [e.name.toLowerCase(), e]));
export const enzymeByName = (name) => BY_NAME.get(String(name).trim().toLowerCase()) || null;

/** How a site is usually printed: G^AATTC, or GGTCTC(1/5). */
export const enzymeLabel = (e) => e.notation;

/**
 * Sites of the given enzymes in a sequence.
 * @param {string|Uint8Array} seq sequence, or its encode()d form
 * @param {object[]} enzymes entries of ENZYMES
 * @returns {{ enzyme: string, start: number, end: number, strand: "+"|"-", cut: number }[]}
 *   start/end: the recognition site; cut: where the forward strand is cut (the
 *   number of bases before the cut); sorted by cut position
 */
export function findSites(seq, enzymes, opts = {}) {
  const { offset = 0, circular = false } = opts;
  let codes = typeof seq === "string" ? encode(seq) : seq;
  const len = codes.length;
  // a circular molecule: sites that span the join are found on a copy with its
  // beginning repeated at the end
  const longest = enzymes.reduce((m, e) => Math.max(m, e.length), 0);
  if (circular && len >= longest) {
    const ext = new Uint8Array(len + longest - 1);
    ext.set(codes);
    ext.set(codes.subarray(0, longest - 1), len);
    codes = ext;
  }
  const out = [];
  for (const e of enzymes) {
    for (const h of findMotif(codes, e.site)) {
      if (h.start >= len) continue;
      // on the reverse strand the enzyme's other strand is our forward strand
      let cut = h.strand === "+" ? h.start + e.cut : h.start + e.length - e.cutBottom;
      if (circular) cut = ((cut % len) + len) % len;
      else if (cut < 0 || cut > len) continue;
      out.push({ enzyme: e.name, start: h.start + offset, end: h.end + offset, strand: h.strand, cut: cut + offset });
    }
  }
  return out.sort((a, b) => a.cut - b.cut || a.enzyme.localeCompare(b.enzyme));
}

/**
 * Fragments left by cutting at the given forward-strand positions.
 * @param {number} length of the molecule
 * @param {number[]} cuts positions (bases before each cut)
 * @param {boolean} circular a circular molecule (plasmid, chromosome)
 * @returns {{ start: number, end: number, size: number }[]} in order along the
 *   molecule; on a circle the fragment across the join has end < start
 */
export function digest(length, cuts, circular = false) {
  const c = [...new Set(cuts.filter((x) => x >= 0 && x <= length).map((x) => (circular ? x % length : x)))].sort((a, b) => a - b);
  if (circular) {
    if (!c.length) return [{ start: 0, end: length, size: length, uncut: true }];
    const out = [];
    for (let i = 0; i < c.length; i++) {
      const a = c[i];
      const b = c[(i + 1) % c.length];
      out.push(i + 1 < c.length ? { start: a, end: b, size: b - a } : { start: a, end: b, size: length - a + b });
    }
    return out;
  }
  const edges = [0, ...c.filter((x) => x > 0 && x < length), length];
  const out = [];
  for (let i = 0; i + 1 < edges.length; i++) out.push({ start: edges[i], end: edges[i + 1], size: edges[i + 1] - edges[i] });
  return out;
}

/**
 * Sites per enzyme: [{ enzyme (the table entry), count, cuts: number[] }] for
 * every enzyme asked for, including those that do not cut.
 */
export function summarize(sites, enzymes) {
  const by = new Map(enzymes.map((e) => [e.name, { enzyme: e, count: 0, cuts: [] }]));
  for (const s of sites) {
    const row = by.get(s.enzyme);
    if (row) { row.count++; row.cuts.push(s.cut); }
  }
  return [...by.values()];
}
