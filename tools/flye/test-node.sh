#!/usr/bin/env bash
#
# Validate the WebAssembly Flye build: run Flye's own Python driver, but with
# flye-modules / flye-minimap2 / flye-samtools resolved to the .wasm builds
# (executed by Node), on Flye's bundled E. coli 500 kb test set. Compare the
# result with a native run of the same source.
#
# Usage: tools/flye/test-node.sh [threads]
#   READS=file.fastq.gz READ_TYPE=--nano-hq GENOME_SIZE= NAME=real tools/flye/test-node.sh 8
#   (defaults: Flye's bundled E. coli 500 kb PacBio test set)
set -euo pipefail

BUILD_ROOT="${BUILD_ROOT:-$HOME/.cache/bioinfo-universal}"
DIST="$BUILD_ROOT/dist-node/flye"
THREADS="${1:-8}"
WORK="$BUILD_ROOT/test-node${NAME:+-$NAME}"
[ -f "$DIST/flye-modules.wasm" ] || { echo "build first: tools/flye/build-wasm.sh" >&2; exit 1; }

rm -rf "$WORK"; mkdir -p "$WORK/bin"
for tool in flye-modules flye-minimap2 flye-samtools; do
    # Emscripten's NODERAWFS hits EAGAIN on non-blocking pipes, and Flye pipes
    # minimap2 into samtools. Buffer stdin/stdout through temp files instead.
    # (Test harness only: the browser driver passes files, never pipes.)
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

READS="${READS:-$DIST/flye/tests/data/ecoli_500kb_reads.fastq.gz}"
READ_TYPE="${READ_TYPE:---pacbio-raw}"
GENOME_SIZE="${GENOME_SIZE-500k}"
EXTRA=()
[ -n "$GENOME_SIZE" ] && EXTRA+=(-g "$GENOME_SIZE")
echo "[test] running Flye (WebAssembly tools, $THREADS threads)"
start=$(date +%s)
PATH="$WORK/bin:$PATH" PYTHONPATH="$DIST" \
    python3 -c "import sys; from flye.main import main; sys.exit(main())" \
    "$READ_TYPE" "$READS" ${EXTRA[@]+"${EXTRA[@]}"} -o "$WORK/out" -t "$THREADS" < /dev/null > "$WORK/run.log" 2>&1
end=$(date +%s)
echo "[test] wall time: $((end - start)) s"
grep -A7 "Assembly statistics" "$WORK/out/flye.log"
