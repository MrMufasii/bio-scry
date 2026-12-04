// Scans over the loaded reference for the genome browser's tools: motif search,
// ORFs, restriction sites, GC windows, in-silico PCR. One scanner holds the
// sequences (and their encoded form) and answers requests by name; it runs in a
// Web Worker (seq-worker.js) so that a 6 Mb genome never blocks the page, and
// directly under Node for the tests.
import { encode, findMotif, findProteinMotif, findOrfs, gcWindows, composition } from "./seqtools.js";
import { ENZYMES, findSites } from "./enzymes.js";
import { inSilicoPcr } from "./primers.js";

/** Most hits a search returns (the caller says when a list was cut short). */
export const MAX_HITS = 100000;

export function createScanner() {
  let contigs = []; // { name, seq, codes }
  const byName = new Map();

  /** The contigs a scope covers: [{ name, seq, codes, start, end }]. scope: null (all) or { chr, start?, end? }. */
  const pieces = (scope) => {
    if (!scope) return contigs.map((c) => ({ ...c, start: 0, end: c.seq.length }));
    const c = byName.get(scope.chr);
    if (!c) throw new Error(`No sequence named ${scope.chr} in the reference.`);
    const start = Math.max(0, scope.start ?? 0);
    const end = Math.min(c.seq.length, scope.end ?? c.seq.length);
    return [{ ...c, start, end }];
  };

  const ops = {
    setGenome({ contigs: list }) {
      contigs = list.map((c) => ({ name: c.name, seq: c.seq, codes: encode(c.seq) }));
      byName.clear();
      for (const c of contigs) byName.set(c.name, c);
      return { contigs: contigs.length, bases: contigs.reduce((n, c) => n + c.seq.length, 0) };
    },

    /** A DNA motif on both strands: { hits: [{ chr, start, end, strand, mismatches }], truncated }. */
    motif({ pattern, mismatches = 0, scope = null }) {
      const hits = [];
      for (const p of pieces(scope)) {
        const found = findMotif(p.codes.subarray(p.start, p.end), pattern, { mismatches, offset: p.start, max: MAX_HITS - hits.length });
        for (const h of found) { h.chr = p.name; hits.push(h); }
        if (hits.length >= MAX_HITS) return { hits, truncated: true };
      }
      return { hits, truncated: false };
    },

    /** A protein motif in the six translated frames: { hits: [{ chr, start, end, strand, frame, match }], truncated }. */
    protein({ pattern, scope = null }) {
      const hits = [];
      for (const p of pieces(scope)) {
        const found = findProteinMotif(p.seq.slice(p.start, p.end), pattern, { offset: p.start, max: MAX_HITS - hits.length });
        for (const h of found) { h.chr = p.name; hits.push(h); }
        if (hits.length >= MAX_HITS) return { hits, truncated: true };
      }
      return { hits, truncated: false };
    },

    /** Open reading frames: { orfs: [{ chr, start, end, strand, frame, length, aa, startCodon, partial }] }. */
    orfs({ minLength = 300, starts, partial = false, scope = null }) {
      const orfs = [];
      for (const p of pieces(scope)) {
        for (const o of findOrfs(p.seq.slice(p.start, p.end), { minLength, starts, partial, offset: p.start })) {
          o.chr = p.name;
          orfs.push(o);
        }
      }
      return { orfs, truncated: false };
    },

    /**
     * Restriction sites of the named enzymes in one contig or a region of it.
     * Per enzyme, as columns: { name, starts: Int32Array, cuts: Int32Array, strands: Uint8Array (0 +, 1 -) }.
     * circular (whole contigs only): sites across the join are found too.
     */
    sites({ enzymes: names, scope, circular = false }) {
      const [p] = pieces(scope);
      const whole = p.start === 0 && p.end === p.seq.length;
      const codes = p.codes.subarray(p.start, p.end);
      const list = names ? ENZYMES.filter((e) => names.includes(e.name)) : ENZYMES;
      const out = [];
      for (const e of list) {
        const s = findSites(codes, [e], { offset: p.start, circular: circular && whole });
        out.push({
          name: e.name, starts: Int32Array.from(s, (x) => x.start), cuts: Int32Array.from(s, (x) => x.cut),
          strands: Uint8Array.from(s, (x) => (x.strand === "-" ? 1 : 0)),
        });
      }
      return { chr: p.name, start: p.start, end: p.end, length: p.end - p.start, circular: circular && whole, enzymes: out };
    },

    /** GC content and skew in windows, for every contig (or one): [{ chr, length, ...gcWindows() }]. */
    gc({ window = 1000, step = 500, scope = null }) {
      return {
        tracks: pieces(scope).map((p) => ({ chr: p.name, length: p.seq.length,
          ...gcWindows(p.start === 0 && p.end === p.seq.length ? p.seq : p.seq.slice(p.start, p.end), window, step), offset: p.start })),
      };
    },

    /** Base composition of the whole reference, per contig. */
    composition() {
      return { contigs: contigs.map((c) => ({ chr: c.name, ...composition(c.seq) })) };
    },

    /** In-silico PCR on every contig (see primers.js). */
    pcr({ primers, mismatches, exact3, minSize, maxSize }) {
      return inSilicoPcr(contigs.map((c) => ({ name: c.name, seq: c.codes })), primers, { mismatches, exact3, minSize, maxSize });
    },
  };

  return {
    run(op, args) {
      if (!ops[op]) throw new Error("unknown scan: " + op);
      return ops[op](args || {});
    },
  };
}
