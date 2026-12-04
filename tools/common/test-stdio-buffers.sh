#!/usr/bin/env bash
# Check tools/common/stdio-buffers.c: the same random seek/read/write program
# (test-stdio-buffers.c) natively and in WebAssembly (Node, NODERAWFS) with the
# library linked as the tools link it; both must read the same bytes.
# Usage: tools/common/test-stdio-buffers.sh [file]   (default: a 3 MB generated file)
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUILD_ROOT="${BUILD_ROOT:-$HOME/.cache/bioinfo-universal}"
WORK="$BUILD_ROOT/test-stdio-buffers"
rm -rf "$WORK"; mkdir -p "$WORK"
FILE="${1:-$WORK/data.txt}"
[ -n "${1:-}" ] || python3 -c "
import random; random.seed(3)
with open('$FILE', 'w') as f:
    for i in range(60000): f.write(''.join(random.choice('ACGT') for _ in range(random.randint(0, 100))) + '\n')"
. "$HERE/stdio-lib.sh" "$WORK/lib"
cc -O2 "$HERE/test-stdio-buffers.c" -o "$WORK/native"
emcc -O2 -pthread -sMEMORY64=1 "$HERE/test-stdio-buffers.c" -o "$WORK/wasm.js" $STDIO_LINK \
    -sALLOW_MEMORY_GROWTH=1 -sMAXIMUM_MEMORY=4GB -sPROXY_TO_PTHREAD=1 -sEXIT_RUNTIME=1 \
    -sENVIRONMENT=node -sNODERAWFS=1
a="$("$WORK/native" "$FILE" "$WORK/scratch-native")"
b="$(node "$WORK/wasm.js" "$FILE" "$WORK/scratch-wasm")"
echo "[test] native: $a; wasm: $b"
[ "$a" = "$b" ] && cmp "$WORK/scratch-native" "$WORK/scratch-wasm" && echo "[test] identical"
