// Codon usage tables, counted from real annotated genomes, not typed in by hand.
//
// Each table holds how many times each sense codon is used in the coding sequences of
// one genome. Rebuild one with:
//
//   node tools/codon/make-table.mjs <file.gbff> <id> "<label>"
//
// Only complete CDSs are counted: a length that is a multiple of three, a stop at the
// end (which is then left out), no ambiguous base, not pseudo and not partial.

export const CODON_TABLES = {
  ecoli: {
    id: "ecoli",
    label: "Escherichia coli K-12 (MG1655, Bakta annotation)",
    source: "RefSeq E. coli K-12 MG1655 (NC_000913.3) re-annotated with Bakta 1.12.0",
    genes: 4310,
    codons: 1351270,
    counts: {
  AAA: 45644, AAC: 29341, AAG: 13869, AAT: 24015, ACA: 9468, ACC: 31831, ACG: 19560, ACT: 12084, AGA: 2656,
  AGC: 21776, AGG: 1453, AGT: 11838, ATA: 5717, ATC: 34174, ATG: 37703, ATT: 41301, CAA: 20817, CAC: 13130,
  CAG: 39207, CAT: 17507, CCA: 11382, CCC: 7401, CCG: 31520, CCT: 9436, CGA: 4703, CGC: 29866, CGG: 7259,
  CGT: 28424, CTA: 5256, CTC: 15058, CTG: 71879, CTT: 14926, GAA: 53781, GAC: 25972, GAG: 24202, GAT: 43755,
  GCA: 27351, GCC: 34721, GCG: 45802, GCT: 20678, GGA: 10670, GGC: 40373, GGG: 14993, GGT: 33681, GTA:
  14752, GTC: 20713, GTG: 35638, GTT: 24843, TAC: 16599, TAT: 21881, TCA: 9568, TCC: 11668, TCG: 12050, TCT:
  11387, TGA: 3, TGC: 8642, TGG: 20654, TGT: 6918, TTA: 18781, TTC: 22390, TTG: 18464, TTT: 30139
    },
  },
};
