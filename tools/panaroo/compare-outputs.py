#!/usr/bin/env python3
"""
Compare two Panaroo output folders (native vs Pyodide).

Every file is compared byte for byte first. Panaroo keeps the genes of a cluster in
Python sets of strings and writes them in the set's iteration order; that order
depends on the string hash (PYTHONHASHSEED, and 64-bit hashes natively against
32-bit ones in Pyodide), so where a genome has several genes in one cluster their
order inside the cell can differ, between two native runs as well. For files that
are not identical the comparison is repeated with those lists sorted:

  gene_presence_absence.csv / _roary.csv   each cell's ';'-separated IDs sorted
  final_graph.gml / pre_filt_graph.gml     the ';'- or ','-separated values of
                                           seqIDs, geneIDs, genomeIDs, members sorted

Anything still different after that is printed and fails the comparison.
Usage: compare-outputs.py <dir a> <dir b> [label]
"""
import os
import re
import sys

FILES = ["gene_presence_absence.csv", "gene_presence_absence.Rtab", "gene_presence_absence_roary.csv",
         "summary_statistics.txt", "pan_genome_reference.fa", "final_graph.gml", "pre_filt_graph.gml",
         "struct_presence_absence.Rtab", "combined_protein_cdhit_out.txt.clstr", "gene_data.csv",
         "combined_DNA_CDS.fasta", "combined_protein_CDS.fasta"]
GML_LISTS = re.compile(r'^(\s*(?:seqIDs|geneIDs|genomeIDs|members)\s+)"?(.*?)"?\s*$')


def norm_csv(text):
    out = []
    for line in text.splitlines():
        out.append(",".join(";".join(sorted(c.split(";"))) for c in line.split(",")))
    return out


def norm_gml(text):
    """Lists are written as "['a','b']" / "'a;b'" (stringized) or as one line per
    element with the key repeated: sort the items, and runs of repeated keys."""
    out, run_key = [], None
    run = []

    def flush():
        out.extend(sorted(run))
        run.clear()

    for line in text.splitlines():
        m = GML_LISTS.match(line)
        if m:
            line = m.group(1) + ";".join(sorted(re.findall(r"""[^\[\]'",;\s]+""", m.group(2))))
        key = line.split()[0] if line.split() else ""
        if key in ("seqIDs", "geneIDs", "genomeIDs", "members"):
            if run and key != run_key:
                flush()
            run_key = key
            run.append(line)
        else:
            flush()
            out.append(line)
    flush()
    return out


def summary(d):
    counts = {}
    with open(os.path.join(d, "summary_statistics.txt")) as fh:
        for line in fh:
            parts = line.rstrip("\n").split("\t")
            counts[parts[0]] = int(parts[-1])
    with open(os.path.join(d, "gene_presence_absence.Rtab")) as fh:
        rows = sum(1 for _ in fh) - 1
    return counts, rows


def main():
    a, b = sys.argv[1:3]
    label = sys.argv[3] if len(sys.argv) > 3 else ""
    fail = False
    for f in FILES:
        pa, pb = os.path.join(a, f), os.path.join(b, f)
        if not os.path.exists(pa) or not os.path.exists(pb):
            print(f"[compare] {label} {f}: MISSING in {'first' if not os.path.exists(pa) else 'second'}")
            fail = True
            continue
        ta, tb = open(pa, "rb").read(), open(pb, "rb").read()
        if ta == tb:
            print(f"[compare] {label} {f}: identical")
            continue
        norm = norm_csv if f.endswith(".csv") else norm_gml if f.endswith(".gml") else None
        if norm:
            la, lb = norm(ta.decode()), norm(tb.decode())
            if la == lb:
                raw = sum(1 for x, y in zip(ta.decode().splitlines(), tb.decode().splitlines()) if x != y)
                print(f"[compare] {label} {f}: same content; {raw} of {len(la)} lines list the same "
                      "IDs in another order (set order, see compare-outputs.py)")
                continue
            diff = [(i, x, y) for i, (x, y) in enumerate(zip(la, lb)) if x != y]
            print(f"[compare] {label} {f}: DIFFERENT ({len(diff)} lines after sorting lists; {len(la)} vs {len(lb)} lines)")
            for i, x, y in diff[:5]:
                print(f"    line {i + 1}:\n      {x[:300]}\n      {y[:300]}")
        else:
            print(f"[compare] {label} {f}: DIFFERENT")
        fail = True
    (ca, ra), (cb, rb) = summary(a), summary(b)
    print(f"[compare] {label} genes (rows of the presence/absence table): {ra} vs {rb}")
    print(f"[compare] {label} summary: " + ", ".join(f"{k.replace(' genes', '').lower()} {ca[k]}/{cb.get(k)}" for k in ca))
    if ca != cb or ra != rb:
        fail = True
    sys.exit(1 if fail else 0)


if __name__ == "__main__":
    main()
