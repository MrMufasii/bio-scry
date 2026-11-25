#!/usr/bin/env bash
#
# Build Raven 1.8.3 (long-read assembler), natively (the reference) or as
# WebAssembly, from the same sources. Its libraries (bioparser, cereal, racon and
# racon's own: spoa, ram, edlib, thread_pool, biosoup) come through CMake
# FetchContent, downloaded once into $SRC/deps and shared by every target.
#
# TARGET=native | node | web. Usage: tools/raven/build.sh
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUILD_ROOT="${BUILD_ROOT:-$HOME/.cache/bioinfo-universal}"
TARGET="${TARGET:-native}"
JOBS="${JOBS:-12}"
DL="$BUILD_ROOT/dl"
SRC="$BUILD_ROOT/src/raven"
WORK="$BUILD_ROOT/build-raven-$TARGET"
if [ "$TARGET" = native ]; then OUT="$BUILD_ROOT/native/raven"; else OUT="$BUILD_ROOT/dist-$TARGET/raven"; fi
NAME=raven
# shellcheck source=../common/toolchain.sh
source "$HERE/../common/toolchain.sh"

fetch https://github.com/lbcb-sci/raven/archive/refs/tags/1.8.3.tar.gz raven-1.8.3.tar.gz
unpack raven-1.8.3.tar.gz raven-src
mkdir -p "$SRC/deps"

rm -rf "$WORK"; mkdir -p "$WORK"; cd "$WORK"
# -ffp-contract=off: no fused multiply-adds natively either (WebAssembly has none).
FLAGS="$OPT -ffp-contract=off"
# compat.h: std::result_of and headers that Emscripten's libc++ no longer provides
[ "$TARGET" = native ] || { cp "$HERE/compat.h" "$SHIM/raven-compat.h"; FLAGS="$FLAGS -include $SHIM/raven-compat.h"; }
# spoa (racon's POA, for polishing): its SSE4.1 engine through SIMDe on both sides,
# rather than -march=native (x86 only; arm64 would fall back to the scalar engine),
# so native and WebAssembly run the same alignment code.
SPOA=(-Dspoa_optimize_for_native=OFF -Dspoa_use_simde=ON)
if [ "$TARGET" = native ]; then
    cmake "$SRC/raven-src" -DCMAKE_BUILD_TYPE=Release -DRAVEN_BUILD_EXE=ON -DCMAKE_POLICY_VERSION_MINIMUM=3.5 -Wno-dev \
        -DFETCHCONTENT_BASE_DIR="$SRC/deps" -DCMAKE_CXX_FLAGS="$FLAGS" -DCMAKE_C_FLAGS="$FLAGS" "${SPOA[@]}" \
        > cmake.log 2>&1 || { tail -30 cmake.log; die "cmake failed"; }
    make -j "$JOBS" raven_exe > build.log 2>&1 || { grep -E "error" build.log | head -20; die "build failed"; }
    find . -name raven -type f -perm +111 | head -1 | xargs -I{} cp {} "$OUT/raven"
else
    # shellcheck disable=SC2086
    emcmake cmake "$SRC/raven-src" -DCMAKE_BUILD_TYPE=Release -DRAVEN_BUILD_EXE=ON -DCMAKE_POLICY_VERSION_MINIMUM=3.5 -Wno-dev \
        -DFETCHCONTENT_BASE_DIR="$SRC/deps" -DCMAKE_CXX_FLAGS="$FLAGS" -DCMAKE_C_FLAGS="$FLAGS" "${SPOA[@]}" \
        -DCMAKE_EXE_LINKER_FLAGS="$LINK" > cmake.log 2>&1 || { tail -30 cmake.log; die "cmake failed"; }
    emmake make -j "$JOBS" raven_exe > build.log 2>&1 || { grep -E "error" build.log | head -20; die "build failed"; }
    exe=$(find . -name "raven*.js" | head -1)
    install_bin "$exe" raven
fi
say "done -> $OUT"
ls "$OUT"
