#!/usr/bin/env bash
#
# Build SPAdes' assembly binaries as 64-bit WebAssembly with Emscripten.
#
#   spades-hammer   read error correction
#   spades-core     de Bruijn graph assembly (run once per k)
#
# Source: upstream SPAdes 4.3.0-dev (commit 67ab1c76), the same commit as
# MrMufasii/SPAdes-for-Windows. That port's patch is mostly Windows-specific
# (wide-character paths, LLVM-support Win32 backend, MapViewOfFile); under
# Memory64 Emscripten behaves like 64-bit Linux, so upstream builds as is.
#
# Threads: OPENMP=1 (default) compiles with -fopenmp; Emscripten builds LLVM's
# OpenMP runtime (libomp, Wasm64-capable) as a system library on pthreads, so
# SPAdes' OpenMP code runs unchanged. OPENMP=0 uses SPAdes' own single-threaded
# fallback (common/utils/parallel/openmp_wrapper.h).
#
# TARGET=node (default, NODERAWFS, for validation) or TARGET=web.
# Usage: tools/spades/build-wasm.sh       (needs emsdk activated)
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUILD_ROOT="${BUILD_ROOT:-$HOME/.cache/bioinfo-universal}"
TARGET="${TARGET:-node}"
JOBS="${JOBS:-12}"
COMMIT="67ab1c76"
SRC="$BUILD_ROOT/src/spades"
BUILD="$BUILD_ROOT/wasm-spades-$TARGET"
OUT="$BUILD_ROOT/dist-$TARGET/spades"
TARGETS="${TARGETS:-spades-hammer spades-core}"
OPENMP="${OPENMP:-1}"
[ "$OPENMP" = 1 ] || BUILD="$BUILD-noomp"
[ "$OPENMP" = 1 ] || OUT="$OUT-noomp"
# VARIANT=name OPT_EXTRA="flags": a build with extra compile+link flags in its own
# build and output directories (for comparisons, e.g. OPT_EXTRA=-flto).
if [ -n "${VARIANT:-}" ]; then BUILD="$BUILD-$VARIANT"; OUT="$OUT-$VARIANT"; fi

say() { printf '\033[36m[spades-wasm]\033[0m %s\n' "$*"; }
die() { printf '\033[31m[spades-wasm] ERROR:\033[0m %s\n' "$*" >&2; exit 1; }
command -v emcc >/dev/null || die "emcc not found; run: source ~/.local/emsdk/emsdk_env.sh"

# --- 1. source ------------------------------------------------------------------------
if [ ! -f "$SRC/VERSION" ]; then
    mkdir -p "$BUILD_ROOT/dl" "$SRC"
    say "downloading SPAdes $COMMIT"
    curl -fsSL -o "$BUILD_ROOT/dl/spades-$COMMIT.tar.gz" "https://github.com/ablab/spades/archive/$COMMIT.tar.gz"
    tar xzf "$BUILD_ROOT/dl/spades-$COMMIT.tar.gz" -C "$SRC" --strip-components=1
