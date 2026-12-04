#!/usr/bin/env bash
#
# Build a small CPython C extension (a tool's "accel" module: C versions of its hot
# Python loops) for both sides from the same source:
#   Pyodide: pyodide-build (the Emscripten and CPython headers Pyodide was built with)
#            -> $BUILD_ROOT/dist-web/<name>/<module>.cpython-314-wasm32-emscripten.so
#   native:  cc -O3 -ffp-contract=off (no FMA: wasm has none, so floats match) with the headers of the given Python (the tool's reference venv)
#            -> $BUILD_ROOT/native/<name>/<module>.cpython-3xx-darwin.so
# The .py files of the source dir (except setup.py) are copied next to each .so.
# See tools/common/PY-ACCEL.md.
#
# Usage: tools/common/build-py-accel.sh <name> <source dir with setup.py> [native python]
set -euo pipefail

NAME="$1"; SRC="$(cd "$2" && pwd)"; NATIVE_PY="${3:-python3}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
BUILD_ROOT="${BUILD_ROOT:-$HOME/.cache/bioinfo-universal}"
PYODIDE_VERSION="$(node -p "require('$REPO/node_modules/pyodide/package.json').version")"
VENV="$BUILD_ROOT/pyodide-build-venv"
PY314="${PY314:-python3.14}"
say() { printf '\033[36m[%s]\033[0m %s\n' "$NAME" "$*"; }

# --- native ------------------------------------------------------------------------
NOUT="$BUILD_ROOT/native/$NAME"
rm -rf "$NOUT"; mkdir -p "$NOUT"
INC="$("$NATIVE_PY" -c 'import sysconfig; print(sysconfig.get_paths()["include"])')"
SUF="$("$NATIVE_PY" -c 'import sysconfig; print(sysconfig.get_config_var("EXT_SUFFIX"))')"
if [ "$(uname)" = Darwin ]; then SHARED=(-shared -undefined dynamic_lookup); else SHARED=(-shared -fPIC); fi
for c in "$SRC"/*.c; do
    mod="$(basename "$c" .c)"
    say "native: $mod$SUF ($("$NATIVE_PY" -V))"
    cc -O3 -ffp-contract=off -Wall "${SHARED[@]}" -I"$INC" "$c" -o "$NOUT/$mod$SUF"
done
cp "$SRC"/*.py "$NOUT/"; rm -f "$NOUT/setup.py"

# --- Pyodide -----------------------------------------------------------------------
if [ ! -x "$VENV/bin/pyodide" ]; then
    say "installing pyodide-build"
    "$PY314" -m venv "$VENV"
    "$VENV/bin/pip" install -q "pyodide-build[resolve]"
fi
export PATH="$VENV/bin:$PATH"
pyodide xbuildenv install "$PYODIDE_VERSION" >/dev/null
pyodide xbuildenv install-emscripten >/dev/null
EMSDK_ENV="$(dirname "$(dirname "$(pyodide config get pyodide_root)")")/emsdk/emsdk_env.sh"
# shellcheck disable=SC1090
source "$EMSDK_ENV" >/dev/null 2>&1
WORK="$BUILD_ROOT/build-$NAME"
WOUT="$BUILD_ROOT/dist-web/$NAME"
rm -rf "$WORK" "$WOUT"; mkdir -p "$WORK" "$WOUT"
cp "$SRC"/*.c "$SRC"/*.py "$WORK/"
say "pyodide build"
(cd "$WORK" && pyodide build . -o "$WORK/wheel" > build.log 2>&1) || { tail -30 "$WORK/build.log"; exit 1; }
(cd "$WOUT" && unzip -q -o "$WORK"/wheel/*.whl '*.so')
cp "$SRC"/*.py "$WOUT/"; rm -f "$WOUT/setup.py"
ls -la "$NOUT" "$WOUT"
