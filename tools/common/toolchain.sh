# Shared toolchain for the native and WebAssembly tool builds (sourced).
#
# Expects: NAME (log prefix), HERE (the tool's tools/<x> dir, for patches/),
# SRC, WORK, OUT, TARGET (native | node | web), BUILD_ROOT, DL, JOBS.
# Provides: say, die, fetch, unpack (applies $HERE/patches/<dir>-*.patch),
# CC/CXX/MAKE_, OPT (compile flags), LINK, LINK_CONFIGURE, EXE, install_bin.
#
# WebAssembly memory model (WASM_MEM, per tool):
#   64 (the default): Memory64, 64-bit pointers and size_t, up to 16 GB.
#   32: classic 32-bit WebAssembly, up to 4 GB. Faster: V8 checks 32-bit memory
#       accesses with guard pages, but has to bounds-check every 64-bit one.
#       Note that `long` and size_t are 32-bit there (64-bit natively), so a tool
#       qualifies only if it fits in 4 GB on real bacterial data and does not count
#       in `long` (see README, "32-bit WebAssembly").
# A build script names its 32-bit tools in WASM_MEM32_TOOLS (and the tools of this
# run in TOOLS); a run that spans both models runs the script once per model.
# WASM_MEM=32|64 in the environment overrides that for every tool. 32-bit builds
# use their own build directory (<WORK>-m32). Also provided for WebAssembly builds:
# MEM64 (the -sMEMORY64 flag or nothing), WASM_LIBDIR (Emscripten's library dir for
# this memory model), EMBUILDER_ARCH (--wasm64 or nothing).
# Experiments (all off by default):
#   WASM_VARIANT=name   build into build-<x>-<target>-name and dist-<target>/<x>-name,
#                       so a variant does not replace the regular build
#   WASM_OPT_LEVEL=-O3  compile optimisation level (default -O2; scripts may add their own)
#   WASM_LTO=1          -flto at compile and link time
#   WASM_LINK_EXTRA=... appended to the link flags
COMMON="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ "$TARGET" != native ] && [ -z "${WASM_MEM:-}" ] && [ -n "${WASM_MEM32_TOOLS:-}" ]; then
    _m32=(); _m64=()
    for _t in "${TOOLS[@]}"; do
        case " $WASM_MEM32_TOOLS " in *" $_t "*) _m32+=("$_t") ;; *) _m64+=("$_t") ;; esac
    done
    if [ ${#_m32[@]} -gt 0 ] && [ ${#_m64[@]} -gt 0 ]; then
        WASM_MEM=64 bash "$0" "${_m64[@]}" && WASM_MEM=32 bash "$0" "${_m32[@]}"
        exit $?
    fi
    if [ ${#_m32[@]} -gt 0 ]; then WASM_MEM=32; else WASM_MEM=64; fi
fi
WASM_MEM="${WASM_MEM:-64}"
case "$WASM_MEM" in 32|64) ;; *) echo "WASM_MEM must be 32 or 64" >&2; exit 1 ;; esac
if [ "$TARGET" != native ]; then
    if [ "$WASM_MEM" = 32 ]; then WORK="$WORK-m32"; fi
    if [ -n "${WASM_VARIANT:-}" ]; then WORK="$WORK-$WASM_VARIANT"; OUT="$OUT-$WASM_VARIANT"; fi
fi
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
    if [ "$WASM_MEM" = 64 ]; then
        MEM64="-sMEMORY64=1"; MAXMEM=16GB; WASM_LIBDIR=wasm64-emscripten; EMBUILDER_ARCH=--wasm64
        SHIM="$BUILD_ROOT/wasm-shim"
    else
        MEM64=""; MAXMEM=4GB; WASM_LIBDIR=wasm32-emscripten; EMBUILDER_ARCH=""
        SHIM="$BUILD_ROOT/wasm-shim-m32"   # its own libbiostdio.a
    fi
    mkdir -p "$SHIM/sys"; cp "$COMMON/"*.h "$SHIM/"; cp "$COMMON/sys/"*.h "$SHIM/sys/"
    LTO=""; [ "${WASM_LTO:-0}" = 1 ] && LTO="-flto"
    OPT="${WASM_OPT_LEVEL:--O2} $LTO -msimd128 -msse4.1 -pthread $MEM64 $EH -I$SHIM"
    # 1 MB stdout buffer in every tool (see stdio-buffers.c)
    # shellcheck source=stdio-lib.sh
    . "$COMMON/stdio-lib.sh" "$SHIM" "$MEM64"
    LINK="-O3 $LTO $STDIO_LINK -pthread $MEM64 $EH -sMALLOC=mimalloc -sALLOW_MEMORY_GROWTH=1 \
          -sMAXIMUM_MEMORY=$MAXMEM -sINITIAL_MEMORY=256MB -sSTACK_SIZE=8MB \
          -sDEFAULT_PTHREAD_STACK_SIZE=4MB -sPROXY_TO_PTHREAD=1 -sEXIT_RUNTIME=1 \
          -sPTHREAD_POOL_SIZE_STRICT=0 -sUSE_ZLIB=1 ${WASM_LINK_EXTRA:-}"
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

