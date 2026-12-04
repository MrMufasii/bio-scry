#!/usr/bin/env python3
"""
Compare fracgather's gather CSV with `sourmash gather -o` on the same input and
database: same matches in the same order, and every column fracgather writes
equal to sourmash's. Integers and fractions must be equal as numbers (they are
the same IEEE divisions); the abundance standard deviation may differ in the
last bits (numpy sums pairwise), and ANI is written to 4 decimals.

Usage: compare-gather.py fracgather.csv sourmash.csv   (exit 1 on a difference)
"""
import csv
import math
import sys


def main(ours_path, ref_path):
    ours = list(csv.DictReader(open(ours_path)))
    ref = list(csv.DictReader(open(ref_path)))
    bad = []
    if len(ours) != len(ref):
        bad.append(f"{len(ours)} matches vs sourmash's {len(ref)}")
    for i, (a, b) in enumerate(zip(ours, ref)):
        for col, va in a.items():
            if col == "lineage":
                continue
            vb = b.get(col, "")
            if va == vb:
                continue
            try:
                fa, fb = float(va), float(vb)
            except ValueError:
                bad.append(f"rank {i} {col}: {va!r} vs {vb!r}")
                continue
            if col.endswith("_ani"):
                ok = abs(fa - fb) <= 5e-5
            elif col == "std_abund":
                ok = math.isclose(fa, fb, rel_tol=1e-12, abs_tol=1e-12)
            else:
                ok = fa == fb
            if not ok:
                bad.append(f"rank {i} {col}: {va} vs {vb}")
    for line in bad:
        print("  differs:", line)
    print(f"{len(ours)} matches, {len(ours[0]) - 1 if ours else 0} columns: "
          + ("same as sourmash" if not bad else "DIFFERS from sourmash"))
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main(*sys.argv[1:3]))
