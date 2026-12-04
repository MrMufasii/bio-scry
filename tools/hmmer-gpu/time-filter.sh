#!/usr/bin/env bash
# The MSV filter alone (HMMER's p7_MSVFilter, SSV first), profiles converted beforehand:
# native NEON and WebAssembly (SIMD128) with T threads and 1 thread, against the
# WebGPU kernels; interleaved rounds. Usage: time-filter.sh [rounds] [threads] [workloads...]
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUILD_ROOT="${BUILD_ROOT:-$HOME/.cache/bioinfo-universal}"
D="$BUILD_ROOT/hmmer-gpu-data"
DB="$BUILD_ROOT/bakta-db/db-light"
NAT="$BUILD_ROOT/build-hmmer-gpu/native/msvharness"
WASM="$BUILD_ROOT/build-hmmer-gpu/node/msvharness.js"
ROUNDS="${1:-2}"; T="${2:-15}"; shift 2 || true
WORK=("${@:-antifam-cds antifam-sorfs pfam-hyp pfam-cds}")
cd "$D"
for n in ${WORK[@]}; do
    h="${n%%-*}"; s="${n#*-}"
    echo "== $n"
    for r in $(seq "$ROUNDS"); do
        echo -n "native $T threads:  "; "$NAT" msvtime "$DB/$h.h3m" "$s.faa" "$T" 3 | awk '{print $(NF-3)}' | sort -n | sed -n 2p
        echo -n "wasm $T threads:    "; node "$WASM" msvtime "$DB/$h.h3m" "$s.faa" "$T" 3 | awk '{print $(NF-3)}' | sort -n | sed -n 2p
        if [ "$n" != pfam-cds ]; then
            echo -n "native 1 thread:    "; "$NAT" msvtime "$DB/$h.h3m" "$s.faa" 1 1 | awk '{print $(NF-3)}'
            echo -n "wasm 1 thread:      "; node "$WASM" msvtime "$DB/$h.h3m" "$s.faa" 1 1 | awk '{print $(NF-3)}'
        fi
        echo -n "webgpu:             "; node "$HERE/bench.mjs" "$n.bin" "/dev/null" "/dev/null" 4 ssv | tail -1 | grep -o "median of the rest [0-9]* ms" | awk '{print $5/1000}'
    done
done
