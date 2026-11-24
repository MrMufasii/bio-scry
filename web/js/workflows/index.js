// Workflow registry. Each workflow describes its UI template, its worker, how to
// build tool arguments from the form, and its stages (for the progress lanes).
// Planned workflows are listed so colleagues can see what is coming.
import { flye } from "./flye.js";
import { spades } from "./spades.js";
import { bakta } from "./bakta.js";
import { snippy } from "./snippy.js";
import { phylo } from "./phylo.js";
import { qc } from "./qc.js";

export const WORKFLOWS = [
  qc,
  flye,
  spades,
  bakta,
  { id: "typing", name: "Typing", sub: "mlst · MOB-suite · Kleborate", planned: true },
  snippy,
  phylo,
];
