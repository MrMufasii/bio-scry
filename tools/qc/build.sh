#!/usr/bin/env bash
#
# Build the read-QC tools, natively (the reference) or as WebAssembly, from the
# same sources:
#
#   fastp 1.4.0      short-read QC, adapter and quality trimming (+ its libraries:
#                    ISA-L 2.32.1 igzip, libdeflate 1.24, Highway 1.3.0)
#   Filtlong 0.3.1   long-read filtering by length and quality
#   readstats        read counts, lengths, GC and quality for the QC screens (ours)
#   fracgather       species identification / contamination check: sourmash's sketch
#                    and gather in C (ours; database from make-gtdb-db.py)
#   chopper 0.15.0   long-read quality/length filter (Rust; minimap2 inside). WebAssembly
#                    through Rust's wasm32-unknown-emscripten target, without threads
#                    (stable Rust's prebuilt std has no atomics), so it runs -t 1,
#                    which is chopper's sequential and order-preserving path.
#   porechop         Porechop_ABI 0.5.0's adapter trimming and read splitting: our C++
#                    driver (porechop-driver.cpp) around its own SeqAn alignment code,
#                    threaded; output byte-identical to upstream (known-adapter mode)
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
TOOLS=("$@"); [ ${#TOOLS[@]} -gt 0 ] || TOOLS=(fastp filtlong readstats fracgather chopper porechop)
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
    [ -f "$ZNG/lib/libz.a" ] || build_zlibng   # reads its gzip input twice
    local O="$WORK/filtlong"; mkdir -p "$O"
    # shellcheck disable=SC2086
    $CXX $OPT -O3 -std=c++14 -w -I"$ZNG/include" -I"$SRC/filtlong/src" "$SRC"/filtlong/src/*.cpp \
        -o "$O/filtlong$EXE" "$ZNG/lib/libz.a" $LINK -lpthread 2> "$O/build.log" || { tail -20 "$O/build.log"; die "Filtlong failed"; }
    install_bin "$O/filtlong$EXE" filtlong
}

build_readstats() {
    # zlib-ng, as fracgather: reading the gzip input is most of its time, and
    # Emscripten's zlib inflates at a third of the speed of the system's zlib
    [ -f "$ZNG/lib/libz.a" ] || build_zlibng
    local O="$WORK/readstats"; mkdir -p "$O"
    # shellcheck disable=SC2086
    $CC $OPT -O2 -Wall -I"$ZNG/include" "$HERE/readstats.c" -o "$O/readstats$EXE" "$ZNG/lib/libz.a" $LINK
    install_bin "$O/readstats$EXE" readstats
}

# zlib-ng 2.2.5 in zlib-compatible mode for fracgather's gzip input: about twice as
# fast as Emscripten's zlib in WebAssembly (natively it uses NEON). Not used for
# chopper: its Rust zlib-rs decoder was already as fast (measured, no difference).
ZNG="$PREFIX/zng"
build_zlibng() {
    local dir="$ZNG" flags="$OPT"
    fetch https://github.com/zlib-ng/zlib-ng/archive/refs/tags/2.2.5.tar.gz zlib-ng-2.2.5.tar.gz
    unpack zlib-ng-2.2.5.tar.gz zlib-ng
    rm -rf "$WORK/zlib-ng"; mkdir -p "$WORK/zlib-ng" "$dir/lib" "$dir/include"; cd "$WORK/zlib-ng"
    # shellcheck disable=SC2086
    $CMAKE "$SRC/zlib-ng" -DCMAKE_BUILD_TYPE=Release -DZLIB_COMPAT=ON -DBUILD_SHARED_LIBS=OFF \
        -DZLIB_ENABLE_TESTS=OFF -DZLIBNG_ENABLE_TESTS=OFF -DWITH_GTEST=OFF -DCMAKE_C_FLAGS="$flags" \
        > cmake.log 2>&1 || { tail -20 cmake.log; die "zlib-ng cmake failed"; }
    make -j "$JOBS" zlib > build.log 2>&1 || { grep -i error build.log | head; die "zlib-ng failed"; }
    cp libz.a "$dir/lib/"; cp zlib.h zconf.h zlib_name_mangling.h "$dir/include/"
}

build_fracgather() {
    [ -f "$ZNG/lib/libz.a" ] || build_zlibng
    local O="$WORK/fracgather"; mkdir -p "$O"
    # shellcheck disable=SC2086
    $CC $OPT -O2 -Wall -ffp-contract=off -I"$ZNG/include" "$HERE/fracgather.c" -o "$O/fracgather$EXE" \
        "$ZNG/lib/libz.a" $LINK -lm
    install_bin "$O/fracgather$EXE" fracgather
}

build_chopper() {
    fetch https://github.com/wdecoster/chopper/archive/refs/tags/v0.15.0.tar.gz chopper-0.15.0.tar.gz
    unpack chopper-0.15.0.tar.gz chopper
    command -v cargo >/dev/null || die "cargo not found (Rust: https://rustup.rs)"
    local O="$WORK/chopper"; mkdir -p "$O"
    if [ "$TARGET" = native ]; then
        (cd "$SRC/chopper" && CARGO_TARGET_DIR="$O" cargo build --release --locked -j "$JOBS") > "$O/build.log" 2>&1 \
            || { tail -20 "$O/build.log"; die "chopper failed"; }
        install_bin "$O/release/chopper" chopper
        return
    fi
    rustup target list --installed | grep -qx wasm32-unknown-emscripten \
        || die "missing Rust target: rustup target add wasm32-unknown-emscripten"
    # minimap2-sys (chopper's contaminant filter) compiles minimap2's SSE alignment
    # kernels only for x86_64 and arm; here they go through WebAssembly SIMD.
    local mm2; mm2=$(ls -d "${CARGO_HOME:-$HOME/.cargo}"/registry/src/*/minimap2-sys-0.1.30*/minimap2 2>/dev/null | head -1)
    if [ -z "$mm2" ]; then
        (cd "$SRC/chopper" && cargo fetch --locked) > "$O/fetch.log" 2>&1 || die "cargo fetch failed"
        mm2=$(ls -d "${CARGO_HOME:-$HOME/.cargo}"/registry/src/*/minimap2-sys-0.1.30*/minimap2 | head -1)
    fi
    for f in extz2 extd2 exts2; do emcc -O2 -msimd128 -msse4.1 -I"$mm2" -c "$mm2/ksw2_${f}_sse.c" -o "$O/ksw2_$f.o"; done
    rm -f "$O/libksw2sse.a"; emar rcs "$O/libksw2sse.a" "$O"/ksw2_*.o
    # 32-bit WebAssembly (Rust has no 64-bit Emscripten target), no pthreads.
    local env="-sENVIRONMENT=node -sNODERAWFS=1"
    [ "$TARGET" = web ] && env="-sENVIRONMENT=web,worker -sMODULARIZE=1 -sEXPORT_ES6=1 -sINVOKE_RUN=0 \
        -sEXPORTED_RUNTIME_METHODS=callMain,FS,ENV -sFORCE_FILESYSTEM=1"
    local rf="-C target-feature=+simd128 -C link-arg=$O/libksw2sse.a" a
    for a in -O3 -sUSE_ZLIB=1 -sALLOW_MEMORY_GROWTH=1 -sMAXIMUM_MEMORY=4GB -sSTACK_SIZE=8MB -sEXIT_RUNTIME=1 $env; do
        rf="$rf -C link-arg=$a"
    done
    (cd "$SRC/chopper" && CFLAGS_wasm32_unknown_emscripten="-O2 -msimd128 -msse4.1" RUSTFLAGS="$rf" \
        CARGO_TARGET_DIR="$O" cargo build --release --locked -j "$JOBS" --target wasm32-unknown-emscripten) \
        > "$O/build.log" 2>&1 || { tail -20 "$O/build.log"; die "chopper failed"; }
    install_bin "$O/wasm32-unknown-emscripten/release/chopper.js" chopper
}

