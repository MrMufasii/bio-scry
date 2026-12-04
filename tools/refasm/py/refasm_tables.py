#!/usr/bin/env python3
"""
Tables for the results screen from RagTag's scaffolding output (its AGP file and
confidence scores). Nothing is computed that RagTag did not decide: this only
rearranges its output.

  <name>.placement.tsv  one row per placed contig: where it is in which scaffold,
                        its orientation and RagTag's three confidence scores
  <name>.unplaced.tsv   contigs RagTag did not place (they are kept, unchanged)
  <name>.scaffolds.tsv  one row per output sequence
  <name>.placement.bed  the placed contigs as a track on the scaffolds
  <name>.summary.tsv    totals

Usage: refasm_tables.py <ragtag.scaffold.agp> <ragtag.scaffold.confidence.txt>
                        <reference.fasta> <out prefix>
Standard library only (it runs in CPython and in Pyodide).
"""

import sys

SUFFIX = "_RagTag"


def fasta_lengths(path):
    names, lengths = [], {}
    name = None
    with open(path) as fh:
        for line in fh:
            if line.startswith(">"):
                fields = line[1:].split()
                name = fields[0] if fields else ""
                if name not in lengths:
                    names.append(name)
                    lengths[name] = 0
            elif name is not None:
                lengths[name] += len(line.strip())
    return names, lengths


def main(agp_path, conf_path, ref_path, prefix, sample=None):
    ref_names, ref_len = fasta_lengths(ref_path)
    conf = {}
    with open(conf_path) as fh:
        next(fh, None)
        for line in fh:
            f = line.rstrip("\n").split("\t")
            if len(f) >= 4:
                conf[f[0]] = f[1:4]

    objects = []          # scaffold names in AGP order
    parts = {}            # scaffold -> [(beg, end, type, fields...)]
    with open(agp_path) as fh:
        for line in fh:
            if line.startswith("#") or not line.strip():
                continue
            f = line.rstrip("\n").split("\t")
            if f[0] not in parts:
                parts[f[0]] = []
                objects.append(f[0])
            parts[f[0]].append(f)

    placed, unplaced, scaffolds, bed = [], [], [], []
    for obj in objects:
        rows = parts[obj]
        comps = [r for r in rows if r[4] == "W"]
        gaps = [r for r in rows if r[4] != "W"]
        length = int(rows[-1][2])
        is_scaffold = any(r[5] in conf for r in comps)
        if not is_scaffold:
            for r in comps:
                unplaced.append((r[5], int(r[7]) - int(r[6]) + 1))
            scaffolds.append((obj, "", "", length, len(comps), 0, length, "unplaced contig"))
            continue
        ref = obj[:-len(SUFFIX)] if obj.endswith(SUFFIX) else obj
        contig_bp = 0
        for r in comps:
            clen = int(r[7]) - int(r[6]) + 1
            contig_bp += clen
            g, l, o = conf.get(r[5], ("", "", ""))
            placed.append((r[5], clen, ref, obj, r[1], r[2], r[8], g, l, o))
            bed.append((obj, int(r[1]) - 1, int(r[2]), r[5], "0", r[8] if r[8] in "+-" else "."))
        rl = ref_len.get(ref)
        scaffolds.append((obj, ref, rl if rl is not None else "", length, len(comps), len(gaps), contig_bp,
                          "%.2f" % (100.0 * contig_bp / rl) if rl else ""))

    def write(path, header, rows):
        with open(path, "w") as out:
            if header:
                out.write("\t".join(header) + "\n")
            for r in rows:
                out.write("\t".join(str(x) for x in r) + "\n")

    write(prefix + ".placement.tsv",
          ["contig", "length", "reference", "scaffold", "start", "end", "orientation",
           "grouping_confidence", "location_confidence", "orientation_confidence"], placed)
    write(prefix + ".unplaced.tsv", ["contig", "length"], unplaced)
    write(prefix + ".scaffolds.tsv",
          ["sequence", "reference", "reference_length", "length", "contigs", "gaps", "contig_bp",
           "pct_of_reference"], scaffolds)
    write(prefix + ".placement.bed", None, bed)

    placed_bp = sum(r[1] for r in placed)
    unplaced_bp = sum(r[1] for r in unplaced)
    used = {r[2] for r in placed}
    n_scaf = sum(1 for s in scaffolds if s[1] != "")
    summary = [
        ("sample", sample or prefix.rsplit("/", 1)[-1]),
        ("mode", "scaffold"),
        ("contigs", len(placed) + len(unplaced)),
        ("placed_contigs", len(placed)),
        ("placed_bp", placed_bp),
        ("pct_bp_placed", "%.2f" % (100.0 * placed_bp / (placed_bp + unplaced_bp)) if placed_bp + unplaced_bp else "NA"),
        ("unplaced_contigs", len(unplaced)),
        ("unplaced_bp", unplaced_bp),
        ("reverse_oriented", sum(1 for r in placed if r[6] == "-")),
        ("scaffolds", n_scaf),
        ("output_sequences", len(scaffolds)),
        ("gaps", sum(s[5] for s in scaffolds)),
        ("total_length", sum(s[3] for s in scaffolds)),
        ("reference_sequences", len(ref_names)),
        ("reference_sequences_used", len(used)),
        ("reference_length", sum(ref_len.values())),
    ]
    write(prefix + ".summary.tsv", None, summary)
    return 0


if __name__ == "__main__":
    if len(sys.argv) not in (5, 6):
        sys.exit(__doc__)
    sys.exit(main(*sys.argv[1:]))
