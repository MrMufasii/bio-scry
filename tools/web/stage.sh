#!/usr/bin/env bash
# Copy built WebAssembly tools, the assemblers' Python drivers, Pyodide and example
# data into web/vendor/ (git-ignored) so the site can be served as static files.
#
# Needs: TARGET=web tools/flye/build-wasm.sh, TARGET=web tools/spades/build-wasm.sh,
# a native SPAdes install of the same commit at $BUILD_ROOT/native-spades (for
# spades.py and its configs; see README), and npm install.
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
BUILD_ROOT="${BUILD_ROOT:-$HOME/.cache/bioinfo-universal}"
DIST="$BUILD_ROOT/dist-web/flye"
VENDOR="$REPO/web/vendor"
[ -f "$DIST/flye-modules.wasm" ] || { echo "build first: TARGET=web tools/flye/build-wasm.sh" >&2; exit 1; }
SPADES_DIST="$BUILD_ROOT/dist-web/spades"
SPADES_NATIVE="$BUILD_ROOT/native-spades"
[ -f "$SPADES_DIST/spades-core.wasm" ] || { echo "build first: TARGET=web tools/spades/build-wasm.sh" >&2; exit 1; }
[ -f "$SPADES_NATIVE/bin/spades.py" ] || { echo "native SPAdes install missing at $SPADES_NATIVE" >&2; exit 1; }
[ -d "$REPO/node_modules/pyodide" ] || { echo "run: npm install" >&2; exit 1; }

rm -rf "$VENDOR"/{flye,spades,pyodide,examples}
mkdir -p "$VENDOR/flye" "$VENDOR/spades" "$VENDOR/pyodide" "$VENDOR/examples"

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

cp "$SPADES_DIST"/spades-{hammer,core}.{js,wasm} "$VENDOR/spades/"

# SPAdes' pipeline as installed (bin/spades.py + share/spades), extracted at
# /opt/spades. The compiled stages are placeholders there: spades.py checks they
# exist, and biobridge runs the WebAssembly builds instead. Data for modes not
# offered in the browser (HMMs for biosynthetic/corona SPAdes, sewage) stays out.
python3 - "$SPADES_NATIVE" "$VENDOR/spades/spades-py.zip" <<'EOF'
import os, sys, zipfile
src, dst = sys.argv[1], sys.argv[2]
skip = {"sewage", "coronaspades_hmms", "biosynthetic_spades_hmms", "test_dataset_plasmid",
        "tests", "__pycache__"}
with zipfile.ZipFile(dst, "w", zipfile.ZIP_DEFLATED) as z:
    for f in ("spades.py", "spades_init.py"):
        z.write(os.path.join(src, "bin", f), "bin/" + f)
    for f in ("spades-hammer", "spades-ionhammer", "spades-core", "spades-bwa"):
        z.writestr("bin/" + f, "")
    share = os.path.join(src, "share", "spades")
    for root, dirs, files in os.walk(share):
        dirs[:] = [d for d in dirs if d not in skip]
        for f in files:
            if f.endswith(".pyc"):
                continue
            full = os.path.join(root, f)
            z.write(full, os.path.relpath(full, src))
EOF
cp "$SPADES_NATIVE"/share/spades/test_dataset/ecoli_1K_{1,2}.fq.gz "$VENDOR/examples/"

P="$REPO/node_modules/pyodide"
cp "$P"/{pyodide.mjs,pyodide.asm.mjs,pyodide.asm.wasm,python_stdlib.zip,pyodide-lock.json} "$VENDOR/pyodide/"

cp "$DIST/flye/tests/data/ecoli_500kb_reads.fastq.gz" "$VENDOR/examples/"

du -sh "$VENDOR"/*
