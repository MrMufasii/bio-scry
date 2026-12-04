#!/usr/bin/env bash
#
# Build pplacer and guppy (pplacer v1.1.alpha23, OCaml), which CheckM's lineage
# workflow runs to place a genome in its reference tree, natively (the reference) or
# as WebAssembly, from the same sources.
#
# Native: OCaml 4.14.2 (patched: no fused multiply-add on arm64, see
#   patches/ocaml-01-arm64-no-fma.patch), opam 2.3.0, pplacer's pinned opam packages
#   (batteries, gsl, sqlite3, camlzip, csv, xmlm, ounit2), GSL 2.8 and the MCL C
#   libraries, all built from source under $BUILD_ROOT. The native reference
#   (native/checkm/pplacer, guppy) runs the same bytecode as the browser, linked
#   natively with musl's libm; dune's native-code build is kept as pplacer-ocamlopt
#   and guppy-ocamlopt (faster, but its branch lengths differ in the 9th digit).
#
# WebAssembly ("C route"): OCaml has no WebAssembly backend that can call C stubs,
#   so the programs run as OCaml bytecode. `ocamlc -output-obj` writes the linked
#   bytecode as a C file (an array plus the table of C primitives it calls); that file
#   is compiled with Emscripten together with OCaml's bytecode interpreter (runtime/,
#   configured for Emscripten), the unix/str/threads C stubs, every opam package's C
#   stubs, GSL, MCL and pplacer's own C code (likelihood kernels, PAM, cddlib).
#   pplacer's numerical work (likelihood vectors) is in C, so the interpreter
#   overhead is small. The bytecode is generated once, from the native build tree.
#   pplacer -j forks worker processes; in WebAssembly fork() fails and pplacer
#   falls back to working in one process (pplacer_run.ml try_fork), as designed.
#
# Everything numerical is compiled with -ffp-contract=off on both sides.
#
# TARGET=native | node | web. Usage: tools/checkm/build-pplacer.sh
#   (node/web need TARGET=native first: they reuse its bytecode and opam sources)
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUILD_ROOT="${BUILD_ROOT:-$HOME/.cache/bioinfo-universal}"
TARGET="${TARGET:-native}"
JOBS="${JOBS:-4}"
DL="$BUILD_ROOT/dl"
SRC="$BUILD_ROOT/src/checkm"
WORK="$BUILD_ROOT/build-checkm-$TARGET"
if [ "$TARGET" = native ]; then OUT="$BUILD_ROOT/native/checkm"; else OUT="$BUILD_ROOT/dist-$TARGET/checkm"; fi
NAME=pplacer
# shellcheck source=../common/toolchain.sh
source "$HERE/../common/toolchain.sh"

OCAML_PREFIX="$BUILD_ROOT/ocaml-4.14.2"
export OPAMROOT="$BUILD_ROOT/opam-root" OPAMSWITCH=pplacer OPAMYES=1 OPAMCOLOR=never OPAMJOBS="$JOBS"
NATIVE_WORK="$BUILD_ROOT/build-checkm-native"
NATIVE_PREFIX="$NATIVE_WORK/prefix"       # GSL (native, static)
PPLACER_NATIVE="$NATIVE_WORK/pplacer"     # pplacer dune tree (bytecode comes from here)
PREFIX="$WORK/prefix"
mkdir -p "$PREFIX/lib" "$PREFIX/include"
PPLACER_VERSION=v1.1.alpha23
OPAM_DEPS="dune.3.19.1 csv.2.4 ounit2.2.2.7 xmlm.1.4.0 batteries.3.8.0 gsl.1.25.0 sqlite3.5.2.0 camlzip.1.11 ocamlfind"
FP="-ffp-contract=off"

fetch_sources() {
    fetch https://github.com/ocaml/ocaml/archive/refs/tags/4.14.2.tar.gz ocaml-4.14.2.tar.gz
    fetch https://github.com/ocaml/opam/releases/download/2.3.0/opam-full-2.3.0.tar.gz opam-full-2.3.0.tar.gz
    fetch https://ftp.gnu.org/gnu/gsl/gsl-2.8.tar.gz gsl-2.8.tar.gz
    fetch https://github.com/matsen/pplacer/archive/refs/tags/$PPLACER_VERSION.tar.gz pplacer-1.1.alpha23.tar.gz
    # pplacer's mcl submodule at that tag
    fetch https://github.com/fhcrc/mcl/archive/1f1932b64619e9bd9ecbcb421cb1e3f1eb535e80.tar.gz fhcrc-mcl-1f1932b.tar.gz
    unpack ocaml-4.14.2.tar.gz ocaml
    unpack gsl-2.8.tar.gz gsl
}

