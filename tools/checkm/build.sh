#!/usr/bin/env bash
#
# Build the C tools CheckM 1.2 runs, natively (the reference) or as WebAssembly,
# from the same sources:
#
#   prodigal 2.6.3                  gene calling (CheckM runs the binary)
#   hmmalign, hmmfetch, hmmsearch   HMMER 3.4 (inside Infernal 1.1.5, as for Bakta)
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

# musl's libm (Emscripten's copy, which the WebAssembly builds use), compiled
# natively, double and float: Apple's libm rounds exp/log differently in the
# last bit (see build-pplacer.sh, which builds the double-only part for pplacer).
MUSL="${EMSDK:-$HOME/.local/emsdk}/upstream/emscripten/system/lib/libc/musl"
build_muslm() {
    [ -f "$WORK/prefix/lib/libmusl-math.a" ] && return
    local d="$WORK/musl-math" f b; rm -rf "$d"; mkdir -p "$d" "$WORK/prefix/lib"
    for f in "$MUSL"/src/math/*.c; do
        b="$(basename "$f" .c)"
        case "$b" in *l|__*l|*l_data|fma|fmaf|j0f|j1f|jnf) continue ;; esac   # no long double, Bessel
        cc -c -O2 -ffp-contract=off -fno-builtin -w -I"$HERE/pplacer-wasm/musl-shim" \
            -include "$HERE/pplacer-wasm/musl-shim/features.h" \
            -I"$MUSL/src/internal" -I"$MUSL/arch/generic" "$f" -o "$d/$b.o" || die "musl: $b"
    done
    ar rcs "$WORK/prefix/lib/libmusl-math.a" "$d"/*.o
}

build_hmmer() {
    # Infernal 1.1.5 / HMMER 3.4 with Bakta's patches plus ours (tools/checkm/patches:
    # Easel's CPU check on arm64). hmmfetch's SSI lookups (seek, read a few bytes)
    # are fast in WebAssembly through tools/common/stdio-buffers.c's read-ahead.
    fetch http://eddylab.org/infernal/infernal-1.1.5.tar.gz infernal-1.1.5.tar.gz
    local src="$SRC/infernal" p
    if [ ! -d "$src" ]; then
        mkdir -p "$src"; tar xzf "$DL/infernal-1.1.5.tar.gz" -C "$src" --strip-components=1
        for p in "$HERE"/../bakta/patches/infernal-*.patch "$HERE"/patches/infernal-*.patch; do
            say "applying $(basename "$p")"; patch -p1 -s -d "$src" < "$p"
        done
    fi
    local b="$WORK/infernal"
    mkdir -p "$b"; cd "$b"
    if [ "$TARGET" != native ]; then
        # As tools/bakta/build-tools.sh: SSE4.1 kernels via WebAssembly SIMD.
        if [ ! -f Makefile ]; then
            say "configuring Infernal"
            CFLAGS="$OPT" LDFLAGS="$LINK_CONFIGURE" emconfigure "$src/configure" \
                --host=x86_64-pc-linux-gnu --enable-threads --enable-sse --disable-vmx --disable-neon \
                > configure.log 2>&1 || { tail -20 configure.log; die "configure failed ($b)"; }
        fi
        # HMMER reads a profile's numbers with atof: without musl's 128-bit floats
        # (fast-strtod.c; same doubles, tools/checkm/test-fast-strtod.sh)
        # shellcheck disable=SC2086
        emcc -O2 -pthread $MEM64 -c "$HERE/fast-strtod.c" -o "$WORK/fast-strtod.o"
        # make links a program again only when its objects change: when the link
        # flags, the shared C layer (tools/common/stdio-lib.sh) or fast-strtod.c
        # changed, the programs go, so that they are linked with what is current.
        # -flto as for Bakta's Infernal (tools/bakta/build-tools.sh: the DP loops'
        # calls to the log-sum helpers are inlined; V8 inlines only a few of them)
        local opt="$OPT" ld="$LINK $WORK/fast-strtod.o -Wl,--wrap=strtod,--wrap=atof" t
        case " $OPT " in *" -flto "*) ;; *) opt="$OPT -flto"; ld="$ld -flto" ;; esac
        if [ "$(cat compile.flags 2>/dev/null)" != "$opt" ]; then
            $MAKE_ clean > /dev/null 2>&1 || true   # objects compiled with other flags
            printf '%s' "$opt" > compile.flags
        fi
        for t in hmmalign hmmfetch hmmsearch; do
            t="hmmer/src/$t"
            if [ -f "$t" ] && { [ "$(cat link.flags 2>/dev/null)" != "$ld" ] || [ "${STDIO_LINK%% *}" -nt "$t" ] \
                    || [ "$HERE/fast-strtod.c" -nt "$t" ]; }; then
                mv -f "$t" "$t.old"
            fi
        done
        printf '%s' "$ld" > link.flags
        $MAKE_ -j "$JOBS" CFLAGS="$opt" LDFLAGS="$ld" > build.log 2>&1 || { grep -E "error" build.log | head; die "Infernal build failed ($b/build.log)"; }
    else
        # Native reference: the SSE code too (not the NEON one, which differs in the
        # last digit of a few E-values/scores): SSE intrinsics through SIMDe
        # (simde-sse/), musl's libm, no FMA.
        fetch https://github.com/simd-everywhere/simde/archive/refs/tags/v0.8.2.tar.gz simde-0.8.2.tar.gz
        unpack simde-0.8.2.tar.gz simde
        build_muslm
        # (headers copied to a path without spaces, for configure)
        mkdir -p "$WORK/simde-sse"; cp "$HERE"/simde-sse/*.h "$WORK/simde-sse/"
        if [ ! -f Makefile ]; then
            say "configuring Infernal (SSE via SIMDe)"
            CFLAGS="-O2 -ffp-contract=off -I$WORK/simde-sse -I$SRC/simde" "$src/configure" \
                --enable-threads --enable-sse --disable-neon --disable-vmx \
                > configure.log 2>&1 || { tail -20 configure.log; die "configure failed ($b)"; }
            grep -q "define eslENABLE_SSE 1" easel/esl_config.h || die "SSE not enabled ($b/configure.log)"
        fi
        $MAKE_ -j "$JOBS" LDFLAGS="-Wl,-force_load,$WORK/prefix/lib/libmusl-math.a" > build.log 2>&1 \
            || { grep -E "error" build.log | head; die "Infernal build failed ($b/build.log)"; }
    fi
    for t in hmmalign hmmfetch hmmsearch; do install_bin "hmmer/src/$t$EXE" "$t"; done
    cd - >/dev/null
}

for t in "${TOOLS[@]}"; do
    say "building $t"
    "build_$t"
done
say "done -> $OUT"
ls -la "$OUT"
