#!/usr/bin/env bash
#
# tRNAscan-SE 2.0.12 (tRNA genes; used by Bakta), natively (the reference) or for
# the browser.
#
# tRNAscan-SE is a Perl program that runs Infernal (cmsearch, cmscan) and four
# small C programs. In the browser the Perl runs in the WebAssembly Perl
# (tools/perl) and its commands go to the page's tool runner.
#
#   TARGET=native  configure + make + install to $BUILD_ROOT/native/trnascan, with
#                  Infernal's cmsearch/cmscan (tools/bakta) copied into its bin/
#   TARGET=node|web  the four C programs as WebAssembly (dist-$TARGET/trnascan),
#                  and (web) trnascan.zip: the Perl script, modules, config and
#                  models installed under /opt/trnascan, with placeholder files for
#                  the programs it checks are executable
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUILD_ROOT="${BUILD_ROOT:-$HOME/.cache/bioinfo-universal}"
TARGET="${TARGET:-native}"
JOBS="${JOBS:-12}"
DL="$BUILD_ROOT/dl"
SRC="$BUILD_ROOT/src/trnascan-tools"
WORK="$BUILD_ROOT/build-trnascan-$TARGET"
if [ "$TARGET" = native ]; then OUT="$BUILD_ROOT/native/trnascan"; else OUT="$BUILD_ROOT/dist-$TARGET/trnascan"; fi
NAME=trnascan
# shellcheck source=../common/toolchain.sh
source "$HERE/../common/toolchain.sh"

fetch http://trna.ucsc.edu/software/trnascan-se-2.0.12.tar.gz tRNAscan-SE-2.0.12.tar.gz
unpack tRNAscan-SE-2.0.12.tar.gz trnascan
PROGS=(eufindtRNA trnascan-1.4 covels-SE coves-SE)
S="$SRC/trnascan"

if [ "$TARGET" = native ]; then
    rm -rf "$WORK"; cp -R "$S" "$WORK"; cd "$WORK"
    ./configure --prefix="$OUT" > configure.log 2>&1 || die "configure failed"
    make -j1 > build.log 2>&1 || die "build failed"
    make install > install.log 2>&1 || die "install failed"
    cp "$BUILD_ROOT/native/bakta-tools/cmsearch" "$BUILD_ROOT/native/bakta-tools/cmscan" "$OUT/bin/"
    say "done -> $OUT"
    exit 0
fi

# --- WebAssembly: the C programs (source lists from Makefile.am) ---------------------
SQUID="src/alignio.c src/sqerror.c src/sqio.c src/iupac.c src/msf.c src/revcomp.c src/selex.c
  src/sre_ctype.c src/sre_math.c src/sre_string.c src/stack.c src/types.c src/gnuregex.c
  src/interleaved.c src/getopt.c"
COVE="src/align.c src/dbviterbi.c src/debug.c src/emit.c src/fast-dbviterbi.c src/fastmodelmaker.c
  src/konings.c src/lengthdist.c src/maxmodelmaker.c src/misc.c src/model.c src/modelmaking.c
  src/prior.c src/probify.c src/save.c src/smallviterbi.c src/scorestack.c src/structs.c
  src/trace.c src/viterbi.c $SQUID"
mkdir -p "$WORK"; cd "$S"
CF="$OPT -w -std=gnu89 -DHAVE_CONFIG_H -I. -Isrc"
[ -f config.h ] || ./configure > /dev/null 2>&1 || die "configure (for config.h) failed"
# shellcheck disable=SC2086
{
    $CC $CF $SQUID src/eufind_main.c src/pavesi.c -o "$WORK/eufindtRNA.js" $LINK -lm
    $CC $CF -DTSCANDIR=\"/opt/trnascan/lib/tRNAscan-SE/models\" src/trnascan.c -o "$WORK/trnascan-1.4.js" $LINK -lm
    $CC $CF $COVE src/scan_main.c -o "$WORK/covels-SE.js" $LINK -lm
    $CC $CF $COVE src/score_main.c -o "$WORK/coves-SE.js" $LINK -lm
} 2> "$WORK/build.log" || { grep error "$WORK/build.log" | head; die "build failed"; }
for p in "${PROGS[@]}"; do install_bin "$WORK/$p.js" "$p"; done

# --- web: the Perl part, installed under /opt/trnascan -------------------------------
if [ "$TARGET" = web ]; then
    ST="$WORK/stage"; rm -rf "$ST" "$WORK/inst-src"; cp -R "$S" "$WORK/inst-src"
    (cd "$WORK/inst-src" && ./configure --prefix=/opt/trnascan PERL=/usr/bin/perl > /dev/null 2>&1 \
        && make -j1 > /dev/null 2>&1) || die "staging build failed"
    # its install-data-hook ignores DESTDIR (writes to the real prefix): let it
    # fail and copy the library (Perl modules, models) like the hook would
    (cd "$WORK/inst-src" && make install DESTDIR="$ST" > /dev/null 2>&1) || true
    [ -f "$ST/opt/trnascan/bin/tRNAscan-SE" ] || die "staging install failed"
    mkdir -p "$ST/opt/trnascan/lib/tRNAscan-SE"
    cp -Rf "$WORK/inst-src/lib/"* "$ST/opt/trnascan/lib/tRNAscan-SE/"
    # Placeholders: tRNAscan-SE checks these exist and are executable; the page
    # runs the WebAssembly builds instead.
    for p in "${PROGS[@]}" cmsearch cmscan; do : > "$ST/opt/trnascan/bin/$p"; chmod +x "$ST/opt/trnascan/bin/$p"; done
    rm -f "$OUT/trnascan.zip"
    (cd "$ST/opt/trnascan" && zip -qr -X "$OUT/trnascan.zip" .)
fi
say "done -> $OUT"
ls "$OUT"
