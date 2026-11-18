#!/usr/bin/env bash
#
# Perl 5.40.2 as WebAssembly (32-bit memory, 64-bit integers), with every core
# extension linked statically and a process bridge: system(), qx//, and pipe
# opens hand their command lines to the host (perl-emscripten.c), which runs
# them; the WebAssembly waits with JSPI. Runs tRNAscan-SE and Snippy unmodified.
#
# How it is built:
#  - Configure probes and the build's own helper programs must run: the compiler
#    is tools/common/emcc-exec, which turns each linked program into a script
#    that runs it under Node (NODERAWFS).
#  - Build steps start processes, so "miniperl" is a native miniperl from the same
#    source (reading this build's lib/Config.pm), substituted by emcc-exec.
#  - setjmp/longjmp as WebAssembly exceptions (EMCC_CFLAGS): JSPI cannot suspend
#    through Emscripten's JavaScript setjmp emulation.
#
# Outputs, in $BUILD_ROOT/build-perl:
#   perl, perl.js, perl.wasm   Node build (validation; process host: node-spawn.js)
#   web/perl.js, web/perl.wasm ES module for the site (process host: Module.bioSpawn)
#   web/perl-lib.zip           the modules (lib/, without .a/.pod), mounted at /opt/perl/lib
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUILD_ROOT="${BUILD_ROOT:-$HOME/.cache/bioinfo-universal}"
DL="$BUILD_ROOT/dl"
B="$BUILD_ROOT/build-perl"
H="$BUILD_ROOT/build-perl-host"
V=5.40.2
say() { printf '\033[36m[perl]\033[0m %s\n' "$*"; }
die() { printf '\033[31m[perl] ERROR:\033[0m %s\n' "$*" >&2; exit 1; }
command -v emcc >/dev/null || die "emcc not found; run: source ~/.local/emsdk/emsdk_env.sh"
mkdir -p "$DL" "$BUILD_ROOT/bin"
[ -f "$DL/perl-$V.tar.gz" ] || curl -fsSL -o "$DL/perl-$V.tar.gz" "https://www.cpan.org/src/5.0/perl-$V.tar.gz"
cp "$HERE/../common/emcc-exec" "$BUILD_ROOT/bin/emcc-exec"
cp "$HERE/node-spawn.js" "$HERE/perl-emscripten.c" "$BUILD_ROOT/bin/"

# --- native miniperl (build-time helper) --------------------------------------------
if [ ! -x "$H/miniperl" ]; then
    say "native miniperl"
    rm -rf "$H"; mkdir -p "$H"; tar xzf "$DL/perl-$V.tar.gz" -C "$H" --strip-components=1
    (cd "$H" && ./Configure -des -Dprefix="$H/inst" -Duse64bitint > configure.log 2>&1 && make -j8 miniperl > make.log 2>&1) \
        || die "native miniperl failed"
fi
export HOST_MINIPERL="$H/miniperl"

# --- configure (probes run under Node) ------------------------------------------------
export EMCC_CFLAGS="-sSUPPORT_LONGJMP=wasm"
if [ ! -f "$B/config.sh" ]; then
    say "configure"
    rm -rf "$B"; mkdir -p "$B"; tar xzf "$DL/perl-$V.tar.gz" -C "$B" --strip-components=1
    chmod -R u+w "$B"
    patch -p1 -s -d "$B" < "$HERE/patches/perl-01-emscripten.patch"
    ln -sf "$BUILD_ROOT/bin/emcc-exec" "$B/emcc-exec"
    SYS="$(em-config CACHE)/sysroot"
    (cd "$B" && ./Configure -des -Dprefix=/opt/perl -Dosname=linux -Darchname=wasm32-emscripten \
        -Dcc="$B/emcc-exec" -Dld="$B/emcc-exec" -Dar=emar -Dranlib=emranlib -Uusenm \
        -Dlibc="$SYS/lib/wasm32-emscripten/libc.a" -Dlibpth="$SYS/lib/wasm32-emscripten" \
        -Dusedl=undef -Uuseithreads -Duse64bitint -Dlibs=-lm -Doptimize=-O2 -Dccflags=-D_GNU_SOURCE \
        -Dloclibpth= -Dlocincpth= -Dglibpth= -Duselargefiles -Dd_procselfexe=undef \
        -Dman1dir=none -Dman3dir=none > configure.log 2>&1) || die "Configure failed ($B/configure.log)"
    # Linux hints name the dependency makefile "makefile", which on a case-insensitive
    # disk (macOS) is the Makefile itself; use darwin's choice.
    sed -i.bak "s/^firstmakefile=.*/firstmakefile='GNUmakefile'/" "$B/config.sh"
    (cd "$B" && ./Configure -S > /dev/null 2>&1)
fi

# --- build (Node target) ----------------------------------------------------------------
cd "$B"
emcc -O2 -D_GNU_SOURCE -D_LARGEFILE_SOURCE -D_FILE_OFFSET_BITS=64 -I. -c "$BUILD_ROOT/bin/perl-emscripten.c" -o perl-emscripten.o
say "build (Node)"
EMCC_EXEC_LDFLAGS="-sJSPI --pre-js $BUILD_ROOT/bin/node-spawn.js" \
    make -j8 libs="-lm $B/perl-emscripten.o" > make.log 2>&1 || { grep -E " error" make.log | head; die "build failed"; }

# --- web: relink the same objects as an ES module; package the modules ------------------
say "link (web)"
mkdir -p web
STATIC_EXT=$(sed -n 's/^static_ext = //p' Makefile | sed 's/\$(LIB_EXT)/.a/g')
# shellcheck disable=SC2086,SC2046
emcc -O2 -o web/perl.js perlmain.o $STATIC_EXT libperl.a $(cat ext.libs) -lm perl-emscripten.o \
    -sSUPPORT_LONGJMP=wasm -sJSPI -sENVIRONMENT=web,worker -sMODULARIZE=1 -sEXPORT_ES6=1 \
    -sINVOKE_RUN=0 -sEXIT_RUNTIME=1 -sALLOW_MEMORY_GROWTH=1 -sMAXIMUM_MEMORY=4GB -sSTACK_SIZE=4MB \
    -sEXPORTED_RUNTIME_METHODS=callMain,FS,ENV -sFORCE_FILESYSTEM=1 -sUSE_ZLIB=1 -sUSE_BZIP2=1 \
    > web-link.log 2>&1 || { tail web-link.log; die "web link failed"; }
rm -f web/perl-lib.zip
(cd lib && zip -qr -X ../web/perl-lib.zip . -x '*.a' -x '*.pod' -x 'pods/*' -x 'unicore/*.txt')
say "done: $B/perl.js (Node), $B/web/perl.js + perl-lib.zip (web)"
ls -la web
