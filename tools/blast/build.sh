#!/usr/bin/env bash
#
# BLAST+ 2.17.0 (blastn: Bakta's oriC/oriT, abricate, mlst; blastp/blastx/tblastn:
# AMRFinderPlus protein and nucleotide searches) as WebAssembly,
# from NCBI's C++ Toolkit source. The native reference is Homebrew's blast 2.17.0
# (same version).
#
# The toolkit's configure runs test programs and its build runs its own code
# generator (datatool), so the compilers are tools/common/emcc-exec wrappers:
# every linked program also runs under Node. Target flags go in EMCC_CFLAGS.
#
# TARGET=node: the programs as Node scripts (NODERAWFS), for validation.
# TARGET=web: relinks the programs from the same objects as ES modules.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUILD_ROOT="${BUILD_ROOT:-$HOME/.cache/bioinfo-universal}"
TARGET="${TARGET:-node}"
JOBS="${JOBS:-12}"
DL="$BUILD_ROOT/dl"
SRC="$BUILD_ROOT/src/blast"
# WASM_MEM=32: 32-bit WebAssembly (see tools/common/toolchain.sh), in its own build tree.
WASM_MEM="${WASM_MEM:-64}"
if [ "$WASM_MEM" = 32 ]; then MEM64=""; MAXMEM=4GB; M=-m32; else MEM64="-sMEMORY64=1"; MAXMEM=16GB; M=""; fi
V="${WASM_VARIANT:+-$WASM_VARIANT}"
W="$BUILD_ROOT/build-blast-node$M$V"
OUT="$BUILD_ROOT/dist-$TARGET/blast$V"
say() { printf '\033[36m[blast %s]\033[0m %s\n' "$TARGET" "$*"; }
die() { printf '\033[31m[blast] ERROR:\033[0m %s\n' "$*" >&2; exit 1; }
command -v emcc >/dev/null || die "emcc not found; run: source ~/.local/emsdk/emsdk_env.sh"
mkdir -p "$DL" "$OUT" "$BUILD_ROOT/bin"
SHIM="$BUILD_ROOT/wasm-shim$M"; mkdir -p "$SHIM/sys"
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
# The forced prelude is left out while configure runs: it includes system headers
# first, which breaks configure's function checks ("char strdup();" conflicts).
BASE_CFLAGS="$MEM64 -pthread -msimd128 -msse4.2 -fwasm-exceptions -sSUPPORT_LONGJMP=wasm \
  -I$SHIM -sUSE_ZLIB=1 -sUSE_BZIP2=1 -DBMWASMSIMDOPT"
export EMCC_CFLAGS="$BASE_CFLAGS"
# System V IPC stubs (see sysv-ipc-stubs.c), linked into every program
emcc -O2 $MEM64 -pthread -c "$HERE/sysv-ipc-stubs.c" -o "$SHIM/blast-sysv-ipc.o"
# -sMALLOC=mimalloc: Emscripten's default allocator has one lock for every thread,
# and BLAST allocates all the time: tblastn on 7 threads spent as long waiting
# for that lock as searching (33 s, where 7 native threads take 11 s).
export EMCC_EXEC_LDFLAGS="$SHIM/blast-sysv-ipc.o -sMALLOC=mimalloc -sMAXIMUM_MEMORY=$MAXMEM -sINITIAL_MEMORY=256MB -sPROXY_TO_PTHREAD=1 \
  -sPTHREAD_POOL_SIZE_STRICT=0 -sDEFAULT_PTHREAD_STACK_SIZE=4MB --pre-js $SHIM/node-stdin.js"

# SQLite (BLAST's taxonomy lookups; the toolkit skips every BLAST program without
# it). Emscripten's own port is not built for shared memory, so build it here.
SQL="$BUILD_ROOT/wasm-sqlite$M"
if [ ! -f "$SQL/lib/libsqlite3.a" ]; then
    [ -f "$DL/sqlite-amalgamation-3460100.zip" ] || curl -fsSL -o "$DL/sqlite-amalgamation-3460100.zip" \
        https://www.sqlite.org/2024/sqlite-amalgamation-3460100.zip
    rm -rf "$SQL"; mkdir -p "$SQL/src" "$SQL/lib" "$SQL/include"
    unzip -q -o "$DL/sqlite-amalgamation-3460100.zip" -d "$SQL/src"
    a="$SQL/src/sqlite-amalgamation-3460100"
    emcc -O2 $MEM64 -pthread -DSQLITE_THREADSAFE=1 -DSQLITE_OMIT_LOAD_EXTENSION -c "$a/sqlite3.c" -o "$SQL/sqlite3.o"
    emar cr "$SQL/lib/libsqlite3.a" "$SQL/sqlite3.o"
    cp "$a/sqlite3.h" "$a/sqlite3ext.h" "$SQL/include/"
