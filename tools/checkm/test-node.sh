#!/usr/bin/env bash
#
# Validate CheckM in WebAssembly: run CheckM 1.2.10 natively (CPython venv, native
# prodigal/HMMER/pplacer) and as the browser does (CheckM's Python in Pyodide under
# Node, tools as Node WebAssembly builds; tools/checkm/run-pyodide.mjs) on the same
# genomes, then compare every output file byte for byte.
#
#   taxonomy_wf domain Bacteria    always
#   lineage_wf --reduced_tree      with LINEAGE=1 (pplacer needs ~14 GB, twice)
#
# Excluded from the comparison: checkm.log (timestamps), the '#' comment lines of
# HMMER's tables (run date, command line) and the gzip headers of *.pkl.gz (mtime).
# storage/bin_stats*.tsv are compared sorted: one line per bin, which native CheckM
# writes in the order its parallel bin processes finish (differs run to run).
# pplacer's .json (jplace) is compared with placements sorted and without its own
# command line, pplacer.out without the WebAssembly build's "cannot fork" notes.
#
# Usage: [LINEAGE=1] tools/checkm/test-node.sh [threads] [genome.fna ...]
#   needs: tools/checkm/build.sh (native, node), build-pplacer.sh (native, node),
#          build-py.sh, make-db.sh; Pyodide in node_modules (or PYODIDE_DIR)
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
BUILD_ROOT="${BUILD_ROOT:-$HOME/.cache/bioinfo-universal}"
THREADS="${1:-8}"; shift || true
GENOMES=("$@")
if [ ${#GENOMES[@]} -eq 0 ]; then
    T="$BUILD_ROOT/data/typing"
    GENOMES=("$BUILD_ROOT/data/MG1655.fasta" "$T/NC_002516.2.fna" "$T/NC_007795.1.fna" "$T/NC_016845.1.fna")
fi
DB="$BUILD_ROOT/checkm-db"
WORK="$BUILD_ROOT/test-checkm-node"
export PYODIDE_DIR="${PYODIDE_DIR:-$REPO/node_modules/pyodide}"
[ -d "$PYODIDE_DIR" ] || PYODIDE_DIR="$(cd "$REPO/../../.." 2>/dev/null && pwd)/node_modules/pyodide" # worktree

if [ "${COMPARE_ONLY:-0}" != 1 ]; then   # COMPARE_ONLY=1: compare the last run's outputs
    rm -rf "$WORK"; mkdir -p "$WORK/native/in" "$WORK/wasm/in"
    for g in "${GENOMES[@]}"; do
        n="$(basename "$g")"; n="${n%.*}.fna"
        cp "$g" "$WORK/native/in/$n"; cp "$g" "$WORK/wasm/in/$n"
    done
fi

run() { # side name args...
    local side="$1" name="$2"; shift 2
    [ "${COMPARE_ONLY:-0}" = 1 ] && return
    local start; start=$(date +%s)
    if [ "$side" = native ]; then
        (cd "$WORK/native" && CHECKM_DATA_PATH="$DB" PATH="$BUILD_ROOT/native/checkm:$PATH" \
            "$BUILD_ROOT/checkm-venv/bin/checkm" "$@" > "$name.log" 2>&1) \
            || { tail -20 "$WORK/native/$name.log"; exit 1; }
    else
        node "$HERE/run-pyodide.mjs" --dist "$BUILD_ROOT/dist-node/checkm" --site "$BUILD_ROOT/build-checkm-py/site" \
            --data "$DB" --cwd "$WORK/wasm" -- "$@" > "$WORK/wasm/$name.log" 2>&1 \
            || { tail -20 "$WORK/wasm/$name.log"; exit 1; }
    fi
    echo "[test] $name $side: $(( $(date +%s) - start )) s"
}

jplace_norm() { # jplace with placements sorted by name, without the invocation
    python3 -c 'import json, sys
d = json.load(open(sys.argv[1])); d["metadata"].pop("invocation", None)
d["placements"].sort(key=lambda p: json.dumps(p.get("nm") or p.get("n")))
print(json.dumps(d, sort_keys=True, indent=1))' "$1"
}

compare() { # out dir
    local n=0 bad=0 f a b
    while IFS= read -r f; do
        a="$WORK/native/$1/$f"; b="$WORK/wasm/$1/$f"
        n=$((n + 1))
        case "$f" in
            checkm.log) n=$((n - 1)); continue ;;
            *.pkl.gz) cmp -s <(gzip -dc "$a") <(gzip -dc "$b") || { echo "[test]   DIFFERS: $f"; bad=$((bad + 1)); } ;;
            storage/bin_stats*.tsv)   # one line per bin; native writes them in completion order
                cmp -s <(sort "$a") <(sort "$b") || { echo "[test]   DIFFERS: $f"; bad=$((bad + 1)); } ;;
            *.pplacer.json)   # placements in the order pplacer's forked children finish
                              # (WebAssembly cannot fork: one process); its argv[0]
                cmp -s <(jplace_norm "$a") <(jplace_norm "$b") || { echo "[test]   DIFFERS: $f"; bad=$((bad + 1)); } ;;
            */pplacer.out)    # WebAssembly: pplacer's "trying to fork" fallback messages
                cmp -s <(grep -v fork "$a") <(grep -v fork "$b") || { echo "[test]   DIFFERS: $f"; bad=$((bad + 1)); } ;;
            */hmmer.*.txt) cmp -s <(grep -v '^#' "$a") <(grep -v '^#' "$b") || { echo "[test]   DIFFERS: $f"; bad=$((bad + 1)); } ;;
            *) cmp -s "$a" "$b" || { echo "[test]   DIFFERS: $f"; bad=$((bad + 1)); } ;;
        esac
    done < <(cd "$WORK/native/$1" && find . -type f | sed 's|^\./||' | sort)
    if diff -q <(cd "$WORK/native/$1" && find . -type f | sort) <(cd "$WORK/wasm/$1" && find . -type f | sort) > /dev/null; then
        echo "[test] $1: $n files compared, $bad differ"
    else
        echo "[test] $1: DIFFERENT file lists"; bad=$((bad + 1))
    fi
    return $bad
}

status=0
TAX=(taxonomy_wf -t "$THREADS" -x fna --tab_table -f qa-tax.tsv domain Bacteria in out-tax)
run native taxonomy_wf "${TAX[@]}"
run wasm taxonomy_wf "${TAX[@]}"
compare out-tax || status=1
cmp "$WORK/native/qa-tax.tsv" "$WORK/wasm/qa-tax.tsv" && echo "[test] qa-tax.tsv identical" || status=1
cut -f1,2,12-14 "$WORK/wasm/qa-tax.tsv"

if [ "${LINEAGE:-0}" = 1 ]; then
    LIN=(lineage_wf --reduced_tree -t "$THREADS" -x fna --tab_table -f qa-lineage.tsv in out-lineage)
    run native lineage_wf "${LIN[@]}"
    run wasm lineage_wf "${LIN[@]}"
    compare out-lineage || status=1
    cmp "$WORK/native/qa-lineage.tsv" "$WORK/wasm/qa-lineage.tsv" && echo "[test] qa-lineage.tsv identical" || status=1
    cut -f1,2,12-14 "$WORK/wasm/qa-lineage.tsv"
fi
grep -h '^\[pyodide\]' "$WORK"/wasm/*.log
exit $status
