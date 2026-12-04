#!/usr/bin/env bash
# Exactness and speed of the WebGPU MSV filter against HMMER's own (native NEON)
# p7_MSVFilter on Bakta's HMM workloads. Usage: run-compare.sh [ssv|msv] [threads]
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUILD_ROOT="${BUILD_ROOT:-$HOME/.cache/bioinfo-universal}"
D="$BUILD_ROOT/hmmer-gpu-data"
H="$BUILD_ROOT/build-hmmer-gpu/msvharness"
DB="$BUILD_ROOT/bakta-db/db-light"
MODE="${1:-ssv}"
T="${2:-15}"
for w in antifam-cds:antifam:cds antifam-sorfs:antifam:sorfs pfam-hyp:pfam:hyp pfam-cds:pfam:cds; do
    IFS=: read -r n h s <<< "$w"
    [ -f "$D/$n.bin" ] || "$H" export "$DB/$h.h3m" "$D/$s.faa" "$D/$n.bin"
    echo "== $n"
    node "$HERE/bench.mjs" "$D/$n.bin" "$D/$n.res" "$D/$n.surv" 4 "$MODE" | tail -1
    "$H" msv "$DB/$h.h3m" "$D/$s.faa" "$T" "$D/$n.res"
done
