#!/usr/bin/env bash
#
# Build Polypolish 0.7.1 (Rust; short-read polishing of long-read assemblies),
# natively (the reference) or as WebAssembly, from the same sources and the same
# locked crate versions (Cargo.lock).
#
# Route to WebAssembly: Rust's wasm32-unknown-emscripten target (rustup target add
# wasm32-unknown-emscripten), linked by emcc. Rust has no 64-bit Emscripten target,
# so this is a 32-bit build (4 GB limit): Polypolish peaks at about 1.1 GB on a
# 4.7 Mb genome with 42x of 2x150 bp reads. It is single-threaded, so no pthreads
# (its file I/O goes straight to the filesystem, without PROXY_TO_PTHREAD round trips).
#
# TARGET=native | node | web. Usage: tools/polish/build.sh
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUILD_ROOT="${BUILD_ROOT:-$HOME/.cache/bioinfo-universal}"
TARGET="${TARGET:-native}"
JOBS="${JOBS:-4}"
DL="$BUILD_ROOT/dl"
SRC="$BUILD_ROOT/src/polish"
WORK="$BUILD_ROOT/build-polish-$TARGET"
if [ "$TARGET" = native ]; then OUT="$BUILD_ROOT/native/polish"; else OUT="$BUILD_ROOT/dist-$TARGET/polish"; fi
NAME=polish
# shellcheck source=../common/toolchain.sh
source "$HERE/../common/toolchain.sh"

fetch https://github.com/rrwick/Polypolish/archive/refs/tags/v0.7.1.tar.gz polypolish-0.7.1.tar.gz
unpack polypolish-0.7.1.tar.gz polypolish-src
command -v cargo >/dev/null || die "cargo not found (https://rustup.rs)"

mkdir -p "$WORK"
cd "$SRC/polypolish-src"
if [ "$TARGET" = native ]; then
    cargo build --release --locked -j "$JOBS" --target-dir "$WORK/target" > "$WORK/build.log" 2>&1 \
        || { tail -30 "$WORK/build.log"; die "cargo build failed"; }
    cp "$WORK/target/release/polypolish" "$OUT/polypolish"
else
    rustup target list --installed | grep -qx wasm32-unknown-emscripten \
        || die "run: rustup target add wasm32-unknown-emscripten"
    L=(-O3 -sALLOW_MEMORY_GROWTH=1 -sMAXIMUM_MEMORY=4GB -sINITIAL_MEMORY=64MB -sSTACK_SIZE=8MB
       -sEXIT_RUNTIME=1 -sMALLOC=mimalloc)
    if [ "$TARGET" = node ]; then
        cp "$COMMON/node-stdin.js" "$WORK/"
        L+=(-sENVIRONMENT=node -sNODERAWFS=1 --pre-js "$WORK/node-stdin.js")
    else
        L+=(-sENVIRONMENT=web,worker -sMODULARIZE=1 -sEXPORT_ES6=1 -sINVOKE_RUN=0
            -sEXPORTED_RUNTIME_METHODS=callMain,FS,ENV -sFORCE_FILESYSTEM=1)
    fi
    RF=""
    for a in "${L[@]}"; do RF="$RF -C link-arg=$a"; done
    RUSTFLAGS="$RF" cargo build --release --locked -j "$JOBS" --target wasm32-unknown-emscripten \
        --target-dir "$WORK/target" > "$WORK/build.log" 2>&1 \
        || { tail -40 "$WORK/build.log"; die "cargo build failed"; }
    install_bin "$WORK/target/wasm32-unknown-emscripten/release/polypolish.js" polypolish
fi
say "done -> $OUT"
ls "$OUT"
