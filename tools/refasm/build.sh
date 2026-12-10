#!/usr/bin/env bash
#
# Build the programs "Reference-guided assembly" adds, natively (the reference) or
# as WebAssembly, from the same sources:
#
#   minimap2 2.30   long-read mapping and contig-to-reference alignment (standalone,
#                   current; tools/flye has Flye's bundled 2.24 as 64-bit WebAssembly)
#   refasm-depth    ours (C): turns `samtools depth` text into the depth profile and
#                   per-sequence totals
#
# Everything else the workflow runs is built elsewhere or not compiled:
#   bwa 0.7.18, samtools 1.25   tools/snippy
#   Perl (the consensus driver) tools/perl
#   RagTag 2.1.0 (Python)       tools/refasm/setup.sh
#
# Both are 32-bit WebAssembly (faster, see toolchain.sh): minimap2 needs well under
# 4 GB for bacterial genomes (0.8 GB for 46,000 nanopore reads on E. coli) and keeps
# its sizes in 64-bit types; refasm-depth holds a few kilobytes.
#
# TARGET=native | node | web. Usage: tools/refasm/build.sh [minimap2] [refasm-depth]
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUILD_ROOT="${BUILD_ROOT:-$HOME/.cache/bioinfo-universal}"
TARGET="${TARGET:-native}"
JOBS="${JOBS:-4}"
DL="$BUILD_ROOT/dl"
SRC="$BUILD_ROOT/src/refasm"
WORK="$BUILD_ROOT/build-refasm-$TARGET"
if [ "$TARGET" = native ]; then OUT="$BUILD_ROOT/native/refasm"; else OUT="$BUILD_ROOT/dist-$TARGET/refasm"; fi
NAME=refasm
TOOLS=("$@"); [ ${#TOOLS[@]} -gt 0 ] || TOOLS=(minimap2 refasm-depth)
WASM_MEM32_TOOLS="minimap2 refasm-depth"
# shellcheck source=../common/toolchain.sh
source "$HERE/../common/toolchain.sh"
# Initial WebAssembly memory 32 MB instead of the toolchain's 256 MB (it grows as
# needed, as before): on Windows a module's initial memory is committed when it
# starts, used or not, and Variants runs up to 14 of these tools at once.
[ "$TARGET" = native ] || LINK="$LINK -sINITIAL_MEMORY=32MB"

build_minimap2() {
    fetch https://github.com/lh3/minimap2/releases/download/v2.30/minimap2-2.30.tar.bz2 minimap2-2.30.tar.bz2
    echo "f21b5fc2f8fcd02b88bf0ab9a76ad968d59dc67ac384af31ab074393d9e2c1f0  $DL/minimap2-2.30.tar.bz2" \
        | shasum -a 256 -c - > /dev/null || die "minimap2 archive: checksum mismatch"
    unpack minimap2-2.30.tar.bz2 minimap2
    say "building minimap2 2.30"
    rm -rf "$WORK/minimap2"; cp -R "$SRC/minimap2" "$WORK/minimap2"; cd "$WORK/minimap2"
    if [ "$TARGET" = native ]; then
        # NEON kernels on Apple silicon (through sse2neon), SSE elsewhere
        local arch=""
        case "$(uname -m)" in arm64|aarch64) arch="aarch64=1" ;; esac
        # shellcheck disable=SC2086
        make -j "$JOBS" $arch CFLAGS="$OPT -Wall -Wno-unused-function" minimap2 > "$WORK/minimap2.log" 2>&1 \
            || { tail -20 "$WORK/minimap2.log"; die "minimap2 build failed"; }
    else
        # sse2only selects the non-dispatching ksw2 kernels; with -msse4.1 they compile
        # to their SSE4.1 paths (no x86 cpuid dispatch, which WebAssembly cannot do)
        emmake make -j "$JOBS" sse2only=1 CC=emcc AR=emar CFLAGS="$OPT -Wall -Wno-unused-function" \
            LIBS="-lm -pthread" main.o libminimap2.a > "$WORK/minimap2.log" 2>&1 \
            || { tail -20 "$WORK/minimap2.log"; die "minimap2 build failed"; }
        # dlmalloc, not the toolchain's mimalloc: minimap2 frees in other threads what
        # its reader thread allocated, and mimalloc's per-thread heaps then hold far more
        # (peak 1.28 GB vs 0.93 GB with dlmalloc on the ERR14686261 ONT test, native 0.67;
        # same time, same SAM). The last -sMALLOC wins.
        # shellcheck disable=SC2086
        emcc $OPT main.o -o "minimap2$EXE" libminimap2.a -lm $LINK -sMALLOC=dlmalloc
    fi
    install_bin "$WORK/minimap2/minimap2$EXE" minimap2
}

build_refasm_depth() {
    say "building refasm-depth"
    # shellcheck disable=SC2086
    $CC $OPT -O2 -Wall "$HERE/refasm-depth.c" -o "$WORK/refasm-depth$EXE" $LINK
    install_bin "$WORK/refasm-depth$EXE" refasm-depth
}

for t in "${TOOLS[@]}"; do "build_${t//-/_}"; done
say "done -> $OUT"
ls "$OUT"