# Porechop_ABI 0.5.0's trimming and splitting: our C++ driver (porechop-driver.cpp) around
# its own alignment code (adapter_align.cpp, alignment.cpp, SeqAn 2 headers it ships), with
# the adapter list generated from its adapters.py.
build_porechop() {
    fetch https://github.com/bonsai-team/Porechop_ABI/archive/refs/tags/v0.5.0.tar.gz porechop_abi-0.5.0.tar.gz
    unpack porechop_abi-0.5.0.tar.gz porechop_abi
    [ -f "$ZNG/lib/libz.a" ] || build_zlibng
    local O="$WORK/porechop" P="$SRC/porechop_abi/porechop"; mkdir -p "$O"
    python3 -I "$HERE/porechop-adapters.py" "$SRC/porechop_abi" "$O/porechop-adapters.inc"
    # without -msse4.1: SeqAn would take the x86 path (_mm_pause) in its spin lock
    local f o="${OPT/-msse4.1/}"
    for f in adapter_align alignment; do
        # shellcheck disable=SC2086
        $CXX $o -O3 -DNDEBUG -std=c++14 -I"$P/include" -c "$P/src/$f.cpp" -o "$O/$f.o"
    done
    # shellcheck disable=SC2086
    $CXX $o -O2 -std=c++14 -I"$P/include" -I"$O" -I"$ZNG/include" -c "$HERE/porechop-driver.cpp" -o "$O/driver.o"
    # shellcheck disable=SC2086
    $CXX $OPT "$O/driver.o" "$O/adapter_align.o" "$O/alignment.o" -o "$O/porechop$EXE" \
        "$ZNG/lib/libz.a" $LINK -lpthread
    install_bin "$O/porechop$EXE" porechop
}

for t in "${TOOLS[@]}"; do
    say "building $t"
    "build_$t"
    cd "$HERE"
done
say "done -> $OUT"
ls "$OUT"
