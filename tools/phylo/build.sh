#!/usr/bin/env bash
#
# Build the phylogeny tools, natively (the reference) or as WebAssembly, from the
# same sources:
#
#   snp-sites 2.5.1   variable sites of an alignment (snippy-core's core.aln)
#   snp-dists 1.2.0   pairwise SNP distances from a core alignment (OpenMP)
#   FastTree 2.2.0    approximate maximum-likelihood trees (OpenMP build, FastTreeMP)
#   IQ-TREE 2.4.0     maximum-likelihood trees, ModelFinder, ultrafast bootstrap (OpenMP)
#
# TARGET=native | node | web. Usage: tools/phylo/build.sh [tool...]
# (tools: snpsites snpdists fasttree iqtree; all of them when none is named)
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUILD_ROOT="${BUILD_ROOT:-$HOME/.cache/bioinfo-universal}"
TARGET="${TARGET:-native}"
JOBS="${JOBS:-12}"
DL="$BUILD_ROOT/dl"
SRC="$BUILD_ROOT/src/phylo"
WORK="$BUILD_ROOT/build-phylo-$TARGET"
if [ "$TARGET" = native ]; then OUT="$BUILD_ROOT/native/phylo"; else OUT="$BUILD_ROOT/dist-$TARGET/phylo"; fi
TOOLS=("$@"); [ ${#TOOLS[@]} -gt 0 ] || TOOLS=(snpsites snpdists fasttree iqtree)
NAME=phylo
# shellcheck source=../common/toolchain.sh
source "$HERE/../common/toolchain.sh"

# OpenMP: Apple clang has none natively (use Homebrew's libomp when present);
# Emscripten builds LLVM's libomp on pthreads, with the ticket-lock default
# that SPAdes needs (tools/spades/shim/kmp-lock-default.c).
OMP_C=""; OMP_L=""
if [ "$TARGET" = native ]; then
    LIBOMP="$(brew --prefix libomp 2>/dev/null || true)"
    if [ -n "$LIBOMP" ] && [ -d "$LIBOMP" ]; then
        OMP_C="-Xpreprocessor -fopenmp -I$LIBOMP/include"; OMP_L="-L$LIBOMP/lib -lomp"
    fi
else
    mkdir -p "$WORK"
    emcc -O2 -pthread $MEM64 -c "$HERE/../spades/shim/kmp-lock-default.c" -o "$WORK/kmp-lock-default.o"
    OMP_C="-fopenmp"; OMP_L="-fopenmp $WORK/kmp-lock-default.o"
fi

build_snpsites() {
    fetch https://github.com/sanger-pathogens/snp-sites/archive/refs/tags/v2.5.1.tar.gz snp-sites-2.5.1.tar.gz
    unpack snp-sites-2.5.1.tar.gz snp-sites
    mkdir -p "$WORK/snp-sites"
    local S="$SRC/snp-sites/src"
    echo '#define PACKAGE_VERSION "2.5.1"' > "$WORK/snp-sites/config.h"   # autoconf's, minimal
    # shellcheck disable=SC2086
    $CC $OPT -I"$WORK/snp-sites" -I"$S" "$S"/main.c "$S"/snp-sites.c "$S"/alignment-file.c \
        "$S"/vcf.c "$S"/phylib-of-snp-sites.c "$S"/fasta-of-snp-sites.c \
        -o "$WORK/snp-sites/snp-sites$EXE" $LINK -lz -lm
    install_bin "$WORK/snp-sites/snp-sites$EXE" snp-sites
}

build_snpdists() {
    fetch https://github.com/tseemann/snp-dists/archive/refs/tags/v1.2.0.tar.gz snp-dists-1.2.0.tar.gz
    unpack snp-dists-1.2.0.tar.gz snp-dists
    mkdir -p "$WORK/snp-dists"
    # shellcheck disable=SC2086
    $CC $OPT -ffp-contract=off $OMP_C -DVERSION=\"1.2.0\" -I"$SRC/snp-dists" "$SRC/snp-dists/main.c" \
        -o "$WORK/snp-dists/snp-dists$EXE" $LINK $OMP_L -lz -lm
    install_bin "$WORK/snp-dists/snp-dists$EXE" snp-dists
}

build_fasttree() {
    fetch https://github.com/morgannprice/fasttree/archive/refs/tags/v2.2.0.tar.gz fasttree-2.2.0.tar.gz
    unpack fasttree-2.2.0.tar.gz fasttree
    mkdir -p "$WORK/fasttree"
    # Upstream's recommended flags (2.2 is double precision by default, as the
    # distributed binaries).
    # -ffp-contract=off: no fused multiply-add on arm64, which WebAssembly lacks,
    # so native and browser give the same numbers.
    local f=(-finline-functions -funroll-loops -ffp-contract=off)
    # SSE3 kernels (USE_SSE3) only under native x86; WebAssembly and arm64 take the
    # portable loops, the same code on both sides.
    # shellcheck disable=SC2086
    $CC $OPT -O3 "${f[@]}" $OMP_C -DOPENMP "$SRC/fasttree/FastTree.c" \
        -o "$WORK/fasttree/FastTree$EXE" $LINK $OMP_L -lm
    install_bin "$WORK/fasttree/FastTree$EXE" FastTree
}

build_iqtree() {
    # The release archive has no submodules: lsd2 (dating) is fetched at the commit
    # v2.4.0 pins. CMAPLE, the other submodule, is left out (USE_CMAPLE=OFF, as in
    # upstream's Windows builds): it is a separate method for very large, very
    # similar alignments. So is terraphast (USE_TERRAPHAST=OFF; terrace counts for
    # partitioned alignments): current clang rejects its clamped_uint.cpp.
    fetch https://github.com/iqtree/iqtree2/archive/refs/tags/v2.4.0.tar.gz iqtree-2.4.0.tar.gz
    fetch https://github.com/tothuhien/lsd2/archive/c61110f3a4fa05325b45c97b2134792ff9d55d4c.tar.gz iqtree-lsd2-c61110f.tar.gz
    fetch https://gitlab.com/libeigen/eigen/-/archive/3.4.0/eigen-3.4.0.tar.gz eigen-3.4.0.tar.gz
    fetch https://archives.boost.io/release/1.86.0/source/boost_1_86_0.tar.bz2 boost_1_86_0.tar.bz2
    if [ ! -d "$SRC/iqtree" ]; then
        unpack iqtree-2.4.0.tar.gz iqtree
        tar xf "$DL/iqtree-lsd2-c61110f.tar.gz" -C "$SRC/iqtree/lsd2" --strip-components=1
    fi
    unpack eigen-3.4.0.tar.gz eigen-3.4.0
    if [ ! -d "$SRC/boost-1.86.0/boost" ]; then   # headers only (boost/math's binomial distribution)
        mkdir -p "$SRC/boost-1.86.0"
        tar xjf "$DL/boost_1_86_0.tar.bz2" -C "$SRC/boost-1.86.0" --strip-components=1 boost_1_86_0/boost boost_1_86_0/LICENSE_1_0.txt
    fi
    mkdir -p "$WORK/iqtree"; cd "$WORK/iqtree"
    # The same arithmetic on both sides:
    # - likelihood kernels: IQ-TREE's 128-bit SSE kernels (Vec2d). Native arm64 runs
    #   them through sse2neon (upstream's own arm64 build), WebAssembly through
    #   Emscripten's SSE headers (128-bit WebAssembly SIMD). IQTREE_FLAGS=novx: no
    #   AVX/FMA kernels (upstream sets it on arm64 too).
    # - -ffp-contract=off: no fused multiply-add on arm64, which WebAssembly lacks.
    # - EIGEN_DONT_VECTORIZE: Eigen's NEON code calls fused multiply-add directly,
    #   its SSE code cannot; the plain loops are the same code on both sides.
    local f="-ffp-contract=off -DEIGEN_DONT_VECTORIZE"
    local common=(-DCMAKE_BUILD_TYPE=Release -DCMAKE_POLICY_VERSION_MINIMUM=3.5 -Wno-dev
        -DUSE_CMAPLE=OFF -DUSE_TERRAPHAST=OFF -DEIGEN3_INCLUDE_DIR="$SRC/eigen-3.4.0"
        -DBoost_INCLUDE_DIR="$SRC/boost-1.86.0" -DBoost_NO_SYSTEM_PATHS=ON -DBoost_NO_BOOST_CMAKE=ON)
    if [ "$TARGET" = native ]; then
        [ -n "$OMP_C" ] || die "IQ-TREE needs OpenMP: brew install libomp"
        cmake "$SRC/iqtree" "${common[@]}" -DCMAKE_C_FLAGS="$f" -DCMAKE_CXX_FLAGS="$f -I$LIBOMP/include" \
            -DCMAKE_EXE_LINKER_FLAGS="-L$LIBOMP/lib" > cmake.log 2>&1 || { tail -30 cmake.log; die "cmake failed"; }
        make -j "$JOBS" iqtree2 > build.log 2>&1 || { grep -E "error" build.log | head -20; die "build failed"; }
        cp iqtree2 "$OUT/iqtree2"
        # iqtree2-musl-libm: the same objects, linked with musl's exp, log, pow, sin
        # and cos (the C library of the WebAssembly build, from the Emscripten SDK's
        # sources) ahead of macOS's. The two libraries round some results differently
        # in the last bit, and that is the one numeric difference left between native
        # and WebAssembly: this binary gives the WebAssembly build's output byte for
        # byte (tools/phylo/test-node.sh), iqtree2 itself the same tree with
        # differences from about the sixth digit on some alignments.
        # -U__FP_FAST_FMA: musl's code takes a fused multiply-add path when it is set.
        local musl; musl="$(dirname "$(command -v emcc 2>/dev/null || echo /none/emcc)")/system/lib/libc/musl"
        if [ -d "$musl/src/math" ]; then
            mkdir -p musl-libm; local objs=() m
            for m in exp exp_data exp2 exp2f_data log log_data log2 log2_data log10 pow pow_data sin cos \
                     __sin __cos __rem_pio2 __rem_pio2_large asin hypot frexp scalbn ldexp nextafter log1p expm1 \
                     __math_oflow __math_uflow __math_xflow __math_divzero __math_invalid; do
                cc -O2 -ffp-contract=off -fno-builtin -U__FP_FAST_FMA -include "$HERE/shim/musl-libm/features.h" \
                    -I"$HERE/shim/musl-libm" -I"$musl/src/internal" -I"$musl/arch/generic" -I"$musl/src/math" \
                    -c "$musl/src/math/$m.c" -o "musl-libm/$m.o"
                objs+=("musl-libm/$m.o")
            done
            cc -O2 -ffp-contract=off -fno-builtin -c "$HERE/shim/musl-libm/darwin.c" -o musl-libm/darwin.o
            rm -f musl-libm/libmuslm.a; ar rcs musl-libm/libmuslm.a "${objs[@]}" musl-libm/darwin.o
            bash -c "$(sed "s#-o iqtree2 #-o iqtree2-musl-libm $PWD/musl-libm/libmuslm.a #" CMakeFiles/iqtree2.dir/link.txt)" \
                > link-musl.log 2>&1 || { tail -5 link-musl.log; die "iqtree2-musl-libm: link failed"; }
            cp iqtree2-musl-libm "$OUT/iqtree2-musl-libm"
        else
            say "no Emscripten SDK on PATH: iqtree2-musl-libm (for the test) not built"
        fi
    else
        # Emscripten's libomp passes at most 32 shared variables to a parallel
        # region; IQ-TREE's kernels have more (shim/kmp-invoke-microtask.cpp).
        # shellcheck disable=SC2086
        em++ -O2 -std=c++17 -pthread $MEM64 -c "$HERE/shim/kmp-invoke-microtask.cpp" -o "$WORK/kmp-invoke-microtask.o"
        # shellcheck disable=SC2086
        emcmake cmake "$SRC/iqtree" "${common[@]}" -DIQTREE_FLAGS=novx \
            -DCMAKE_C_FLAGS="$OPT $f" -DCMAKE_CXX_FLAGS="$OPT $f" \
            -DCMAKE_EXE_LINKER_FLAGS="$LINK $OMP_L $WORK/kmp-invoke-microtask.o" > cmake.log 2>&1 || { tail -30 cmake.log; die "cmake failed"; }
        emmake make -j "$JOBS" iqtree2 > build.log 2>&1 || { grep -E "error" build.log | head -20; die "build failed"; }
        install_bin "$WORK/iqtree/iqtree2.js" iqtree2
    fi
}

for t in "${TOOLS[@]}"; do
    say "building $t"
    "build_$t"
    cd "$HERE"
done
say "done -> $OUT"
ls "$OUT"
