#!/usr/bin/env bash
# Copy built WebAssembly tools, Flye's Python package, Pyodide and example data
# into web/vendor/ (git-ignored) so the site can be served as static files.
#
# Needs: TARGET=web tools/flye/build-wasm.sh, and npm install.
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
BUILD_ROOT="${BUILD_ROOT:-$HOME/.cache/bioinfo-universal}"
DIST="$BUILD_ROOT/dist-web/flye"
VENDOR="$REPO/web/vendor"
[ -f "$DIST/flye-modules.wasm" ] || { echo "build first: TARGET=web tools/flye/build-wasm.sh" >&2; exit 1; }
[ -d "$REPO/node_modules/pyodide" ] || { echo "run: npm install" >&2; exit 1; }

rm -rf "$VENDOR"
mkdir -p "$VENDOR/flye" "$VENDOR/pyodide" "$VENDOR/examples"

cp "$DIST"/flye-{modules,minimap2,samtools}.{js,wasm} "$VENDOR/flye/"

# Flye's Python package (driver, configs); tests and the optional Trestle module stay out.
python3 - "$DIST" "$VENDOR/flye/flye-py.zip" <<'EOF'
import os, sys, zipfile
src, dst = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(dst, "w", zipfile.ZIP_DEFLATED) as z:
    for root, dirs, files in os.walk(os.path.join(src, "flye")):
        dirs[:] = [d for d in dirs if d not in ("tests", "__pycache__")]
        for f in files:
            if f.endswith((".pyc", ".swo", ".swp")):
                continue
            full = os.path.join(root, f)
            z.write(full, os.path.relpath(full, src))
EOF

P="$REPO/node_modules/pyodide"
cp "$P"/{pyodide.mjs,pyodide.asm.mjs,pyodide.asm.wasm,python_stdlib.zip,pyodide-lock.json} "$VENDOR/pyodide/"

cp "$DIST/flye/tests/data/ecoli_500kb_reads.fastq.gz" "$VENDOR/examples/"

du -sh "$VENDOR"/*
