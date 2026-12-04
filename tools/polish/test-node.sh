#!/usr/bin/env bash
#
# Validate the "Polish assembly" workflow on WebAssembly against native builds of
# the same sources: a long-read assembly is polished with short reads by
# Polypolish (bwa mem -a per read file, polypolish filter, polypolish polish),
# then by pypolca (bwa mem, samtools, freebayes, its own Python).
#
#   native: native bwa (tools/snippy), native Polypolish, pypolca 0.5.0 in CPython
#           (venv $BUILD_ROOT/pypolca-venv), exactly as upstream runs it.
#   wasm:   bwa.js / polypolish.js under Node, and pypolca in Pyodide under Node
#           (pypolca-node.mjs: biobridge + pypolca_bridge.py, as in the browser),
#           its tools again the Node WebAssembly builds.
#
# Each side runs in its own directory with the same relative paths, and every
# output is compared byte for byte: SAM files (without @PG lines, which record the
# program path), Polypolish's FASTA, pypolca's corrected FASTA and report, and the
# VCF (without ##fileDate / ##commandline). Identity to MG1655 before and after
# (minimap2 -x asm5 -c --eqx, primary alignments, as in the README) if minimap2
# and the reference are there.
#
# pypolca runs with -m 128M (samtools sort memory per thread): its default, 2G x
# threads, is more than a browser tab can allocate up front. Output does not depend on it.
#
# Usage: tools/polish/test-node.sh [threads] [draft.fasta] [R1] [R2]
#   default draft: Raven's assembly of ERR14686362 ($BUILD_ROOT/test-raven/native.fasta,
#   built here with native Raven if missing); reads: the MiSeq pairs of tools/snippy.
#   needs: TARGET=native and TARGET=node tools/polish/build.sh, tools/snippy tools
#   (native + node), pypolca venv (see tools/polish/setup-python.sh).
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
BUILD_ROOT="${BUILD_ROOT:-$HOME/.cache/bioinfo-universal}"
T="${1:-8}"
DRAFT="${2:-$BUILD_ROOT/test-raven/native.fasta}"
R1="${3:-$BUILD_ROOT/data/SRR4189641_650k_1.fastq.gz}"
R2="${4:-$BUILD_ROOT/data/SRR4189641_650k_2.fastq.gz}"
NT="$BUILD_ROOT/native/snippy-tools"
WT="$BUILD_ROOT/dist-node/snippy"
NP="$BUILD_ROOT/native/polish/polypolish"
WP="$BUILD_ROOT/dist-node/polish/polypolish.js"
VENV="$BUILD_ROOT/pypolca-venv"
WHEELS="$BUILD_ROOT/polish-wheels"
REF="$BUILD_ROOT/data/MG1655.fasta"
WORK="$BUILD_ROOT/test-polish-node"
for f in "$NT/bwa" "$WT/freebayes.js" "$NP" "$WP" "$VENV/bin/pypolca"; do
    [ -e "$f" ] || { echo "missing $f (see the header of this script)" >&2; exit 1; }
done
# pyodide from this checkout's node_modules, or the main checkout's (git worktrees)
export PYODIDE_ROOT="${PYODIDE_ROOT:-$(git -C "$REPO" worktree list --porcelain | sed -n '1s/^worktree //p')}"

if [ ! -f "$DRAFT" ]; then
    echo "[test] building the draft: native Raven on ERR14686362"
    mkdir -p "$(dirname "$DRAFT")"
    "$BUILD_ROOT/native/raven/raven" -t "$T" --disable-checkpoints "$BUILD_ROOT/data/ERR14686362.fastq.gz" \
        > "$DRAFT" 2> "$DRAFT.log"
fi

rm -rf "$WORK"; mkdir -p "$WORK/native" "$WORK/wasm"
: > "$WORK/times.txt"
timed() { # label command... (stdout/stderr redirected by the caller)
    local s e; s=$(python3 -c 'import time; print(time.time())')
    "${@:2}"
    e=$(python3 -c 'import time; print(time.time())')
    python3 -c "import sys; print(f'[time] {sys.argv[1]}: {float(sys.argv[3]) - float(sys.argv[2]):.1f} s')" "$1" "$s" "$e" >> "$WORK/times.txt"
}

