// Workflow registry. Each workflow describes its UI template, its worker, how to
// build tool arguments from the form, and its stages (for the progress lanes).
// Planned workflows are listed so colleagues can see what is coming.
import { flye } from "./flye.js";
import { spades } from "./spades.js";
import { bakta } from "./bakta.js";
import { snippy } from "./snippy.js";
import { phylo } from "./phylo.js";
import { qc } from "./qc.js";
import { raven } from "./raven.js";
import { genomeBrowser } from "../browser/genome-browser.js";
import { polish } from "./polish.js";
import { plasmids } from "./plasmids.js";
import { unicycler } from "./unicycler.js";
import { amr } from "./amr.js";
import { quality } from "./quality.js";
import { refasm } from "./refasm.js";
import { pangenome } from "./pangenome.js";
import { wga } from "./wga.js";

export const WORKFLOWS = [
  qc,
  flye,
  raven,
  spades,
  unicycler,
  refasm,
  polish,
  quality,
  bakta,
  amr,
  plasmids,
  snippy,
  phylo,
  pangenome,
  wga,
  genomeBrowser,
];
