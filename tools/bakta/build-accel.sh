#!/usr/bin/env bash
#
# bakta_accel (tools/bakta/accel): C versions of Bakta's slowest Python loops (the
# sORF six-frame translation and overlap filter), plus bakta_fast.py which swaps
# them in at run time (and writes the JSON with one json.dumps). Built for Pyodide
# and for the native Bakta venv's Python from the same source.
#
# Output: $BUILD_ROOT/dist-web/bakta-accel (stage.sh puts it into bakta-py.zip)
#         $BUILD_ROOT/native/bakta-accel   (time-native.py --accel, accel/check_equiv.py)
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUILD_ROOT="${BUILD_ROOT:-$HOME/.cache/bioinfo-universal}"
exec "$HERE/../common/build-py-accel.sh" bakta-accel "$HERE/accel" "$BUILD_ROOT/bakta-venv/bin/python"
