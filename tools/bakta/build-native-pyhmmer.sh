#!/usr/bin/env bash
#
# Native pyhmmer for the reference Bakta venv, built so its scores match the browser's
# (Pyodide) pyhmmer bit for bit.
#
# Why: the PyPI arm64 wheel of pyhmmer 0.12.3 is compiled by clang with its default
# -ffp-contract=on, which fuses a*b+c into one fused multiply-add (FMA, one rounding
# instead of two) in HMMER's scalar float code. WebAssembly has no FMA, so the Pyodide
# build rounds twice. A few Pfam bitscores then differ in the last float32 bit
# (e.g. 65.22159576416016 vs 65.22161865234375; 34 of the tblout/domtblout/score
# lines for MG1655's hypotheticals), and with them E-values in Bakta's outputs.
# Built from the same sdist with -ffp-contract=off, the native NEON build gives the
# same numbers as the wasm SSE (SIMD128) build: the SIMD path and libm do not matter
# here, FMA contraction alone made the difference.
#
# Usage: tools/bakta/build-native-pyhmmer.sh [venv]     (default $BUILD_ROOT/bakta-venv)
#   Replaces pyhmmer in that venv (no other packages are touched).
set -euo pipefail

BUILD_ROOT="${BUILD_ROOT:-$HOME/.cache/bioinfo-universal}"
VENV="${1:-$BUILD_ROOT/bakta-venv}"
SRC="$BUILD_ROOT/src/pyhmmer-sdist"
WORK="$BUILD_ROOT/build/pyhmmer-native"

say() { printf '\033[36m[native-pyhmmer]\033[0m %s\n' "$*"; }
mkdir -p "$SRC"
# The same sdist as tools/bakta/build-pyodide-wheels.sh (no patches needed natively).
[ -f "$SRC/pyhmmer-0.12.3.tar.gz" ] || \
    (cd "$SRC" && "$VENV/bin/python" -m pip download -q pyhmmer==0.12.3 --no-binary :all: --no-deps -d .)
rm -rf "$WORK"; mkdir -p "$WORK"
tar xzf "$SRC/pyhmmer-0.12.3.tar.gz" -C "$WORK"

say "building pyhmmer 0.12.3 with -ffp-contract=off"
CFLAGS="-ffp-contract=off" CMAKE_BUILD_PARALLEL_LEVEL="${JOBS:-4}" \
    "$VENV/bin/python" -m pip wheel -q --no-deps -w "$WORK/wheel" "$WORK/pyhmmer-0.12.3" \
        > "$WORK/build.log" 2>&1 \
    || { tail -30 "$WORK/build.log"; exit 1; }
grep -q -- "-ffp-contract=off" "$WORK/pyhmmer-0.12.3/build/Release/CMakeCache.txt" \
    || { echo "CFLAGS did not reach CMake" >&2; exit 1; }

"$VENV/bin/python" -m pip install -q --force-reinstall --no-deps "$WORK"/wheel/pyhmmer-0.12.3-*.whl
say "installed: $("$VENV/bin/python" -c 'import pyhmmer; print(pyhmmer.__version__, pyhmmer.__file__)')"
