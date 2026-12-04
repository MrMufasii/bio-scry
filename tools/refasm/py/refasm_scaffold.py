#!/usr/bin/env python3
"""
Reference-guided scaffolding of a draft assembly: order and orient its contigs
along a reference with RagTag 2.1.0 (`ragtag.py scaffold`, optionally after
`ragtag.py correct`), then write the tables of the results screen.

The same driver on every target: with CPython it starts RagTag as a program
(ragtag.py and minimap2 from PATH, the real pysam); in Pyodide (browser, Node)
RagTag runs in this interpreter through refasm_ragtag.py, with minimap2 as a
WebAssembly tool and the pysam stand-in.

Usage: refasm_scaffold.py --ref ref.fa --contigs draft.fa --outdir DIR --name SAMPLE
           [--threads N] [--correct] [--infer-gaps] [--min-unique N] [--min-mapq N]
           [--min-grouping F]
Output in DIR: <name>.scaffolds.fasta, <name>.scaffolds.agp, <name>.placement.tsv,
<name>.unplaced.tsv, <name>.scaffolds.tsv, <name>.placement.bed, <name>.summary.tsv,
<name>.ragtag.stats (and <name>.corrected.fa, <name>.corrected.agp with --correct; only
the scaffolds end in .fasta);
RagTag's own folders are DIR/ragtag_scaffold and DIR/ragtag_correct.
"""

import argparse
import gzip
import os
import re
import shutil
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
IN_PYODIDE = sys.platform == "emscripten"


def say(text):
    sys.stderr.write("[refasm] " + text + "\n")
    sys.stderr.flush()


def ragtag(argv):
    say("Running: ragtag.py " + " ".join(argv))
    if IN_PYODIDE:
        import refasm_ragtag
        return refasm_ragtag.run(argv)
    return subprocess.call(["ragtag.py"] + argv)


def plain_fasta(path, outdir, label):
    """The file itself, or an uncompressed copy if it is gzipped."""
    with open(path, "rb") as fh:
        gz = fh.read(2) == b"\x1f\x8b"
    if not gz:
        return os.path.abspath(path)
    out = os.path.join(outdir, label + ".fasta")
    with gzip.open(path, "rb") as src, open(out, "wb") as dst:
        shutil.copyfileobj(src, dst, 1 << 20)
    return os.path.abspath(out)


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--ref", required=True)
    p.add_argument("--contigs", required=True)
    p.add_argument("--outdir", required=True)
    p.add_argument("--name", default="sample")
    p.add_argument("--threads", type=int, default=4)
    p.add_argument("--correct", action="store_true", help="break contigs that disagree with the reference first")
    p.add_argument("--infer-gaps", action="store_true", help="gap sizes from the reference (else 100 bp)")
    p.add_argument("--min-unique", type=int, default=1000, help="RagTag -f")
    p.add_argument("--min-mapq", type=int, default=10, help="RagTag -q")
    p.add_argument("--min-grouping", type=float, default=0.2, help="RagTag -i")
    a = p.parse_args(argv)

    name = re.sub(r"[^A-Za-z0-9._-]+", "_", a.name) or "sample"
    outdir = os.path.abspath(a.outdir)
    os.makedirs(outdir, exist_ok=True)
    for f in (a.ref, a.contigs):
        if not os.path.isfile(f):
            say("ERROR: file not found: " + f)
            return 1
    ref = plain_fasta(a.ref, outdir, "reference")
    query = plain_fasta(a.contigs, outdir, "contigs")
    prefix = os.path.join(outdir, name)
    threads = str(max(1, a.threads))

    if a.correct:
        say("=== step: correct")
        cdir = os.path.join(outdir, "ragtag_correct")
        ragtag(["correct", ref, query, "-o", cdir, "-t", threads, "-f", str(a.min_unique), "-q", str(a.min_mapq)])
        corrected = os.path.join(cdir, "ragtag.correct.fasta")
        if not os.path.isfile(corrected) or not os.path.getsize(corrected):
            say("ERROR: RagTag correct did not write the corrected contigs")
            return 1
        shutil.copyfile(corrected, prefix + ".corrected.fa")
        shutil.copyfile(os.path.join(cdir, "ragtag.correct.agp"), prefix + ".corrected.agp")
        query = corrected

    say("=== step: scaffold")
    sdir = os.path.join(outdir, "ragtag_scaffold")
    args = ["scaffold", ref, query, "-o", sdir, "-t", threads, "-f", str(a.min_unique),
            "-q", str(a.min_mapq), "-i", str(a.min_grouping)]
    if a.infer_gaps:
        args.append("-r")
    ragtag(args)
    fasta = os.path.join(sdir, "ragtag.scaffold.fasta")
    agp = os.path.join(sdir, "ragtag.scaffold.agp")
    if not os.path.isfile(fasta) or not os.path.getsize(fasta) or not os.path.isfile(agp):
        say("ERROR: RagTag did not write scaffolds (no useful alignments between the contigs and the reference?)")
        return 1

    say("=== step: tables")
    shutil.copyfile(fasta, prefix + ".scaffolds.fasta")
    shutil.copyfile(agp, prefix + ".scaffolds.agp")
    shutil.copyfile(os.path.join(sdir, "ragtag.scaffold.stats"), prefix + ".ragtag.stats")
    sys.path.insert(0, HERE)
    import refasm_tables
    refasm_tables.main(agp, os.path.join(sdir, "ragtag.scaffold.confidence.txt"), ref, prefix, name)
    with open(prefix + ".summary.tsv", "a") as out:
        out.write("corrected\t%s\n" % ("yes" if a.correct else "no"))
        out.write("gap_sizes\t%s\n" % ("inferred from the reference" if a.infer_gaps else "100 bp"))
    with open(prefix + ".summary.tsv") as fh:
        s = dict(line.rstrip("\n").split("\t", 1) for line in fh)
    say("Scaffolds: %s of %s contigs placed (%s%% of the bases) on %s reference sequence(s); %s left unplaced."
        % (s["placed_contigs"], s["contigs"], s["pct_bp_placed"], s["reference_sequences_used"], s["unplaced_contigs"]))
    say("=== step: done")
    return 0


if __name__ == "__main__":
    sys.exit(main())