fi
for p in "$HERE"/patches/*.patch; do
    [ -e "$p" ] || continue
    marker="$SRC/.applied-$(basename "$p")"
    [ -e "$marker" ] && continue
    say "applying $(basename "$p")"
    patch -p1 -s -d "$SRC" < "$p"
    touch "$marker"
done

# --- 2. flags (same choices as the Flye build; see tools/flye/build-wasm.sh) ---------------
# POSIX header shims (execinfo.h stubs), copied to a path without spaces for CMake.
SHIM="$BUILD_ROOT/spades-shim"
mkdir -p "$SHIM"; cp "$HERE/shim/"*.h "$HERE/shim/"*.c "$SHIM/"
EH="-fwasm-exceptions -sSUPPORT_LONGJMP=wasm"
# XXH_VECTOR=1 (SSE2): xxHash would otherwise pick its NEON path via Emscripten's
# arm_neon.h compat header, which breaks inside xxhash.h. All xxHash code paths
# give identical hashes.
# BOOST_MATH_PROMOTE_DOUBLE_POLICY=false: Boost.Math computes double functions in
# long double, which is 128-bit software floating point in wasm (on arm64 macOS it
# is double, so native already computes in double): the coverage model fit of every
# spades-core run took 10-20 s instead of 0.3 s. Results unchanged.
OPT="-O3 -DNDEBUG -msimd128 -msse4.1 -pthread -sMEMORY64=1 -sUSE_ZLIB=1 -sUSE_BZIP2=1 $EH -I$SHIM -DXXH_VECTOR=1 -DBOOST_MATH_PROMOTE_DOUBLE_POLICY=false -Wno-pragma-clang-attribute"
OMP=""
[ "$OPENMP" = 1 ] && OMP="-fopenmp"
# -flto (compile and link): V8 inlines only a few wasm calls per function, so small
# helpers defined in other source files stayed real calls inside hot loops; LTO
# inlines them at build time (spades-hammer 72 -> 67 s, same output).
OPT="$OPT $OMP -flto${OPT_EXTRA:+ $OPT_EXTRA}"
# Emscripten's libomp default locks (queuing/futex) break under contention:
# `omp critical` admits two threads, then deadlocks. Default to the ticket lock.
LOCKFIX=""
if [ "$OPENMP" = 1 ]; then
    LOCKFIX="$SHIM/kmp-lock-default.o"
    emcc -O2 -pthread -sMEMORY64=1 -c "$SHIM/kmp-lock-default.c" -o "$LOCKFIX"
fi
# Large stdio buffers (tools/common/stdio-buffers.c), as in the other tools.
# shellcheck source=../common/stdio-lib.sh
. "$HERE/../common/stdio-lib.sh" "$SHIM"
LINK="-O3 -flto $STDIO_LINK $OMP $LOCKFIX -pthread -sMEMORY64=1 -sUSE_ZLIB=1 -sUSE_BZIP2=1 $EH -sMALLOC=mimalloc \
      -sALLOW_MEMORY_GROWTH=1 -sMAXIMUM_MEMORY=16GB -sINITIAL_MEMORY=256MB \
      -sSTACK_SIZE=16MB -sDEFAULT_PTHREAD_STACK_SIZE=8MB \
      -sPROXY_TO_PTHREAD=1 -sEXIT_RUNTIME=1 -sPTHREAD_POOL_SIZE_STRICT=0"
# LINK_EXTRA: more link flags, e.g. --profiling-funcs for a profile with function names
LINK="$LINK ${LINK_EXTRA:-}${OPT_EXTRA:+ $OPT_EXTRA}"
if [ "$TARGET" = node ]; then
    LINK="$LINK -sENVIRONMENT=node -sNODERAWFS=1"
else
    LINK="$LINK -sENVIRONMENT=web,worker -sMODULARIZE=1 -sEXPORT_ES6=1 -sINVOKE_RUN=0 \
          -sEXPORTED_RUNTIME_METHODS=callMain,FS,ENV -sFORCE_FILESYSTEM=1"
fi

# HMMER/Easel: both their SSE and NEON compile probes pass under Emscripten (SSE is
# emulated, NEON via a compat header that breaks inside extern "C"); force SSE.

# Emscripten's bzip2 port, for SPAdes' find_package(BZip2)
embuilder build bzip2 --wasm64 >/dev/null
SYSROOT="$(em-config CACHE)/sysroot"
BZ_LIB="$SYSROOT/lib/wasm64-emscripten/libbz2.a"
[ -f "$BZ_LIB" ] || die "bzip2 port not found at $BZ_LIB"

# --- 3. configure + build -------------------------------------------------------------------
mkdir -p "$BUILD" "$OUT"
cd "$BUILD"
# reconfigure when the flags change (they are stored in the CMake cache)
FLAGS_ID="$(printf %s "$OPT|$LINK" | shasum | cut -c1-12)"
if [ ! -f CMakeCache.txt ] || [ "$(cat .flags-id 2>/dev/null)" != "$FLAGS_ID" ]; then
    rm -f CMakeCache.txt
    say "configuring ($TARGET)"
    emcmake cmake "$SRC/src" \
        -DCMAKE_BUILD_TYPE=Release \
        -DCMAKE_C_FLAGS="$OPT" -DCMAKE_CXX_FLAGS="$OPT" \
        -DCMAKE_EXE_LINKER_FLAGS="$LINK" \
        -DSPADES_USE_MIMALLOC=OFF -DSPADES_USE_JEMALLOC=OFF -DSPADES_USE_TCMALLOC=OFF \
        -DOpenMP_FOUND=OFF -DCMAKE_DISABLE_FIND_PACKAGE_OpenMP=ON \
        -DBZIP2_INCLUDE_DIR="$SYSROOT/include" -DBZIP2_LIBRARIES="$BZ_LIB" \
        -DBoost_INCLUDE_DIR="$SRC/ext/include" -DCMAKE_FIND_ROOT_PATH_MODE_INCLUDE=BOTH \
        -DeslENABLE_NEON=OFF -DeslHAVE_NEON_AARCH64=OFF \
        -DCMAKE_DISABLE_FIND_PACKAGE_Readline=ON -DCMAKE_DISABLE_FIND_PACKAGE_Curses=ON \
        > configure.log 2>&1 || { tail -30 configure.log; die "configure failed"; }
    echo "$FLAGS_ID" > .flags-id
fi
say "building: $TARGETS"
emmake make -j "$JOBS" $TARGETS > build.log 2>&1 || { grep -E "error" build.log | head -20; die "build failed (see $BUILD/build.log)"; }

for t in $TARGETS; do
    bin="$(find "$BUILD/bin" -maxdepth 1 -name "$t" -o -maxdepth 1 -name "$t.js" | head -1)"
    [ -n "$bin" ] || die "no output for $t"
    # name the loader <tool>.js and keep its self-references (wasm, pthread workers) consistent
    sed -e "s/new URL(\"$t\",/new URL(\"$t.js\",/g" "$bin" > "$OUT/$t.js"
    cp "$BUILD/bin/$t.wasm" "$OUT/$t.wasm"
done
say "done -> $OUT"
ls -la "$OUT"
