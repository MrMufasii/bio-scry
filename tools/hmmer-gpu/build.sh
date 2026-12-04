#!/usr/bin/env bash
#
# msvharness (the CPU side of the WebGPU MSV filter trial), linked against the HMMER
# 3.4 / Easel libraries of the Infernal 1.1.5 build in tools/bakta (run
# TARGET=... tools/bakta/build-tools.sh cmscan first).
#
# TARGET=native (NEON) | node (WebAssembly, SSE4.1 kernels on SIMD128, threads)
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUILD_ROOT="${BUILD_ROOT:-$HOME/.cache/bioinfo-universal}"
TARGET="${TARGET:-native}"
JOBS="${JOBS:-4}"
DL="$BUILD_ROOT/dl"
SRC="$BUILD_ROOT/src/bakta-tools"
WORK="$BUILD_ROOT/build-hmmer-gpu"
OUT="$WORK/$TARGET"
NAME=hmmer-gpu
# shellcheck source=../common/toolchain.sh
source "$HERE/../common/toolchain.sh"

B="$BUILD_ROOT/build-bakta-$TARGET/infernal"
[ -f "$B/hmmer/src/libhmmer.a" ] || die "no HMMER build in $B (TARGET=$TARGET tools/bakta/build-tools.sh cmscan)"
if [ "$TARGET" = native ]; then IMPL=impl_neon; else IMPL=impl_sse; fi
say "building msvharness"
# shellcheck disable=SC2086
$CC $OPT -o "$OUT/msvharness$EXE" "$HERE/msvharness.c" \
    -I"$B/hmmer/src" -I"$SRC/infernal/hmmer/src" -I"$SRC/infernal/hmmer/src/$IMPL" -I"$B/easel" -I"$SRC/infernal/easel" \
    "$B/hmmer/src/libhmmer.a" "$B/easel/libeasel.a" $LINK -lm
if [ "$TARGET" = native ]; then ln -sf "$OUT/msvharness" "$WORK/msvharness"; fi
say "done: $OUT/msvharness$EXE"
