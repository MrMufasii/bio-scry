// The oligo book: the primers a lab actually has in the freezer.
//
// Every lab keeps this list somewhere — a spreadsheet, usually, with a name, a sequence
// and whatever was written down the day it was ordered. What the spreadsheet cannot do is
// answer the two questions that come up when you reach for one: is this primer any good,
// and where does it sit in the constructs I have? Primer3 answers the first (browser/
// primers.js runs it; nothing here invents a melting temperature) and in-silico PCR the
// second. This module is the bookkeeping between them: what counts as an oligo, reading a
// pasted list in whatever shape it was kept, and writing the book back out.
//
// An oligo is kept as an ordinary library sequence, so it is exported, searched, imported
// and archived with everything else. It is told apart by its type being "oligo", or by
// being short, straight DNA — which is what `kindOfSequence` in the library has always
// called a primer.
//
// DOM-free: it runs on the page, in a worker and under Node (test/oligos.test.mjs).
import { composition, revcomp } from "../browser/seqtools.js";

export const OLIGO_TYPE = "oligo";
export const SHORT = 60;        // a straight DNA sequence this short is a primer
export const MAX_OLIGO = 200;   // longer than this is not an oligo anyone ordered

/** Is this library record one of the lab's oligos? */
export const isOligo = (rec) => rec.type === OLIGO_TYPE
  || (rec.type !== "protein" && !rec.circular && (rec.length ?? (rec.seq || "").length) <= SHORT);

/** A primer as typed or pasted: letters only, 5' and 3' marks and spacing taken off. */
export function tidySeq(text) {
  return String(text || "").replace(/^\s*5'?\s*-+\s*/i, "").replace(/\s*-+\s*3'?\s*$/i, "")
    .replace(/[\s\d_.-]+/g, "").toUpperCase().replace(/U/g, "T");
}

const DNA = /^[ACGTRYSWKMBDHVN]+$/;
const looksLikeDna = (s) => s.length >= 8 && DNA.test(s) && /[ACGT]/.test(s);

/**
 * A pasted list of oligos, in whatever shape the lab keeps it.
 * FASTA, "name<tab>sequence", "sequence<tab>name", "name,sequence", or bare sequences one
 * to a line. Anything after the name and the sequence is kept as the note, which is where
 * the useful things live — the order date, who made it, what it is for.
 * @returns {{ rows: {name, seq, note}[], skipped: string[] }}
 */
export function parseList(text, { prefix = "oligo" } = {}) {
  const lines = String(text || "").split(/\r?\n/);
  const rows = [];
  const skipped = [];
  if (lines.some((l) => /^\s*>/.test(l))) {
    let cur = null;
    for (const line of lines) {
      if (/^\s*>/.test(line)) {
        const head = line.replace(/^\s*>\s*/, "").trim();
        const sp = head.search(/\s/);
        cur = { name: sp < 0 ? head : head.slice(0, sp), note: sp < 0 ? "" : head.slice(sp + 1).trim(), seq: "" };
        rows.push(cur);
      } else if (cur) cur.seq += tidySeq(line);
    }
    return finish(rows.filter((r) => r.seq), skipped, prefix);
  }
  for (const line of lines) {
    const raw = line.trim();
    if (!raw || /^[#;]/.test(raw)) continue;
    const parts = raw.split(/\t|,(?=(?:[^"]*"[^"]*")*[^"]*$)|\s{2,}/).map((p) => p.trim().replace(/^"|"$/g, "")).filter((p) => p !== "");
    if (parts.length === 1) {
      const one = parts[0].split(/\s+/);
      if (one.length === 2) parts.splice(0, 1, one[0], one[1]);
    }
    const at = parts.findIndex((p) => looksLikeDna(tidySeq(p)));
    if (at < 0) { skipped.push(raw); continue; }
    const seq = tidySeq(parts[at]);
    const rest = parts.filter((_, i) => i !== at);
    rows.push({ name: rest.shift() || "", seq, note: rest.join(" · ") });
  }
  return finish(rows, skipped, prefix);
}

function finish(rows, skipped, prefix) {
  const out = [];
  const used = new Set();
  for (const r of rows) {
    const seq = tidySeq(r.seq);
    if (!looksLikeDna(seq) || seq.length > MAX_OLIGO) { skipped.push(`${r.name || "(no name)"} ${seq.slice(0, 20)}`); continue; }
    let name = (r.name || "").trim() || `${prefix} ${out.length + 1}`;
    while (used.has(name.toLowerCase())) name = bump(name);
    used.add(name.toLowerCase());
    out.push({ name, seq, note: (r.note || "").trim() });
  }
  return { rows: out, skipped };
}

const bump = (name) => {
  const m = name.match(/^(.*?)(\d+)$/);
  return m ? `${m[1]}${Number(m[2]) + 1}` : `${name} 2`;
};

/**
 * The facts about a primer that need no thermodynamics, and that a person reads first.
 * `gcClamp` is how many of the last five bases are G or C — the 3' end is what matters for
 * priming — and `runs` is the longest stretch of one base, which is where a primer
 * misbehaves. Nothing here is a melting temperature; Primer3 works those out.
 */
export function facts(seq) {
  const s = tidySeq(seq);
  const c = composition(s);
  const last5 = s.slice(-5);
  return {
    length: s.length,
    gc: 100 * c.gc,
    gcClamp: (last5.match(/[GC]/g) || []).length,
    threePrime: s.slice(-1),
    runs: Math.max(0, ...(s.match(/([ACGT])\1*/g) || []).map((r) => r.length)),
    palindrome: s.length > 0 && revcomp(s) === s,
  };
}

/** What is worth saying about a primer before Primer3 has been near it. */
export function warnings(seq) {
  const f = facts(seq);
  const out = [];
  if (f.length < 16) out.push("shorter than 16 bases");
  if (f.gc < 40) out.push(`${f.gc.toFixed(0)}% GC, below the usual 40`);
  if (f.gc > 65) out.push(`${f.gc.toFixed(0)}% GC, above the usual 65`);
  if (!/[GC]/.test(f.threePrime)) out.push("no G or C at the 3' end");
  if (f.runs >= 5) out.push(`a run of ${f.runs} of the same base`);
  if (f.palindrome) out.push("its own reverse complement");
  return out;
}

export const BOOK_COLUMNS = ["name", "sequence", "length", "gc_percent", "tm_c", "hairpin_tm_c",
  "self_dimer_tm_c", "binding_sites", "note"];

/** The book as a tab-separated file: the thing that gets pasted back into the lab's sheet. */
export function bookTsv(rows) {
  const line = (xs) => xs.map((x) => (x === null || x === undefined || Number.isNaN(x) ? "" : String(x))).join("\t");
  const num = (x, d = 1) => (typeof x === "number" && isFinite(x) ? x.toFixed(d) : "");
  return [line(BOOK_COLUMNS), ...rows.map((r) => line([r.name, r.seq, r.seq.length,
    num(facts(r.seq).gc), num(r.tm), num(r.hairpin), num(r.selfAny), r.sites ?? "", r.note || ""]))].join("\n") + "\n";
}
