#!/usr/bin/env bash
#
# Mash 2.3 (MinHash distances; MOB-suite's nearest-plasmid search), natively (the
# reference) or as WebAssembly, from the same sources and flags. Its libraries:
#
#   Cap'n Proto 1.2.0  sketch file format (libkj + libcapnp only). The schema
#                      compiler (capnp, capnpc-c++) is built once for this machine
#                      and generates MinHash.capnp.c++ for every target.
#   GSL 2.8            p-values (gsl_cdf_binomial_Q), static.
#
# TARGET=native | node | web. Usage: tools/mash/build.sh
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUILD_ROOT="${BUILD_ROOT:-$HOME/.cache/bioinfo-universal}"
TARGET="${TARGET:-native}"
JOBS="${JOBS:-4}"
DL="$BUILD_ROOT/dl"
SRC="$BUILD_ROOT/src/mash"
WORK="$BUILD_ROOT/build-mash-$TARGET"
if [ "$TARGET" = native ]; then OUT="$BUILD_ROOT/native/mash"; else OUT="$BUILD_ROOT/dist-$TARGET/mash"; fi
NAME=mash
# shellcheck source=../common/toolchain.sh
source "$HERE/../common/toolchain.sh"

fetch https://github.com/marbl/Mash/archive/refs/tags/v2.3.tar.gz mash-2.3.tar.gz
fetch https://capnproto.org/capnproto-c++-1.2.0.tar.gz capnproto-c++-1.2.0.tar.gz
fetch https://ftp.gnu.org/gnu/gsl/gsl-2.8.tar.gz gsl-2.8.tar.gz
unpack mash-2.3.tar.gz mash-2.3
unpack capnproto-c++-1.2.0.tar.gz capnproto-1.2.0
unpack gsl-2.8.tar.gz gsl-2.8

# Same compile flags on both sides; no fused multiply-adds (WebAssembly has none),
# so GSL's p-values come out the same.
FLAGS="$OPT -ffp-contract=off"
mkdir -p "$WORK"

# --- Cap'n Proto schema compiler, for this machine (shared by all targets) ---------------
HOSTCAPNP="$BUILD_ROOT/capnp-host"
if [ ! -x "$HOSTCAPNP/bin/capnpc-c++" ]; then
    say "Cap'n Proto compiler (host)"
    rm -rf "$BUILD_ROOT/build-capnp-host"; mkdir -p "$BUILD_ROOT/build-capnp-host"
    (cd "$BUILD_ROOT/build-capnp-host" && cmake "$SRC/capnproto-1.2.0" -G Ninja -DCMAKE_BUILD_TYPE=Release \
        -DBUILD_TESTING=OFF -DWITH_OPENSSL=OFF -DWITH_ZLIB=OFF -DCMAKE_INSTALL_PREFIX="$HOSTCAPNP" > cmake.log 2>&1 \
        && ninja -j "$JOBS" install > build.log 2>&1) || die "host capnp build failed ($BUILD_ROOT/build-capnp-host)"
fi

# --- libkj + libcapnp for this target ------------------------------------------------------
CAPNP="$WORK/capnp-install"
if [ ! -f "$CAPNP/lib/libcapnp.a" ]; then
    say "Cap'n Proto library"
    rm -rf "$WORK/capnp"; mkdir -p "$WORK/capnp"
    CM=(cmake); [ "$TARGET" = native ] || CM=(emcmake cmake)
    # kj's async/fiber and HTTP parts are not built (Mash uses messages only).
    # -include cstddef: Emscripten's libc++ no longer brings std::nullptr_t in transitively.
    (cd "$WORK/capnp" && "${CM[@]}" "$SRC/capnproto-1.2.0" -G Ninja -DCMAKE_BUILD_TYPE=Release \
        -DBUILD_TESTING=OFF -DWITH_OPENSSL=OFF -DWITH_ZLIB=OFF -DWITH_FIBERS=OFF \
        -DCMAKE_CXX_FLAGS="$FLAGS -include cstddef" -DCMAKE_C_FLAGS="$FLAGS" -DCMAKE_INSTALL_PREFIX="$CAPNP" > cmake.log 2>&1 \
        && ninja -j "$JOBS" kj capnp > build.log 2>&1) || { tail -20 "$WORK/capnp/build.log"; die "capnp build failed"; }
    mkdir -p "$CAPNP/lib" "$CAPNP/include"
    find "$WORK/capnp" -name "libkj.a" -exec cp {} "$CAPNP/lib/" \;
    find "$WORK/capnp" -name "libcapnp.a" -exec cp {} "$CAPNP/lib/" \;
    (cd "$SRC/capnproto-1.2.0/src" && find kj capnp -name "*.h" -o -name "*.capnp" | cpio -pdm "$CAPNP/include" 2>/dev/null)
