#!/usr/bin/env bash
# End to end on Bakta's HMM searches, as Bakta calls them (pyhmmer, gathering cutoffs):
#   native pyhmmer (NEON) with 8 and 15 threads, all pairs
#   web app path: pyhmmer in Pyodide (WebAssembly, 1 thread), all pairs
#   GPU filter + pyhmmer in Pyodide on the GPU survivors only
# Checks that all four give byte-identical --tblout/--domtblout rows. Runs are
# interleaved (A B C D, repeated). Usage: e2e.sh [repeats] [workloads...]
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUILD_ROOT="${BUILD_ROOT:-$HOME/.cache/bioinfo-universal}"
D="$BUILD_ROOT/hmmer-gpu-data"
DB="$BUILD_ROOT/bakta-db/db-light"
PY="$BUILD_ROOT/bakta-venv/bin/python"
REPS="${1:-3}"; shift || true
WORK=("${@:-antifam-cds antifam-sorfs pfam-hyp}")
cd "$D"
for n in ${WORK[@]}; do
    h="${n%%-*}"; s="${n#*-}"
    echo "== $n"
    for r in $(seq "$REPS"); do
        "$PY" "$HERE/pyhmmer_search.py" "$DB/$h.h3m" "$s.faa" 8 "nat8-$n.tbl"
        "$PY" "$HERE/pyhmmer_search.py" "$DB/$h.h3m" "$s.faa" 15 "nat15-$n.tbl"
        node "$HERE/pyodide-search.mjs" "$DB/$h.h3m" "$D/$s.faa" "$D/wasm-$n.tbl" 2>/dev/null | tail -1
        node "$HERE/bench.mjs" "$n.bin" "$n.res" "$n.surv" 4 ssv | tail -1 | grep -o "median of the rest [0-9]* ms"
        node "$HERE/pyodide-search.mjs" "$DB/$h.h3m" "$D/$s.faa" "$D/wasmgpu-$n.tbl" "$D/$n.surv" 2>/dev/null | tail -1
    done
    for k in nat15 wasm wasmgpu; do
        cmp "nat8-$n.tbl" "$k-$n.tbl" && cmp "nat8-$n.tbl.dom" "$k-$n.tbl.dom" || { echo "DIFFERENT: $k $n"; exit 1; }
    done
    echo "identical: native(8) = native(15) = wasm = wasm+GPU  ($(wc -l < "nat8-$n.tbl") target rows, $(wc -l < "nat8-$n.tbl.dom") domain rows)"
done