# --- native toolchain: OCaml, opam, opam packages, GSL ------------------------------------
build_ocaml_native() {
    [ -x "$OCAML_PREFIX/bin/ocamlopt" ] && return
    say "building OCaml 4.14.2 (native)"
    rm -rf "$NATIVE_WORK/ocaml"; cp -R "$SRC/ocaml" "$NATIVE_WORK/ocaml"; cd "$NATIVE_WORK/ocaml"
    ./configure --prefix="$OCAML_PREFIX" CFLAGS="-O2 $FP" > configure.log 2>&1 || die "OCaml configure failed"
    make -j "$JOBS" > build.log 2>&1 || die "OCaml build failed ($PWD/build.log)"
    make install > install.log 2>&1
}

build_opam() {
    [ -x "$OCAML_PREFIX/bin/opam" ] && return
    say "building opam 2.3.0"
    rm -rf "$NATIVE_WORK/opam"; mkdir -p "$NATIVE_WORK/opam"
    tar xzf "$DL/opam-full-2.3.0.tar.gz" -C "$NATIVE_WORK/opam" --strip-components=1
    cd "$NATIVE_WORK/opam"
    ./configure --prefix="$OCAML_PREFIX" --with-vendored-deps > configure.log 2>&1 || die "opam configure failed"
    make -j "$JOBS" > build.log 2>&1 || die "opam build failed ($PWD/build.log)"
    make install > install.log 2>&1
}

build_gsl_native() {
    [ -f "$NATIVE_PREFIX/lib/libgsl.a" ] && return
    say "building GSL 2.8 (native, static)"
    mkdir -p "$NATIVE_WORK/gsl"; cd "$NATIVE_WORK/gsl"
    "$SRC/gsl/configure" --prefix="$NATIVE_PREFIX" --disable-shared CFLAGS="-O2 $FP" > configure.log 2>&1 \
        || die "GSL configure failed"
    make -j "$JOBS" > build.log 2>&1 || die "GSL build failed ($PWD/build.log)"
    make install > install.log 2>&1
}

opam_deps() {
    [ -d "$OPAMROOT/pplacer/lib/gsl" ] && [ -d "$OPAMROOT/pplacer/lib/batteries" ] && return
    say "opam: switch 'pplacer' (system OCaml) and pplacer's dependencies"
    [ -f "$OPAMROOT/config" ] || opam init --bare --disable-sandboxing -n default https://opam.ocaml.org > "$NATIVE_WORK/opam-init.log" 2>&1
    opam switch list 2>/dev/null | grep -q pplacer || opam switch create pplacer ocaml-system > "$NATIVE_WORK/opam-switch.log" 2>&1
    # build directories are kept: the WebAssembly build compiles the packages' C stubs
    PKG_CONFIG_PATH="$NATIVE_PREFIX/lib/pkgconfig:/opt/homebrew/opt/sqlite/lib/pkgconfig:/opt/homebrew/opt/zlib/lib/pkgconfig" \
        opam install --keep-build-dir --assume-depexts $OPAM_DEPS > "$NATIVE_WORK/opam-deps.log" 2>&1 \
        || { tail -30 "$NATIVE_WORK/opam-deps.log"; die "opam install failed"; }
}

# --- pplacer (native build tree; also the source of the bytecode) ---------------------------
pplacer_tree() { # dir
    local d="$1"
    [ -f "$d/dune-project" ] && return
    mkdir -p "$d"
    tar xzf "$DL/pplacer-1.1.alpha23.tar.gz" -C "$d" --strip-components=1
    tar xzf "$DL/fhcrc-mcl-1f1932b.tar.gz" -C "$d/mcl" --strip-components=1
    for p in "$HERE"/patches/pplacer-*.patch; do
        [ -e "$p" ] || continue
        say "applying $(basename "$p")"; patch -p1 -s -d "$d" < "$p"
    done
}

