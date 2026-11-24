#!/usr/bin/env bash
#
# flye_accel (tools/flye/accel): C versions of the per-base loops in Flye's
# Python consensus and polishing stages, built with Pyodide's toolchain
# (pyodide-build). stage.sh puts the module and flye_fast.py into flye-py.zip.
#
# Output: $BUILD_ROOT/dist-web/flye-accel/flye_accel.*.so
# Native check (same results as Flye's Python on every region):
#   tools/flye/accel/check-native.sh
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
BUILD_ROOT="${BUILD_ROOT:-$HOME/.cache/bioinfo-universal}"
OUT="$BUILD_ROOT/dist-web/flye-accel"
PYODIDE_VERSION="$(node -p "require('$REPO/node_modules/pyodide/package.json').version")"
VENV="$BUILD_ROOT/pyodide-build-venv"
PY314="${PY314:-python3.14}"

say() { printf '\033[36m[flye-accel]\033[0m %s\n' "$*"; }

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

WORK="$BUILD_ROOT/build-flye-accel"
rm -rf "$WORK" "$OUT"; mkdir -p "$WORK" "$OUT"
cp "$HERE/accel/flye_accel.c" "$HERE/accel/flye_fast.py" "$HERE/accel/setup.py" "$WORK/"
say "building (pyodide build)"
(cd "$WORK" && pyodide build . -o "$WORK/wheel" > build.log 2>&1) || { tail -30 "$WORK/build.log"; exit 1; }
(cd "$OUT" && unzip -q -o "$WORK"/wheel/flye_accel-*.whl 'flye_accel*.so')
ls -la "$OUT"
