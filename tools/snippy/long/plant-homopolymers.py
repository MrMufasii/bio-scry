#!/usr/bin/env python3
"""A reference with planted length changes of homopolymers (runs of one base).

Used to measure how the long-read caller treats real insertions and deletions in
homopolymers: reads of the original genome mapped to this reference must show the
reverse of every planted change. The choice of sites is fixed by the seed, so the
same input always gives the same files.

Per run length L in the original (3 to 10) and per change (+1, -1, +2, -2 bases),
up to --per-length sites (a quarter of that for the 2-base changes), at least
--spacing bases apart, only where the run in the new reference has 4 to 10 bases.

usage: plant-homopolymers.py original.fa mutated.fa truth.tsv [--seed 1] [--per-length 12] [--spacing 5000]

truth.tsv has the columns of MG1655-mut.truth.tsv (position in the original, type,
original base(s), new base(s); a deletion removes the bases after the base at its
position), so tools/snippy/long/truth-on-mut.py reads it.
"""
import argparse
import random
import re

ap = argparse.ArgumentParser()
ap.add_argument("original")
ap.add_argument("mutated")
ap.add_argument("truth")
ap.add_argument("--seed", type=int, default=1)
ap.add_argument("--per-length", type=int, default=12)
ap.add_argument("--spacing", type=int, default=5000)
a = ap.parse_args()

name, seq = None, []
for line in open(a.original):
    if line.startswith(">"):
        if name is not None:
            break   # first sequence only
        name = line[1:].split()[0]
    else:
        seq.append(line.strip())
seq = "".join(seq).upper()

runs = {}   # length -> [start (0-based)]
for m in re.finditer(r"A+|C+|G+|T+", seq):
    n = len(m.group())
    if 3 <= n <= 10 and m.start() > 100 and m.end() < len(seq) - 100:
        runs.setdefault(n, []).append(m.start())
rng = random.Random(a.seed)
for n in sorted(runs):
    rng.shuffle(runs[n])

taken, events = [], []   # events: (start of the run 0-based = 1-based position of the base before it, run length, change)


def free(pos):
    return all(abs(pos - t) >= a.spacing for t in taken)


# the rare long runs first, so that they are not crowded out
for n in sorted(runs, reverse=True):
    for change in (+1, -1, +2, -2):
        if not 4 <= n + change <= 10:
            continue
        want = a.per_length if abs(change) == 1 else max(1, a.per_length // 4)
        got = 0
        while runs[n] and got < want:
            start = runs[n].pop()
            if not free(start):
                continue
            taken.append(start)
            events.append((start, n, change))
            got += 1
events.sort()

out, last, rows = [], 0, []
for start, n, change in events:
    base, anchor = seq[start], seq[start - 1]
    out.append(seq[last:start])
    if change > 0:   # insertion after the anchor
        out.append(base * change)
        last = start
        rows.append((start, "ins", anchor, anchor + base * change))
    else:            # deletion of the first bases of the run
        last = start - change
        rows.append((start, "del", anchor, anchor))
out.append(seq[last:])
mut = "".join(out)
with open(a.mutated, "w") as f:
    f.write(">%s_hp\n" % name)
    for i in range(0, len(mut), 60):
        f.write(mut[i:i + 60] + "\n")
with open(a.truth, "w") as f:
    for r in rows:
        f.write("\t".join(map(str, r)) + "\n")
