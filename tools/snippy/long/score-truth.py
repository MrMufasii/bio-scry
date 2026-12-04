#!/usr/bin/env python3
"""Recall and precision of snippy-long against planted differences.

Reads of the original genome were mapped to a reference with planted differences
(truth.tsv, see truth-on-mut.py): every planted difference must be called. Calls
that are not planted are counted as "other"; those also called from the same reads
against the original reference (the background: real differences of the sequenced
culture and systematic read errors) are counted separately.

usage: score-truth.py LABEL original.fa mutated.fa truth.tsv RUN_ON_MUTATED RUN_ON_ORIGINAL
  RUN_*: output folders of snippy-long (snps.vcf, snps.raw.vcf). Needs bcftools in PATH.
Prints one line per variant class for the kept calls (snps.vcf) and for all calls (snps.raw.vcf).
"""
import os
import subprocess
import sys

label, orig, mut, truth, run_mut, run_orig = sys.argv[1:7]
here = os.path.dirname(os.path.abspath(__file__))
lifter = os.path.join(here, "truth-on-mut.py")


def rows(path):
    out = []
    for line in open(path):
        if not line.startswith("#"):
            f = line.rstrip("\n").split("\t")
            out.append((f[0], f[1], f[3], f[4]))
    return out


vcf = subprocess.run([sys.executable, lifter, orig, mut, truth], check=True, capture_output=True, text=True).stdout
norm = subprocess.run(["bcftools", "norm", "-f", mut], input=vcf, check=True, capture_output=True, text=True).stdout
expected = {}
for line in norm.splitlines():
    if not line.startswith("#"):
        f = line.split("\t")
        expected[(f[0], f[1], f[3], f[4])] = f[2]
bg_in = "".join("\t".join(r) + "\n" for r in rows(os.path.join(run_orig, "snps.vcf")))
lifted = subprocess.run([sys.executable, lifter, "--lift", orig, mut, truth], input=bg_in, check=True, capture_output=True, text=True).stdout
background = {tuple(l.split("\t")) for l in lifted.splitlines()}


def indel(k):
    return len(k[2]) != len(k[3])


def report(what, calls):
    calls = set(calls)
    for kinds, name in ((("snp",), "substitutions"), (("ins", "del"), "indels"), (("snp", "ins", "del"), "all")):
        want = {k for k, v in expected.items() if v in kinds}
        got = {k for k in calls if name == "all" or indel(k) == (name == "indels")}
        tp, fp, fn = len(got & want), got - want, len(want - got)
        bg = len(fp & background)
        prec = tp / len(got) if got else 1
        prec2 = tp / (len(got) - bg) if len(got) - bg else 1
        print(f"[test]   {label:<9} {what:<10} {name:<13} expected {len(want):3d}  found {tp:3d}  missed {fn:3d}  other calls {len(fp):4d} "
              f"({bg} also called against the original reference)  recall {tp / len(want) if want else 1:.3f}  precision {prec:.3f} "
              f"(without those: {prec2:.3f})")


report("filtered", rows(os.path.join(run_mut, "snps.vcf")))
report("unfiltered", rows(os.path.join(run_mut, "snps.raw.vcf")))