fi

if [ ! -f "$W/build/Makefile.mk" ] || ! grep -q "configured v2" "$W.configure.log" 2>/dev/null; then
    say "configure"
    rm -rf "$W"; mkdir -p "$W"
    (cd "$SRC/c++" && ./configure CC="$BUILD_ROOT/bin/emcc-exec" CXX="$BUILD_ROOT/bin/emxx-exec" \
        AR="emar cr" RANLIB=emranlib --host=x86_64-pc-linux-gnu --with-build-root="$W" \
        --with-projects=scripts/projects/blast/project.lst --without-debug --with-mt --with-static \
        --without-dll --without-vdb --without-ngs --without-gnutls --without-openssl --with-sqlite3="$SQL" \
        --without-lzo --without-zstd --without-pcre2 --without-libuv --without-krb5 --without-gcrypt \
        --without-nettle --without-gmp --without-boost --without-sse42 --without-ccache --without-distcc \
        --without-backward-cpp --without-libdw --without-python --without-perl \
        > "$W.configure.log" 2>&1 && echo "configured v2 (sqlite: $SQL, no prelude)" >> "$W.configure.log") || die "configure failed ($W.configure.log)"
fi

export EMCC_CFLAGS="$BASE_CFLAGS -include $SHIM/blast-prelude.h"
if [ "$TARGET" = node ]; then
    say "build (this takes a while)"
    (cd "$W/build" && make -j "$JOBS" -k all_p > "$W.make.log" 2>&1) || true
    for t in ${BLAST_PROGS:-blastn blastp blastx tblastn makeblastdb blastdbcmd}; do
        d="$W/build/app/blast"; case $t in makeblastdb|blastdbcmd) d="$W/build/app/blastdb" ;; esac
        [ -f "$d/$t.js" ] || { grep -E "error:" "$W.make.log" | head -20; die "$t was not built"; }
        sed -e "s/new URL(\"$t\",/new URL(\"$t.js\",/g" "$d/$t.js" > "$OUT/$t.js"
        cp "$d/$t.wasm" "$OUT/$t.wasm"
    done
else
    # Relink the Node build's objects as ES modules for the page's tool runner:
    # the toolkit's own link command for each program, with em++ and web flags.
    [ -f "$W.make.log" ] || die "build TARGET=node first"
    # Large stdio buffers (tools/common/stdio-buffers.c), as in the other tools.
    # shellcheck source=../common/stdio-lib.sh
    . "$HERE/../common/stdio-lib.sh" "$SHIM" "$MEM64"
    for t in ${BLAST_PROGS:-blastn blastp blastx tblastn makeblastdb blastdbcmd}; do
        line="$(grep -E "emxx-exec .* -o $t\$" "$W.make.log" | tail -1)"
        [ -n "$line" ] || die "no link command for $t in $W.make.log"
        dir="$W/build/app/blast"; case $t in makeblastdb|blastdbcmd) dir="$W/build/app/blastdb" ;; esac
        say "relink $t"
        # shellcheck disable=SC2086
        args="${line#*emxx-exec}"; args="${args% -o $t}"
        (cd "$dir" && eval "em++ $args" "$SHIM/blast-sysv-ipc.o" $STDIO_LINK -O3 -sMALLOC=mimalloc -sALLOW_MEMORY_GROWTH=1 -sMAXIMUM_MEMORY=$MAXMEM \
            -sINITIAL_MEMORY=256MB -sSTACK_SIZE=4MB -sDEFAULT_PTHREAD_STACK_SIZE=4MB -sPROXY_TO_PTHREAD=1 \
            -sPTHREAD_POOL_SIZE_STRICT=0 -sEXIT_RUNTIME=1 -sENVIRONMENT=web,worker -sMODULARIZE=1 \
            -sEXPORT_ES6=1 -sINVOKE_RUN=0 -sEXPORTED_RUNTIME_METHODS=callMain,FS,ENV -sFORCE_FILESYSTEM=1 \
            -o "$OUT/$t.js")
    done
fi
say "done -> $OUT"
ls "$OUT"
