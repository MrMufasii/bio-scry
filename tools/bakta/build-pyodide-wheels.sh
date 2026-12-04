#!/usr/bin/env bash
#
# Python packages Bakta needs in Pyodide that Pyodide does not ship:
#
#   pyhmmer 0.12.3   compiled (Cython + HMMER/Easel) with Pyodide's own toolchain
#                    (pyodide-build, Emscripten 5.0.3 for Pyodide 314)
#   xopen, alive-progress (+ about-time, graphemeu), pycirclize: pure Python
#   wheels from PyPI
#
# pyrodigal, biopython, matplotlib, numpy, pandas, pyyaml and requests come with
# Pyodide. Output: $BUILD_ROOT/pyodide-wheels/*.whl
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
BUILD_ROOT="${BUILD_ROOT:-$HOME/.cache/bioinfo-universal}"
OUT="$BUILD_ROOT/pyodide-wheels"
PYODIDE_VERSION="$(node -p "require('$REPO/node_modules/pyodide/package.json').version")"
VENV="$BUILD_ROOT/pyodide-build-venv"
PY314="${PY314:-python3.14}"

say() { printf '\033[36m[pyodide-wheels]\033[0m %s\n' "$*"; }
mkdir -p "$OUT" "$BUILD_ROOT/src/pyhmmer-sdist"

# --- pyodide-build and its matching Emscripten ------------------------------------------
if [ ! -x "$VENV/bin/pyodide" ]; then
    say "installing pyodide-build"
    "$PY314" -m venv "$VENV"
    "$VENV/bin/pip" install -q "pyodide-build[resolve]"
fi
export PATH="$VENV/bin:$PATH"
pyodide xbuildenv install "$PYODIDE_VERSION" >/dev/null
pyodide xbuildenv install-emscripten >/dev/null
# <xbuildenv>/<version>/xbuildenv/pyodide-root -> <xbuildenv>/<version>/emsdk
EMSDK_ENV="$(dirname "$(dirname "$(pyodide config get pyodide_root)")")/emsdk/emsdk_env.sh"
# shellcheck disable=SC1090
source "$EMSDK_ENV" >/dev/null 2>&1

# --- pyhmmer --------------------------------------------------------------------------------
# Built at -O3 (pyodide-build's default is -Oz): ~10% faster Pfam search, same output
# (scores are identical; wasm has no fused multiply-add for the compiler to contract to).
# The stamp file marks an -O3 build, so an older -Oz wheel is rebuilt.
if ! ls "$OUT"/pyhmmer-0.12.3-*.whl >/dev/null 2>&1 || [ ! -f "$OUT/.pyhmmer-O3" ]; then
    rm -f "$OUT"/pyhmmer-0.12.3-*.whl
    cd "$BUILD_ROOT/src/pyhmmer-sdist"
    [ -f pyhmmer-0.12.3.tar.gz ] || pip3 download -q pyhmmer==0.12.3 --no-binary :all: --no-deps -d .
    rm -rf pyhmmer-0.12.3; tar xzf pyhmmer-0.12.3.tar.gz
    # Emscripten as a Linux-like platform (musl has fopencookie); Easel without cpuid.
    for p in "$HERE"/patches/pyhmmer-*.patch; do patch -p1 -s -d pyhmmer-0.12.3 < "$p"; done
    # x86intrin.h shim: clang's own one pulls in x86-only headers under Emscripten 5.
    mkdir -p "$BUILD_ROOT/bakta-shim"; cp "$HERE/../common/"*.h "$BUILD_ROOT/bakta-shim/"
    say "building pyhmmer (pyodide build)"
    # Static HMMER/Easel inside each extension module: Pyodide's loader does not find
    # shared libraries in the wheel's pyhmmer.libs/ folder.
    # SIDE_MODULE_*FLAGS replace pyodide-build's defaults (they must be expanded values).
    CF="$(pyodide config get cflags | sed 's/-Oz/-O3/g')"
    LF="$(pyodide config get ldflags | sed 's/-Oz/-O3/g')"
    (cd pyhmmer-0.12.3 && SIDE_MODULE_CFLAGS="$CF" SIDE_MODULE_LDFLAGS="$LF" \
        CFLAGS="-I$BUILD_ROOT/bakta-shim -msimd128 -msse4.1" BUILD_SHARED_LIBS=0 \
        pyodide build . -o "$OUT" > ../build.log 2>&1) \
        || { tail -30 build.log; exit 1; }
    touch "$OUT/.pyhmmer-O3"
fi

# --- pure-Python dependencies -----------------------------------------------------------------
say "downloading pure-Python wheels"
pip3 download -q --only-binary :all: --python-version 3.14 --implementation py --abi none \
    --platform any -d "$OUT" \
    "xopen==2.1.0" "alive-progress==3.3.0" "pycirclize==1.10.1" --no-deps
pip3 download -q --only-binary :all: --python-version 3.14 --implementation py --abi none \
    --platform any -d "$OUT" "about-time==4.2.1" "graphemeu==0.7.2" --no-deps
ls -la "$OUT"
