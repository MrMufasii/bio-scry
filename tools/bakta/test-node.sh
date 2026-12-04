#!/usr/bin/env bash
#
# Validate the WebAssembly builds of Bakta's tools: run native Bakta (Python) with
# aragorn, pilercr, cmscan and diamond replaced by the WebAssembly builds (run by
# Node), and compare with the native reference run on the same genome.
#
# tRNAscan-SE, BLAST+ (oriC/oriT) and AMRFinderPlus are not ported yet: both runs
# use --skip-trna --skip-ori and the AMRFinderPlus placeholder (tools/bakta/stubs).
#
# All output files are compared with tools/bakta/compare-outputs.py, genome.json
# included (every score and E-value, as parsed JSON), apart from run dates.
#
# PYODIDE=1 also runs Bakta's Python in Pyodide (tools/bakta/pyodide-node.mjs, native
# tools, with the accel module and helper Pythons if built) and compares that with the
# native run too. The plot (genome.png/svg) is expected to differ there in the last
# bits: Apple's libm and musl's sin/cos differ by an ulp for a few % of angles.
# For identical pyhmmer scores the venv needs tools/bakta/build-native-pyhmmer.sh.
#
# Usage: tools/bakta/test-node.sh [threads] [genome.fasta]
#   needs: native Bakta venv ($BUILD_ROOT/bakta-venv), light DB ($BUILD_ROOT/bakta-db/db-light),
#          TARGET=native and TARGET=node tools/bakta/build-tools.sh
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUILD_ROOT="${BUILD_ROOT:-$HOME/.cache/bioinfo-universal}"
THREADS="${1:-8}"
GENOME="${2:-$BUILD_ROOT/data/MG1655.fasta}"
DB="$BUILD_ROOT/bakta-db/db-light"
V="${WASM_VARIANT:+-$WASM_VARIANT}"   # test a variant build (toolchain.sh WASM_VARIANT)
DIST="$BUILD_ROOT/dist-node/bakta$V"
NATIVE="$BUILD_ROOT/native/bakta-tools"
BAKTA="$BUILD_ROOT/bakta-venv/bin/bakta"
WORK="$BUILD_ROOT/test-bakta-node$V"
ARGS=(--db "$DB" --skip-trna --skip-ori -t "$THREADS" --prefix genome --keep-contig-headers)

rm -rf "$WORK"; mkdir -p "$WORK/bin"
for tool in aragorn pilercr cmscan diamond; do
    # stdin/stdout through temp files: NODERAWFS cannot read or write pipes reliably
    cat > "$WORK/bin/$tool" <<EOF
#!/bin/sh
tmp=\$(mktemp -d)
if [ -t 0 ]; then : > "\$tmp/in"; else cat > "\$tmp/in"; fi
node "$DIST/$tool.js" "\$@" < "\$tmp/in" > "\$tmp/out"
rc=\$?
cat "\$tmp/out"; rm -rf "\$tmp"; exit \$rc
EOF
    chmod +x "$WORK/bin/$tool"
done

run() { # name bin-dir
    local start; start=$(date +%s)
    PATH="$2:$HERE/stubs:$PATH" "$BAKTA" "${ARGS[@]}" -o "$WORK/$1" "$GENOME" > "$WORK/$1.log" 2>&1 \
        || { tail -30 "$WORK/$1.log"; exit 1; }
    echo "[test] $1: $(( $(date +%s) - start )) s"
}
run native "$NATIVE"
run wasm "$WORK/bin"

if [ "${PYODIDE:-0}" = 1 ]; then
    start=$(date +%s); mkdir -p "$WORK/tmp-pyodide"
    accel=(); [ -d "$BUILD_ROOT/dist-web/bakta-accel" ] && accel=(--accel "$BUILD_ROOT/dist-web/bakta-accel" --helpers "$THREADS")
    PATH="$NATIVE:$HERE/stubs:$PATH" node "$HERE/pyodide-node.mjs" ${accel[@]+"${accel[@]}"} -- "${ARGS[@]}" \
        --tmp-dir "$WORK/tmp-pyodide" -o "$WORK/pyodide" "$GENOME" > "$WORK/pyodide.log" 2>&1 \
        || { tail -30 "$WORK/pyodide.log"; exit 1; }
    echo "[test] pyodide: $(( $(date +%s) - start )) s"
fi

# Compare every output (genome.json value by value); dates and run times excluded.
status=0
"$BUILD_ROOT/bakta-venv/bin/python" "$HERE/compare-outputs.py" "$WORK/native" "$WORK/wasm" || status=1
if [ "${PYODIDE:-0}" = 1 ]; then
    echo "[test] native vs Pyodide:"
    "$BUILD_ROOT/bakta-venv/bin/python" "$HERE/compare-outputs.py" --no-plot "$WORK/native" "$WORK/pyodide" || status=1
fi
grep -A12 "^Annotation" "$WORK/wasm/genome.txt" | head -14
exit $status
