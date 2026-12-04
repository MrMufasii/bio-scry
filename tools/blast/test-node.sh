#!/usr/bin/env bash
#
# BLAST+ WebAssembly (Node) vs native (Homebrew blast 2.17.0) on the searches the
# web app runs:
#   - blastn, Bakta's oriC/oriT search (query: Bakta DB oric.fna/orit.fna,
#     subject: the genome), same options as bakta/features/ori.py;
#   - blastp, AMRFinderPlus's protein search (query: Bakta's proteins, db: the
#     AMRFinderPlus DB's AMRProt.fa), same options as amrfinder.cpp.
# Usage: tools/blast/test-node.sh <genome.fna> <proteins.faa> <bakta db dir> <amrfinder db dir>
set -euo pipefail
BUILD_ROOT="${BUILD_ROOT:-$HOME/.cache/bioinfo-universal}"
V="${WASM_VARIANT:+-$WASM_VARIANT}"   # test a variant build (toolchain.sh WASM_VARIANT)
WASM="$BUILD_ROOT/dist-node/blast$V"
GENOME="$1"; PROT="$2"; BAKTA_DB="$3"; AMR_DB="$4"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
wasm() { local p="$1"; shift; node --stack-size=8000 "$WASM/$p.js" "$@"; }
ok=1
check() { # name
    if cmp -s "$T/$1.native" "$T/$1.wasm"; then
        echo "  $1: identical ($(wc -l < "$T/$1.native" | tr -d ' ') lines, native ${2}s, wasm ${3}s)"
    else
        echo "  $1: DIFFERENT"; diff "$T/$1.native" "$T/$1.wasm" | head -10; ok=0
    fi
}
run() { # name prog args...  -> times both
    local name="$1" prog="$2"; shift 2
    local s; s=$(date +%s)
    "$prog" "$@" -out "$T/$name.native"; local tn=$(( $(date +%s) - s )); s=$(date +%s)
    wasm "$prog" "$@" -out "$T/$name.wasm"; local tw=$(( $(date +%s) - s ))
    check "$name" "$tn" "$tw"
}
for ori in oric orit; do
    run "blastn-$ori" blastn -query "$BAKTA_DB/$ori.fna" -subject "$GENOME" -culling_limit 1 -evalue 1E-5 \
        -num_threads 1 -outfmt '6 qseqid qstart qend qlen sseqid sstart send length nident sstrand'
done
run blastp-amr blastp -query "$PROT" -db "$AMR_DB/AMRProt.fa" -comp_based_stats 0 -seg no \
    -max_target_seqs 10000 -dbsize 10000 -evalue 1e-10 -word_size 5 -task blastp-fast -num_threads 1 \
    -outfmt '6 qseqid sseqid length nident qstart qend qlen sstart send slen qseq sseq'
[ "$ok" = 1 ] && echo "all identical" || { echo "differences found"; exit 1; }
