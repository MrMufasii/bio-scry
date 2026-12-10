#!/usr/bin/env bash
#
# Panaroo 1.8.1 (pan-genome from annotated genomes; Python) with CD-HIT 4.8.1, natively
# (the reference) and for the browser, from the same sources:
#
#   cd-hit, cd-hit-est   CD-HIT 4.8.1 (C++, OpenMP, zlib). TARGET=native|node|web.
#   native  a Python 3.14 venv ($BUILD_ROOT/panaroo-venv) with the package versions
#           Pyodide ships (numpy 2.4.6, scipy 1.18.0, networkx 3.6.1, joblib 1.5.3,
#           tqdm 4.67.3, biopython 1.87) plus gffutils 0.14 (pyfaidx, argh,
#           argcomplete, simplejson), edlib 1.3.9.post1, intbitset 4.1.2 and biocode
#           (Panaroo imports it for GenBank input).
#   Pyodide $BUILD_ROOT/panaroo-wheels: edlib and intbitset compiled with Pyodide's
#           toolchain (pyodide-build); gffutils and pyfaidx as PyPI's pure-Python
#           wheels.
#           $BUILD_ROOT/dist-{node,web}/panaroo/panaroo-py.zip: the panaroo package
#           (unmodified), panaroo_bridge.py and, under site/, the pure-Python wheels
#           unpacked and a `biocode` placeholder (GenBank input is not offered);
#           panaroo_accel and panaroo_fast.py if tools/panaroo/build-accel.sh was run.
#
# Not built: MAFFT (tools/mafft); Panaroo runs without -a (no gene alignments).
# TARGET=native | node | web. Usage: tools/panaroo/build.sh
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
BUILD_ROOT="${BUILD_ROOT:-$HOME/.cache/bioinfo-universal}"
TARGET="${TARGET:-native}"
DL="$BUILD_ROOT/dl"
SRC="$BUILD_ROOT/src/panaroo"
WORK="$BUILD_ROOT/build-panaroo-$TARGET"
if [ "$TARGET" = native ]; then OUT="$BUILD_ROOT/native/panaroo"; else OUT="$BUILD_ROOT/dist-$TARGET/panaroo"; fi
NAME=panaroo
PY314="${PY314:-python3.14}"
VERSION=1.8.1
CDHIT=4.8.1
EDLIB=1.3.9.post1
INTBITSET=4.1.2
# shellcheck source=../common/toolchain.sh
source "$HERE/../common/toolchain.sh"

fetch "https://github.com/gtonkinhill/panaroo/archive/refs/tags/v$VERSION.tar.gz" "panaroo-$VERSION.tar.gz"
fetch "https://github.com/weizhongli/cdhit/archive/refs/tags/V$CDHIT.tar.gz" "cd-hit-$CDHIT.tar.gz"
unpack "panaroo-$VERSION.tar.gz" "panaroo-$VERSION"
unpack "cd-hit-$CDHIT.tar.gz" "cd-hit-$CDHIT"
PAN="$SRC/panaroo-$VERSION"

# --- CD-HIT -----------------------------------------------------------------------------------
# Upstream's flags (-O2, OpenMP, zlib). OpenMP: Homebrew's libomp natively (Apple
# clang has none); Emscripten's libomp on pthreads with the ticket-lock default
# (tools/spades/shim/kmp-lock-default.c).
OMP_C="-DNO_OPENMP"; OMP_L=""
if [ "$TARGET" = native ]; then
    LIBOMP="$(brew --prefix libomp 2>/dev/null || true)"
    if [ -n "$LIBOMP" ] && [ -d "$LIBOMP" ]; then
        OMP_C="-Xpreprocessor -fopenmp -I$LIBOMP/include"; OMP_L="-L$LIBOMP/lib -lomp"
    else
        say "no libomp: CD-HIT without threads"
    fi
