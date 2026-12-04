#!/usr/bin/env bash
#
# AMRFinderPlus as WebAssembly under Node vs native, protein search as Bakta runs
# it (--plus, translation table 11). The WebAssembly amrfinder starts its programs
# through the process host (node-spawn.js); here those are WebAssembly too:
# blastp (tools/blast), hmmsearch (tools/bakta) and amrfinder's helpers.
# Usage: tools/amrfinder/test-node.sh <proteins.faa> [amrfinder db dir]
set -euo pipefail
BUILD_ROOT="${BUILD_ROOT:-$HOME/.cache/bioinfo-universal}"
PROT="$(cd "$(dirname "$1")" && pwd)/$(basename "$1")"
DB="${2:-$BUILD_ROOT/amrfinder-db/2026-10-29.1}"
V="${WASM_VARIANT:+-$WASM_VARIANT}"   # test a variant build (toolchain.sh WASM_VARIANT)
N="$BUILD_ROOT/dist-node"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
mkdir -p "$T/bin"
wrap() { # name js
    printf '#!/bin/sh\nexec node --stack-size=8000 "%s" "$@"\n' "$2" > "$T/bin/$1"; chmod +x "$T/bin/$1"
}
wrap blastp "$N/blast$V/blastp.js"; wrap blastn "$N/blast$V/blastn.js"; wrap hmmsearch "$N/bakta$V/hmmsearch.js"
for p in amr_report fasta_check fasta_extract fasta2parts gff_check dna_mutation disruption2genesymbol; do
    wrap "$p" "$N/amrfinder$V/$p.js"
done
for p in blastx tblastn amrfinder amrfinder_update; do : > "$T/bin/$p"; chmod +x "$T/bin/$p"; done

args=(--database "$DB" --protein "$PROT" --plus --translation_table 11 --threads 1)
s=$(date +%s)
"$BUILD_ROOT/native/amrfinder/amrfinder" "${args[@]}" -o "$T/native.tsv" > "$T/native.log" 2>&1 \
    || { cat "$T/native.log"; exit 1; }
tn=$(( $(date +%s) - s )); s=$(date +%s)
(cd "$T" && AMRFINDER_EXEC_DIR="$T/bin" PATH="$T/bin:$PATH" \
    node --stack-size=8000 "$N/amrfinder$V/amrfinder.js" "${args[@]}" -o "$T/wasm.tsv" > "$T/wasm.log" 2>&1) \
    || { cat "$T/wasm.log"; exit 1; }
tw=$(( $(date +%s) - s ))
echo "native ${tn}s, wasm ${tw}s; hits: $(($(wc -l < "$T/native.tsv") - 1)) native, $(($(wc -l < "$T/wasm.tsv") - 1)) wasm"
if cmp -s "$T/native.tsv" "$T/wasm.tsv"; then echo "identical"; else
    echo "DIFFERENT"; diff "$T/native.tsv" "$T/wasm.tsv" | head -20; tail -20 "$T/wasm.log"; exit 1; fi
