#!/usr/bin/env bash
#
# Build MAFFT 7.526 (multiple sequence alignment of DNA and protein; BSD), natively
# (the reference) or as WebAssembly, from the same sources with upstream's own
# Makefile (core/, without the extensions).
#
# MAFFT is a shell script (`mafft`) that starts programs from its libexec
# directory. The programs are built here; in the browser web/js/lib/mafft.js
# starts them with the arguments the script would (the page's shell has no `if`,
# `while` or awk, which the script needs). tools/mafft/test-node.sh checks the
# JavaScript driver against the script, command by command.
#
#   native: $OUT/mafft (upstream's script) and $OUT/libexec/<program>
#   node, web: $OUT/<program>.{js,wasm}
#
# Programs built: those the script runs for --auto, FFT-NS-1/2/i, L-INS-i, G-INS-i,
# E-INS-i, --adjustdirection(accurately), --add, --addfragments, --addfull,
# --addlong and --keeplength. Not built: PartTree (splittbfast; --auto takes it from
# 200,000 sequences), --large (nodepair), RNA structure, DASH, seeds, --anysymbol.
#
# One change to the programs, in the WebAssembly builds only (shim/stdin-file.[ch],
# no source patch): they read their input twice, with rewind(stdin), which works on
# the script's `< infile` but not on the stream a WebAssembly program gets as
# stdin. There, main() first copies a stdin that cannot be rewound to a temporary
# file. `version` (no input, `int main()`) is not built for WebAssembly.
#
# -ffp-contract=off on both sides: scores are floating point and WebAssembly has
# no fused multiply-add, which clang uses on arm64.
#
# TARGET=native | node | web. Usage: tools/mafft/build.sh
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUILD_ROOT="${BUILD_ROOT:-$HOME/.cache/bioinfo-universal}"
TARGET="${TARGET:-native}"
JOBS="${JOBS:-8}"
DL="$BUILD_ROOT/dl"
SRC="$BUILD_ROOT/src/mafft"
WORK="$BUILD_ROOT/build-mafft-$TARGET"
if [ "$TARGET" = native ]; then OUT="$BUILD_ROOT/native/mafft"; else OUT="$BUILD_ROOT/dist-$TARGET/mafft"; fi
VERSION=7.526
PROGS=(countlen f2cl makedirectionlist setdirection disttbfast tbfast dvtditr dndpre pairlocalalign addsingle)
[ "$TARGET" = native ] && PROGS=(version "${PROGS[@]}")
TOOLS=("${PROGS[@]}")
NAME=mafft
# shellcheck source=../common/toolchain.sh
source "$HERE/../common/toolchain.sh"

fetch "https://gitlab.com/sysimm/mafft/-/archive/v$VERSION/mafft-v$VERSION.tar.gz" "mafft-$VERSION.tar.gz"
echo "2d81ba74ad6181df3c662b882f529734f3eb78af9b205d6840ca345612bf6410  $DL/mafft-$VERSION.tar.gz" | shasum -a 256 -c - >/dev/null \
    || die "mafft-$VERSION.tar.gz: checksum mismatch"
unpack "mafft-$VERSION.tar.gz" mafft-src

# Upstream's Makefile builds in the source directory: a copy per target.
rm -rf "$WORK/core"; mkdir -p "$WORK"; cp -R "$SRC/mafft-src/core" "$WORK/core"
say "compiling ${PROGS[*]}"
EXTRA_C=""; EXTRA_L=""
if [ "$TARGET" != native ]; then
    cp "$HERE/shim/stdin-file.h" "$WORK/stdin-file.h"   # (a path without spaces for make)
    # shellcheck disable=SC2086
    $CC -O2 $OPT -c "$HERE/shim/stdin-file.c" -o "$WORK/stdin-file.o"
    EXTRA_C="-include $WORK/stdin-file.h"; EXTRA_L="$WORK/stdin-file.o"
fi
# shellcheck disable=SC2086
$MAKE_ -C "$WORK/core" -j "$JOBS" CC="$CC" CFLAGS="-O3 $OPT -ffp-contract=off -w $EXTRA_C" LDFLAGS="$EXTRA_L $LINK" \
    LIBDIR="$OUT/libexec" "${PROGS[@]}" mafft > "$WORK/make.log" 2>&1 || { tail -30 "$WORK/make.log"; die "make failed (see $WORK/make.log)"; }

if [ "$TARGET" = native ]; then
    rm -rf "$OUT/libexec"; mkdir -p "$OUT/libexec"
    for p in "${PROGS[@]}"; do cp "$WORK/core/$p" "$OUT/libexec/$p"; done
    cp "$WORK/core/mafft" "$OUT/mafft"; chmod 755 "$OUT/mafft"
else
    for p in "${PROGS[@]}"; do install_bin "$WORK/core/$p.js" "$p"; done
fi
cp "$SRC/mafft-src/license" "$OUT/LICENSE"
say "done -> $OUT"
ls -l "$OUT"
