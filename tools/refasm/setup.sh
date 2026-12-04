#!/usr/bin/env bash
#
# Reference-guided assembly: what it needs besides the tools other parts of the
# suite already build (bwa 0.7.18 and samtools 1.25 from tools/snippy; the
# WebAssembly Perl from tools/perl) and what tools/refasm/build.sh compiles
# (minimap2 2.30, refasm-depth).
#
#   - RagTag 2.1.0 (MIT), unmodified, from its release archive -> $BUILD_ROOT/src/refasm/ragtag
#   - a native CPython venv ($BUILD_ROOT/refasm-venv) with the real pysam: the
#     reference side of tools/refasm/test-node.sh
#   - the pure-Python wheels RagTag's `correct` imports and Pyodide does not ship
#     (intervaltree, sortedcontainers) -> $BUILD_ROOT/refasm-wheels
#   - the package the web app loads -> $BUILD_ROOT/dist-web/refasm/refasm.zip:
#       bin/refasm-consensus     the consensus driver (Perl)
#       py/                      refasm_scaffold.py, refasm_ragtag.py, refasm_tables.py,
#                                pysam/ (the FastaFile stand-in)
#       ragtag/                  RagTag's scripts and ragtag_utilities
#
# Nothing is compiled here, so there is no TARGET. Usage: tools/refasm/setup.sh
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUILD_ROOT="${BUILD_ROOT:-$HOME/.cache/bioinfo-universal}"
DL="$BUILD_ROOT/dl"
SRC="$BUILD_ROOT/src/refasm"
VENV="$BUILD_ROOT/refasm-venv"
WHEELS="$BUILD_ROOT/refasm-wheels"
OUT="$BUILD_ROOT/dist-web/refasm"
RAGTAG_SHA=b044b5e4305219ed1d9f05ffb9e7635e2ab61a4f72ab49660feede1a502aa419
# numpy as in Pyodide 314.0.7 (RagTag's correct imports it; unused without read validation)
PINS=(pysam==0.24.1 numpy==2.4.6 intervaltree==3.2.1 sortedcontainers==2.4.0)

mkdir -p "$DL" "$SRC" "$WHEELS" "$OUT"
if [ ! -f "$DL/RagTag-2.1.0.tar.gz" ]; then
    echo "[refasm] downloading RagTag 2.1.0"
    curl -fsSL -o "$DL/RagTag-2.1.0.tar.gz" https://github.com/malonge/RagTag/archive/refs/tags/v2.1.0.tar.gz
fi
echo "$RAGTAG_SHA  $DL/RagTag-2.1.0.tar.gz" | shasum -a 256 -c - > /dev/null || { echo "RagTag archive: checksum mismatch" >&2; exit 1; }
if [ ! -f "$SRC/ragtag/ragtag.py" ]; then
    mkdir -p "$SRC/ragtag"
    tar xf "$DL/RagTag-2.1.0.tar.gz" -C "$SRC/ragtag" --strip-components=1
fi
chmod +x "$SRC"/ragtag/*.py

[ -x "$VENV/bin/pip" ] || python3 -m venv "$VENV"
"$VENV/bin/pip" install -q --only-binary=:all: "${PINS[@]}"
"$VENV/bin/pip" download -q --no-deps --only-binary=:all: -d "$WHEELS" intervaltree==3.2.1 sortedcontainers==2.4.0

# the web package (fixed times and order, so the same inputs give the same file)
python3 - "$HERE" "$SRC/ragtag" "$OUT/refasm.zip" <<'EOF'
import os, sys, zipfile
here, ragtag, out = sys.argv[1:4]
entries = [("bin/refasm-consensus", os.path.join(here, "bin/refasm-consensus"))]
for root, _dirs, files in os.walk(os.path.join(here, "py")):
    for f in files:
        if f.endswith(".py"):
            p = os.path.join(root, f)
            entries.append(("py/" + os.path.relpath(p, os.path.join(here, "py")), p))
for f in sorted(os.listdir(ragtag)):
    if f.endswith(".py") and f != "setup.py" or f == "LICENSE":
        entries.append(("ragtag/" + f, os.path.join(ragtag, f)))
for f in sorted(os.listdir(os.path.join(ragtag, "ragtag_utilities"))):
    if f.endswith(".py"):
        entries.append(("ragtag/ragtag_utilities/" + f, os.path.join(ragtag, "ragtag_utilities", f)))
with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
    for name, path in sorted(entries):
        info = zipfile.ZipInfo(name, (2026, 1, 1, 0, 0, 0))
        info.compress_type = zipfile.ZIP_DEFLATED
        info.external_attr = 0o755 << 16
        z.writestr(info, open(path, "rb").read())
print(f"[refasm] {out}: {len(entries)} files, {os.path.getsize(out)} bytes")
EOF
ls "$WHEELS"
