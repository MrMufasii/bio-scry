#!/usr/bin/env bash
#
# pypolca 0.5.0 for both sides of the comparison:
#   - a native CPython venv ($BUILD_ROOT/pypolca-venv), the reference;
#   - the pure-Python wheels Pyodide needs ($BUILD_ROOT/polish-wheels: pypolca,
#     click, loguru; Biopython and PyYAML come with Pyodide), staged into
#     web/vendor/polish/wheels by tools/web/stage.sh.
# Same versions on both sides (Biopython 1.87 is Pyodide 314.0.7's).
#
# Usage: tools/polish/setup-python.sh
set -euo pipefail

BUILD_ROOT="${BUILD_ROOT:-$HOME/.cache/bioinfo-universal}"
VENV="$BUILD_ROOT/pypolca-venv"
WHEELS="$BUILD_ROOT/polish-wheels"
PINS=(pypolca==0.5.0 click==8.5.1 loguru==0.8.0)

[ -x "$VENV/bin/pip" ] || python3 -m venv "$VENV"
"$VENV/bin/pip" install -q "${PINS[@]}" biopython==1.87 pyyaml
mkdir -p "$WHEELS"
"$VENV/bin/pip" download -q --no-deps --only-binary=:all: -d "$WHEELS" "${PINS[@]}"
ls "$WHEELS"
