// What a search has to get right: the place, the strand, the origin of a plasmid,
// and not reporting the same match twice.
import test from "node:test";
import assert from "node:assert/strict";
import { search, exactMatches } from "../search.js";
import { revcomp } from "../../browser/seqtools.js";
import { dna, mutate } from "./helpers.mjs";

const subject = (name, seq, circular = false) => ({ id: name, name, seq, circular });

test("a query is found where it was put", () => {
  const genome = dna(5000, 7);
  const query = genome.slice(1200, 1500);
  const hits = search([subject("chr", genome)], query);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].start, 1200);
  assert.equal(hits[0].end, 1500);
  assert.equal(hits[0].strand, "+");
  assert.equal(hits[0].identity, 1);
  assert.equal(hits[0].coverage, 1);
});

test("the reverse strand is found, and reported in the subject's own coordinates", () => {
  const genome = dna(4000, 11);
  const query = revcomp(genome.slice(900, 1150));
  const hits = search([subject("chr", genome)], query);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].strand, "-");
  assert.equal(hits[0].start, 900);
  assert.equal(hits[0].end, 1150);
  // the piece of the subject it names is the query's reverse complement
  assert.equal(genome.slice(900, 1150), revcomp(query));
});

test("a few differences still read as the same piece", () => {
  const genome = dna(6000, 3);
  const query = mutate(genome.slice(2000, 2400), 12, 44);
  const hits = search([subject("chr", genome)], query, { minIdentity: 0.9 });
  assert.equal(hits.length, 1);
  assert.ok(hits[0].identity > 0.9 && hits[0].identity < 1, `identity ${hits[0].identity}`);
  assert.ok(Math.abs(hits[0].start - 2000) <= 5, `start ${hits[0].start}`);
  assert.ok(hits[0].coverage > 0.95);
});

test("an unrelated query is not found", () => {
  const genome = dna(5000, 5);
  const other = dna(300, 999);
  assert.deepEqual(search([subject("chr", genome)], other), []);
});

test("every copy of a repeat is reported, once each", () => {
  const unit = dna(200, 21);
  const genome = dna(500, 22) + unit + dna(700, 23) + unit + dna(400, 24);
  const hits = search([subject("chr", genome)], unit);
  assert.equal(hits.length, 2);
  assert.deepEqual(hits.map((h) => h.start).sort((a, b) => a - b), [500, 1400]);
});

test("a match over a plasmid's origin comes back as one hit", () => {
  const plasmid = dna(3000, 31);
  // 80 bases before the origin and 120 after it
  const query = plasmid.slice(2920) + plasmid.slice(0, 120);
  const hits = search([subject("p", plasmid, true)], query);
  assert.equal(hits.length, 1);
  const h = hits[0];
  assert.equal(h.start, 2920);
  assert.equal(h.length, 200);
  assert.equal(h.end, 3120);
  assert.ok(h.crosses);
  assert.equal(h.identity, 1);
});

test("a linear sequence has no origin to cross", () => {
  const seq = dna(3000, 31);
  const query = seq.slice(2920) + seq.slice(0, 120);
  assert.deepEqual(search([subject("l", seq, false)], query, { minCoverage: 0.9 }), []);
});

test("several subjects are searched, best first", () => {
  const query = dna(400, 41);
  const near = mutate(query, 6, 42);
  const far = mutate(query, 40, 43);
  const hits = search([subject("far", dna(600, 51) + far + dna(600, 52)),
    subject("near", dna(300, 53) + near + dna(900, 54))], query, { minIdentity: 0.8 });
  assert.equal(hits.length, 2);
  assert.equal(hits[0].name, "near");
  assert.ok(hits[0].identity > hits[1].identity);
});

test("a query shorter than a seed finds nothing rather than everything", () => {
  const genome = dna(2000, 13);
  assert.deepEqual(search([subject("chr", genome)], genome.slice(0, 8)), []);
});

test("exact matches are found without aligning anything", () => {
  const plasmid = dna(2000, 17);
  const site = plasmid.slice(1990) + plasmid.slice(0, 10);
  const hits = exactMatches([subject("p", plasmid, true)], site);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].start, 1990);
  assert.equal(hits[0].length, 20);
  assert.ok(hits[0].crosses);
  // and on the other strand
  const rc = exactMatches([subject("p", plasmid, true)], revcomp(plasmid.slice(500, 530)));
  assert.equal(rc.length, 1);
  assert.equal(rc[0].strand, "-");
  assert.equal(rc[0].start, 500);
});

test("a long query is found in pieces and chained back into one hit", () => {
  const genome = dna(60000, 61);
  const query = genome.slice(20000, 32000);        // six pieces
  const hits = search([subject("chr", genome)], query);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].start, 20000);
  assert.equal(hits[0].end, 32000);
  assert.ok(hits[0].pieces > 1, `${hits[0].pieces} pieces`);
  assert.ok(hits[0].identity > 0.99);
  assert.ok(hits[0].coverage > 0.99);
});

test("a long query on the reverse strand keeps its place", () => {
  const genome = dna(60000, 62);
  const hits = search([subject("chr", genome)], revcomp(genome.slice(15000, 24000)));
  assert.equal(hits.length, 1);
  assert.equal(hits[0].strand, "-");
  assert.equal(hits[0].start, 15000);
  assert.equal(hits[0].end, 24000);
});

test("a deletion in the middle of a long query does not break the chain", () => {
  const genome = dna(60000, 63);
  const query = genome.slice(10000, 15000) + genome.slice(15400, 20000);   // 400 bases missing
  const hits = search([subject("chr", genome)], query, { minIdentity: 0.95 });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].start, 10000);
  assert.ok(Math.abs(hits[0].end - 20000) < 50, `end ${hits[0].end}`);
});

test("near identity is what counts: a chance alignment is not a hit", () => {
  // Five megabases of random sequence hold local alignments of a few hundred columns at
  // 80% identity. The defaults are set so those are not reported.
  const genome = dna(1500000, 71);
  const query = dna(600, 72);
  assert.deepEqual(search([subject("chr", genome)], query), []);
});
