// Workflow registry. Each workflow describes its UI template, its worker, how to
// build tool arguments from the form, and its stages (for the progress lanes).
// Planned workflows are listed so colleagues can see what is coming.
import { flye } from "./flye.js";

export const WORKFLOWS = [
  flye,
  { id: "qc", name: "Read QC", sub: "fastp · Filtlong · chopper", planned: true },
  { id: "short-asm", name: "Short-read assembly", sub: "SPAdes", planned: true },
  { id: "annotate", name: "Annotation", sub: "Bakta · AMRFinderPlus", planned: true },
  { id: "typing", name: "Typing", sub: "mlst · MOB-suite · Kleborate", planned: true },
  { id: "variants", name: "Variants vs reference", sub: "Snippy-style", planned: true },
  { id: "phylo", name: "Phylogeny", sub: "snp-dists · FastTree · IQ-TREE", planned: true },
];
