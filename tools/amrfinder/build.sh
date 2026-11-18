#!/usr/bin/env bash
#
# AMRFinderPlus 4.2.7 (antimicrobial resistance genes; Bakta's AMR expert system),
# natively (the reference) or as WebAssembly.
#
# amrfinder is a driver: it runs blastp (BLAST+, tools/blast), hmmsearch (HMMER,
# built with Infernal in tools/bakta) and its own helpers through system(). The
# WebAssembly amrfinder replaces system() with the page's process host
# (tools/common/spawn-emscripten.c, JSPI; 64-bit: it asserts 64-bit long), runs on one thread itself, and finds
# its helper programs in /opt/amrfinder (placeholders; patch amrfinder-01).
#
# TARGET=native | node | web.  Programs: amrfinder amr_report fasta_check
# fasta_extract fasta2parts gff_check dna_mutation disruption2genesymbol
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUILD_ROOT="${BUILD_ROOT:-$HOME/.cache/bioinfo-universal}"
TARGET="${TARGET:-native}"
JOBS="${JOBS:-12}"
DL="$BUILD_ROOT/dl"
SRC="$BUILD_ROOT/src/amrfinder-tools"
WORK="$BUILD_ROOT/build-amrfinder-$TARGET"
if [ "$TARGET" = native ]; then OUT="$BUILD_ROOT/native/amrfinder"; else OUT="$BUILD_ROOT/dist-$TARGET/amrfinder"; fi
NAME=amrfinder
# shellcheck source=../common/toolchain.sh
source "$HERE/../common/toolchain.sh"

fetch https://github.com/ncbi/amr/archive/refs/tags/amrfinder_v4.2.7.tar.gz amrfinderplus-4.2.7.tar.gz
unpack amrfinderplus-4.2.7.tar.gz amrfinder
S="$SRC/amrfinder"
echo "4.2.7" > "$S/version.txt"   # the release tarball has no version.txt (git describe)

PROGS="amrfinder amrfinder_index amr_report fasta_check fasta_extract fasta2parts gff_check dna_mutation disruption2genesymbol"
objs_of() { # program -> its object names (from the Makefile)
    case "$1" in
        amrfinder) echo "amrfinder common gff tsv" ;;
        amr_report) echo "amr_report common gff alignment seq graph" ;;
        amrfinder_index) echo "amrfinder_index common" ;;
        gff_check) echo "gff_check common gff" ;;
        dna_mutation|disruption2genesymbol) echo "$1 common alignment seq graph" ;;
        *) echo "$1 common" ;;
    esac
}
mkdir -p "$WORK"
CXXF="-std=gnu++17 -O3 -fno-math-errno -D'SVN_REV=\"4.2.7\"' -w"
if [ "$TARGET" = native ]; then
    CXXF="$CXXF -pthread"
    for o in amrfinder amrfinder_index amr_report fasta_check fasta_extract fasta2parts gff_check dna_mutation \
             disruption2genesymbol common gff tsv alignment seq graph; do
        eval "$CXX $CXXF -c \"$S/$o.cpp\" -o \"$WORK/$o.o\"" &
    done
    wait
    for p in $PROGS; do
        objs=""; for o in $(objs_of "$p"); do objs="$objs $WORK/$o.o"; done
        # shellcheck disable=SC2086
        $CXX -pthread -o "$OUT/$p" $objs
    done
else
    # Two builds of the objects: amrfinder (single-threaded, JSPI, system() bridge)
    # and the helpers (the usual threaded 64-bit builds).
    EH="-fwasm-exceptions -sSUPPORT_LONGJMP=wasm"
    DRV="$WORK/driver"; HLP="$WORK/helpers"; mkdir -p "$DRV" "$HLP"
    cp "$HERE/stdio-shim.h" "$SHIM/amrfinder-stdio.h"
    CXXF="$CXXF -I$SHIM -include $SHIM/amrfinder-stdio.h"
    for o in amrfinder common gff tsv; do
        eval "em++ -O2 -sMEMORY64=1 $EH ${CXXF/-O3/} -c \"$S/$o.cpp\" -o \"$DRV/$o.o\"" &
    done
    for o in amrfinder_index amr_report fasta_check fasta_extract fasta2parts gff_check dna_mutation \
             disruption2genesymbol common gff alignment seq graph; do
        eval "$CXX $OPT ${CXXF/-O3/} -c \"$S/$o.cpp\" -o \"$HLP/$o.o\"" &
    done
    wait
    emcc -O2 -sMEMORY64=1 -c "$COMMON/spawn-emscripten.c" -o "$DRV/spawn.o"
    DLINK="-O2 -sMEMORY64=1 $EH -sJSPI -sALLOW_MEMORY_GROWTH=1 -sMAXIMUM_MEMORY=4GB -sSTACK_SIZE=4MB -sEXIT_RUNTIME=1"
    if [ "$TARGET" = node ]; then
        DLINK="$DLINK -sENVIRONMENT=node -sNODERAWFS=1 --pre-js $BUILD_ROOT/bin/node-spawn.js"
    else
        DLINK="$DLINK -sENVIRONMENT=web,worker -sMODULARIZE=1 -sEXPORT_ES6=1 -sINVOKE_RUN=0 \
               -sEXPORTED_RUNTIME_METHODS=callMain,FS,ENV -sFORCE_FILESYSTEM=1"
    fi
    # shellcheck disable=SC2086
    em++ -o "$DRV/amrfinder.js" "$DRV"/{amrfinder,common,gff,tsv,spawn}.o $DLINK
    install_bin "$DRV/amrfinder.js" amrfinder
    for p in $PROGS; do
        [ "$p" = amrfinder ] && continue
        objs=""; for o in $(objs_of "$p"); do objs="$objs $HLP/$o.o"; done
        # shellcheck disable=SC2086
        $CXX $OPT -o "$HLP/$p.js" $objs $LINK
        install_bin "$HLP/$p.js" "$p"
    done
fi
say "done -> $OUT"
ls "$OUT"
