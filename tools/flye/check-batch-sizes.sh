#!/usr/bin/env bash
#
# Check that the browser build's smaller batches leave Flye's alignments
# byte-identical (tools/flye/patch-web-alignment.py): minimap2 -K 1G vs 250M, and
# "minimap2 | samtools view | samtools sort" streamed with sort -m 256M vs Flye's
# split form (view to an uncompressed BAM file, sort -m 1G reading it). Compares
# every alignment record and header line; the one exception is minimap2's @PG
# line, which records its own command line (so the -K value). Flye reads only
# records (through samtools view). Uses the native Flye build's minimap2 and
# samtools 1.9.
#
# Usage: tools/flye/check-batch-sizes.sh <reference.fasta> <reads.fastq.gz> [threads]
set -euo pipefail
BUILD_ROOT="${BUILD_ROOT:-$HOME/.cache/bioinfo-universal}"
BIN="${FLYE_BIN:-$BUILD_ROOT/native/flye/bin}"
REF="$1"; READS="$2"; T="${3:-8}"
W="$(mktemp -d)"; trap 'rm -rf "$W"' EXIT
MM=("$BIN/flye-minimap2" "$REF" "$READS" -x map-ont -t "$T" -k 17 -a -p 0.5 -N 10 --sam-hit-only -L
    -z 1000 -Q --secondary-seq -I 64G)
SAM="$BIN/flye-samtools"

echo "[check] minimap2 -K 1G vs -K 250M"
"${MM[@]}" -K 1G 2>/dev/null > "$W/k1g.sam"
"${MM[@]}" -K 250M 2>/dev/null > "$W/k250m.sam"
same() { cmp <(grep -v '^@PG' "$1") <(grep -v '^@PG' "$2") && echo "  identical ($(grep -vc '^@' "$1") records)"; }
same "$W/k1g.sam" "$W/k250m.sam"

echo "[check] Flye's split view + sort -m 1G vs streamed view | sort -m 256M"
"$SAM" view -T "$REF" -u -o "$W/unsorted.bam" - < "$W/k1g.sam"
"$SAM" sort -T "$W/a" -O bam -@ 4 -l 1 -m 1G -o "$W/split.bam" "$W/unsorted.bam" 2>/dev/null
"$SAM" view -T "$REF" -u - < "$W/k250m.sam" |
    "$SAM" sort -T "$W/b" -O bam -@ 4 -l 1 -m 256M -o "$W/stream.bam" - 2>/dev/null
"$SAM" view -h "$W/split.bam" > "$W/split.sam"; "$SAM" view -h "$W/stream.bam" > "$W/stream.sam"
same "$W/split.sam" "$W/stream.sam"

# (at this size 256M x 4 threads may hold everything: force many temporary files)
echo "[check] the same with sort -m 32M (many temporary files, merged)"
"$SAM" view -T "$REF" -u - < "$W/k250m.sam" |
    "$SAM" sort -T "$W/c" -O bam -@ 4 -l 1 -m 32M -o "$W/spill.bam" - 2>"$W/spill.log"
"$SAM" view -h "$W/spill.bam" > "$W/spill.sam"
same "$W/split.sam" "$W/spill.sam"
grep -h "merging from" "$W/spill.log" | sed 's/^/  sort: /' || true
