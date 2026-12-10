#!/usr/bin/env bash
#
# Unicycler 0.5.1 (hybrid and short-read assembly), natively (the reference) or for
# the browser, from the same sources:
#
# * cpp_functions: Unicycler's C++ library (SeqAn alignment, its own minimap and
#   miniasm), which its Python loads with ctypes. Native: a shared library.
#   WebAssembly: a Pyodide side module built with Pyodide's own Emscripten (the same
#   file for node and web: Pyodide loads it with dlopen).
# * Racon 1.5.0 (classic command line: reads, PAF overlaps, target), which
#   Unicycler runs to polish its miniasm assembly.
# * tblastn and makeblastdb (BLAST+ 2.17.0, tools/blast's build tree), which
#   Unicycler uses to rotate circular replicons to a start gene.
# * The Unicycler Python package (patched; see patches/).
#
# SPAdes comes from tools/spades.
#
# TARGET=native: $BUILD_ROOT/native/unicycler/{bin/racon, unicycler/ (package with
#                cpp_functions.so)}; plus a venv for the reference runs.
# TARGET=node|web: $BUILD_ROOT/dist-$TARGET/unicycler/{racon,tblastn,makeblastdb}.{js,wasm},
#                cpp_functions.so (side module) and unicycler-py.zip.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
BUILD_ROOT="${BUILD_ROOT:-$HOME/.cache/bioinfo-universal}"
TARGET="${TARGET:-native}"
JOBS="${JOBS:-4}"
DL="$BUILD_ROOT/dl"
SRC="$BUILD_ROOT/src/unicycler"
WORK="$BUILD_ROOT/build-unicycler-$TARGET"
if [ "$TARGET" = native ]; then OUT="$BUILD_ROOT/native/unicycler"; else OUT="$BUILD_ROOT/dist-$TARGET/unicycler"; fi
NAME=unicycler
# shellcheck source=../common/toolchain.sh
source "$HERE/../common/toolchain.sh"

fetch https://github.com/rrwick/Unicycler/archive/refs/tags/v0.5.1.tar.gz unicycler-0.5.1.tar.gz
unpack unicycler-0.5.1.tar.gz unicycler-src
U="$SRC/unicycler-src"
mkdir -p "$WORK"

# --- cpp_functions ------------------------------------------------------------------
# Upstream's Makefile flags (-std=c++14 -O3 -DNDEBUG), minus -mtune=native, and no
# fused multiply-adds natively either (WebAssembly has none).
CPP_FLAGS="-std=c++14 -O3 -DNDEBUG -ffp-contract=off -fPIC -I$U/unicycler/include -w"
CPP_SOURCES=$(cd "$U" && find unicycler/src -name '*.cpp' | sort)

build_cpp() { # compiler out.so extra-ldflags...
    local cxx="$1" so="$2"; shift 2
    local objs=() f obj
    mkdir -p "$WORK/cpp"
    # objects of other flags are rebuilt
    if [ "$(cat "$WORK/cpp/.flags" 2>/dev/null)" != "$cxx $CPP_FLAGS" ]; then
        rm -f "$WORK/cpp/"*.o; printf '%s' "$cxx $CPP_FLAGS" > "$WORK/cpp/.flags"
    fi
    for f in $CPP_SOURCES; do objs+=("$WORK/cpp/$(echo "$f" | tr / _).o"); done
    for f in $CPP_SOURCES; do
        obj="$WORK/cpp/$(echo "$f" | tr / _).o"
        [ "$obj" -nt "$U/$f" ] && continue
        printf '%s\0' "$cxx $CPP_FLAGS -c $U/$f -o $obj"
    done | xargs -0 -P "$JOBS" -n 1 sh -c || die "cpp_functions: compile failed"
    "$cxx" $CPP_FLAGS -o "$so" "${objs[@]}" "$@"
}

if [ "$TARGET" = native ]; then
    say "cpp_functions.so"
    mkdir -p "$OUT/bin"
    rm -rf "$OUT/unicycler"; cp -R "$U/unicycler" "$OUT/unicycler"
    rm -rf "$OUT/unicycler/src" "$OUT/unicycler/include"
    build_cpp c++ "$OUT/unicycler/cpp_functions.so" -shared -lz
    cp "$U/unicycler-runner.py" "$OUT/unicycler-runner.py"
