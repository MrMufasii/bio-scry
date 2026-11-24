# Shared toolchain for the native and WebAssembly tool builds (sourced).
#
# Expects: NAME (log prefix), HERE (the tool's tools/<x> dir, for patches/),
# SRC, WORK, OUT, TARGET (native | node | web), BUILD_ROOT, DL, JOBS.
# Provides: say, die, fetch, unpack (applies $HERE/patches/<dir>-*.patch),
# CC/CXX/MAKE_, OPT (compile flags), LINK, LINK_CONFIGURE, EXE, install_bin.
COMMON="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
mkdir -p "$DL" "$SRC" "$WORK" "$OUT"

say() { printf '\033[36m[%s %s]\033[0m %s\n' "$NAME" "$TARGET" "$*"; }
die() { printf '\033[31m[%s] ERROR:\033[0m %s\n' "$NAME" "$*" >&2; exit 1; }
fetch() { # url file
    [ -f "$DL/$2" ] || { say "downloading $2"; curl -fsSL -o "$DL/$2" "$1"; }
}
unpack() { # file dir [strip]
    [ -d "$SRC/$2" ] && return
    mkdir -p "$SRC/$2"; tar xf "$DL/$1" -C "$SRC/$2" --strip-components="${3:-1}"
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
    SHIM="$BUILD_ROOT/wasm-shim"
    mkdir -p "$SHIM/sys"; cp "$COMMON/"*.h "$SHIM/"; cp "$COMMON/sys/"*.h "$SHIM/sys/"
    OPT="-O2 -msimd128 -msse4.1 -pthread -sMEMORY64=1 $EH -I$SHIM"
    # 1 MB stdout buffer in every tool (see stdio-buffers.c)
    STDIO_A="$SHIM/libbiostdio.a"
    if [ ! "$STDIO_A" -nt "$COMMON/stdio-buffers.c" ]; then
        emcc -O2 -pthread -sMEMORY64=1 -c "$COMMON/stdio-buffers.c" -o "$SHIM/stdio-buffers.o"
        rm -f "$STDIO_A"; emar rcs "$STDIO_A" "$SHIM/stdio-buffers.o"
    fi
    STDIO_LINK="$STDIO_A -Wl,-u,bio_stdio_buffers,--wrap=fopen,--wrap=fdopen,--wrap=fclose"
    LINK="-O3 $STDIO_LINK -pthread -sMEMORY64=1 $EH -sMALLOC=mimalloc -sALLOW_MEMORY_GROWTH=1 \
          -sMAXIMUM_MEMORY=16GB -sINITIAL_MEMORY=256MB -sSTACK_SIZE=8MB \
          -sDEFAULT_PTHREAD_STACK_SIZE=4MB -sPROXY_TO_PTHREAD=1 -sEXIT_RUNTIME=1 \
          -sPTHREAD_POOL_SIZE_STRICT=0 -sUSE_ZLIB=1"
    LINK_CONFIGURE="$LINK -sENVIRONMENT=node"  # configure's test programs must be runnable
    if [ "$TARGET" = node ]; then
        cp "$COMMON/node-stdin.js" "$SHIM/"
        LINK="$LINK -sENVIRONMENT=node -sNODERAWFS=1 --pre-js $SHIM/node-stdin.js"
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