build_pplacer_native() {
    pplacer_tree "$PPLACER_NATIVE"
    cd "$PPLACER_NATIVE"
    if [ ! -f mcl/src/mcl/libmcl.a ]; then
        say "building MCL (native)"
        (cd mcl && ./configure CFLAGS="-O2 $FP" > configure.log 2>&1 && make -j "$JOBS" > build.log 2>&1) \
            || die "MCL build failed ($PPLACER_NATIVE/mcl)"
    fi
    # GSL from our prefix; bytecode_complete executables give the ocamlc link line
    # that the WebAssembly build turns into -output-obj.
    if ! grep -q "byte_complete" dune; then
        python3 - "$NATIVE_PREFIX" <<'EOF'
import sys
p = sys.argv[1]
s = open("dune").read()
s = s.replace(" (names pplacer guppy rppr tests)\n",
              " (names pplacer guppy rppr tests)\n (modes byte_complete exe)\n", 1)
s = s.replace("cddcore caml_cdd cddio cddlib cddlp cddmp cddproj pplacer_cdd setoper))",
              "cddcore caml_cdd cddio cddlib cddlp cddmp cddproj pplacer_cdd setoper)\n"
              "  (flags :standard -w -I%s/include))" % p, 1)
s = s.replace("-cclib -lgsl -cclib -lgslcblas", "-ccopt -L%s/lib -cclib -lgsl -cclib -lgslcblas" % p, 1)
open("dune", "w").write(s)
EOF
    fi
    say "dune build (native code and bytecode)"
    PPLACER_VERSION=$PPLACER_VERSION opam exec -- dune build -j "$JOBS" \
        ./pplacer.exe ./guppy.exe ./pplacer.bc.exe ./guppy.bc.exe > dune.log 2>&1 \
        || { grep -B2 -A10 -i "error" dune.log | head -40; die "pplacer build failed"; }
    for t in pplacer guppy; do
        # upstream's native-code build, kept for speed comparisons
        install -m 755 "_build/default/$t.exe" "$OUT/$t-ocamlopt"
        # the linked bytecode as C: the WebAssembly builds and the native reference
        local line
        line="$( (grep -E -- "-o $t.bc.exe -output-complete-exe" _build/log || true) | tail -1 \
            | sed -e 's/^\$ (cd _build\/default && //' -e 's/)$//')"
        # (_build/log only has it when dune relinked; keep the last one)
        if [ -z "$line" ]; then
            [ -f "$PPLACER_NATIVE/$t.bc-link.sh" ] || die "no bytecode link line for $t in _build/log"
        else
        python3 - "$line" "$t" > "$PPLACER_NATIVE/$t.bc-link.sh" <<'EOF'
import shlex, sys
args, t = shlex.split(sys.argv[1]), sys.argv[2]
out = []
i = 0
while i < len(args):
    a = args[i]
    if a == "-o":
        out += ["-o", t + ".bc.c"]; i += 2; continue
    if a == "-output-complete-exe":
        out.append("-output-obj"); i += 1; continue
    if a.endswith(".o"):
        i += 1; continue
    if a in ("-ccopt", "-cclib"):
        i += 2; continue
    out.append(a); i += 1
print(" ".join(shlex.quote(a) for a in out))
EOF
        fi
        rm -f "_build/default/$t.bc.c"   # ocamlc does not overwrite a C file
        (cd _build/default && sh "$PPLACER_NATIVE/$t.bc-link.sh") || die "ocamlc -output-obj failed for $t"
        cp "_build/default/$t.bc.c" "$PPLACER_NATIVE/$t.bc.c"
    done
}

