#!/usr/bin/env bash
#
# panaroo_accel (tools/panaroo/accel): C versions of Panaroo's hot Python loops, plus
# panaroo_fast.py which swaps them in at run time. Built for Pyodide and for the
# native Panaroo venv's Python from the same source (tools/common/PY-ACCEL.md).
#
# Output: $BUILD_ROOT/dist-web/panaroo-accel (tools/panaroo/build.sh puts it into panaroo-py.zip)
#         $BUILD_ROOT/native/panaroo-accel   (accel/check_equiv.py; PYTHONPATH for a native run)
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUILD_ROOT="${BUILD_ROOT:-$HOME/.cache/bioinfo-universal}"
exec "$HERE/../common/build-py-accel.sh" panaroo-accel "$HERE/accel" "$BUILD_ROOT/panaroo-venv/bin/python"
