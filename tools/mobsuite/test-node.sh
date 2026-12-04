#!/usr/bin/env bash
#
# Validate MOB-suite in the browser build against native, byte for byte:
#   native: MOB-suite (patched, tools/mobsuite/build.sh) in CPython 3.14 with
#           Homebrew BLAST+ 2.17.0 and native Mash (tools/mash)
#   node:   the same MOB-suite in Pyodide under Node (run-pyodide.mjs), its tools the
#           Node WebAssembly builds (blastn, tblastn, makeblastdb, mash)
# Both use the browser's database subset ($BUILD_ROOT/mobsuite-db/web). With
# FULL=1 a native run with the complete database is compared too (shows the subset
# changes nothing).
#
# Genomes: Klebsiella pneumoniae HS11286 (chromosome + 6 plasmids) and Salmonella
# LT2 (chromosome + pSLT): mob_recon. mob_typer: each plasmid mob_recon found, and
# Bakta's plasmid test genome (NC_002127.1) if present.
#
# Usage: tools/mobsuite/test-node.sh [threads]
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUILD_ROOT="${BUILD_ROOT:-$HOME/.cache/bioinfo-universal}"
THREADS="${1:-4}"
DB="${DB:-$BUILD_ROOT/mobsuite-db/web}"
DATA="$BUILD_ROOT/data/plasmids"
WORK="$BUILD_ROOT/test-mobsuite-node"
PY="$BUILD_ROOT/mobsuite-venv/bin/python"

# Plasmid test genomes: the typing set's chromosomes plus their plasmids from NCBI
if [ ! -f "$DATA/HS11286.fasta" ] || [ ! -f "$DATA/LT2.fasta" ]; then
    mkdir -p "$DATA"
    for a in NC_016845.1 NC_016838.1 NC_016846.1 NC_016839.1 NC_016840.1 NC_016847.1 NC_016841.1 \
             NC_003197.2 NC_003277.2; do
        [ -s "$DATA/$a.fna" ] || curl -fsSL -o "$DATA/$a.fna" \
            "https://eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi?db=nuccore&id=$a&rettype=fasta&retmode=text"
    done
    (cd "$DATA" && cat NC_016845.1.fna NC_016838.1.fna NC_016846.1.fna NC_016839.1.fna NC_016840.1.fna \
        NC_016847.1.fna NC_016841.1.fna > HS11286.fasta && cat NC_003197.2.fna NC_003277.2.fna > LT2.fasta)
fi

rm -rf "$WORK"; mkdir -p "$WORK/bin"
# Native tools. Homebrew's BLAST+ prints an MbedTLS version warning on stderr, which
# MOB-suite takes for a failure (mob_typer stops after makeblastdb): drop that line.
for t in blastn tblastn makeblastdb; do
    cat > "$WORK/bin/$t" <<EOF
#!/bin/bash
e=\$(mktemp); $(command -v $t) "\$@" 2>"\$e"; rc=\$?
grep -v "MBEDTLS version mismatch" "\$e" >&2; rm -f "\$e"; exit \$rc
EOF
    chmod +x "$WORK/bin/$t"
done
ln -s "$BUILD_ROOT/native/mash/mash" "$WORK/bin/mash"

TIMES="$WORK/times.tsv"; : > "$TIMES"
run() { # side name program args...
    local side=$1 name=$2 prog=$3; shift 3
    local start; start=$(python3 -c 'import time; print(time.time())')
    if [ "$side" = node ]; then
        (cd "$WORK" && node "$HERE/run-pyodide.mjs" "$prog" "$@") > "$WORK/$name.$side.log" 2>&1
    else
        (cd "$WORK" && PATH="$WORK/bin:$PATH" "$PY" -m "mob_suite.$prog" "$@") > "$WORK/$name.$side.log" 2>&1
    fi || { tail -20 "$WORK/$name.$side.log"; echo "[test] $name $side FAILED"; exit 1; }
    local t; t=$(python3 -c "import time; print(f'{time.time()-$start:.1f}')")
    printf '%s\t%s\t%s\n' "$name" "$side" "$t" >> "$TIMES"
    echo "[test] $name $side: $t s"
}

