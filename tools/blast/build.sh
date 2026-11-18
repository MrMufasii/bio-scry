#!/usr/bin/env bash
#
# BLAST+ 2.17.0 (blastn: Bakta's oriC/oriT; blastp: AMRFinderPlus) as WebAssembly,
# from NCBI's C++ Toolkit source. The native reference is Homebrew's blast 2.17.0
# (same version).
#
# The toolkit's configure runs test programs and its build runs its own code
# generator (datatool), so the compilers are tools/common/emcc-exec wrappers:
# every linked program also runs under Node. Target flags go in EMCC_CFLAGS.
#
# TARGET=node: the programs as Node scripts (NODERAWFS), for validation.
# TARGET=web: relinks blastn/blastp from the same objects as ES modules.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUILD_ROOT="${BUILD_ROOT:-$HOME/.cache/bioinfo-universal}"
TARGET="${TARGET:-node}"
JOBS="${JOBS:-12}"
DL="$BUILD_ROOT/dl"
SRC="$BUILD_ROOT/src/blast"
W="$BUILD_ROOT/build-blast-node"
OUT="$BUILD_ROOT/dist-$TARGET/blast"
say() { printf '\033[36m[blast %s]\033[0m %s\n' "$TARGET" "$*"; }
die() { printf '\033[31m[blast] ERROR:\033[0m %s\n' "$*" >&2; exit 1; }
command -v emcc >/dev/null || die "emcc not found; run: source ~/.local/emsdk/emsdk_env.sh"
mkdir -p "$DL" "$OUT" "$BUILD_ROOT/bin"
SHIM="$BUILD_ROOT/wasm-shim"; mkdir -p "$SHIM/sys"
cp "$HERE/../common/"*.h "$HERE/../common/node-stdin.js" "$SHIM/"; cp "$HERE/../common/sys/"*.h "$SHIM/sys/"
cp "$HERE/../common/emcc-exec" "$BUILD_ROOT/bin/emcc-exec"; cp "$HERE/../common/emcc-exec" "$BUILD_ROOT/bin/emxx-exec"
cp "$HERE/wasm-prelude.h" "$SHIM/blast-prelude.h"

[ -f "$DL/ncbi-blast-2.17.0+-src.tar.gz" ] || curl -fsSL -o "$DL/ncbi-blast-2.17.0+-src.tar.gz" \
    https://ftp.ncbi.nlm.nih.gov/blast/executables/blast+/2.17.0/ncbi-blast-2.17.0+-src.tar.gz
if [ ! -d "$SRC/c++" ]; then
    mkdir -p "$SRC"; tar xzf "$DL/ncbi-blast-2.17.0+-src.tar.gz" -C "$SRC" --strip-components=1
    for p in "$HERE"/patches/blast-*.patch; do patch -p1 -s -d "$SRC" < "$p"; done
fi

# 64-bit memory, threads, SIMD (SSE via WebAssembly SIMD; BitMagic's own WASM mode)
export EMCC_CFLAGS="-sMEMORY64=1 -pthread -msimd128 -msse4.2 -fwasm-exceptions -sSUPPORT_LONGJMP=wasm \
  -I$SHIM -sUSE_ZLIB=1 -sUSE_BZIP2=1 -DBMWASMSIMDOPT -include $SHIM/blast-prelude.h"
export EMCC_EXEC_LDFLAGS="-sMAXIMUM_MEMORY=16GB -sINITIAL_MEMORY=256MB -sPROXY_TO_PTHREAD=1 \
  -sPTHREAD_POOL_SIZE_STRICT=0 -sDEFAULT_PTHREAD_STACK_SIZE=4MB --pre-js $SHIM/node-stdin.js"

if [ ! -f "$W/build/Makefile.mk" ]; then
    say "configure"
    rm -rf "$W"; mkdir -p "$W"
    (cd "$SRC/c++" && ./configure CC="$BUILD_ROOT/bin/emcc-exec" CXX="$BUILD_ROOT/bin/emxx-exec" \
        AR="emar cr" RANLIB=emranlib --host=x86_64-pc-linux-gnu --with-build-root="$W" \
        --with-projects=scripts/projects/blast/project.lst --without-debug --with-mt --with-static \
        --without-dll --without-vdb --without-ngs --without-gnutls --without-openssl --without-sqlite3 \
        --without-lzo --without-zstd --without-pcre2 --without-libuv --without-krb5 --without-gcrypt \
        --without-nettle --without-gmp --without-boost --without-sse42 --without-ccache --without-distcc \
        --without-backward-cpp --without-libdw --without-python --without-perl \
        > "$W.configure.log" 2>&1) || die "configure failed ($W.configure.log)"
fi

if [ "$TARGET" = node ]; then
    say "build (this takes a while)"
    (cd "$W/build" && make -j "$JOBS" -k all_p > "$W.make.log" 2>&1) || true
    for t in blastn blastp; do
        [ -f "$W/bin/$t.js" ] || { grep -E "error:" "$W.make.log" | head -20; die "$t was not built"; }
        sed -e "s/new URL(\"$t\",/new URL(\"$t.js\",/g" "$W/bin/$t.js" > "$OUT/$t.js"
        cp "$W/bin/$t.wasm" "$OUT/$t.wasm"
    done
fi
say "done -> $OUT"
ls "$OUT"