polish() { # side bwa polypolish...
    local side="$1" bwa="$2"; shift 2
    cd "$WORK/$side"
    cp "$DRAFT" draft.fasta
    # the same commands as the browser workflow (web/js/engine/polish-worker.js)
    timed "$side bwa index" $bwa index draft.fasta 2> bwa-index.log
    timed "$side bwa mem -a R1" $bwa mem -t "$T" -a -o alignments_1.sam draft.fasta "$R1" 2> bwa-1.log
    timed "$side bwa mem -a R2" $bwa mem -t "$T" -a -o alignments_2.sam draft.fasta "$R2" 2> bwa-2.log
    timed "$side polypolish filter" "$@" filter --in1 alignments_1.sam --in2 alignments_2.sam \
        --out1 filtered_1.sam --out2 filtered_2.sam 2> polypolish-filter.log
    timed "$side polypolish polish" "$@" polish draft.fasta filtered_1.sam filtered_2.sam \
        > polypolish.fasta 2> polypolish.log
}
PYARGS=(run -a polypolish.fasta -1 "$R1" -2 "$R2" -t "$T" -m 128M -o pypolca --careful)

echo "[test] native"
polish native "$NT/bwa" "$NP"
(cd "$WORK/native" && PATH="$NT:$PATH" timed "native pypolca" "$VENV/bin/pypolca" "${PYARGS[@]}" > pypolca.log 2>&1) \
    || { tail -20 "$WORK/native/pypolca.log"; exit 1; }

echo "[test] WebAssembly (Node)"
polish wasm "node $WT/bwa.js" node "$WP"
(cd "$WORK/wasm" && timed "wasm pypolca (Pyodide)" node "$HERE/pypolca-node.mjs" "$WT" "$WHEELS" "$BUILD_ROOT" \
    -- "${PYARGS[@]}" > pypolca.log 2>&1) || { tail -20 "$WORK/wasm/pypolca.log"; exit 1; }

same() { # label file-a file-b
    if cmp -s "$2" "$3"; then echo "[test] $1 identical"; else echo "[test] $1 DIFFERS"; fi
}
N="$WORK/native"; W="$WORK/wasm"
for f in alignments_1.sam alignments_2.sam filtered_1.sam filtered_2.sam; do
    same "$f (without @PG)" <(grep -v '^@PG' "$N/$f") <(grep -v '^@PG' "$W/$f")
done
same "polypolish.fasta" "$N/polypolish.fasta" "$W/polypolish.fasta"
same "pypolca_corrected.fasta" "$N/pypolca/pypolca_corrected.fasta" "$W/pypolca/pypolca_corrected.fasta"
same "pypolca.report" "$N/pypolca/pypolca.report" "$W/pypolca/pypolca.report"
vcf() { grep -v -e '^##fileDate' -e '^##commandline' "$1"; }
same "pypolca.vcf (without date/command line)" <(vcf "$N/pypolca/pypolca.vcf") <(vcf "$W/pypolca/pypolca.vcf")
# freebayes's QUAL for calls with no support (1 - p, p within 1e-12 of 1) differs in
# the last bits between Apple's libm and Emscripten's (musl); not from FMA (a native
# build with -ffp-contract=off gives the same). pypolca does not read QUAL.
same "pypolca.vcf (without date/command line/QUAL)" <(vcf "$N/pypolca/pypolca.vcf" | cut -f1-5,7-) \
    <(vcf "$W/pypolca/pypolca.vcf" | cut -f1-5,7-)
paste <(grep -v '^#' "$N/pypolca/pypolca.vcf" | cut -f6) <(grep -v '^#' "$W/pypolca/pypolca.vcf" | cut -f6) |
    awk '$1 != $2 { n++; for (i = 1; i <= 2; i++) if ($i + 0 > m) m = $i + 0 }
         END { printf "[test] VCF QUAL differs in %d of %d records (largest of those: %g)\n", n, NR, m }'

changed=$(grep -o '[0-9,]* positions\? changed' "$W/polypolish.log" | tr -d , | awk '{s += $1} END {print s}')
echo "[test] Polypolish: $changed positions changed"
sed 's/^/[test] pypolca: /' "$W/pypolca/pypolca.report" | head -2
cat "$WORK/times.txt"

if command -v minimap2 > /dev/null && [ -f "$REF" ]; then
    for f in draft.fasta polypolish.fasta pypolca/pypolca_corrected.fasta; do
        printf '[identity] %-32s ' "$f"
        minimap2 -x asm5 -c --eqx -t "$T" "$REF" "$W/$f" 2> /dev/null | python3 -c '
import sys
m = b = 0
for line in sys.stdin:
    f = line.rstrip("\n").split("\t")
    if "tp:A:P" in f[12:]:
        m += int(f[9]); b += int(f[10])
print(f"{100 * m / b:.4f}% ({m:,} / {b:,}; {b - m:,} differences)")'
    done
fi
