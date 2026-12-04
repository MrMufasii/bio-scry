#!/usr/bin/env bash
#
# Validate the WebAssembly pplacer and guppy (tools/checkm/build-pplacer.sh) against
# the native build: place CheckM's concatenated marker alignment of a genome in a
# reference tree with `pplacer -j 1`, then `guppy tog`, and compare the outputs byte
# for byte. The jplace's metadata.invocation (the command line, with paths) is
# blanked before comparing; nothing else is.
#
# Usage: tools/checkm/test-pplacer.sh [small|reduced] [concatenated.fasta]
#   small   (default) a 105-genome refpkg pruned from CheckM's reduced tree (seconds)
#   reduced CheckM's reduced tree (2,052 genomes): ~13.4 GB for pplacer's likelihood
#           vectors, on each side. The full tree (33.7 GB) does not fit in WebAssembly.
#   needs: TARGET=native and TARGET=node tools/checkm/build-pplacer.sh, the CheckM data
#          ($BUILD_ROOT/checkm-data) and a CheckM run's storage/tree/concatenated.fasta
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUILD_ROOT="${BUILD_ROOT:-$HOME/.cache/bioinfo-universal}"
WHICH="${1:-small}"
QUERY="${2:-$BUILD_ROOT/test-checkm/out-red/storage/tree/concatenated.fasta}"
NATIVE="$BUILD_ROOT/native/checkm"
DIST="$BUILD_ROOT/dist-node/checkm"
WORK="$BUILD_ROOT/test-checkm-pplacer"
REDUCED="$BUILD_ROOT/checkm-data/genome_tree/genome_tree_reduced.refpkg"
mkdir -p "$WORK"

case "$WHICH" in
    small)
        REFPKG="$WORK/small.refpkg"
        [ -f "$REFPKG/CONTENTS.json" ] || "$BUILD_ROOT/checkm-venv/bin/python" \
            "$HERE/pplacer-wasm/prune-refpkg.py" "$REDUCED" "$REFPKG" 20 ;;
    reduced) REFPKG="$REDUCED" ;;
    *) echo "usage: $0 [small|reduced] [query.fasta]" >&2; exit 2 ;;
esac

# peak memory: /usr/bin/time -l on macOS ("peak memory footprint"), -v on Linux
peak() { grep -E "peak memory footprint|Maximum resident" "$1" | head -1 | awk '{print $1}'; }

tool() { # mode name: the command that runs tool <name> (native binary or Node)
    if [ "$1" = native ]; then echo "$NATIVE/$2"; else echo "node $DIST/$2.js"; fi
}

run() { # native|wasm
    local name="$1" d="$WORK/$WHICH-$1"; rm -rf "$d"; mkdir -p "$d"
    local s e
    s=$(python3 -c 'import time; print(time.time())')
    # shellcheck disable=SC2046
    /usr/bin/time -l $(tool "$name" pplacer) -j 1 -c "$REFPKG" -o "$d/x.jplace" "$QUERY" \
        > "$d/pplacer.out" 2> "$d/time.txt" || { tail -20 "$d/time.txt"; exit 1; }
    e=$(python3 -c 'import time; print(time.time())')
    # shellcheck disable=SC2046
    $(tool "$name" guppy) tog -o "$d/x.tre" "$d/x.jplace" > "$d/guppy.out" 2>&1 || { cat "$d/guppy.out"; exit 1; }
    printf '[test] %-6s pplacer %6.1f s, peak memory %s MB\n' "$name" "$(python3 -c "print($e - $s)")" \
        "$(( $(peak "$d/time.txt") / 1048576 ))"
    # blank the command line (paths differ); keep everything else
    python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); d["metadata"]["invocation"]=""; print(json.dumps(d, sort_keys=True, indent=1))' \
        "$d/x.jplace" > "$d/x.norm.json"
}

run native
run wasm

N="$WORK/$WHICH-native" W="$WORK/$WHICH-wasm"
# WebAssembly cannot fork: pplacer -j says so and works in one process (two extra lines)
grep -v -e "when trying to fork" -e "couldn't fork any children" "$W/pplacer.out" > "$W/pplacer.out.cmp"
cp "$N/pplacer.out" "$N/pplacer.out.cmp"
for f in x.norm.json x.tre pplacer.out.cmp; do
    if cmp -s "$N/$f" "$W/$f"; then echo "[test] $f identical"; else echo "[test] $f DIFFERS"; diff "$N/$f" "$W/$f" | head -10; fi
done
