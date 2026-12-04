#!/usr/bin/env bash
#
# Build the external tools Bakta 1.12.0 runs, natively (the reference) or as
# WebAssembly (Emscripten), from the same sources:
#
#   aragorn   1.2.41  tmRNA                     (C, one file)
#   pilercr   1.06    CRISPR arrays             (C++)
#   cmscan    Infernal 1.1.5: rRNA, ncRNA       (C, Easel/HMMER inside; also cmsearch)
#   hmmsearch HMMER 3.4 (in Infernal)           (AMRFinderPlus; 32-bit WebAssembly)
#   diamond   2.1.24  protein homology search   (C++)
#
# TARGET=native | node (NODERAWFS, for validation) | web (ES module, for the site)
# Usage: tools/bakta/build-tools.sh [tool...]      (WebAssembly targets need emsdk)
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUILD_ROOT="${BUILD_ROOT:-$HOME/.cache/bioinfo-universal}"
TARGET="${TARGET:-native}"
JOBS="${JOBS:-12}"
DL="$BUILD_ROOT/dl"
SRC="$BUILD_ROOT/src/bakta-tools"
WORK="$BUILD_ROOT/build-bakta-$TARGET"
if [ "$TARGET" = native ]; then OUT="$BUILD_ROOT/native/bakta-tools"; else OUT="$BUILD_ROOT/dist-$TARGET/bakta"; fi
TOOLS=("$@"); [ ${#TOOLS[@]} -gt 0 ] || TOOLS=(aragorn pilercr cmscan hmmsearch diamond)

NAME=bakta-tools
# 32-bit WebAssembly (faster; see toolchain.sh): hmmsearch (small searches, ~25% faster),
# from its own Infernal build. cmscan (4.1 GB natively with 8 threads on E. coli) and
# DIAMOND (2.7 GB) stay 64-bit.
WASM_MEM32_TOOLS="hmmsearch"
# shellcheck source=../common/toolchain.sh
source "$HERE/../common/toolchain.sh"

build_aragorn() {
    fetch http://www.ansikte.se/ARAGORN/Downloads/aragorn1.2.41.c aragorn1.2.41.c
    mkdir -p "$WORK/aragorn"
    $CC $OPT "$DL/aragorn1.2.41.c" -o "$WORK/aragorn/aragorn$EXE" $LINK -lm
    install_bin "$WORK/aragorn/aragorn$EXE" aragorn
}

build_pilercr() {
    fetch https://www.drive5.com/pilercr/pilercr1.06.tar.gz pilercr1.06.tar.gz
    unpack pilercr1.06.tar.gz pilercr 2 # ./pilercr1.06/...
    mkdir -p "$WORK/pilercr"
    # shellcheck disable=SC2046
    # Emscripten defines `unix` but not `linux`, so both the unix and the generic
    # "other" memory-statistics files would compile; keep the generic one.
    $CXX $OPT -w -std=gnu++98 -DNDEBUG $(ls "$SRC"/pilercr/*.cpp | grep -v utils_unix) -o "$WORK/pilercr/pilercr$EXE" $LINK
    install_bin "$WORK/pilercr/pilercr$EXE" pilercr
}

build_infernal() { # configure and make Infernal (with its HMMER) in $WORK/infernal
    fetch http://eddylab.org/infernal/infernal-1.1.5.tar.gz infernal-1.1.5.tar.gz
    unpack infernal-1.1.5.tar.gz infernal
    local b="$WORK/infernal"
    mkdir -p "$b"; cd "$b"
    if [ ! -f Makefile ]; then
        say "configuring Infernal"
        if [ "$TARGET" = native ]; then
            "$SRC/infernal/configure" --enable-threads > configure.log 2>&1 || die "configure failed ($b)"
        else
            # SSE4.1 kernels via WebAssembly SIMD (as for HMMER inside SPAdes);
            # cross-compiling, so the run-time probes are answered here.
            CFLAGS="$OPT" LDFLAGS="$LINK_CONFIGURE" emconfigure "$SRC/infernal/configure" \
                --host=x86_64-pc-linux-gnu --enable-threads --enable-sse --disable-vmx --disable-neon \
                > configure.log 2>&1 || { tail -20 configure.log; die "configure failed ($b)"; }
        fi
    fi
    if [ "$TARGET" = native ]; then
        $MAKE_ -j "$JOBS" > build.log 2>&1 || { grep -E "error" build.log | head; die "Infernal build failed ($b/build.log)"; }
    else
        # the real link flags (node or web) replace configure's at build time
        $MAKE_ -j "$JOBS" LDFLAGS="$LINK" > build.log 2>&1 || { grep -E "error" build.log | head; die "Infernal build failed ($b/build.log)"; }
    fi
    cd - >/dev/null
}

build_cmscan() {
    build_infernal
    local b="$WORK/infernal"
    install_bin "$b/src/cmscan$EXE" cmscan
    install_bin "$b/src/cmsearch$EXE" cmsearch   # for tRNAscan-SE
}

build_hmmsearch() { # for AMRFinderPlus (HMMER 3.4)
    build_infernal
    install_bin "$WORK/infernal/hmmer/src/hmmsearch$EXE" hmmsearch
}

build_diamond() {
    fetch https://github.com/bbuchfink/diamond/archive/refs/tags/v2.1.24.tar.gz diamond-2.1.24.tar.gz
    unpack diamond-2.1.24.tar.gz diamond
    local b="$WORK/diamond"
    mkdir -p "$b"; cd "$b"
    if [ ! -f CMakeCache.txt ]; then
        say "configuring DIAMOND"
        if [ "$TARGET" = native ]; then
            cmake "$SRC/diamond" -DCMAKE_BUILD_TYPE=Release > configure.log 2>&1 || die "configure failed ($b)"
        else
            embuilder build sqlite3-mt $EMBUILDER_ARCH >/dev/null  # threaded variant (shared memory)
            local sysroot; sysroot="$(em-config CACHE)/sysroot"
            emcmake cmake "$SRC/diamond" -DCMAKE_BUILD_TYPE=Release \
                -DSQLite3_INCLUDE_DIR="$sysroot/include" \
                -DSQLite3_LIBRARY="$sysroot/lib/$WASM_LIBDIR/libsqlite3-mt.a" \
                -DCMAKE_C_FLAGS="$OPT" -DCMAKE_CXX_FLAGS="$OPT" -DCMAKE_EXE_LINKER_FLAGS="$LINK" \
                -DX86=OFF -DARM=OFF -DWITH_ZSTD=OFF \
                > configure.log 2>&1 || { tail -20 configure.log; die "configure failed ($b)"; }
        fi
    fi
    $MAKE_ -j "$JOBS" diamond > build.log 2>&1 || { grep -E "error" build.log | head -20; die "DIAMOND build failed ($b/build.log)"; }
    install_bin "$b/diamond$EXE" diamond
    cd - >/dev/null
}

for t in "${TOOLS[@]}"; do
    say "building $t"
    "build_$t"
done
say "done -> $OUT"
ls -la "$OUT"