fi

# --- GSL --------------------------------------------------------------------------------------
GSL="$WORK/gsl-install"
if [ ! -f "$GSL/lib/libgsl.a" ]; then
    say "GSL"
    rm -rf "$WORK/gsl"; mkdir -p "$WORK/gsl"
    if [ "$TARGET" = native ]; then
        (cd "$WORK/gsl" && "$SRC/gsl-2.8/configure" --disable-shared --prefix="$GSL" CFLAGS="$FLAGS" > configure.log 2>&1) \
            || die "gsl configure failed"
    else
        # shellcheck disable=SC2086
        (cd "$WORK/gsl" && emconfigure "$SRC/gsl-2.8/configure" --host=x86_64-unknown-linux --disable-shared \
            --prefix="$GSL" CFLAGS="$FLAGS" LDFLAGS="$LINK_CONFIGURE" > configure.log 2>&1) || die "gsl configure failed"
    fi
    (cd "$WORK/gsl" && $MAKE_ -j "$JOBS" > build.log 2>&1 && $MAKE_ install > install.log 2>&1) \
        || { tail -20 "$WORK/gsl/build.log"; die "gsl build failed"; }
fi

# --- Mash -----------------------------------------------------------------------------------
M="$SRC/mash-2.3/src/mash"
if [ ! -f "$M/capnp/MinHash.capnp.c++" ]; then
    say "generating MinHash.capnp.c++"
    (cd "$M/capnp" && PATH="$HOSTCAPNP/bin:$PATH" capnp compile -I "$HOSTCAPNP/include" -oc++ MinHash.capnp)
fi
say "compiling Mash"
OBJ="$WORK/obj"; rm -rf "$OBJ"; mkdir -p "$OBJ"
SOURCES=(Command CommandBounds CommandContain CommandDistance CommandTaxScreen CommandScreen CommandTriangle
         CommandFind CommandInfo CommandPaste CommandSketch CommandList hash HashList HashPriorityQueue HashSet
         MinHashHeap MurmurHash3 mash Sketch sketchParameterSetup)
pids=()
for s in "${SOURCES[@]}"; do
    # shellcheck disable=SC2086
    $CXX -c $FLAGS -O3 -std=c++14 -I"$SRC/mash-2.3/src" -I"$CAPNP/include" -I"$GSL/include" \
        -o "$OBJ/$s.o" "$M/$s.cpp" &
    pids+=($!)
    if [ ${#pids[@]} -ge "$JOBS" ]; then wait "${pids[0]}"; pids=("${pids[@]:1}"); fi
done
# shellcheck disable=SC2086
$CXX -c $FLAGS -O3 -std=c++14 -I"$SRC/mash-2.3/src" -I"$CAPNP/include" -o "$OBJ/MinHash.capnp.o" "$M/capnp/MinHash.capnp.c++"
for p in "${pids[@]}"; do wait "$p"; done

LIBS=("$CAPNP/lib/libcapnp.a" "$CAPNP/lib/libkj.a" "$GSL/lib/libgsl.a" "$GSL/lib/libgslcblas.a")
if [ "$TARGET" = native ]; then
    $CXX -O3 -o "$OUT/mash" "$OBJ"/*.o "${LIBS[@]}" -lz -lm -lpthread
else
    # shellcheck disable=SC2086
    $CXX $LINK -o "$WORK/mash.js" "$OBJ"/*.o "${LIBS[@]}"
    install_bin "$WORK/mash.js" mash
fi
say "done -> $OUT"
ls -la "$OUT"
