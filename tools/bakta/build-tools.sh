#!/usr/bin/env bash
#
# Build the external tools Bakta 1.12.0 runs, natively (the reference) or as
# WebAssembly (Emscripten), from the same sources:
#
#   aragorn   1.2.41  tmRNA                     (C, one file)
#   pilercr   1.06    CRISPR arrays             (C++)
#   cmscan    Infernal 1.1.5: rRNA, ncRNA       (C, Easel/HMMER inside)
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
TOOLS=("$@"); [ ${#TOOLS[@]} -gt 0 ] || TOOLS=(aragorn pilercr cmscan diamond)

say() { printf '\033[36m[bakta-tools %s]\033[0m %s\n' "$TARGET" "$*"; }
die() { printf '\033[31m[bakta-tools] ERROR:\033[0m %s\n' "$*" >&2; exit 1; }
mkdir -p "$DL" "$SRC" "$WORK" "$OUT"

fetch() { # url file
    [ -f "$DL/$2" ] || { say "downloading $2"; curl -fsSL -o "$DL/$2" "$1"; }
}
unpack() { # file dir [strip]
    [ -d "$SRC/$2" ] && return
    mkdir -p "$SRC/$2"; tar xzf "$DL/$1" -C "$SRC/$2" --strip-components="${3:-1}"
    for p in "$HERE"/patches/"$2"-*.patch; do
        [ -e "$p" ] || continue
        say "applying $(basename "$p")"; patch -p1 -s -d "$SRC/$2" < "$p"
    done
}

# --- toolchain -------------------------------------------------------------------------
if [ "$TARGET" = native ]; then
    CC=cc; CXX=c++; MAKE_="make"
    OPT="-O2"
    LINK=""
    EXE=""
else
    command -v emcc >/dev/null || die "emcc not found; run: source ~/.local/emsdk/emsdk_env.sh"
    CC=emcc; CXX=em++; MAKE_="emmake make"
    # Same choices as the Flye and SPAdes builds (64-bit memory, SIMD, threads,
    # native exceptions, mimalloc).
    EH="-fwasm-exceptions -sSUPPORT_LONGJMP=wasm"
    # x86intrin.h shim (Emscripten has the individual SSE headers only), copied to a
    # path without spaces for configure/CMake.
    SHIM="$BUILD_ROOT/bakta-shim"
    mkdir -p "$SHIM"; cp "$HERE/shim/"*.h "$SHIM/"
    OPT="-O2 -msimd128 -msse4.1 -pthread -sMEMORY64=1 $EH -I$SHIM"
    LINK="-O3 -pthread -sMEMORY64=1 $EH -sMALLOC=mimalloc -sALLOW_MEMORY_GROWTH=1 \
          -sMAXIMUM_MEMORY=16GB -sINITIAL_MEMORY=256MB -sSTACK_SIZE=8MB \
          -sDEFAULT_PTHREAD_STACK_SIZE=4MB -sPROXY_TO_PTHREAD=1 -sEXIT_RUNTIME=1 \
          -sPTHREAD_POOL_SIZE_STRICT=0 -sUSE_ZLIB=1"
    LINK_CONFIGURE="$LINK -sENVIRONMENT=node"  # configure's test programs must be runnable
    if [ "$TARGET" = node ]; then
        LINK="$LINK -sENVIRONMENT=node -sNODERAWFS=1"
    else
        LINK="$LINK -sENVIRONMENT=web,worker -sMODULARIZE=1 -sEXPORT_ES6=1 -sINVOKE_RUN=0 \
              -sEXPORTED_RUNTIME_METHODS=callMain,FS,ENV -sFORCE_FILESYSTEM=1"
    fi
    EXE=".js"
fi

# Name the loader <tool>.js and keep its self-references consistent (as for SPAdes).
install_bin() { # built-file name
    if [ "$TARGET" = native ]; then
        cp "$1" "$OUT/$2"
    else
        local base="${1%.js}"
        # configure-based builds name the loader without .js (e.g. src/cmscan)
        [ -f "$base" ] && cp "$base" "$base.js"   # refresh: must match this build's .wasm
        sed -e "s/new URL(\"$(basename "$base")\",/new URL(\"$2.js\",/g" \
            -e "s/new URL(\"$(basename "$base").wasm\"/new URL(\"$2.wasm\"/g" "$base.js" > "$OUT/$2.js"
        cp "$base.wasm" "$OUT/$2.wasm"
    fi
}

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

build_cmscan() {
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
    install_bin "$b/src/cmscan$EXE" cmscan
    cd - >/dev/null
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
            embuilder build sqlite3-mt --wasm64 >/dev/null  # threaded variant (shared memory)
            local sysroot; sysroot="$(em-config CACHE)/sysroot"
            emcmake cmake "$SRC/diamond" -DCMAKE_BUILD_TYPE=Release \
                -DSQLite3_INCLUDE_DIR="$sysroot/include" \
                -DSQLite3_LIBRARY="$sysroot/lib/wasm64-emscripten/libsqlite3-mt.a" \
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
