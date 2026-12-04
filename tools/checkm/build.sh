#!/usr/bin/env bash
#
# Build the C tools CheckM 1.2 runs, natively (the reference) or as WebAssembly,
# from the same sources:
#
#   prodigal 2.6.3                  gene calling (CheckM runs the binary)
#   hmmalign, hmmfetch, hmmsearch   HMMER 3.4, from the Bakta tools build
#                                   (tools/bakta/build-tools.sh cmscan): copied, not rebuilt
#
# pplacer and guppy (OCaml) are built by tools/checkm/build-pplacer.sh.
# Prodigal does its gene scoring in doubles: -ffp-contract=off on both sides
# (native arm64 would otherwise fuse multiply-adds, which WebAssembly cannot).
#
# TARGET=native | node | web. Usage: tools/checkm/build.sh [tool...]
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUILD_ROOT="${BUILD_ROOT:-$HOME/.cache/bioinfo-universal}"
TARGET="${TARGET:-native}"
JOBS="${JOBS:-4}"
DL="$BUILD_ROOT/dl"
SRC="$BUILD_ROOT/src/checkm"
WORK="$BUILD_ROOT/build-checkm-$TARGET"
if [ "$TARGET" = native ]; then OUT="$BUILD_ROOT/native/checkm"; else OUT="$BUILD_ROOT/dist-$TARGET/checkm"; fi
TOOLS=("$@"); [ ${#TOOLS[@]} -gt 0 ] || TOOLS=(prodigal hmmer)
NAME=checkm
# shellcheck source=../common/toolchain.sh
source "$HERE/../common/toolchain.sh"

build_prodigal() {
    fetch https://github.com/hyattpd/Prodigal/archive/refs/tags/v2.6.3.tar.gz prodigal-2.6.3.tar.gz
    unpack prodigal-2.6.3.tar.gz prodigal
    mkdir -p "$WORK/prodigal"
    # shellcheck disable=SC2046
    $CC $OPT -ffp-contract=off -w $(ls "$SRC"/prodigal/*.c) -o "$WORK/prodigal/prodigal$EXE" $LINK -lm
    install_bin "$WORK/prodigal/prodigal$EXE" prodigal
}

build_hmmer() {
    local b="$BUILD_ROOT/build-bakta-$TARGET/infernal/hmmer/src"
    [ -f "$b/hmmalign" ] || die "HMMER not built: run TARGET=$TARGET tools/bakta/build-tools.sh cmscan"
    if [ "$TARGET" != native ]; then
        # Infernal's make links every HMMER program; only hmmsearch had a .js loader
        # kept (the build names loaders without .js), so refresh all three here.
        for t in hmmalign hmmfetch hmmsearch; do install_bin "$b/$t$EXE" "$t"; done
    else
        for t in hmmalign hmmfetch hmmsearch; do install_bin "$b/$t" "$t"; done
    fi
}

for t in "${TOOLS[@]}"; do
    say "building $t"
    "build_$t"
done
say "done -> $OUT"
ls -la "$OUT"
