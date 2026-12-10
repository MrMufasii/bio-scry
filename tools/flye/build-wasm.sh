#!/usr/bin/env bash
#
# Build Flye's native components as WebAssembly with Emscripten.
#
#   flye-modules.js/.wasm   the C++ assembler core (assemble/repeat/contigger/polisher)
#   flye-minimap2.js/.wasm  vendored minimap2 2.24
#   flye-samtools.js/.wasm  vendored samtools/htslib 1.9
#
# Source: upstream Flye 2.9.6 (commit 886b8c1) + the portability patch from
# MrMufasii/Flye-for-Windows (persistent thread pool, thread-safe logger, fixed
# BFContainer iterator, LLP64 literal fix). The pool fix matters for the web:
# Emscripten threads are Web Workers, which are expensive to spawn.
#
# TARGET=node (default) builds with NODERAWFS so the tools read/write the real
# filesystem; used to validate against native Flye. TARGET=web builds browser
# modules (MEMFS/WORKERFS, files passed in by the JS driver).
#
# Usage: tools/flye/build-wasm.sh            (needs emsdk activated)
#        TARGET=web tools/flye/build-wasm.sh
#
# Build trees live in $BUILD_ROOT (default ~/.cache/bioinfo-universal) because
# Flye's Makefiles break on paths containing spaces.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUILD_ROOT="${BUILD_ROOT:-$HOME/.cache/bioinfo-universal}"
TARGET="${TARGET:-node}"
JOBS="${JOBS:-8}"
FLYE_COMMIT="886b8c1"
SRC="$BUILD_ROOT/wasm-$TARGET/flye"
OUT="${OUT:-$BUILD_ROOT/dist-$TARGET/flye}"

say() { printf '\033[36m[flye-wasm]\033[0m %s\n' "$*"; }
die() { printf '\033[31m[flye-wasm] ERROR:\033[0m %s\n' "$*" >&2; exit 1; }
command -v emcc >/dev/null || die "emcc not found; run: source ~/.local/emsdk/emsdk_env.sh"

# --- 1. pristine source + patch ------------------------------------------------
TARBALL="$BUILD_ROOT/dl/flye-$FLYE_COMMIT.tar.gz"
if [ ! -f "$TARBALL" ]; then
    mkdir -p "$BUILD_ROOT/dl"
    say "downloading Flye $FLYE_COMMIT"
    curl -fsSL -o "$TARBALL" "https://github.com/mikolmogorov/Flye/archive/$FLYE_COMMIT.tar.gz"
fi
if [ ! -e "$SRC/.ported" ]; then
    rm -rf "$SRC"; mkdir -p "$SRC"
    tar xzf "$TARBALL" -C "$SRC" --strip-components=1
    say "applying portability patch"
    patch -p1 -s -d "$SRC" < "$HERE/patches/flye-mingw.patch"
    patch -p1 -s -d "$SRC" < "$HERE/patches/flye-low-memory-kmer-counter.patch"
    patch -p1 -s -d "$SRC" < "$HERE/patches/flye-buffered-polisher-output.patch"
    mkdir -p "$SRC/_shim"; cp "$HERE/shim/"*.h "$SRC/_shim/"
    touch "$SRC/.ported"
fi
cd "$SRC"
# WebAssembly speed and clean exit (patches/flye-web-speed.patch: what and why is
# in its comments). Applied on top of the ported tree, and re-applied when the
# patch file changes: the tree keeps the copy it was patched with.
SPEED="$HERE/patches/flye-web-speed.patch"
if ! cmp -s "$SPEED" .web-speed.patch; then
    [ -f .web-speed.patch ] && patch -R -p1 -s < .web-speed.patch
    say "applying flye-web-speed.patch"
    patch -p1 -s < "$SPEED"
    cp "$SPEED" .web-speed.patch
fi
# WebAssembly only: index alignments single-threaded. Flye's samtools 1.9 thread
# pool is slower than one thread here and erratic (2-60 s instead of 1 s for a
# 124 MB BAM in the browser); the index is the same.
sed -i.orig 's/\[SAMTOOLS_BIN, "index", "-c", "-@", "4", out_file\]/[SAMTOOLS_BIN, "index", "-c", out_file]/' \
    flye/polishing/alignment.py && rm -f flye/polishing/alignment.py.orig
grep -q '\[SAMTOOLS_BIN, "index", "-c", out_file\]' flye/polishing/alignment.py ||
    { echo "flye/polishing/alignment.py: index call not found" >&2; exit 1; }
# Browser: stream minimap2 | samtools view | samtools sort, in smaller batches
# (same output, a fraction of the memory; see the script).
if [ "$TARGET" = web ] && ! grep -q "patch-web-alignment" flye/polishing/alignment.py; then
    python3 "$HERE/patch-web-alignment.py" flye/polishing/alignment.py
fi

