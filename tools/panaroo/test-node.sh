#!/usr/bin/env bash
#
# Validate Panaroo in the browser build against native:
#   native: Panaroo 1.8.1 in CPython 3.14 ($BUILD_ROOT/panaroo-venv) with native
#           CD-HIT 4.8.1 (TARGET=native tools/panaroo/build.sh)
#   node:   the same Panaroo in Pyodide under Node (run-pyodide.mjs), cd-hit and
#           cd-hit-est the Node WebAssembly builds (TARGET=node tools/panaroo/build.sh)
# Both get PYTHONHASHSEED=0 and the same thread count.
#
# Input: GFF3 with the sequence embedded, from native Bakta 1.12.0 with the light
# database ($BUILD_ROOT/bakta-venv, bakta-db/db-light; --skip-trna --skip-ori
# --skip-plot, AMRFinderPlus placeholder as in tools/bakta/test-node.sh), made once
# and kept in $BUILD_ROOT/test-panaroo/gff:
#   ref_MG1655, A..F   web/vendor/test-data/phylo (MG1655 and six close relatives)
#   Sakai              web/vendor/examples/GCF_000008865.2.fna.gz (E. coli O157:H7)
# Runs (all with --remove-invalid-genes: Bakta annotates pseudogenes and short ORFs
# that Panaroo otherwise refuses):
#   phylo7   ref_MG1655 + A..F, strict
#   mixed2   ref_MG1655 + Sakai, strict (real gene content differences)
#   mixed8   all eight, sensitive, -c 0.95
# and mixed2 natively once more with PYTHONHASHSEED=1 (shows what a different
# hash seed alone changes; see compare-outputs.py).
#
# Usage: tools/panaroo/test-node.sh [threads]
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
BUILD_ROOT="${BUILD_ROOT:-$HOME/.cache/bioinfo-universal}"
THREADS="${1:-4}"
WORK="$BUILD_ROOT/test-panaroo"
GFF="$WORK/gff"
PANAROO="$BUILD_ROOT/panaroo-venv/bin/panaroo"
[ -x "$PANAROO" ] && [ -x "$BUILD_ROOT/native/panaroo/cd-hit" ] || { echo "build first: TARGET=native tools/panaroo/build.sh" >&2; exit 1; }
[ -f "$BUILD_ROOT/dist-node/panaroo/cd-hit.wasm" ] || { echo "build first: TARGET=node tools/panaroo/build.sh" >&2; exit 1; }
mkdir -p "$GFF" "$WORK/bakta"

# --- annotations (once) -------------------------------------------------------------------
annotate() { # name genome locus-tag
    [ -f "$GFF/$1.gff3" ] && return 0
    echo "[test] annotating $1 (native Bakta, light database)"
    PATH="$BUILD_ROOT/native/bakta-tools:$REPO/tools/bakta/stubs:$PATH" "$BUILD_ROOT/bakta-venv/bin/bakta" \
        --db "$BUILD_ROOT/bakta-db/db-light" --skip-trna --skip-ori --skip-plot -t "$THREADS" --force \
        --prefix "$1" --locus-tag "$3" --keep-contig-headers -o "$WORK/bakta/$1" "$2" > "$WORK/bakta/$1.log" 2>&1 \
        || { tail -20 "$WORK/bakta/$1.log"; exit 1; }
    cp "$WORK/bakta/$1/$1.gff3" "$GFF/$1.gff3"
}
P="$REPO/web/vendor/test-data/phylo"
annotate ref_MG1655 "$P/ref_MG1655.fasta" PREF
for g in A B C D E F; do annotate "$g" "$P/$g.fasta" "PG$g"; done
annotate Sakai "$REPO/web/vendor/examples/GCF_000008865.2.fna.gz" PSAK

# --- runs ---------------------------------------------------------------------------------
TIMES="$WORK/times.txt"; : > "$TIMES"
FAIL=0
run() { # side name seed args...
    local side="$1" name="$2" seed="$3"; shift 3
    local out="$WORK/$side-$name" start; start=$(python3 -c 'import time; print(time.time())')
    rm -rf "$out"
    if [ "$side" = node ]; then
        (cd "$WORK" && PYTHONHASHSEED="$seed" node "$HERE/run-pyodide.mjs" "$@" -o "$out" -t "$THREADS" > "$out.log" 2>&1) \
            || { grep -v "_createPyodideModule" "$out.log" | tail -30 | cut -c1-400; exit 1; }
    else
        (cd "$WORK" && PATH="$BUILD_ROOT/native/panaroo:$PATH" PYTHONHASHSEED="$seed" "$PANAROO" "$@" -o "$out" -t "$THREADS" > "$out.log" 2>&1) \
            || { tail -30 "$out.log"; exit 1; }
    fi
    python3 -c "import sys,time; print(sys.argv[1], sys.argv[2], '%.1f' % (time.time()-float(sys.argv[3])))" "$name" "$side" "$start" >> "$TIMES"
}
PHYLO7=(gff/ref_MG1655.gff3 gff/A.gff3 gff/B.gff3 gff/C.gff3 gff/D.gff3 gff/E.gff3 gff/F.gff3)
for side in native node; do
    echo "[test] $side: phylo7, mixed2, mixed8"
    run "$side" phylo7 0 -i "${PHYLO7[@]}" --clean-mode strict --remove-invalid-genes
    run "$side" mixed2 0 -i gff/ref_MG1655.gff3 gff/Sakai.gff3 --clean-mode strict --remove-invalid-genes
    run "$side" mixed8 0 -i "${PHYLO7[@]}" gff/Sakai.gff3 --clean-mode sensitive -c 0.95 --remove-invalid-genes
done
run native-seed1 mixed2 1 -i gff/ref_MG1655.gff3 gff/Sakai.gff3 --clean-mode strict --remove-invalid-genes

for name in phylo7 mixed2 mixed8; do
    python3 "$HERE/compare-outputs.py" "$WORK/native-$name" "$WORK/node-$name" "$name" || FAIL=1
done
echo "[test] two native runs that differ only in PYTHONHASHSEED (0, 1):"
python3 "$HERE/compare-outputs.py" "$WORK/native-mixed2" "$WORK/native-seed1-mixed2" "mixed2 native seed 0/1" || FAIL=1

echo "[test] times (s), $THREADS threads:"
python3 - "$TIMES" <<'PYEOF'
import sys, collections
t = collections.OrderedDict()
for line in open(sys.argv[1]):
    name, side, s = line.split()
    t.setdefault(name, {})[side] = float(s)
print(f"{'run':10s} {'native':>8s} {'node':>8s}")
for name, d in t.items():
    print(f"{name:10s} {d.get('native', float('nan')):8.1f} {d.get('node', float('nan')):8.1f}")
PYEOF
[ "$FAIL" = 0 ] && echo "[test] ALL THE SAME (identical, or the same IDs in another order within a cell)" \
    || { echo "[test] SOME OUTPUTS DIFFER"; exit 1; }