same() { # a b label
    if cmp -s "$1" "$2"; then echo "[test]   $3 identical"; else echo "[test]   $3 DIFFERS"; diff "$1" "$2" | head -6 || true; FAIL=1; fi
}
FAIL=0

for g in HS11286 LT2; do
    for side in native node; do
        run "$side" "recon-$g" mob_recon -i "$DATA/$g.fasta" -o "$WORK/$side/recon-$g" -d "$DB" -n "$THREADS" --force -k
    done
    if [ "${FULL:-0}" = 1 ]; then
        run native "recon-$g-fulldb" mob_recon -i "$DATA/$g.fasta" -o "$WORK/full/recon-$g" \
            -d "$BUILD_ROOT/mobsuite-db/full" -n "$THREADS" --force
    fi
    n="$WORK/native/recon-$g"; w="$WORK/node/recon-$g"
    for f in $(cd "$n" && ls); do
        [ -f "$n/$f" ] || continue
        [ -f "$w/$f" ] || { echo "[test]   $f missing in node run"; FAIL=1; continue; }
        same "$n/$f" "$w/$f" "$g $f"
    done
    for f in $(cd "$w" && ls); do [ -d "$w/$f" ] || [ -f "$n/$f" ] || { echo "[test]   $f only in node run"; FAIL=1; }; done
    # Intermediate BLAST tables (kept with -k): not outputs, but where Homebrew's
    # native BLAST+ and the WebAssembly build can pick different, equally scored
    # alignments (same score and coordinates, a gap placed differently).
    [ -d "$n/__tmp" ] && for f in $(cd "$n/__tmp" && ls *.txt); do
        if ! cmp -s "$n/__tmp/$f" "$w/__tmp/$f"; then
            echo "[test]   (intermediate) $g __tmp/$f: $(diff "$n/__tmp/$f" "$w/__tmp/$f" | grep -c '^<') of $(wc -l < "$n/__tmp/$f") lines differ"
        fi
    done
    if [ "${FULL:-0}" = 1 ]; then
        for f in $(cd "$n" && ls); do [ -f "$n/$f" ] && same "$n/$f" "$WORK/full/recon-$g/$f" "$g $f (full database)"; done
    fi
done

# mob_typer on each reconstructed plasmid and on Bakta's plasmid test genome
TYPER_IN=("$WORK"/native/recon-*/plasmid_*.fasta)
[ -f "$BUILD_ROOT/bakta-native-plasmid/NC_002127.1.fna" ] && TYPER_IN+=("$BUILD_ROOT/bakta-native-plasmid/NC_002127.1.fna")
for fa in "${TYPER_IN[@]}"; do
    name="typer-$(basename "$(dirname "$fa")" | sed 's/^recon-//')-$(basename "${fa%.*}")"
    [ "$(dirname "$fa")" = "$BUILD_ROOT/bakta-native-plasmid" ] && name="typer-bakta-NC_002127.1"
    for side in native node; do
        mkdir -p "$WORK/$side/$name"
        run "$side" "$name" mob_typer -i "$fa" -o "$WORK/$side/$name/mobtyper_results.txt" -d "$DB" \
            -n "$THREADS" -a "$WORK/$side/$name/tmp" --mge_report_file "$WORK/$side/$name/mge.report.txt" \
            --biomarker_report_file "$WORK/$side/$name/biomarkers.txt"
    done
    for f in mobtyper_results.txt mge.report.txt biomarkers.txt; do
        [ -f "$WORK/native/$name/$f" ] || [ -f "$WORK/node/$name/$f" ] || continue
        same "$WORK/native/$name/$f" "$WORK/node/$name/$f" "$name $f"
    done
done

echo "[test] times (s):"
python3 - "$TIMES" <<'EOF'
import sys, collections
t = collections.OrderedDict()
for line in open(sys.argv[1]):
    name, side, s = line.split()
    t.setdefault(name, {})[side] = float(s)
print(f"{'run':40s} {'native':>8s} {'node':>8s}")
for name, d in t.items():
    print(f"{name:40s} {d.get('native', float('nan')):8.1f} {d.get('node', float('nan')):8.1f}")
EOF
[ "$FAIL" = 0 ] && echo "[test] ALL IDENTICAL" || { echo "[test] SOME OUTPUTS DIFFER"; exit 1; }
