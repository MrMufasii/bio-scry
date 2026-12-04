#!/usr/bin/env bash
# Native check of flye_accel: builds it for this machine's python3, aligns the
# reads to CONTIGS with Flye's own minimap2/samtools, then runs check_equiv.py.
#   CONTIGS=.../30-contigger/contigs.fasta READS=reads.fastq.gz tools/flye/accel/check-native.sh
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUILD_ROOT="${BUILD_ROOT:-$HOME/.cache/bioinfo-universal}"
FLYE="${FLYE:-$BUILD_ROOT/native/flye}"     # native Flye 2.9.6 (bin/ + flye/)
WORK="${WORK:-$BUILD_ROOT/flye-accel-check}"
: "${CONTIGS:?set CONTIGS}" "${READS:?set READS}"
mkdir -p "$WORK"; cd "$WORK"
cc -O2 -ffp-contract=off -shared -undefined dynamic_lookup $(python3-config --includes) "$HERE/flye_accel.c" \
    -o "flye_accel$(python3-config --extension-suffix)"
cp "$CONTIGS" contigs.fasta
PATH="$FLYE/bin:$PATH" PYTHONPATH="$FLYE" python3 -c "
import sys
from flye.polishing.alignment import make_alignment
make_alignment('contigs.fasta', [sys.argv[1]], 8, 'nano', 'raw', 'pol.bam')" "$READS"
PATH="$FLYE/bin:$PATH" PYTHONPATH="$WORK:$HERE:$FLYE" python3 "$HERE/check_equiv.py"
