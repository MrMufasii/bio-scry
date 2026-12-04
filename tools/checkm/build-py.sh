#!/usr/bin/env bash
#
# CheckM's Python for Pyodide: checkm-genome 1.2.10 and DendroPy 5.1.3 are pure
# Python; their wheels are unpacked (with CheckM's `checkm` script) into
#   $BUILD_ROOT/build-checkm-py/site      (sys.path entry, for tools/checkm/test-node.sh)
#   $BUILD_ROOT/dist-web/checkm/checkm-py.zip   (extracted to /opt/checkm in the browser)
# numpy comes with Pyodide. The native reference is the venv
# $BUILD_ROOT/checkm-venv (pip install checkm-genome==1.2.10).
set -euo pipefail

BUILD_ROOT="${BUILD_ROOT:-$HOME/.cache/bioinfo-universal}"
DL="$BUILD_ROOT/dl/checkm-wheels"
SITE="$BUILD_ROOT/build-checkm-py/site"
OUT="$BUILD_ROOT/dist-web/checkm"
mkdir -p "$DL" "$OUT"

[ -f "$DL/checkm_genome-1.2.10-py3-none-any.whl" ] && [ -f "$DL/dendropy-5.1.3-py3-none-any.whl" ] ||
    pip3 download -q --no-deps --only-binary :all: -d "$DL" checkm-genome==1.2.10 DendroPy==5.1.3

if [ ! -x "$BUILD_ROOT/checkm-venv/bin/checkm" ]; then
    python3.14 -m venv "$BUILD_ROOT/checkm-venv"
    "$BUILD_ROOT/checkm-venv/bin/pip" install -q checkm-genome==1.2.10
fi

rm -rf "$SITE"; mkdir -p "$SITE"
for w in "$DL"/checkm_genome-1.2.10-py3-none-any.whl "$DL"/dendropy-5.1.3-py3-none-any.whl; do
    unzip -q -o "$w" -d "$SITE"
done
mv "$SITE"/checkm_genome-1.2.10.data/scripts/checkm "$SITE/checkm-main.py"
rm -rf "$SITE"/checkm_genome-1.2.10.data "$SITE"/checkm/test/data 2>/dev/null || true
find "$SITE" -name "__pycache__" -prune -exec rm -rf {} +
rm -f "$OUT/checkm-py.zip"
(cd "$SITE" && zip -q -r -X "$OUT/checkm-py.zip" .)
ls -la "$OUT/checkm-py.zip"
