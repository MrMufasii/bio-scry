#!/usr/bin/env bash
#
# Validate the browser build of Unicycler: run native Unicycler (CPython 3.14,
# native cpp_functions, SPAdes, Racon, BLAST+) and the web app's way of running it
# under Node (Pyodide with the cpp_functions side module; SPAdes' Python in the same
# Pyodide; spades-hammer, spades-core, racon, makeblastdb and tblastn as
# WebAssembly), on the same reads, then compare every output byte for byte.
#
# Usage: tools/unicycler/test-node.sh <name> [unicycler args without -o/-t...]
#   e.g. tools/unicycler/test-node.sh hybrid -1 r1.fq.gz -2 r2.fq.gz -l long.fq.gz
#   THREADS (default 8); ONLY=native|node to run one side.
#   SEED_GRAPH=<002_depth_filter.gfa of an earlier run>: start both runs from that
#   SPAdes graph (Unicycler then skips SPAdes), to test the later stages quickly.
# Needs: TARGET=native and TARGET=node tools/unicycler/build.sh; tools/spades
# (native install $BUILD_ROOT/native-spades, dist-node/spades).
# Output: $BUILD_ROOT/test-unicycler/<name>-{native,node}{,.log}
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUILD_ROOT="${BUILD_ROOT:-$HOME/.cache/bioinfo-universal}"
NAME="${1:?usage: test-node.sh <name> [unicycler args]}"; shift
THREADS="${THREADS:-8}"
N="$BUILD_ROOT/native/unicycler"
SPADES="$BUILD_ROOT/native-spades/bin/spades.py"
WORK="$BUILD_ROOT/test-unicycler"
mkdir -p "$WORK"; cd "$WORK"
ARGS=("$@" -t "$THREADS")
# The same hash seed on both sides (set iteration order of strings).
export PYTHONHASHSEED=0
seed() { # out-dir
    mkdir -p "$1"
    [ -z "${SEED_GRAPH:-}" ] || cp "$SEED_GRAPH" "$1/002_depth_filter.gfa"
}

if [ "${ONLY:-native}" = native ]; then
    rm -rf "$NAME-native"; seed "$NAME-native"
    start=$(date +%s)
    PATH="$N/bin:$(dirname "$SPADES"):$PATH" "$BUILD_ROOT/unicycler-venv/bin/python" -W ignore \
        "$N/unicycler-runner.py" "${ARGS[@]}" -o "$NAME-native" > "$NAME-native.log" 2>&1 \
        || { tail -20 "$NAME-native.log"; exit 1; }
    echo "[test] native: $(( $(date +%s) - start )) s"
fi
if [ "${ONLY:-node}" = node ]; then
    rm -rf "$NAME-node"; seed "$NAME-node"
    start=$(date +%s)
    node "$HERE/run-node.mjs" "$SPADES" -- "${ARGS[@]}" -o "$NAME-node" > "$NAME-node.log" 2>&1 \
        || { grep -v '^async function' "$NAME-node.log" | tail -20 | cut -c1-300; exit 1; }
    echo "[test] node (Pyodide + WebAssembly): $(( $(date +%s) - start )) s"
    grep '^\[run-node\]' "$NAME-node.log" || true
fi
[ -z "${ONLY:-}" ] || exit 0

# Compare every graph and FASTA Unicycler wrote (the log differs in paths and times).
same=0; differ=0
while IFS= read -r f; do
    if cmp -s "$NAME-native/$f" "$NAME-node/$f"; then
        same=$((same + 1))
    else
        differ=$((differ + 1)); echo "[test] DIFFERS: $f"
    fi
done < <(cd "$NAME-native" && find . -type f \( -name '*.gfa' -o -name '*.fasta' \) | sort)
echo "[test] $same files identical, $differ differ"
grep -A3 '^Component' "$NAME-native/unicycler.log" | head -4 || true
python3 - "$NAME-native/assembly.fasta" <<'EOF'
import sys
for line in open(sys.argv[1]):
    if line.startswith('>'):
        print('[test]  ', line[1:].strip())
EOF
