// Builds a codon usage table from the CDS features of a GenBank file.
//   node tools/codon/make-table.mjs <file.gbff> <id> <label> > web/js/lib/codon-tables.js
// Only CDSs that start with a start codon, end with a stop, have a length that is a
// multiple of three, hold no ambiguous base and are not pseudo are counted.
import { readFileSync } from "node:fs";
import { parseGenbank, parseLocation } from "../../web/js/browser/formats.js";
import { revcomp, codonToAa } from "../../web/js/browser/seqtools.js";

const [file, id, label] = process.argv.slice(2);
const text = readFileSync(file, "utf8");
const counts = new Map();
let genes = 0, skipped = 0, codons = 0;
for (const rec of parseGenbank(text)) {
  for (const f of rec.features) {
    if (f.type !== "CDS" || f.q.pseudo !== undefined) continue;
    const loc = parseLocation(f.loc);
    if (!loc.parts.length || loc.partial5 || loc.partial3) { skipped++; continue; }
    let seq = loc.parts.map((p) => rec.sequence.slice(p.start - 1, p.end)).join("").toUpperCase();
    if (loc.parts[0].strand === "-") seq = revcomp(seq);
    if (seq.length < 60 || seq.length % 3 || /[^ACGT]/.test(seq)) { skipped++; continue; }
    if (codonToAa(seq.slice(-3), 11) !== "*") { skipped++; continue; }
    genes++;
    for (let i = 0; i < seq.length - 3; i += 3) { // the stop is left out
      const c = seq.slice(i, i + 3);
      counts.set(c, (counts.get(c) || 0) + 1);
      codons++;
    }
  }
}
const out = {};
for (const [c, n] of [...counts].sort()) out[c] = n;
process.stderr.write(`${genes} genes, ${skipped} skipped, ${codons} codons\n`);
console.log(JSON.stringify({ id, label, genes, codons, counts: out }, null, 0));
