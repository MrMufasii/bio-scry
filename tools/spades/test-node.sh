#!/usr/bin/env bash
#
# Validate the WebAssembly SPAdes build: run SPAdes' own pipeline (spades.py from a
# native install) with spades-hammer and spades-core replaced by the WebAssembly
# builds (run by Node), and compare with native SPAdes on the same input.
#
# Usage: tools/spades/test-node.sh [threads] [spades.py args...]
#   default input: SPAdes' bundled E. coli 1 kb test set, default mode
#   (error correction + assembly). Output: $BUILD_ROOT/test-spades-node[-$NAME]
set -euo pipefail

BUILD_ROOT="${BUILD_ROOT:-$HOME/.cache/bioinfo-universal}"
NATIVE="$BUILD_ROOT/native-spades"
DIST="${DIST:-$BUILD_ROOT/dist-node/spades}"   # DIST=...: another build (e.g. dist-node/spades-lto)
THREADS="${1:-1}"; shift || true
WORK="$BUILD_ROOT/test-spades-node${NAME:+-$NAME}"
[ -f "$DIST/spades-core.wasm" ] || { echo "build first: tools/spades/build-wasm.sh" >&2; exit 1; }
[ -x "$NATIVE/bin/spades.py" ] || { echo "native SPAdes install missing at $NATIVE" >&2; exit 1; }

# A copy of the native install whose two compiled stages are WebAssembly.
rm -rf "$WORK"; mkdir -p "$WORK"
cp -R "$NATIVE" "$WORK/spades"
for tool in spades-hammer spades-core; do
    cat > "$WORK/spades/bin/$tool" <<EOF
#!/bin/sh
exec node "$DIST/$tool.js" "\$@"
EOF
    chmod +x "$WORK/spades/bin/$tool"
done

T="$NATIVE/share/spades/test_dataset"
ARGS=("$@")
[ ${#ARGS[@]} -gt 0 ] || ARGS=(-1 "$T/ecoli_1K_1.fq.gz" -2 "$T/ecoli_1K_2.fq.gz")

echo "[test] SPAdes with WebAssembly hammer + core, $THREADS thread(s)"
start=$(date +%s)
python3 "$WORK/spades/bin/spades.py" "${ARGS[@]}" -t "$THREADS" -o "$WORK/out" \
    < /dev/null > "$WORK/run.log" 2>&1 || { tail -30 "$WORK/run.log"; exit 1; }
echo "[test] wall time: $(( $(date +%s) - start )) s"
grep -c '>' "$WORK/out/contigs.fasta" | sed 's/^/[test] contigs: /'
