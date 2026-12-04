#!/usr/bin/env bash
#
# The read sets and references of tools/snippy/test-long-node.sh that are not part of
# the README's "Real data" sections: public E. coli K-12 MG1655 runs from ENA, cut to
# a depth that keeps the test short, and the reference with planted homopolymer
# changes. Everything goes to $BUILD_ROOT/data; files that are there are kept.
#
#   SRR10971019_hifi_16k.fastq.gz  PacBio HiFi (Sequel, CCS of a 15 kb library): the first
#                                  16,000 reads, 233 Mb, 50x
#   SRR1284073_clr_40x.fastq.gz    PacBio CLR (RS II, P5-C3 chemistry, subreads): the first
#                                  reads of 500 bases or more up to 190 Mb; 62 % of the
#                                  bases align, 26x on the genome
#   SRR30993108_30x.fastq.gz       Nanopore R10.4.1 (kit 14, 5 kHz, dorado sup v5; the file
#                                  is sorted by position): 2 of every 7 reads, 141 Mb, 30x
#   MG1655-hp.fasta, .truth.tsv    MG1655 with 167 planted homopolymer length changes
#                                  (tools/snippy/long/plant-homopolymers.py, seed 1)
#
# Usage: tools/snippy/long/fetch-data.sh     (needs curl, gzip, python3; downloads about 1.7 GB
#        in all, of which the first 230 MB of the HiFi file and 250 MB of the CLR file are read)
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUILD_ROOT="${BUILD_ROOT:-$HOME/.cache/bioinfo-universal}"
DATA="$BUILD_ROOT/data"
ENA="https://ftp.sra.ebi.ac.uk/vol1/fastq"
mkdir -p "$DATA"

part() { # output url take-reads options...
    local out="$DATA/$1" url="$2"; shift 2
    [ -s "$out" ] && { echo "[data] $out is there"; return; }
    echo "[data] $out from $url"
    # the download is cut off once enough reads were taken: curl and gzip then end with an error
    { curl -sS --fail --retry 5 --retry-all-errors "$url" 2> /dev/null || true; } | { gzip -dc 2> /dev/null || true; } \
        | python3 "$HERE/take-reads.py" "$@" | gzip -c > "$out.tmp"
    mv "$out.tmp" "$out"
}
part SRR10971019_hifi_16k.fastq.gz "$ENA/SRR109/019/SRR10971019/SRR10971019_subreads.fastq.gz" --max-reads 16000
part SRR1284073_clr_40x.fastq.gz "$ENA/SRR128/003/SRR1284073/SRR1284073_subreads.fastq.gz" --min-length 500 --max-bases 190000000
part SRR30993108_30x.fastq.gz "$ENA/SRR309/008/SRR30993108/SRR30993108_1.fastq.gz" --of 7 --keep 0,3

if [ ! -s "$DATA/MG1655-hp.fasta" ] || [ ! -s "$DATA/MG1655-hp.truth.tsv" ]; then
    python3 "$HERE/plant-homopolymers.py" "$DATA/MG1655.fasta" "$DATA/MG1655-hp.fasta" "$DATA/MG1655-hp.truth.tsv"
    echo "[data] $DATA/MG1655-hp.fasta: $(wc -l < "$DATA/MG1655-hp.truth.tsv" | tr -d ' ') planted homopolymer changes"
fi
