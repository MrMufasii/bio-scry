// Check the genome browser's restriction enzyme table (web/js/browser/enzymes.js)
// against REBASE's "bionet" file (http://rebase.neb.com/rebase/link_bionet, about
// 250 KB; not kept in this repository). Each enzyme's recognition site and both
// cut positions must be the ones REBASE lists.
//
// Usage: node tools/browser/verify-enzymes.mjs [bionet file]   (downloads it if not given)
import { readFileSync } from "node:fs";
import { ENZYMES } from "../../web/js/browser/enzymes.js";
import { revcomp } from "../../web/js/browser/seqtools.js";

const path = process.argv[2];
const text = path ? readFileSync(path, "utf8") : await (await fetch("http://rebase.neb.com/rebase/link_bionet")).text();
const version = /REBASE version (\d+)/.exec(text)?.[1] || "?";
const rebase = new Map();
for (const line of text.split("\n")) {
  const m = /^(\S+)(?: \([^)]*\))?\s+([A-Z^]+)\s*$/.exec(line);
  if (!m) continue;
  if (!rebase.has(m[1])) rebase.set(m[1], new Set());
  rebase.get(m[1]).add(m[2]);
}

const mark = (site, at) => {
  const L = site.length;
  if (at < 0) return "^" + "N".repeat(-at) + site;
  if (at > L) return site + "N".repeat(at - L) + "^";
  return site.slice(0, at) + "^" + site.slice(at);
};
let bad = 0;
for (const e of ENZYMES) {
  const want = new Set([mark(e.site, e.cut)]);
  if (!e.palindromic) want.add(mark(revcomp(e.site), e.length - e.cutBottom));
  const have = rebase.get(e.name);
  const same = have && have.size === want.size && [...want].every((w) => have.has(w));
  if (!same) {
    bad++;
    console.log(`MISMATCH ${e.name}: table ${[...want].join(" / ")}; REBASE ${have ? [...have].join(" / ") : "(not listed)"}`);
  }
}
console.log(`REBASE version ${version}: ${ENZYMES.length - bad} of ${ENZYMES.length} enzymes agree`);
process.exit(bad ? 1 : 0);
