#!/usr/bin/env bash
#
# zstd 1.5.7's decompressor as a small WebAssembly module for the web app's
# database installer (web/js/engine/zstd.js): databases that compress far better
# with zstd --long than with gzip (MOB-suite's plasmid BLAST and Mash databases:
# 0.6 GB -> 0.28 GB) are served as .zst and decompressed while saved.
#
# Output: $BUILD_ROOT/dist-web/zstd/zstd-stream.{js,wasm} (ES module, web + Node)
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUILD_ROOT="${BUILD_ROOT:-$HOME/.cache/bioinfo-universal}"
DL="$BUILD_ROOT/dl"
SRC="$BUILD_ROOT/src/zstd-1.5.7"
OUT="$BUILD_ROOT/dist-web/zstd"
command -v emcc >/dev/null || { echo "emcc not found; run: source ~/.local/emsdk/emsdk_env.sh" >&2; exit 1; }
mkdir -p "$DL" "$OUT"
[ -f "$DL/zstd-1.5.7.tar.gz" ] || curl -fsSL -o "$DL/zstd-1.5.7.tar.gz" \
    https://github.com/facebook/zstd/releases/download/v1.5.7/zstd-1.5.7.tar.gz
[ -d "$SRC" ] || { mkdir -p "$SRC"; tar xzf "$DL/zstd-1.5.7.tar.gz" -C "$SRC" --strip-components=1; }

L="$SRC/lib"
# Decompression only (no legacy formats, no dictionary builder), single-threaded.
emcc -O3 -DZSTD_LEGACY_SUPPORT=0 -DZSTD_DISABLE_ASM -I"$L" -I"$L/common" \
    "$HERE/zstd-stream.c" "$L"/common/*.c "$L"/decompress/*.c \
    -sMODULARIZE=1 -sEXPORT_ES6=1 -sENVIRONMENT=web,worker,node -sALLOW_MEMORY_GROWTH=1 \
    -sMAXIMUM_MEMORY=4GB -sEXPORTED_FUNCTIONS=_malloc,_free -sEXPORTED_RUNTIME_METHODS=HEAPU8,UTF8ToString \
    -o "$OUT/zstd-stream.js"
ls -la "$OUT"