# --- 2. common flags -------------------------------------------------------------
# -msimd128 + -msse4.1: Emscripten maps SSE intrinsics onto 128-bit WebAssembly SIMD.
# -sMEMORY64=1: 64-bit WebAssembly. Flye static_asserts sizeof(size_t)==8 (its k-mer
# encoding packs up to 31-mers into a size_t), and 64-bit memory also lifts the 4 GB cap.
# Browser support: Chrome/Edge 133+, Firefox 134+.
# -fwasm-exceptions: Flye's C++ core uses exceptions for control flow (Emscripten
# disables catching by default); native WebAssembly exceptions are fast.
EH="-fwasm-exceptions -sSUPPORT_LONGJMP=wasm"
# Low-memory mode is a runtime switch: FLYE_HASH_KMER_COUNTER=1 in the tool's
# environment (patches/flye-low-memory-kmer-counter.patch). Default = upstream.
OPT="-O3 -DNDEBUG -msimd128 -msse4.1 -pthread -sUSE_ZLIB=1 -sMEMORY64=1 $EH ${EXTRA_CFLAGS:-}"
# -sMALLOC=mimalloc: Emscripten's default dlmalloc guards the heap with one global
# lock; with 8 threads allocating small strings/vectors (Flye's polisher) that made
# the multithreaded run 7x slower than single-threaded. mimalloc has per-thread heaps.
# -O3 at link time too: without it Emscripten links at its debug default (runtime
# assertions, which include a user-agent-string browser version check, and no
# wasm-opt pass over the whole program).
# Large stdio buffers (tools/common/stdio-buffers.c): each read/write of a tool
# thread is a synchronous round trip to the page's main thread.
# shellcheck source=../common/stdio-lib.sh
. "$HERE/../common/stdio-lib.sh" "$BUILD_ROOT/wasm-shim"
LINK="-O3 $STDIO_LINK -pthread -sUSE_ZLIB=1 -sMEMORY64=1 $EH -sMALLOC=mimalloc -sALLOW_MEMORY_GROWTH=1 -sMAXIMUM_MEMORY=16GB \
      -sINITIAL_MEMORY=256MB -sSTACK_SIZE=8MB -sDEFAULT_PTHREAD_STACK_SIZE=4MB \
      -sPROXY_TO_PTHREAD=1 -sEXIT_RUNTIME=1 -sPTHREAD_POOL_SIZE_STRICT=0 ${EXTRA_LINK:-}"
# (EXTRA_LINK=--profiling-funcs keeps function names, for node --cpu-prof)
if [ "$TARGET" = node ]; then
    LINK="$LINK -sENVIRONMENT=node -sNODERAWFS=1"
else
    # ES modules: the engine runs in a module worker (Pyodide requires one).
    LINK="$LINK -sENVIRONMENT=web,worker -sMODULARIZE=1 -sEXPORT_ES6=1 -sINVOKE_RUN=0 \
          -sEXPORTED_RUNTIME_METHODS=callMain,FS,ENV -sFORCE_FILESYSTEM=1"
fi
mkdir -p "$OUT"

# --- 3. minimap2 (library for flye-modules + standalone tool) ----------------------
# sse2only selects the non-dispatching ksw2 kernels; with -msse4.1 they compile to
# their SSE4.1 paths (no x86 cpuid dispatch, which WebAssembly cannot do).
say "building minimap2"
( cd lib/minimap2
  emmake make clean >/dev/null 2>&1 || true
  emmake make -j "$JOBS" sse2only=1 CC=emcc AR=emar \
      CFLAGS="$OPT -Wall -Wno-unused-function" LIBS="-lm -pthread" \
      minimap2 libminimap2.a >/dev/null
  # relink the CLI with Emscripten settings
  emcc $OPT main.o -o "$OUT/flye-minimap2.js" libminimap2.a -lm $LINK -sEXPORT_NAME=FlyeMinimap2 )

# --- 4. samtools/htslib ------------------------------------------------------------
say "building samtools/htslib 1.9"
( cd lib/samtools-1.9/htslib-1.9
  emmake make distclean >/dev/null 2>&1 || true
  emconfigure ./configure --disable-bz2 --disable-lzma --disable-libcurl --disable-plugins \
      CFLAGS="$OPT -fcommon -D_FILE_OFFSET_BITS=64" >/dev/null
  emmake make -j "$JOBS" AR=emar RANLIB=emranlib libhts.a >/dev/null )
( cd lib/samtools-1.9
  emmake make distclean >/dev/null 2>&1 || true
  emconfigure ./configure --without-curses --disable-bz2 --disable-lzma --with-htslib=htslib-1.9 \
      CFLAGS="$OPT -fcommon -I$SRC/_shim -D_FILE_OFFSET_BITS=64" >/dev/null
  emmake make -j "$JOBS" AR=emar RANLIB=emranlib samtools LDFLAGS="$LINK -sEXPORT_NAME=FlyeSamtools" >/dev/null
  # The Makefile links to "samtools", and the generated loader refers to its own
  # file name (for the .wasm, and for pthread workers in the browser build).
  sed -e 's/samtools\.wasm/flye-samtools.wasm/g' \
      -e 's/new URL("samtools",/new URL("flye-samtools.js",/g' samtools > "$OUT/flye-samtools.js"
  cp samtools.wasm "$OUT/flye-samtools.wasm" )

# --- 5. flye-modules ---------------------------------------------------------------
say "building flye-modules"
# Link to flye-modules.js: the generated loader refers to its own file name
# (pthread workers in the browser build start from it).
emmake make -C src release -j "$JOBS" CXX=em++ BIN_DIR="$SRC/bin" MODULES_BIN="$SRC/bin/flye-modules.js" \
    CXXFLAGS="$OPT -std=c++11 -Wall -Wextra -Wno-missing-field-initializers \
              -I../lib/libcuckoo -I../lib/interval_tree -I../lib/lemon -I../lib/minimap2 -I../_shim" \
    LDFLAGS="$LINK -sEXPORT_NAME=FlyeModules ../lib/minimap2/libminimap2.a" >/dev/null
cp "$SRC/bin/flye-modules.js" "$SRC/bin/flye-modules.wasm" "$OUT/"

# --- 6. Flye's Python driver + configs ----------------------------------------------
rm -rf "$OUT/flye"; cp -R flye "$OUT/flye"
find "$OUT/flye" -name '__pycache__' -type d -prune -exec rm -rf {} +

say "done -> $OUT"
ls -la "$OUT"
