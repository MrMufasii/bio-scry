#!/usr/bin/env python3
"""A fixed part of a FASTQ stream (4 lines per read), for the test read sets.

usage: take-reads.py [--min-length L] [--max-reads N] [--max-bases B] [--of K --keep i,j,...] < in.fastq > out.fastq
  --min-length L    skip reads shorter than L bases (and records whose quality line
                    does not have the length of the sequence)
  --of K --keep ..  of every K reads keep those at the given places (0-based): a
                    spread over the whole file, for files sorted by position
  --max-reads N, --max-bases B   stop after N reads or once B bases were written
No random numbers: the same input always gives the same output.
"""
import argparse
import sys

ap = argparse.ArgumentParser()
ap.add_argument("--min-length", type=int, default=1)
ap.add_argument("--max-reads", type=int, default=0)
ap.add_argument("--max-bases", type=int, default=0)
ap.add_argument("--of", type=int, default=1)
ap.add_argument("--keep", default="0")
a = ap.parse_args()
keep = {int(x) for x in a.keep.split(",")}
inp, out = sys.stdin.buffer, sys.stdout.buffer
i = reads = bases = 0
while True:
    h, s, p, q = inp.readline(), inp.readline(), inp.readline(), inp.readline()
    if not q:
        break
    n = len(s.rstrip(b"\r\n"))
    if n < a.min_length or n != len(q.rstrip(b"\r\n")):
        continue
    i += 1
    if (i - 1) % a.of not in keep:
        continue
    out.write(h + s + b"+\n" + q)
    reads += 1
    bases += n
    if (a.max_reads and reads >= a.max_reads) or (a.max_bases and bases >= a.max_bases):
        break
sys.stderr.write("take-reads: %d reads, %d bases\n" % (reads, bases))