else
    # The side module is the same for node and web; build it once per target dir.
    say "cpp_functions.so (Pyodide side module)"
    PYODIDE_VERSION="$(node -p "require('$REPO/node_modules/pyodide/package.json').version" 2>/dev/null \
        || node -p "require('$REPO/../../../node_modules/pyodide/package.json').version")"
    VENV="$BUILD_ROOT/pyodide-build-venv"
    [ -x "$VENV/bin/pyodide" ] || die "pyodide-build venv missing (tools/flye/build-accel.sh creates it)"
    PYEMSDK="$(PATH="$VENV/bin:$PATH" pyodide config get emsdk_dir)"
    PATH="$VENV/bin:$PATH" pyodide xbuildenv install "$PYODIDE_VERSION" >/dev/null
    (
        # shellcheck disable=SC1091
        source "$PYEMSDK/emsdk_env.sh" >/dev/null 2>&1
        WORK="$WORK/pyodide"
        # Pyodide's own flags (wasm exceptions; no threads: Pyodide has none).
        # zlib: linked in statically (PIC build of Emscripten's port).
        embuilder build zlib --pic >/dev/null 2>&1 || true
        # Hidden visibility: a side module otherwise imports every function it
        # defines with default visibility (all of SeqAn's templates) and calls it
        # through a JavaScript stub, 3x slower in the alignment; only the C API
        # that cpp_wrappers.py calls through ctypes is exported. SIMD: wasm's
        # auto-vectorisation (integer DP, same results), ~6% more. -flto (compile and
        # link): V8 inlines only a few wasm calls per function, so SeqAn's small helpers
        # from other files stayed real calls in the DP loops; LTO inlines them at build
        # time: alignment 8% faster, same output.
        CPP_FLAGS="$CPP_FLAGS -fwasm-exceptions -sSUPPORT_LONGJMP=wasm -sUSE_ZLIB=1 -fvisibility=hidden -msimd128 -flto"
        CPP_API="$(grep -oE 'C_LIB\.[A-Za-z_0-9]+' "$U/unicycler/cpp_wrappers.py" | sort -u | sed 's/^C_LIB\./-Wl,--export=/')"
        [ -n "$CPP_API" ] || die "no C functions found in cpp_wrappers.py"
        # shellcheck disable=SC2086
        build_cpp em++ "$OUT/cpp_functions.so" -sSIDE_MODULE=1 -fwasm-exceptions -sSUPPORT_LONGJMP=wasm -sUSE_ZLIB=1 $CPP_API
    )
    # The Python package for Pyodide (no C++ sources; the side module is added at
    # run time from its own file so the zip stays small).
    rm -rf "$WORK/py"; mkdir -p "$WORK/py"
    cp -R "$U/unicycler" "$WORK/py/unicycler"
    rm -rf "$WORK/py/unicycler/src" "$WORK/py/unicycler/include"
    cp "$HERE"/py/*.py "$WORK/py/"   # the Pyodide glue (unicycler_web.py, spades_script.py)
    find "$WORK/py" -name '__pycache__' -prune -exec rm -rf {} +
    rm -f "$OUT/unicycler-py.zip"; (cd "$WORK/py" && zip -qr "$OUT/unicycler-py.zip" unicycler ./*.py)
fi
# CPP_ONLY=1: stop here (cpp_functions and the Python package only)
if [ "${CPP_ONLY:-0}" = 1 ]; then say "done (cpp_functions only) -> $OUT"; exit 0; fi

# --- racon 1.5.0 ----------------------------------------------------------------------
# Unicycler needs classic Racon (reads + PAF overlaps + target); the Racon inside
# Raven (3.x) maps reads itself and has another command line. Its dependencies:
# bioparser 3.0.15 and edlib 1.2.7 downloaded here; spoa 4.0.8 (with SIMDe),
# thread_pool 4.0.0 and the rest from Raven's download (tools/raven), read-only.
fetch https://github.com/lbcb-sci/racon/archive/refs/tags/1.5.0.tar.gz racon-1.5.0.tar.gz
fetch https://github.com/rvaser/bioparser/archive/refs/tags/3.0.15.tar.gz bioparser-3.0.15.tar.gz
fetch https://github.com/martinsos/edlib/archive/refs/tags/v1.2.7.tar.gz edlib-1.2.7.tar.gz
unpack racon-1.5.0.tar.gz racon-src
unpack bioparser-3.0.15.tar.gz bioparser-src
unpack edlib-1.2.7.tar.gz edlib-src
RAVEN="$BUILD_ROOT/src/raven"
[ -d "$RAVEN/deps/spoa-src" ] || die "build Raven first (tools/raven/build.sh): racon uses its spoa"
say "racon"
RW="$WORK/racon"; rm -rf "$RW"; mkdir -p "$RW"
# As for Raven: spoa's SSE4.1 engine through SIMDe on both sides, no FMA contraction.
FLAGS="$OPT -ffp-contract=off"
[ "$TARGET" = native ] || { cp "$REPO/tools/raven/compat.h" "$SHIM/raven-compat.h"; FLAGS="$FLAGS -include $SHIM/raven-compat.h"; }
CMAKE_ARGS=(-DCMAKE_BUILD_TYPE=Release -Dracon_build_tests=OFF
    -DCMAKE_POLICY_VERSION_MINIMUM=3.5 -Wno-dev -DFETCHCONTENT_BASE_DIR="$RW/deps"
    -DFETCHCONTENT_FULLY_DISCONNECTED=ON -Dspoa_optimize_for_native=OFF -Dspoa_use_simde=ON
    -DCMAKE_CXX_FLAGS="$FLAGS" -DCMAKE_C_FLAGS="$FLAGS"
    -DFETCHCONTENT_SOURCE_DIR_BIOPARSER="$SRC/bioparser-src" -DFETCHCONTENT_SOURCE_DIR_EDLIB="$SRC/edlib-src")
for dep in spoa thread_pool simde cereal biosoup; do
    CMAKE_ARGS+=("-DFETCHCONTENT_SOURCE_DIR_$(echo "$dep" | tr '[:lower:]' '[:upper:]')=$RAVEN/deps/$dep-src")
done
if [ "$TARGET" = native ]; then
    (cd "$RW" && cmake "$SRC/racon-src" "${CMAKE_ARGS[@]}" > cmake.log 2>&1) || { tail -30 "$RW/cmake.log"; die "cmake failed"; }
    (cd "$RW" && make -j "$JOBS" racon_exe > build.log 2>&1) || { grep -E "error" "$RW/build.log" | head -20; die "racon build failed"; }
    cp "$RW/bin/racon" "$OUT/bin/racon"
else
    (cd "$RW" && emcmake cmake "$SRC/racon-src" "${CMAKE_ARGS[@]}" -DCMAKE_EXE_LINKER_FLAGS="$LINK" > cmake.log 2>&1) \
        || { tail -30 "$RW/cmake.log"; die "cmake failed"; }
    (cd "$RW" && emmake make -j "$JOBS" racon_exe > build.log 2>&1) || { grep -E "error" "$RW/build.log" | head -20; die "racon build failed"; }
    install_bin "$RW/bin/racon.js" racon
fi

# --- tblastn, makeblastdb (tools/blast's build tree) ----------------------------------
if [ "$TARGET" != native ]; then
    BW="$BUILD_ROOT/build-blast-node"
    [ -f "$BW.make.log" ] || die "build BLAST+ first (tools/blast/build.sh)"
    if [ "$TARGET" = node ]; then
        for t in app/blast/tblastn app/blastdb/makeblastdb; do
            b="$(basename "$t")"
            [ -f "$BW/build/$t.js" ] || die "$b was not built in $BW"
            sed -e "s/new URL(\"$b\",/new URL(\"$b.js\",/g" "$BW/build/$t.js" > "$OUT/$b.js"
            cp "$BW/build/$t.wasm" "$OUT/$b.wasm"
        done
    else
        # As tools/blast/build.sh does for blastn/blastp: the toolkit's own link
        # command, with web flags.
        SHIMB="$BUILD_ROOT/wasm-shim"
        for t in app/blast/tblastn app/blastdb/makeblastdb; do
            b="$(basename "$t")"
            mlog="$BW/build/$(dirname "$t")/make_$b.log"  # the toolkit keeps a log per program
            line="$(grep -E "emxx-exec .* -o $b\$" "$mlog" | tail -1 || true)"
            [ -n "$line" ] || die "no link command for $b in $mlog"
            say "relink $b"
            args="${line#*emxx-exec}"; args="${args% -o $b}"
            # shellcheck disable=SC2086
            (cd "$BW/build/$(dirname "$t")" && eval "em++ $args" "$SHIMB/blast-sysv-ipc.o" $STDIO_LINK -O3 \
                -sMEMORY64=1 -pthread -fwasm-exceptions -sSUPPORT_LONGJMP=wasm -sUSE_ZLIB=1 -sUSE_BZIP2=1 \
                -sALLOW_MEMORY_GROWTH=1 -sMAXIMUM_MEMORY=16GB -sINITIAL_MEMORY=256MB -sSTACK_SIZE=4MB \
                -sDEFAULT_PTHREAD_STACK_SIZE=4MB -sPROXY_TO_PTHREAD=1 -sPTHREAD_POOL_SIZE_STRICT=0 \
                -sEXIT_RUNTIME=1 -sENVIRONMENT=web,worker -sMODULARIZE=1 -sEXPORT_ES6=1 -sINVOKE_RUN=0 \
                -sEXPORTED_RUNTIME_METHODS=callMain,FS,ENV -sFORCE_FILESYSTEM=1 -o "$OUT/$b.js")
        done
    fi
fi

# --- native reference: a venv with the patched package --------------------------------
if [ "$TARGET" = native ]; then
    PYV="${PY314:-python3.14}"
    VENV="$BUILD_ROOT/unicycler-venv"
    [ -x "$VENV/bin/python" ] || "$PYV" -m venv "$VENV"
    # BLAST+ reference: Homebrew's 2.17.0 (as for tools/blast). Its build prints
    # "Critical: ... MBEDTLS version mismatch" on stderr at every start, and Unicycler
    # treats any makeblastdb stderr as failure: drop that one line.
    for t in makeblastdb tblastn; do
        cat > "$OUT/bin/$t" <<EOF
#!/bin/bash
exec 3>&1
{ "$(command -v "$t" || echo /opt/homebrew/bin/$t)" "\$@" 2>&1 1>&3 3>&- | grep -v 'MBEDTLS version mismatch' >&2; } 3>&1
exit \${PIPESTATUS[0]}
EOF
        chmod +x "$OUT/bin/$t"
    done
fi
say "done -> $OUT"
ls "$OUT"