else
    emcc -O2 -pthread $MEM64 -c "$HERE/../spades/shim/kmp-lock-default.c" -o "$WORK/kmp-lock-default.o"
    OMP_C="-fopenmp"; OMP_L="-fopenmp $WORK/kmp-lock-default.o"
fi
C="$SRC/cd-hit-$CDHIT"
say "CD-HIT $CDHIT"
for o in cdhit-common cdhit-utility cdhit cdhit-est; do
    # shellcheck disable=SC2086
    # -include algorithm: current libc++ no longer brings std::sort in transitively
    $CXX $OPT $OMP_C -DWITH_ZLIB -include algorithm -Wno-everything -c "$C/$o.c++" -o "$WORK/$o.o"
done
for prog in cd-hit cd-hit-est; do
    main="cdhit"; [ "$prog" = cd-hit-est ] && main="cdhit-est"
    # shellcheck disable=SC2086
    $CXX $OPT "$WORK/$main.o" "$WORK/cdhit-common.o" "$WORK/cdhit-utility.o" -o "$WORK/$prog$EXE" $LINK $OMP_L -lz
    install_bin "$WORK/$prog$EXE" "$prog"
done

# --- native reference -------------------------------------------------------------------------
if [ "$TARGET" = native ]; then
    VENV="$BUILD_ROOT/panaroo-venv"
    PINS=("numpy==2.4.6" "scipy==1.18.0" "networkx==3.6.1" "joblib==1.5.3" "tqdm==4.67.3"
          "biopython==1.87" "gffutils==0.14" "pyfaidx==0.9.4" "argh==0.31.3" "argcomplete==3.8.0"
          "simplejson==3.20.2" "edlib==$EDLIB" "intbitset==$INTBITSET" "biocode==0.12.1")
    if [ ! -x "$VENV/bin/python" ]; then
        say "native venv"
        "$PY314" -m venv "$VENV"
    fi
    "$VENV/bin/pip" install -q "${PINS[@]}" 2>&1 | grep -v -e notice -e "Cache entry" || true
    "$VENV/bin/pip" install -q --no-deps --force-reinstall "$PAN" 2>&1 | grep -v -e notice -e "Cache entry" || true
    say "done -> $OUT, $VENV"
    ls "$OUT"
    exit 0
fi

# --- Pyodide wheels: edlib, intbitset (compiled), gffutils and its pure-Python needs -----------
WHEELS="$BUILD_ROOT/panaroo-wheels"
mkdir -p "$WHEELS" "$BUILD_ROOT/src/panaroo-sdist"
if ! ls "$WHEELS"/edlib-*.whl >/dev/null 2>&1 || ! ls "$WHEELS"/intbitset-*.whl >/dev/null 2>&1; then
    (
    PYODIDE_VERSION="$(node -p "require('$REPO/node_modules/pyodide/package.json').version")"
    PBVENV="$BUILD_ROOT/pyodide-build-venv"
    if [ ! -x "$PBVENV/bin/pyodide" ]; then
        say "installing pyodide-build"
        "$PY314" -m venv "$PBVENV"
        "$PBVENV/bin/pip" install -q "pyodide-build[resolve]"
    fi
    export PATH="$PBVENV/bin:$PATH"
    pyodide xbuildenv install "$PYODIDE_VERSION" >/dev/null
    pyodide xbuildenv install-emscripten >/dev/null
    EMSDK_ENV="$(dirname "$(dirname "$(pyodide config get pyodide_root)")")/emsdk/emsdk_env.sh"
    # shellcheck disable=SC1090
    source "$EMSDK_ENV" >/dev/null 2>&1
    # -O3 instead of pyodide-build's -Oz (see tools/common/PY-ACCEL.md)
    CF="$(pyodide config get cflags | sed 's/-Oz/-O3/g')"
    LF="$(pyodide config get ldflags | sed 's/-Oz/-O3/g')"
    cd "$BUILD_ROOT/src/panaroo-sdist"
    for spec in "edlib==$EDLIB" "intbitset==$INTBITSET"; do
        pkg="${spec%%==*}"; ver="${spec##*==}"
        ls "$WHEELS/$pkg"-*.whl >/dev/null 2>&1 && continue
        ls "$pkg-$ver".tar.gz >/dev/null 2>&1 || pip3 download -q "$spec" --no-binary :all: --no-deps --no-build-isolation -d . 2>/dev/null \
            || curl -fsSL -o "$pkg-$ver.tar.gz" "https://files.pythonhosted.org/packages/source/${pkg:0:1}/$pkg/$pkg-$ver.tar.gz"
        rm -rf "$pkg-$ver"; tar xzf "$pkg-$ver.tar.gz"
        say "building $pkg $ver (pyodide build)"
        (cd "$pkg-$ver" && SIDE_MODULE_CFLAGS="$CF" SIDE_MODULE_LDFLAGS="$LF" \
            pyodide build . -o "$WHEELS" > "../$pkg-build.log" 2>&1) || { tail -30 "$pkg-build.log"; exit 1; }
    done
    )
