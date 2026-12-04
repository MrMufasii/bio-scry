#!/usr/bin/env bash
#
# Build Primer3 2.6.1 (primer3_core: PCR primer design; GPL-2), natively (the
# reference) or as WebAssembly, from the same sources and flags. The genome
# browser's primer tools run it on the region the user is looking at.
#
# Its thermodynamic parameters (src/primer3_config) are compiled into the program
# (thal_parameters.c); the directory is also copied next to the build as
# primer3_config/ so that PRIMER_THERMODYNAMIC_PARAMETERS_PATH can be tested
# (test-node.sh runs both ways).
#
# -ffp-contract=off on both sides: melting temperatures and alignment scores are
# floating point, and WebAssembly has no fused multiply-add. (Upstream asks for
# -ffloat-store on thal.c, an x87 matter that clang ignores.)
#
# TARGET=native | node | web. Usage: tools/primer3/build.sh
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUILD_ROOT="${BUILD_ROOT:-$HOME/.cache/bioinfo-universal}"
TARGET="${TARGET:-native}"
JOBS="${JOBS:-4}"
DL="$BUILD_ROOT/dl"
SRC="$BUILD_ROOT/src/primer3"
WORK="$BUILD_ROOT/build-primer3-$TARGET"
if [ "$TARGET" = native ]; then OUT="$BUILD_ROOT/native/primer3"; else OUT="$BUILD_ROOT/dist-$TARGET/primer3"; fi
TOOLS=(primer3_core)
NAME=primer3
# 32-bit WebAssembly (faster; see toolchain.sh): a template of a few kb needs a few
# MB, and nothing is counted in `long`.
WASM_MEM32_TOOLS="primer3_core"
# shellcheck source=../common/toolchain.sh
source "$HERE/../common/toolchain.sh"

fetch https://github.com/primer3-org/primer3/archive/refs/tags/v2.6.1.tar.gz primer3-2.6.1.tar.gz
unpack primer3-2.6.1.tar.gz primer3-src

S="$SRC/primer3-src/src"
FLAGS="$OPT -ffp-contract=off -w"
objs=()
for f in primer3_boulder_main.c format_output.c read_boulder.c print_boulder.c p3_seq_lib.c \
         dpal.c thal.c thal_parameters.c oligotm.c amplicontm.c masker.c; do
    o="$WORK/${f%.c}.o"; objs+=("$o")
    # shellcheck disable=SC2086
    $CC $FLAGS -c "$S/$f" -o "$o"
done
# shellcheck disable=SC2086
$CXX $FLAGS -std=c++11 -c "$S/libprimer3.cc" -o "$WORK/libprimer3.o"
# shellcheck disable=SC2086
$CXX $FLAGS "${objs[@]}" "$WORK/libprimer3.o" -o "$WORK/primer3_core$EXE" $LINK -lm
install_bin "$WORK/primer3_core$EXE" primer3_core
rm -rf "$OUT/primer3_config"; cp -R "$S/primer3_config" "$OUT/primer3_config"
cp "$SRC/primer3-src/LICENSE" "$OUT/LICENSE"
say "done -> $OUT"
ls "$OUT"
