#!/usr/bin/env bash
#
# MOB-suite 3.1.9 (plasmid reconstruction and typing; Python) for the browser and
# its native reference, from the same patched source (tools/mobsuite/patches):
#
#   native  a Python 3.14 venv ($BUILD_ROOT/mobsuite-venv) with the package versions
#           Pyodide ships (pandas 3.0.2, numpy 2.4.6, biopython 1.87,
#           python-dateutil 2.9.0.post0) plus ete3 3.1.3 and legacy-cgi (ete3 still
#           imports cgi, which Python 3.13 removed).
#   Pyodide $BUILD_ROOT/dist-{node,web}/mobsuite/mobsuite-py.zip: mob_suite,
#           biobridge (web/py), mob_bridge.py and the pure-Python wheels unpacked
#           under site/ (ete3, legacy-cgi). pandas, numpy and biopython come
#           with Pyodide.
#
# Its programs: blastn, tblastn, makeblastdb (tools/blast) and Mash (tools/mash).
# The database: tools/mobsuite/make-db.sh.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
BUILD_ROOT="${BUILD_ROOT:-$HOME/.cache/bioinfo-universal}"
DL="$BUILD_ROOT/dl"
SRC="$BUILD_ROOT/src/mobsuite"
VENV="$BUILD_ROOT/mobsuite-venv"
WHEELS="$BUILD_ROOT/mobsuite-wheels"
PY314="${PY314:-python3.14}"
VERSION=3.1.9
say() { printf '\033[36m[mobsuite]\033[0m %s\n' "$*"; }
mkdir -p "$DL" "$SRC" "$WHEELS"

# --- source ---------------------------------------------------------------------------------
TGZ="mob_suite-$VERSION.tar.gz"
[ -f "$DL/$TGZ" ] || curl -fsSL -o "$DL/$TGZ" \
    "https://files.pythonhosted.org/packages/source/m/mob_suite/$TGZ"
if [ ! -d "$SRC/mob-suite-$VERSION" ]; then
    mkdir -p "$SRC/mob-suite-$VERSION"
    tar xzf "$DL/$TGZ" -C "$SRC/mob-suite-$VERSION" --strip-components=1
    for p in "$HERE"/patches/mob-suite-$VERSION-*.patch; do
        say "applying $(basename "$p")"; patch -p1 -s -d "$SRC/mob-suite-$VERSION" < "$p"
    done
fi
MOB="$SRC/mob-suite-$VERSION"

# --- native reference -------------------------------------------------------------------------
PINS=("numpy==2.4.6" "pandas==3.0.2" "biopython==1.87" "python-dateutil==2.9.0.post0" "six==1.17.0"
      "ete3==3.1.3" "legacy-cgi==2.6.4")
if [ ! -x "$VENV/bin/python" ]; then
    say "native venv"
    "$PY314" -m venv "$VENV"
fi
"$VENV/bin/pip" install -q "${PINS[@]}" 2>&1 | grep -v "notice" || true
"$VENV/bin/pip" install -q --no-deps --force-reinstall "$MOB" 2>&1 | grep -v "notice" || true

# --- Pyodide package --------------------------------------------------------------------------
ls "$WHEELS"/ete3-3.1.3-*.whl >/dev/null 2>&1 || pip3 wheel -q --no-deps "ete3==3.1.3" -w "$WHEELS"
ls "$WHEELS"/legacy_cgi-2.6.4-*.whl >/dev/null 2>&1 || pip3 download -q --only-binary :all: --no-deps \
    --python-version 3.14 --implementation py --abi none --platform any "legacy-cgi==2.6.4" -d "$WHEELS"
for target in node web; do
    OUT="$BUILD_ROOT/dist-$target/mobsuite"; mkdir -p "$OUT"
    python3 - "$MOB" "$REPO/web/py/biobridge.py" "$HERE/mob_bridge.py" "$WHEELS" "$OUT/mobsuite-py.zip" <<'EOF'
import glob, os, sys, zipfile
mob, bridge, driver, wheels, dst = sys.argv[1:6]
with zipfile.ZipFile(dst, "w", zipfile.ZIP_DEFLATED) as z:
    for root, dirs, files in os.walk(os.path.join(mob, "mob_suite")):
        dirs[:] = [d for d in dirs if d not in ("__pycache__", "tests", "example")]
        for f in sorted(files):
            if f.endswith(".pyc"):
                continue
            full = os.path.join(root, f)
            z.write(full, os.path.relpath(full, mob))
    z.write(bridge, "biobridge.py")
    z.write(driver, "mob_bridge.py")
    for whl in sorted(glob.glob(os.path.join(wheels, "*.whl"))):
        with zipfile.ZipFile(whl) as w:
            for info in w.infolist():
                if ".dist-info/" in info.filename or "/test" in info.filename:
                    continue
                z.writestr("site/" + info.filename, w.read(info))
EOF
    say "-> $OUT/mobsuite-py.zip ($(du -h "$OUT/mobsuite-py.zip" | cut -f1))"
done