# musl's libm (Emscripten's copy, the one the WebAssembly build uses), compiled
# natively. Apple's libm and musl round exp/log/pow differently in the last bit, and
# pplacer's branch-length optimisation (Brent) amplifies that to the 9th digit.
MUSL="${EMSDK:-$HOME/.local/emsdk}/upstream/emscripten/system/lib/libc/musl"
build_muslm_native() {
    [ -f "$NATIVE_PREFIX/lib/libmuslm.a" ] && return
    [ -d "$MUSL/src/math" ] || die "musl sources not found at $MUSL (Emscripten SDK)"
    say "musl libm (native)"
    local d="$NATIVE_WORK/muslm" f b; rm -rf "$d"; mkdir -p "$d"
    for f in "$MUSL"/src/math/*.c; do
        b="$(basename "$f" .c)"
        # double precision only; fma.c needs musl's own headers (not used)
        case "$b" in *f|*l|*_small|*f_data|*l_data|*f_r|__*f|__*l|fma) continue ;; esac
        cc -c -O2 $FP -fno-builtin -w -I"$HERE/pplacer-wasm/musl-shim" -include "$HERE/pplacer-wasm/musl-shim/features.h" \
            -I"$MUSL/src/internal" -I"$MUSL/arch/generic" "$f" -o "$d/$b.o" || die "musl: $b"
    done
    rm -f "$NATIVE_PREFIX/lib/libmuslm.a"; ar rcs "$NATIVE_PREFIX/lib/libmuslm.a" "$d"/*.o
}

# Native reference: the same bytecode, OCaml runtime and C as the WebAssembly build,
# with musl's libm, so both give the same bytes. (The native-code build differs in
# the last digits of optimised branch lengths: see tools/checkm/test-pplacer.sh.)
link_bytecode_native() {
    local D="$PPLACER_NATIVE/_build/default" M="$PPLACER_NATIVE/mcl" L="$OPAMROOT/pplacer/lib"
    local O="$OCAML_PREFIX/lib/ocaml" d="$NATIVE_WORK/link" t
    mkdir -p "$d"
    cc -O2 $FP -w -I"$O" -c "$HERE/pplacer-wasm/main.c" -o "$d/main.o"
    for t in pplacer guppy; do
        say "linking $t (bytecode, native)"
        cc -O2 $FP -w -I"$O" -c "$PPLACER_NATIVE/$t.bc.c" -o "$d/$t.bc.o"
        cc -o "$OUT/$t" "$d/main.o" "$d/$t.bc.o" \
            "$D"/{caml_cdd,caml_pam,cddcore,cddio,cddlib,cddlp,cddmp,cddproj,linear_c,pam,pplacer_cdd,setoper,unix_support}.o \
            "$D/mcl/caml/libmcl_stubs.a" "$M/src/mcl/libmcl.a" "$M/util/libutil.a" "$M/src/impala/libimpala.a" \
            "$M/src/clew/libclew.a" "$M/src/mcl/libmcl.a" "$M/util/libutil.a" \
            "$L/gsl/libgsl_stubs.a" "$NATIVE_PREFIX/lib/libgsl.a" "$NATIVE_PREFIX/lib/libgslcblas.a" \
            "$L/sqlite3/libsqlite3_stubs.a" "$L/zip/libcamlzip.a" "$L/num/libnums.a" \
            "$O/libthreads.a" "$O/libunix.a" "$O/libcamlstr.a" "$O/libcamlrun.a" \
            -Wl,-force_load,"$NATIVE_PREFIX/lib/libmuslm.a" -lsqlite3 -lz -lpthread 2> "$d/link-$t.log" \
            || { cat "$d/link-$t.log"; die "link failed: $t"; }
    done
}

# --- WebAssembly -----------------------------------------------------------------------------
CAML_INC=""   # set by build_runtime_wasm: OCaml headers configured for Emscripten
SQLITE_LIB=""

wasm_cc() { # out.o src [flags...]
    local o="$1" s="$2"; shift 2
    # shellcheck disable=SC2086
    $CC $OPT $FP -w "$@" -c "$s" -o "$o"
}

build_runtime_wasm() {
    local r="$WORK/ocaml"
    CAML_INC="$r/runtime"
    [ -f "$PREFIX/lib/libcamlrun.a" ] && [ -f "$PREFIX/lib/libunix.a" ] && return
    say "OCaml 4.14.2 bytecode runtime for Emscripten"
    rm -rf "$r"; cp -R "$SRC/ocaml" "$r"; cd "$r"
    # configure's checks compile and link test programs with Emscripten
    emconfigure ./configure --host=x86_64-pc-linux-gnu --disable-native-compiler --disable-ocamldoc \
        --disable-debugger --disable-ocamltest --disable-shared \
        CC=emcc AR=emar RANLIB=emranlib CFLAGS="$OPT $FP" LDFLAGS="$LINK_CONFIGURE" > configure.log 2>&1 \
        || { tail -20 configure.log; die "OCaml configure (Emscripten) failed"; }
    # No sigaltstack stack-overflow handler and no huge pages in WebAssembly.
    sed -i.orig -e 's/^#define HAS_STACK_OVERFLOW_DETECTION 1$//' -e 's/^#define HAS_HUGE_PAGES 1$//' \
        runtime/caml/s.h
    # (normally written by a helper program that would have to run on the host)
    printf '#define OCAML_STDLIB_DIR "/usr/local/lib/ocaml"\n#define HOST "wasm64-unknown-emscripten"\n' \
        > runtime/build_config.h
    touch -t 203001010000 runtime/build_config.h runtime/sak
    # SHRINKED_GNUC: switch-based interpreter (no computed-goto threaded code)
    local cpp="-D_FILE_OFFSET_BITS=64 -DCAML_NAME_SPACE -DCAMLDLLIMPORT= -DSHRINKED_GNUC"
    make -C runtime -j "$JOBS" libcamlrun.a OC_CPPFLAGS="$cpp" > runtime.log 2>&1 \
        || { grep error runtime.log | head; die "libcamlrun failed ($r/runtime.log)"; }
    cp runtime/libcamlrun.a "$PREFIX/lib/"
    local lib dir objs
    for lib in unix:otherlibs/unix camlstr:otherlibs/str threads:otherlibs/systhreads; do
        dir="${lib#*:}"; objs=()
        for f in "$dir"/*.c; do
            wasm_cc "${f%.c}.wo" "$f" $cpp -I runtime -I "$dir" -I otherlibs/unix || die "failed: $f"
            objs+=("${f%.c}.wo")
        done
        rm -f "$PREFIX/lib/lib${lib%%:*}.a"; emar rcs "$PREFIX/lib/lib${lib%%:*}.a" "${objs[@]}"
    done
}

build_gsl_wasm() {
    [ -f "$PREFIX/lib/libgsl.a" ] && return
    say "building GSL 2.8 (Emscripten)"
    mkdir -p "$WORK/gsl"; cd "$WORK/gsl"
    CFLAGS="$OPT $FP" LDFLAGS="$LINK_CONFIGURE" emconfigure "$SRC/gsl/configure" --host=x86_64-pc-linux-gnu \
        --prefix="$PREFIX" --disable-shared > configure.log 2>&1 || { tail -20 configure.log; die "GSL configure failed"; }
    $MAKE_ -j "$JOBS" > build.log 2>&1 || { grep error build.log | head; die "GSL build failed ($PWD/build.log)"; }
    $MAKE_ install > install.log 2>&1
}

build_mcl_wasm() {
    local d="$WORK/pplacer-c"
    [ -f "$d/mcl/src/mcl/libmcl.a" ] && return
    say "building MCL (Emscripten)"
    rm -rf "$d"; pplacer_tree "$d"
    cd "$d/mcl"
    CFLAGS="$OPT $FP" LDFLAGS="$LINK_CONFIGURE" emconfigure ./configure --host=x86_64-pc-linux-gnu \
        > configure.log 2>&1 || { tail -20 configure.log; die "MCL configure failed"; }
    # only the libraries (the programs would need a WebAssembly link each)
    for sub in util src/impala src/clew src/mcl; do
        (cd "$sub" && emmake make -j "$JOBS" AR=emar "lib$(basename "$sub").a" > build.log 2>&1) \
            || { tail -20 "$sub/build.log"; die "MCL $sub failed"; }
    done
}

build_stubs_wasm() {
    local s="$WORK/stubs" B="$OPAMROOT/pplacer/.opam-switch/build" d="$WORK/pplacer-c"
    mkdir -p "$s"; cd "$s"
    [ -f "$PREFIX/lib/libstubs.a" ] && return
    say "compiling C stubs (gsl, sqlite3, camlzip, num, mcl, pplacer)"
    embuilder build sqlite3-mt zlib-mt --wasm64 > /dev/null 2>&1 || embuilder build sqlite3-mt --wasm64 >/dev/null
    local sysroot; sysroot="$(em-config CACHE)/sysroot"
    local inc=(-I "$CAML_INC" -I "$PREFIX/include") objs=() f
    for f in "$B"/gsl.1.25.0/_build/default/src/mlgsl_*.c; do
        wasm_cc "$s/$(basename "$f" .c).o" "$f" "${inc[@]}" -I "$(dirname "$f")"; objs+=("$s/$(basename "$f" .c).o")
    done
    wasm_cc "$s/sqlite3_stubs.o" "$B/sqlite3.5.2.0/src/sqlite3_stubs.c" "${inc[@]}" \
        -DSQLITE3_DISABLE_LOADABLE_EXTENSIONS -I "$sysroot/include"; objs+=("$s/sqlite3_stubs.o")
    wasm_cc "$s/zlibstubs.o" "$B/camlzip.1.11/zlibstubs.c" "${inc[@]}" -sUSE_ZLIB=1; objs+=("$s/zlibstubs.o")
    for f in bng nat_stubs; do
        wasm_cc "$s/$f.o" "$B/num.1.6/src/$f.c" "${inc[@]}" -DBNG_ARCH_generic; objs+=("$s/$f.o")
    done
    wasm_cc "$s/caml_mcl.o" "$d/mcl/caml/caml_mcl.c" "${inc[@]}" -I "$d/mcl" -I "$d/mcl/src" \
        -I "$d/mcl/src/impala" -I "$d/mcl/util" -I "$d/mcl/src/mcl"; objs+=("$s/caml_mcl.o")
    for f in "$d"/pplacer_src/linear_c.c "$d"/pplacer_src/unix_support.c "$d"/pam_src/*.c "$d"/cdd_src/*.c; do
        wasm_cc "$s/$(basename "$f" .c).o" "$f" "${inc[@]}" -I "$(dirname "$f")"; objs+=("$s/$(basename "$f" .c).o")
    done
    rm -f "$PREFIX/lib/libstubs.a"; emar rcs "$PREFIX/lib/libstubs.a" "${objs[@]}"
    SQLITE_LIB="$sysroot/lib/wasm64-emscripten/libsqlite3-mt.a"
}

link_wasm() {
    local d="$WORK/pplacer-c" sysroot t
    sysroot="$(em-config CACHE)/sysroot"
    SQLITE_LIB="$sysroot/lib/wasm64-emscripten/libsqlite3-mt.a"
    mkdir -p "$WORK/link"; cd "$WORK/link"
    wasm_cc main.o "$HERE/pplacer-wasm/main.c" -I "$CAML_INC"
    wasm_cc compat.o "$HERE/pplacer-wasm/compat.c"
    for t in pplacer guppy; do
        say "linking $t"
        [ -f "$PPLACER_NATIVE/$t.bc.c" ] || die "missing $PPLACER_NATIVE/$t.bc.c: run TARGET=native first"
        wasm_cc "$t.bc.o" "$PPLACER_NATIVE/$t.bc.c" -I "$CAML_INC"
        # shellcheck disable=SC2086
        $CC $OPT $FP main.o compat.o "$t.bc.o" "$PREFIX/lib/libstubs.a" \
            "$d/mcl/src/mcl/libmcl.a" "$d/mcl/util/libutil.a" "$d/mcl/src/impala/libimpala.a" \
            "$d/mcl/src/clew/libclew.a" "$d/mcl/src/mcl/libmcl.a" "$d/mcl/util/libutil.a" \
            "$PREFIX/lib/libgsl.a" "$PREFIX/lib/libgslcblas.a" "$SQLITE_LIB" \
            "$PREFIX/lib/libthreads.a" "$PREFIX/lib/libunix.a" "$PREFIX/lib/libcamlstr.a" \
            "$PREFIX/lib/libcamlrun.a" -o "$t$EXE" $LINK -lm \
            > "link-$t.log" 2>&1 || { grep -v "^warning" "link-$t.log" | head -30; die "link failed: $t"; }
        install_bin "$t$EXE" "$t"
    done
}

fetch_sources
mkdir -p "$NATIVE_WORK" "$NATIVE_PREFIX"
if [ "$TARGET" = native ]; then
    build_ocaml_native
    export PATH="$NATIVE_PREFIX/bin:$OCAML_PREFIX/bin:$PATH"
    build_opam
    build_gsl_native
    opam_deps
    build_pplacer_native
    build_muslm_native
    link_bytecode_native
else
    export PATH="$OCAML_PREFIX/bin:$PATH"
    build_runtime_wasm
    build_gsl_wasm
    build_mcl_wasm
    build_stubs_wasm
    link_wasm
fi
say "done -> $OUT"
ls -la "$OUT"
