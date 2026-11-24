#!/usr/bin/env bash
#
# Build the phylogeny tools, natively (the reference) or as WebAssembly, from the
# same sources:
#
#   snp-sites 2.5.1   variable sites of an alignment (snippy-core's core.aln)
#   snp-dists 1.2.0   pairwise SNP distances from a core alignment (OpenMP)
#   FastTree 2.2.0    approximate maximum-likelihood trees (OpenMP build, FastTreeMP)
#
# TARGET=native | node | web. Usage: tools/phylo/build.sh [tool...]
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUILD_ROOT="${BUILD_ROOT:-$HOME/.cache/bioinfo-universal}"
TARGET="${TARGET:-native}"
JOBS="${JOBS:-12}"
DL="$BUILD_ROOT/dl"
SRC="$BUILD_ROOT/src/phylo"
WORK="$BUILD_ROOT/build-phylo-$TARGET"
if [ "$TARGET" = native ]; then OUT="$BUILD_ROOT/native/phylo"; else OUT="$BUILD_ROOT/dist-$TARGET/phylo"; fi
TOOLS=("$@"); [ ${#TOOLS[@]} -gt 0 ] || TOOLS=(snpsites snpdists fasttree)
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
    emcc -O2 -pthread -sMEMORY64=1 -c "$HERE/../spades/shim/kmp-lock-default.c" -o "$WORK/kmp-lock-default.o"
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

for t in "${TOOLS[@]}"; do
    say "building $t"
    "build_$t"
    cd "$HERE"
done
say "done -> $OUT"
ls "$OUT"
