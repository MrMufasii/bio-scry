// The elements a plasmid map is expected to name, and nothing more.
//
// Every entry here was checked against a published source, and the source is written
// beside it. Entries that could not be confirmed were left out rather than guessed: a
// map is read as a statement of fact, and a feature drawn from memory is not one.
//
// This is deliberately a short list of things with a fixed sequence. The large
// collections of vector features that commercial software ships are somebody's property
// and are not reproduced here; for a lab's own vectors, annotate from sequences already
// in the library (lib/annotate.js), which is both better and nobody else's.
//
// DNA elements are matched letter for letter. Peptides are matched in the translation,
// because the DNA behind a tag is whatever codons the cloner happened to use.

/** Short DNA elements with a fixed sequence. */
export const DNA_MOTIFS = [
  { name: "T7 promoter", type: "promoter", seq: "TAATACGACTCACTATAG", colour: "#5b8def",
    note: "Promoter for T7 RNA polymerase", source: "US 5,017,488; Thermo Fisher in-vitro transcription manual" },
  { name: "T3 promoter", type: "promoter", seq: "AATTAACCCTCACTAAAG", colour: "#5b8def",
    note: "Promoter for T3 RNA polymerase", source: "US 5,102,802" },
  { name: "SP6 promoter", type: "promoter", seq: "ATTTAGGTGACACTATAG", colour: "#5b8def",
    note: "Promoter for SP6 RNA polymerase", source: "Thermo Fisher RNA polymerase documentation" },
  { name: "lac operator", type: "protein_bind", seq: "GAGCGGATAACAATT", colour: "#c77dff",
    note: "Where the Lac repressor binds; the core of lacO", source: "Thermo Fisher lacZ sequencing primer documentation" },
  { name: "M13 forward priming site", type: "primer_bind", seq: "GTAAAACGACGGCCAGT", colour: "#8d99ae",
    note: "M13 (-20) forward sequencing primer", source: "Promega pUC/M13 sequencing primers" },
  { name: "M13 reverse priming site", type: "primer_bind", seq: "CAGGAAACAGCTATGAC", colour: "#8d99ae",
    note: "M13 reverse (17-mer) sequencing primer", source: "Promega pUC/M13 sequencing primers" },
  { name: "loxP", type: "protein_bind", seq: "ATAACTTCGTATAATGTATGCTATACGAAGTTAT", colour: "#ef8354",
    note: "Cre target: two 13 bp repeats round an 8 bp spacer", source: "FlyBase FBto0000349; ZFIN ZDB-EREGION-110816-5" },
  // Two forms of the right arm are published; both are listed so either is found.
  { name: "FRT", type: "protein_bind", seq: "GAAGTTCCTATTCTCTAGAAAGTATAGGAACTTC", colour: "#ef8354",
    note: "Flp target, minimal 34 bp site", source: "FlyBase FBto0000318" },
  { name: "FRT", type: "protein_bind", seq: "GAAGTTCCTATTCTCTAGAAAGAATAGGAACTTC", colour: "#ef8354",
    note: "Flp target, minimal 34 bp site (the other published form of the right arm)", source: "Wikipedia, FLP-FRT recombination" },
  { name: "I-SceI site", type: "misc_recomb", seq: "TAGGGATAACAGGGTAAT", colour: "#e5383b",
    note: "Homing endonuclease site, cut -9/-13", source: "NEB R0694" },
  { name: "Kozak sequence", type: "regulatory", seq: "GCCACCATGG", colour: "#52b788",
    note: "Strong context for the start codon in eukaryotes", source: "Kozak consensus, G/ANNAUGG" },
];

/** Peptides with a fixed sequence: found in the translation, reported in DNA coordinates. */
export const PEPTIDES = [
  { name: "His tag", aa: "HHHHHH", type: "CDS", colour: "#f4a261", note: "Six histidines, for metal affinity",
    source: "definitional" },
  { name: "FLAG tag", aa: "DYKDDDDK", type: "CDS", colour: "#f4a261", source: "Wikipedia, protein tag; Abcam epitope tags" },
  { name: "HA tag", aa: "YPYDVPDYA", type: "CDS", colour: "#f4a261", note: "From influenza haemagglutinin",
    source: "Wikipedia, protein tag; Abcam epitope tags" },
  { name: "Myc tag", aa: "EQKLISEEDL", type: "CDS", colour: "#f4a261", source: "Abcam epitope tags; BioLegend" },
  { name: "V5 tag", aa: "GKPIPNPLLGLDST", type: "CDS", colour: "#f4a261", source: "Thermo Fisher epitope tags" },
  { name: "Strep-tag II", aa: "WSHPQFEK", type: "CDS", colour: "#f4a261", note: "Binds Strep-Tactin",
    source: "Wikipedia, protein tag" },
  { name: "AviTag", aa: "GLNDIFEAQKIEWHE", type: "CDS", colour: "#f4a261", note: "Biotinylated by BirA on its central lysine",
    source: "Thermo Fisher PA5-118383; US 8,431,394" },
  { name: "SV40 NLS", aa: "PKKKRKV", type: "CDS", colour: "#c77dff", note: "Nuclear localisation signal of SV40 large T",
    source: "iGEM BBa_K2549054; MedChemExpress" },
  { name: "TEV site", aa: "ENLYFQ", type: "CDS", colour: "#90be6d", note: "TEV protease cuts after the Q",
    source: "Current Protocols in Protein Science, cleavage-site table" },
  { name: "HRV 3C site", aa: "LEVLFQGP", type: "CDS", colour: "#90be6d", note: "PreScission; cut between Q and G",
    source: "Current Protocols in Protein Science, cleavage-site table" },
  { name: "Thrombin site", aa: "LVPRGS", type: "CDS", colour: "#90be6d", note: "Cut between R and G",
    source: "Current Protocols in Protein Science, cleavage-site table" },
  { name: "Enterokinase site", aa: "DDDDK", type: "CDS", colour: "#90be6d", note: "Cut after the K; also the tail of a FLAG tag",
    source: "Current Protocols in Protein Science, cleavage-site table" },
];

/** Everything in one list, for a view that wants to show what is looked for. */
export const ALL = [...DNA_MOTIFS.map((m) => ({ ...m, kind: "dna" })), ...PEPTIDES.map((p) => ({ ...p, kind: "peptide" }))];