fi
# gffutils imports pyfaidx and simplejson (Pyodide's); argh and argcomplete are only for
# its command-line script, which is not used, so they are not bundled.
PURE="$BUILD_ROOT/panaroo-wheels/pure"; mkdir -p "$PURE"
ls "$PURE"/gffutils-0.14-*.whl "$PURE"/pyfaidx-0.9.4-*.whl >/dev/null 2>&1 \
    || pip3 download -q --only-binary :all: --no-deps --python-version 3.14 --implementation py --abi none \
        --platform any -d "$PURE" "gffutils==0.14" "pyfaidx==0.9.4"

# --- Pyodide package --------------------------------------------------------------------------
# At the zip root, if built (tools/panaroo/build-accel.sh): panaroo_accel (C loops) and
# panaroo_fast.py, which swaps them in (panaroo_bridge.setup).
python3 - "$PAN" "$HERE/panaroo_bridge.py" "$PURE" "$OUT/panaroo-py.zip" "$BUILD_ROOT/dist-web/panaroo-accel" <<'PYEOF'
import glob, os, sys, zipfile
pan, driver, wheels, dst, accel = sys.argv[1:6]
BIOCODE = '''"""Placeholder: Panaroo imports biocode to convert GenBank input to GFF3.
The browser build takes GFF3 only."""
def __getattr__(name):
    if name.startswith("__"):
        raise AttributeError(name)
    raise ImportError("GenBank input is not available in the browser build (biocode is not bundled); use GFF3")
'''
with zipfile.ZipFile(dst, "w", zipfile.ZIP_DEFLATED) as z:
    for root, dirs, files in os.walk(os.path.join(pan, "panaroo")):
        dirs[:] = [d for d in dirs if d != "__pycache__"]
        for f in sorted(files):
            if f.endswith(".py"):
                full = os.path.join(root, f)
                z.write(full, os.path.relpath(full, pan))
    z.write(os.path.join(pan, "LICENSE"), "panaroo/LICENSE")
    z.write(driver, "panaroo_bridge.py")
    if os.path.isdir(accel):
        for f in sorted(os.listdir(accel)):
            z.write(os.path.join(accel, f), f)
    for whl in sorted(glob.glob(os.path.join(wheels, "*.whl"))):
        with zipfile.ZipFile(whl) as w:
            for info in w.infolist():
                n = info.filename
                if ".dist-info/" in n and not n.endswith(("LICENSE", "LICENSE.txt", "METADATA")):
                    continue
                if "/test" in n or n.startswith("test") or "/scripts/" in n or ".data/" in n:
                    continue
                z.writestr("site/" + n, w.read(info))
    z.writestr("site/biocode/__init__.py", BIOCODE.split("def ")[0])
    for sub in ("annotation", "things", "utils"):
        z.writestr("site/biocode/%s.py" % sub, BIOCODE)
PYEOF
cp "$WHEELS"/edlib-*.whl "$WHEELS"/intbitset-*.whl "$OUT/"
say "done -> $OUT"
ls -la "$OUT"
