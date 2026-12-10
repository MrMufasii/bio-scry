#!/usr/bin/env bash
#
# Build the compiled tools Snippy 4.6.0 runs, natively (the reference) or as
# WebAssembly, from the same sources:
#
#   htslib 1.25 (bgzip, tabix)   samtools 1.25   bcftools 1.25
#   bwa 0.7.18                   seqtk 1.4
#   freebayes 1.3.10 (+ vcflib-min: vcfstreamsort, vcfuniq)   vt 0.57721
#
# zlib on both sides is zlib-ng 2.2.5 in zlib-compatible mode (the same
# version and level, so compressed BAM/VCF/bgzip bytes are the same natively and
# in the browser; in WebAssembly it is built with SIMD128). HTS_DEFLATE=libdeflate
# builds htslib --with-libdeflate (1.24) for BGZF instead (for comparison: tried
# with htslib and samtools; byte-identical on both sides too, but slower).
#
# TARGET=native | node | web. Usage: tools/snippy/build-tools.sh [tool...]
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUILD_ROOT="${BUILD_ROOT:-$HOME/.cache/bioinfo-universal}"
TARGET="${TARGET:-native}"
JOBS="${JOBS:-12}"
DL="$BUILD_ROOT/dl"
SRC="$BUILD_ROOT/src/snippy-tools"
WORK="$BUILD_ROOT/build-snippy-$TARGET"
if [ "$TARGET" = native ]; then OUT="$BUILD_ROOT/native/snippy-tools"; else OUT="$BUILD_ROOT/dist-$TARGET/snippy"; fi
TOOLS=("$@"); [ ${#TOOLS[@]} -gt 0 ] || TOOLS=(htslib samtools bcftools bwa seqtk)
NAME=snippy-tools
# 32-bit WebAssembly (faster; see toolchain.sh): bwa (~850 MB with 8 threads, whatever
# the input size) and freebayes (tens of MB), with vcflib, which reuses freebayes's
# objects. samtools stays 64-bit: its sort holds up to Snippy's --ram in memory.
WASM_MEM32_TOOLS="bwa freebayes vcflib"
# shellcheck source=../common/toolchain.sh
source "$HERE/../common/toolchain.sh"
# Initial WebAssembly memory 32 MB instead of the toolchain's 256 MB (it grows as
# needed, as before): on Windows a module's initial memory is committed when it
# starts, used or not, and Variants runs up to 14 of these tools at once.
[ "$TARGET" = native ] || LINK="$LINK -sINITIAL_MEMORY=32MB"

HTS_DEFLATE="${HTS_DEFLATE:-zlib-ng}"
# zlib-ng (and libdeflate) for this target, linked into every tool here
PREFIX="$WORK/prefix"
mkdir -p "$PREFIX/include" "$PREFIX/lib"
if [ "$TARGET" = native ]; then
    CMAKE=cmake
    ZOPT="$OPT"
    export CPPFLAGS="-I$PREFIX/include" LDFLAGS="-L$PREFIX/lib"  # for configure
else
    CMAKE="emcmake cmake"
    LINK="${LINK//-sUSE_ZLIB=1/}"; LINK_CONFIGURE="${LINK_CONFIGURE//-sUSE_ZLIB=1/}"
    ZOPT="$OPT"   # (with -msimd128)
    ZFLAGS="-sUSE_BZIP2=1"
    OPT="$OPT $ZFLAGS"; LINK="$LINK $ZFLAGS"; LINK_CONFIGURE="$LINK_CONFIGURE $ZFLAGS"
    embuilder build bzip2 --pthreads $EMBUILDER_ARCH >/dev/null 2>&1 || embuilder build bzip2 $EMBUILDER_ARCH >/dev/null
fi
OPT="$OPT -I$PREFIX/include"; LINK="$LINK -L$PREFIX/lib"; LINK_CONFIGURE="${LINK_CONFIGURE:-} -L$PREFIX/lib"

# The same recipe as tools/qc/build.sh, plus: zlib-ng's internal functions are
# global symbols in its static library, and some collide with the tools'
# (samtools' update_hash), so a second pass renames every one that is not zlib's
# API (zlib.h) to zng_<name>.
build_zlibng() {
    fetch https://github.com/zlib-ng/zlib-ng/archive/refs/tags/2.2.5.tar.gz zlib-ng-2.2.5.tar.gz
    unpack zlib-ng-2.2.5.tar.gz zlib-ng
    local renames="" pass nm=nm
    [ "$TARGET" = native ] || nm=emnm
    for pass in 1 2; do
        rm -rf "$WORK/zlib-ng"; mkdir -p "$WORK/zlib-ng"; cd "$WORK/zlib-ng"
        # shellcheck disable=SC2086
        $CMAKE "$SRC/zlib-ng" -DCMAKE_BUILD_TYPE=Release -DZLIB_COMPAT=ON -DBUILD_SHARED_LIBS=OFF \
            -DZLIB_ENABLE_TESTS=OFF -DZLIBNG_ENABLE_TESTS=OFF -DWITH_GTEST=OFF -DCMAKE_C_FLAGS="$ZOPT$renames" \
            > cmake.log 2>&1 || { tail -20 cmake.log; die "zlib-ng cmake failed"; }
        make -j "$JOBS" zlib > build.log 2>&1 || { grep -i error build.log | head; die "zlib-ng failed"; }
        [ "$pass" = 2 ] && break
        local api; api=$(grep -oE '\b[A-Za-z_][A-Za-z0-9_]*\b' zlib.h | sort -u)
        for s in $($nm -g libz.a 2>/dev/null | awk 'NF == 3 && $2 ~ /^[TDBSC]$/ { print $3 }' | sed 's/^_//' | sort -u); do
            grep -qx "$s" <<< "$api" || renames="$renames -D$s=zng_$s"
        done
    done
    cp libz.a "$PREFIX/lib/"; cp zlib.h zconf.h zlib_name_mangling.h "$PREFIX/include/"
}

build_libdeflate() {
    fetch https://github.com/ebiggers/libdeflate/archive/refs/tags/v1.24.tar.gz libdeflate-1.24.tar.gz
    unpack libdeflate-1.24.tar.gz libdeflate
    rm -rf "$WORK/libdeflate"; mkdir -p "$WORK/libdeflate"; cd "$WORK/libdeflate"
    local objs=()
    for f in "$SRC"/libdeflate/lib/*.c "$SRC"/libdeflate/lib/*/cpu_features.c; do
        local o; o="$(basename "$(dirname "$f")")_$(basename "$f" .c).o"
        # shellcheck disable=SC2086
        $CC $ZOPT -O2 -I"$SRC/libdeflate" -c "$f" -o "$o"; objs+=("$o")
    done
    if [ "$TARGET" = native ]; then ar rcs libdeflate.a "${objs[@]}"; else emar rcs libdeflate.a "${objs[@]}"; fi
    cp libdeflate.a "$PREFIX/lib/"; cp "$SRC/libdeflate/libdeflate.h" "$PREFIX/include/"
}
[ -f "$PREFIX/lib/libz.a" ] || build_zlibng
if [ "$HTS_DEFLATE" = libdeflate ]; then [ -f "$PREFIX/lib/libdeflate.a" ] || build_libdeflate; fi

# A fresh copy of the source per target (these build in-tree).
work_copy() { # srcdir
    rm -rf "$WORK/$1"; cp -R "$SRC/$1" "$WORK/$1"
}

autoconf_build() { # dir [configure args...] -- runs configure for this target
    local d="$1"; shift
    cd "$WORK/$d"
    if [ "$TARGET" = native ]; then
        ./configure "$@" > configure.log 2>&1 || { tail -20 configure.log; die "configure failed ($d)"; }
    else
        CFLAGS="$OPT" LDFLAGS="$LINK_CONFIGURE" emconfigure ./configure --host=x86_64-pc-linux-gnu "$@" \
            > configure.log 2>&1 || { tail -20 configure.log; die "configure failed ($d)"; }
    fi
}

make_target() { # make args... (LDFLAGS set to the real link flags for WebAssembly)
    if [ "$TARGET" = native ]; then
        make -j "$JOBS" "$@" > build.log 2>&1 || { grep -E "error" build.log | head -20; die "build failed ($PWD/build.log)"; }
    else
        emmake make -j "$JOBS" AR=emar RANLIB=emranlib LDFLAGS="$LINK" "$@" > build.log 2>&1 \
            || { grep -E "error" build.log | head -20; die "build failed ($PWD/build.log)"; }
    fi
}

HTS_CONF=(--disable-lzma --disable-libcurl --disable-gcs --disable-s3 --disable-plugins)
if [ "$HTS_DEFLATE" = libdeflate ]; then HTS_CONF+=(--with-libdeflate); else HTS_CONF+=(--without-libdeflate); fi

build_htslib() { # [lib]: the library only (as a dependency), without installing bgzip/tabix
    fetch https://github.com/samtools/htslib/releases/download/1.25/htslib-1.25.tar.bz2 htslib-1.25.tar.bz2
    unpack htslib-1.25.tar.bz2 htslib
    work_copy htslib
    autoconf_build htslib "${HTS_CONF[@]}"
    make_target lib-static bgzip tabix
    [ "${1:-}" = lib ] && return
    install_bin "$WORK/htslib/bgzip$EXE" bgzip
    install_bin "$WORK/htslib/tabix$EXE" tabix
}

build_samtools() {
    fetch https://github.com/samtools/samtools/releases/download/1.25/samtools-1.25.tar.bz2 samtools-1.25.tar.bz2
    unpack samtools-1.25.tar.bz2 samtools
    [ -f "$WORK/htslib/libhts.a" ] || build_htslib lib
    work_copy samtools
    autoconf_build samtools --with-htslib="$WORK/htslib" --without-curses
    make_target samtools
    install_bin "$WORK/samtools/samtools$EXE" samtools
}

build_bcftools() {
    fetch https://github.com/samtools/bcftools/releases/download/1.25/bcftools-1.25.tar.bz2 bcftools-1.25.tar.bz2
    unpack bcftools-1.25.tar.bz2 bcftools
    [ -f "$WORK/htslib/libhts.a" ] || build_htslib lib
    work_copy bcftools
    autoconf_build bcftools --with-htslib="$WORK/htslib"
    make_target bcftools
    install_bin "$WORK/bcftools/bcftools$EXE" bcftools
}

build_bwa() {
    fetch https://github.com/lh3/bwa/archive/refs/tags/v0.7.18.tar.gz bwa-0.7.18.tar.gz
    unpack bwa-0.7.18.tar.gz bwa
    work_copy bwa
    cd "$WORK/bwa"
    if [ "$TARGET" = native ]; then
        make -j "$JOBS" CC="$CC" CFLAGS="-g -Wall -Wno-unused-function -O2 -I$PREFIX/include" \
            LIBS="-L$PREFIX/lib -lm -lz -lpthread" > build.log 2>&1 || { tail build.log; die "bwa failed"; }
        install_bin bwa bwa
    else
        emmake make -j "$JOBS" CC=emcc AR=emar CFLAGS="$OPT -Wno-unused-function" LIBS="$LINK -lm -lz -lpthread" \
            > build.log 2>&1 || { grep error build.log | head; die "bwa failed"; }
        mv bwa bwa.js; install_bin bwa.js bwa
    fi
}

build_seqtk() {
    fetch https://github.com/lh3/seqtk/archive/refs/tags/v1.4.tar.gz seqtk-1.4.tar.gz
    unpack seqtk-1.4.tar.gz seqtk
    mkdir -p "$WORK/seqtk"
    $CC $OPT "$SRC/seqtk/seqtk.c" -o "$WORK/seqtk/seqtk$EXE" $LINK -lz -lm
    install_bin "$WORK/seqtk/seqtk$EXE" seqtk
}

# freebayes: compiled directly from the source lists in its meson.build (its meson
# setup wants liblzma, which this htslib build leaves out), against our htslib.
FB_SRC=(src/Allele.cpp src/AlleleParser.cpp src/BedReader.cpp src/Bias.cpp src/CNV.cpp
  src/Contamination.cpp src/DataLikelihood.cpp src/Dirichlet.cpp src/Ewens.cpp src/FBFasta.cpp
  src/Genotype.cpp src/IndelAllele.cpp src/LeftAlign.cpp src/Marginals.cpp src/Multinomial.cpp
  src/NonCall.cpp src/Parameters.cpp src/Result.cpp src/ResultData.cpp src/Sample.cpp
  src/SegfaultHandler.cpp src/Utility.cpp
  contrib/vcflib-min/src/Variant.cpp contrib/vcflib-min/src/ssw_cpp.cpp
  contrib/vcflib-min/src/cigar.cpp contrib/vcflib-min/src/allele.cpp
  contrib/fastahack/Fasta.cpp contrib/fastahack/split.cpp
  contrib/smithwaterman/SmithWatermanGotoh.cpp contrib/smithwaterman/disorder.cpp
  contrib/smithwaterman/Repeats.cpp contrib/smithwaterman/LeftAlign.cpp
  contrib/smithwaterman/IndelAllele.cpp
  contrib/SeqLib/src/BamReader.cpp contrib/SeqLib/src/BamRecord.cpp contrib/SeqLib/src/BamHeader.cpp
  contrib/SeqLib/src/BamWriter.cpp contrib/SeqLib/src/GenomicRegion.cpp contrib/SeqLib/src/ssw_cpp.cpp)

compile_objs() { # outdir srcroot flags... -- files (relative to srcroot); parallel, skips up-to-date
    local out="$1" root="$2"; shift 2
    local flags=(); while [ "$1" != "--" ]; do flags+=("$1"); shift; done; shift
    mkdir -p "$out"
    # objects only track their own source file: start over when a header changed
    # (a patch, e.g. freebayes-01-double.patch, changes struct layouts)
    if [ ! -f "$out/.stamp" ] || [ -n "$(find "$root" -name '*.h*' -newer "$out/.stamp" | head -1)" ]; then
        rm -f "$out"/*.o
    fi
    touch "$out/.stamp"
    local pids=() n=0
    for f in "$@"; do
        local o="$out/$(echo "$f" | tr '/' '_').o"
        [ "$o" -nt "$root/$f" ] && continue
        local cc="$CXX"; case "$f" in *.c) cc="$CC" ;; esac
        $cc "${flags[@]}" -c "$root/$f" -o "$o" 2>> "$out/build.log" &
        pids+=($!); n=$((n + 1))
        if [ $n -ge "$JOBS" ]; then wait "${pids[0]}" || die "compile failed ($out/build.log)"; pids=("${pids[@]:1}"); n=$((n - 1)); fi
    done
    for p in ${pids[@]+"${pids[@]}"}; do wait "$p" || die "compile failed ($out/build.log)"; done
}

build_freebayes() {
    fetch https://github.com/freebayes/freebayes/releases/download/v1.3.10/freebayes-1.3.10-src.tar.gz freebayes-1.3.10-src.tar.gz
    unpack freebayes-1.3.10-src.tar.gz freebayes
    # header-only interval tree that freebayes expects as a system library
    fetch https://github.com/ekg/intervaltree/archive/refs/tags/v0.1.tar.gz intervaltree-0.1.tar.gz
    unpack intervaltree-0.1.tar.gz intervaltree
    mkdir -p "$SRC/include/intervaltree"; cp "$SRC/intervaltree/IntervalTree.h" "$SRC/include/intervaltree/"
    # tabixpp (vcflib's tabix reader), also expected as a system library
    fetch https://github.com/vcflib/tabixpp/archive/refs/tags/v1.1.2.tar.gz tabixpp-1.1.2.tar.gz
    unpack tabixpp-1.1.2.tar.gz tabixpp
    cp "$SRC/tabixpp/tabix.hpp" "$SRC/include/"
    # SIMDe (header-only SIMD portability, used by vcflib's SSW aligner)
    fetch https://github.com/simd-everywhere/simde/archive/refs/tags/v0.8.2.tar.gz simde-0.8.2.tar.gz
    unpack simde-0.8.2.tar.gz simde
    rm -rf "$SRC/include/simde"; cp -R "$SRC/simde/simde" "$SRC/include/simde"
    [ -f "$WORK/htslib/libhts.a" ] || build_htslib lib
    local S="$SRC/freebayes" O="$WORK/freebayes"
    local inc=(-I"$S/src" -I"$S/contrib" -I"$S/contrib/ttmath" -I"$S/contrib/vcflib-min/include"
               -I"$S/contrib/vcflib-min/include/vcflib" -I"$S/contrib/fastahack"
               -I"$S/contrib/smithwaterman" -I"$S/contrib/SeqLib" -I"$WORK/htslib" -I"$SRC/include")
    # SeqLib still uses std::random_shuffle (removed in C++17); libc++ can keep it
    # glibc's __off64_t in freebayes's large-file header: off_t is 64-bit everywhere here
    local off64=(); [ "$TARGET" = native ] || off64=(-D__off64_t=off_t)
    local flags=($OPT -std=c++17 -fpermissive -w -D_LIBCPP_ENABLE_CXX17_REMOVED_RANDOM_SHUFFLE ${off64[@]+"${off64[@]}"}
                 -DVERSION_GIT=\"v1.3.10\" "${inc[@]}")
    compile_objs "$O" "$S" "${flags[@]}" -- "${FB_SRC[@]}" src/freebayes.cpp
    compile_objs "$O" "$SRC/tabixpp" "${flags[@]}" -- tabix.cpp
    # vcflib-min ships the SSW wrapper but not the aligner itself; take it from vcflib
    fetch https://github.com/vcflib/vcflib/archive/refs/tags/v1.0.12.tar.gz vcflib-1.0.12.tar.gz
    unpack vcflib-1.0.12.tar.gz vcflib
    compile_objs "$O" "$SRC/vcflib/src" "${flags[@]}" -- ssw.cpp
    $CC $OPT -w -I"$SRC/include" -I"$S/contrib/SeqLib" -c "$S/contrib/SeqLib/src/ssw.c" -o "$O/ssw_c.o"
    $CXX $OPT "$O"/*.o "$WORK/htslib/libhts.a" -o "$O/freebayes$EXE" $LINK -lz -lbz2 -lm -lpthread \
        2>> "$O/build.log" || { tail -20 "$O/build.log"; die "freebayes link failed"; }
    install_bin "$O/freebayes$EXE" freebayes
}

# vcfstreamsort and vcfuniq (used by freebayes-parallel) from vcflib 1.0.12, built
# against freebayes's vcflib-min (same Variant code freebayes writes VCF with).
build_vcflib() {
    fetch https://github.com/vcflib/vcflib/archive/refs/tags/v1.0.12.tar.gz vcflib-1.0.12.tar.gz
    unpack vcflib-1.0.12.tar.gz vcflib
    [ -f "$WORK/freebayes/src_Utility.cpp.o" ] || build_freebayes
    local F="$SRC/freebayes" O="$WORK/vcflib"
    mkdir -p "$O"
    # Only vcflib-min's headers: "Variant.h" next to vcflib's own sources is vcflib
    # 1.0.12's full Variant (another class layout than the vcflib-min objects linked
    # here, which crashed with std::length_error), so the sources are compiled from
    # copies in the build folder, where #include "Variant.h" finds vcflib-min's.
    local inc=(-I"$F/contrib" -I"$F/contrib/vcflib-min/include" -I"$F/contrib/vcflib-min/include/vcflib"
               -I"$F/contrib/fastahack" -I"$F/contrib/smithwaterman" -I"$SRC/include" -I"$WORK/htslib")
    local libobjs=("$WORK"/freebayes/contrib_vcflib-min_src_*.o "$WORK"/freebayes/contrib_fastahack_*.o
                   "$WORK"/freebayes/contrib_smithwaterman_*.o "$WORK"/freebayes/tabix.cpp.o
                   "$WORK"/freebayes/ssw.cpp.o)
    for t in vcfstreamsort vcfuniq; do
        local off64=(); [ "$TARGET" = native ] || off64=(-D__off64_t=off_t)
        cp "$SRC/vcflib/src/$t.cpp" "$O/$t.cpp"
        $CXX $OPT -std=c++17 -fpermissive -w ${off64[@]+"${off64[@]}"} "${inc[@]}" "$O/$t.cpp" "${libobjs[@]}" \
            "$WORK/htslib/libhts.a" -o "$O/$t$EXE" $LINK -lz -lbz2 -lm -lpthread 2>> "$O/build.log" \
            || { tail -20 "$O/build.log"; die "$t failed"; }
        install_bin "$O/$t$EXE" "$t"
    done
}

# vt 0.57721 (variant normalisation). It bundles an old htslib without its
# configure script; build it against our htslib 1.25 instead (same API), with
# its other bundled libraries (libdeflate, Rmath, PCRE2), and link here.
build_vt() {
    fetch https://github.com/atks/vt/archive/refs/tags/0.57721.tar.gz vt-0.57721.tar.gz
    unpack vt-0.57721.tar.gz vt
    [ -f "$WORK/htslib/libhts.a" ] || build_htslib lib
    work_copy vt
    cd "$WORK/vt"
    sed -i.orig -e "s#-I./lib/htslib#-I$WORK/htslib#" -e "s#^LIBHTS = .*#LIBHTS = $WORK/htslib/libhts.a#" \
        -e 's#^\${LIBHTS} : .*#_unused_hts :#' -e 's# -llzma -lcurl -lcrypto##' \
        -e 's#\(\$(LIBPCRE2)\) \${LIBDEFLATE}#\1#' -e 's#\${LIBPCRE2} \${LIBDEFLATE}#${LIBPCRE2}#' Makefile
    if [ "$TARGET" = native ]; then
        make -j "$JOBS" OPTFLAG="-O2 -Wno-c++11-narrowing -I$PREFIX/include -L$PREFIX/lib" > build.log 2>&1 || { grep -E "error" build.log | head; die "vt build failed"; }
        install_bin vt vt
    else
        # every emcc call gets the target flags; the bundled Makefiles keep their own
        # (PCRE2's hard-codes gcc)
        sed -i.orig -e 's/^\tgcc /\t$(CC) /' -e 's/^\tar /\t$(AR) /' -e 's/^\t-ranlib /\t-$(RANLIB) /' lib/pcre2/Makefile
        export EMCC_CFLAGS="$OPT"
        emmake make -j "$JOBS" CC=emcc CXX=em++ AR=emar RANLIB=emranlib OPTFLAG="-O2 -Wno-c++11-narrowing" vt > build.log 2>&1 || true
        rm -f vt vt.wasm   # the Makefile's own link (without our flags), if it got that far
        local objs; objs=$(ls *.o)
        # shellcheck disable=SC2086
        em++ -O2 -o vt.js $objs "$WORK/htslib/libhts.a" lib/Rmath/libRmath.a lib/pcre2/libpcre2.a \
            $LINK -lz -lbz2 -lpthread > link.log 2>&1 \
            || { grep -E "error" build.log link.log | head -20; die "vt build failed"; }
        unset EMCC_CFLAGS
        install_bin vt.js vt
    fi
}

for t in "${TOOLS[@]}"; do
    say "building $t"
    "build_$t"
    cd "$HERE"
done
say "done -> $OUT"
ls "$OUT"
