#!/usr/bin/env bash
#
# Build the read-QC tools, natively (the reference) or as WebAssembly, from the
# same sources:
#
#   fastp 1.4.0      short-read QC, adapter and quality trimming (+ its libraries:
#                    ISA-L 2.32.1 igzip, libdeflate 1.24, Highway 1.3.0)
#   Filtlong 0.3.1   long-read filtering by length and quality
#   readstats        read counts, lengths, GC and quality for the QC screens (ours)
#
# ISA-L is built without its assembly kernels (arch=noarch) on both sides, so the
# native reference runs the same C code as the browser.
#
# TARGET=native | node | web. Usage: tools/qc/build.sh [tool...]
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUILD_ROOT="${BUILD_ROOT:-$HOME/.cache/bioinfo-universal}"
TARGET="${TARGET:-native}"
JOBS="${JOBS:-12}"
DL="$BUILD_ROOT/dl"
SRC="$BUILD_ROOT/src/qc"
WORK="$BUILD_ROOT/build-qc-$TARGET"
if [ "$TARGET" = native ]; then OUT="$BUILD_ROOT/native/qc"; else OUT="$BUILD_ROOT/dist-$TARGET/qc"; fi
TOOLS=("$@"); [ ${#TOOLS[@]} -gt 0 ] || TOOLS=(fastp filtlong readstats)
NAME=qc
# 32-bit WebAssembly (faster; see toolchain.sh): Filtlong (~250 MB whatever the input
# size; counts in long long). fastp stays 64-bit: it counts bases in `long` and sizes
# its duplicate filter in it (2^32 bits), both 32-bit in 32-bit WebAssembly.
WASM_MEM32_TOOLS="filtlong"
# shellcheck source=../common/toolchain.sh
source "$HERE/../common/toolchain.sh"
PREFIX="$WORK/prefix"
mkdir -p "$PREFIX/include" "$PREFIX/lib"
if [ "$TARGET" = native ]; then CMAKE=cmake; else CMAKE="emcmake cmake"; fi

build_isal() {
    fetch https://github.com/intel/isa-l/archive/refs/tags/v2.32.1.tar.gz isa-l-2.32.1.tar.gz
    unpack isa-l-2.32.1.tar.gz isa-l
    rm -rf "$WORK/isa-l"; cp -R "$SRC/isa-l" "$WORK/isa-l"; cd "$WORK/isa-l"
    local ar=ar; [ "$TARGET" = native ] || ar=emar
    make -f Makefile.unx -j "$JOBS" arch=noarch units=igzip CC="$CC" AR="$ar" \
        CFLAGS_noarch="$OPT -O2" lib > build.log 2>&1 || { grep -i error build.log | head; die "ISA-L failed"; }
    cp bin/isa-l.a "$PREFIX/lib/libisal.a"
    mkdir -p "$PREFIX/include/isa-l"; cp include/*.h "$PREFIX/include/isa-l/"
}

build_libdeflate() {
    fetch https://github.com/ebiggers/libdeflate/archive/refs/tags/v1.24.tar.gz libdeflate-1.24.tar.gz
    unpack libdeflate-1.24.tar.gz libdeflate
    mkdir -p "$WORK/libdeflate"; cd "$WORK/libdeflate"
    local objs=()
    for f in "$SRC"/libdeflate/lib/*.c "$SRC"/libdeflate/lib/*/cpu_features.c; do
        local o; o="$(basename "$(dirname "$f")")_$(basename "$f" .c).o"
        $CC $OPT -O2 -I"$SRC/libdeflate" -c "$f" -o "$o"; objs+=("$o")
    done
    rm -f libdeflate.a
    if [ "$TARGET" = native ]; then ar rcs libdeflate.a "${objs[@]}"; else emar rcs libdeflate.a "${objs[@]}"; fi
    cp libdeflate.a "$PREFIX/lib/"; cp "$SRC/libdeflate/libdeflate.h" "$PREFIX/include/"
}

build_highway() {
    fetch https://github.com/google/highway/archive/refs/tags/1.3.0.tar.gz highway-1.3.0.tar.gz
    unpack highway-1.3.0.tar.gz highway
    rm -rf "$WORK/highway"; mkdir -p "$WORK/highway"; cd "$WORK/highway"
    # shellcheck disable=SC2086
    $CMAKE "$SRC/highway" -DCMAKE_BUILD_TYPE=Release -DHWY_ENABLE_TESTS=OFF -DHWY_ENABLE_EXAMPLES=OFF \
        -DHWY_ENABLE_CONTRIB=OFF -DHWY_ENABLE_INSTALL=ON -DBUILD_SHARED_LIBS=OFF -DCMAKE_INSTALL_PREFIX="$PREFIX" \
        -DCMAKE_C_FLAGS="$OPT" -DCMAKE_CXX_FLAGS="$OPT" > cmake.log 2>&1 || { tail -20 cmake.log; die "Highway cmake failed"; }
    make -j "$JOBS" hwy > build.log 2>&1 || { grep -i error build.log | head; die "Highway failed"; }
    cp libhwy.a "$PREFIX/lib/"
    rm -rf "$PREFIX/include/hwy"; cp -R "$SRC/highway/hwy" "$PREFIX/include/hwy"
}

build_fastp() {
    fetch https://github.com/OpenGene/fastp/archive/refs/tags/v1.4.0.tar.gz fastp-1.4.0.tar.gz
    unpack fastp-1.4.0.tar.gz fastp
    [ -f "$PREFIX/lib/libisal.a" ] || build_isal
    [ -f "$PREFIX/lib/libdeflate.a" ] || build_libdeflate
    [ -f "$PREFIX/lib/libhwy.a" ] || build_highway
    local O="$WORK/fastp"; mkdir -p "$O"
    local srcs=("$SRC"/fastp/src/*.cpp) objs=() pids=()
    for f in "${srcs[@]}"; do
        local o="$O/$(basename "$f" .cpp).o"; objs+=("$o")
        [ "$o" -nt "$f" ] && continue
        # shellcheck disable=SC2086
        $CXX $OPT -O3 -std=c++17 -w -I"$SRC/fastp" -I"$PREFIX/include" -c "$f" -o "$o" 2>> "$O/build.log" &
        pids+=($!)
        if [ ${#pids[@]} -ge "$JOBS" ]; then wait "${pids[0]}" || die "fastp compile failed ($O/build.log)"; pids=("${pids[@]:1}"); fi
    done
    for p in ${pids[@]+"${pids[@]}"}; do wait "$p" || die "fastp compile failed ($O/build.log)"; done
    # shellcheck disable=SC2086
    $CXX $OPT "${objs[@]}" -o "$O/fastp$EXE" $LINK -L"$PREFIX/lib" -lisal -ldeflate -lhwy -lpthread \
        2>> "$O/build.log" || { tail -20 "$O/build.log"; die "fastp link failed"; }
    install_bin "$O/fastp$EXE" fastp
}

build_filtlong() {
    fetch https://github.com/rrwick/Filtlong/archive/refs/tags/v0.3.1.tar.gz filtlong-0.3.1.tar.gz
    unpack filtlong-0.3.1.tar.gz filtlong
    local O="$WORK/filtlong"; mkdir -p "$O"
    # shellcheck disable=SC2086
    $CXX $OPT -O3 -std=c++14 -w -I"$SRC/filtlong/src" "$SRC"/filtlong/src/*.cpp \
        -o "$O/filtlong$EXE" $LINK -lz -lpthread 2> "$O/build.log" || { tail -20 "$O/build.log"; die "Filtlong failed"; }
    install_bin "$O/filtlong$EXE" filtlong
}

build_readstats() {
    local O="$WORK/readstats"; mkdir -p "$O"
    # shellcheck disable=SC2086
    $CC $OPT -O2 -Wall "$HERE/readstats.c" -o "$O/readstats$EXE" $LINK -lz
    install_bin "$O/readstats$EXE" readstats
}

for t in "${TOOLS[@]}"; do
    say "building $t"
    "build_$t"
    cd "$HERE"
done
say "done -> $OUT"
ls "$OUT"
