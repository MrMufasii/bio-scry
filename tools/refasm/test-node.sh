#!/usr/bin/env bash
#
# Validate "Reference-guided assembly" on WebAssembly against native builds of the
# same sources, on real data, byte for byte.
#
# Mode A, reads -> consensus (tools/refasm/bin/refasm-consensus, the driver the
# browser runs):
#   native: Perl; minimap2 2.30 and refasm-depth (tools/refasm/build.sh), bwa 0.7.18
#           and samtools 1.25 (tools/snippy)
#   wasm:   the WebAssembly Perl under Node; the same tools as Node WebAssembly builds
#   cases:  ont       E. coli K-12 nanopore reads (ENA ERR14686362) vs MG1655 (NC_000913.3)
#           illumina  650k MiSeq pairs (SRA SRR4189641) vs MG1655 with planted differences
#                     (MG1655-mut.fasta of tools/snippy: substitutions, insertions, deletions)
#           options   a third of the nanopore reads, --indels ignore --ambig iupac
#                     --config r10.4_sup --mindepth 3
#   Also checked (native): the consensus FASTA, which the driver derives from the
#   marked samtools output, equals what `samtools consensus` writes directly.
#
# Mode B, contigs -> scaffolds (tools/refasm/py/refasm_scaffold.py: RagTag 2.1.0):
#   native: CPython with the real pysam ($BUILD_ROOT/refasm-venv), ragtag.py from its
#           release archive, native minimap2
#   wasm:   Pyodide under Node (ragtag-node.mjs) with the pysam stand-in
#           (py/pysam), minimap2 as Node WebAssembly
#   cases:  ecoli     SPAdes contigs of SRR4189641 vs MG1655 (one reference sequence)
#           kleb      K. pneumoniae ESBL37, a public SPAdes 3.15.5 draft (GenBank/RefSeq
#                     GCF_038378245.1, 79 contigs) vs HS11286 (NC_016845.1 + 6 plasmids):
#                     contigs in both orientations, 64 left unplaced
#           kleb-fix  the same with --correct --infer-gaps
#
# Each side writes into its own folder with the same relative names. BAM files are
# compared as SAM text without @PG lines (they record each program's path); every
# other output byte for byte.
#
# Usage: tools/refasm/test-node.sh [threads]
#   needs: tools/refasm/setup.sh; TARGET=native and TARGET=node tools/refasm/build.sh;
#   tools/snippy and tools/perl built for native and node; the data of the README's "Real data" sections in $BUILD_ROOT/data
#   and $BUILD_ROOT/spades-real-native/contigs.fasta (native SPAdes on SRR4189641).
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
BUILD_ROOT="${BUILD_ROOT:-$HOME/.cache/bioinfo-universal}"
T="${1:-8}"
DATA="$BUILD_ROOT/data"
NT="$BUILD_ROOT/native/snippy-tools"
WT="$BUILD_ROOT/dist-node/snippy"
NMM="$BUILD_ROOT/native/refasm/minimap2"
WMM="$BUILD_ROOT/dist-node/refasm/minimap2.js"
PERL="$BUILD_ROOT/build-perl"
VENV="$BUILD_ROOT/refasm-venv"
RAGTAG="$BUILD_ROOT/src/refasm/ragtag"
WHEELS="$BUILD_ROOT/refasm-wheels"
WORK="$BUILD_ROOT/test-refasm-node"
KLEB="$DATA/refasm/GCF_038378245.1_ESBL37_spades.fna"
for f in "$NT/samtools" "$WT/samtools.js" "$NMM" "$WMM" "$PERL/perl.js" "$VENV/bin/python" "$RAGTAG/ragtag.py" \
         "$BUILD_ROOT/native/refasm/refasm-depth" "$BUILD_ROOT/dist-node/refasm/refasm-depth.js"; do
    [ -e "$f" ] || { echo "missing $f (see the header of this script)" >&2; exit 1; }
done
# pyodide from this checkout's node_modules, or the main checkout's (git worktrees)
export PYODIDE_ROOT="${PYODIDE_ROOT:-$(git -C "$REPO" worktree list --porcelain | sed -n '1s/^worktree //p')}"

if [ ! -f "$KLEB" ]; then
    echo "[test] downloading GCF_038378245.1 (K. pneumoniae ESBL37, SPAdes draft; 1.6 MB) from NCBI"
    mkdir -p "$DATA/refasm/dl"
    curl -fsSL -o "$DATA/refasm/dl/GCF_038378245.1.zip" \
        "https://api.ncbi.nlm.nih.gov/datasets/v2/genome/accession/GCF_038378245.1/download?include_annotation_type=GENOME_FASTA"
    unzip -o -q "$DATA/refasm/dl/GCF_038378245.1.zip" -d "$DATA/refasm/dl/GCF_038378245.1"
    cp "$DATA"/refasm/dl/GCF_038378245.1/ncbi_dataset/data/GCF_038378245.1/*_genomic.fna "$KLEB"
fi

rm -rf "$WORK"; mkdir -p "$WORK/nbin" "$WORK/wbin" "$WORK/native" "$WORK/wasm"
: > "$WORK/times.txt"
# native side: the tools by their usual names
for t in samtools bwa; do ln -s "$NT/$t" "$WORK/nbin/$t"; done
ln -s "$NMM" "$WORK/nbin/minimap2"
ln -s "$BUILD_ROOT/native/refasm/refasm-depth" "$WORK/nbin/refasm-depth"
# wasm side: each tool is `node <tool>.js`; stdin/stdout through temp files
# (NODERAWFS cannot read or write pipes reliably), so here the stages of
# `minimap2 | samtools sort` run one after another; in the browser they stream
wrap() { # name command...
    local name="$1"; shift
    cat > "$WORK/wbin/$name" <<EOF
#!/bin/sh
tmp=\$(mktemp -d)
if [ -t 0 ]; then : > "\$tmp/in"; else cat > "\$tmp/in"; fi
$* "\$@" < "\$tmp/in" > "\$tmp/out"
rc=\$?
cat "\$tmp/out"; rm -rf "\$tmp"; exit \$rc
EOF
    chmod +x "$WORK/wbin/$name"
}
wrap samtools node "$WT/samtools.js"
wrap bwa node "$WT/bwa.js"
wrap minimap2 node "$WMM"
wrap refasm-depth node "$BUILD_ROOT/dist-node/refasm/refasm-depth.js"
wrap perl node --stack-size=8000 "$PERL/perl.js" -I"$PERL/lib"

timed() { # label command...
    local s e; s=$(python3 -c 'import time; print(time.time())')
    "${@:2}"
    e=$(python3 -c 'import time; print(time.time())')
    python3 -c "import sys; print(f'[time] {sys.argv[1]}: {float(sys.argv[3]) - float(sys.argv[2]):.1f} s')" "$1" "$s" "$e" >> "$WORK/times.txt"
}
fails=0
same() { # label file-a file-b
    if cmp -s "$2" "$3"; then echo "[test]   $1 identical"; else echo "[test]   $1 DIFFERS"; fails=$((fails + 1)); fi
}

# --- mode A: reads -> consensus --------------------------------------------------------
consensus() { # case args...
    local name="$1"; shift
    echo "[test] consensus: $name"
    (PATH="$WORK/nbin:$PATH" timed "consensus $name native" perl "$HERE/bin/refasm-consensus" \
        --outdir "$WORK/native/$name" --name "$name" --cpus "$T" "$@" < /dev/null > "$WORK/native/$name.log" 2>&1) \
        || { tail -20 "$WORK/native/$name.log"; exit 1; }
    (PATH="$WORK/wbin:$PATH" timed "consensus $name wasm" "$WORK/wbin/perl" "$HERE/bin/refasm-consensus" \
        --outdir "$WORK/wasm/$name" --name "$name" --cpus "$T" "$@" < /dev/null > "$WORK/wasm/$name.log" 2>&1) \
        || { tail -20 "$WORK/wasm/$name.log"; exit 1; }
    local N="$WORK/native/$name" W="$WORK/wasm/$name"
    same "$name.bam (as SAM, without @PG)" <("$NT/samtools" view -h "$N/$name.bam" | grep -v '^@PG') \
        <("$NT/samtools" view -h "$W/$name.bam" | grep -v '^@PG')
    for f in consensus.fasta contigs.tsv depth.tsv changes.tsv changes.bed summary.tsv; do
        same "$name.$f" "$N/$name.$f" "$W/$name.$f"
    done
    same "samtools consensus output (marked)" "$N/tmp/marked.fa" "$W/tmp/marked.fa"
    grep -h '^\[refasm\] Consensus:' "$WORK/wasm/$name.log" | sed 's/^/[test]   /'
}
# the consensus the driver writes = samtools consensus without the marks
direct() { # case samtools-consensus-options...
    local name="$1"; shift
    "$NT/samtools" consensus -@ "$T" -a "$@" -l 60 -o "$WORK/native/$name.direct.fa" "$WORK/native/$name/$name.bam" 2> /dev/null
    same "$name.consensus.fasta = samtools consensus $* (direct, native)" \
        "$WORK/native/$name.direct.fa" "$WORK/native/$name/$name.consensus.fasta"
}

consensus ont --ref "$DATA/MG1655.fasta" --platform ont --long "$DATA/ERR14686362.fastq.gz"
direct ont -d 5 --min-MQ 0
consensus illumina --ref "$DATA/MG1655-mut.fasta" --platform illumina \
    --pe "$DATA/SRR4189641_650k_1.fastq.gz,$DATA/SRR4189641_650k_2.fastq.gz"
direct illumina -d 10 --min-MQ 0 -X hiseq
# (a reference of two sequences, one of them without reads: a plasmid the strain lacks)
cat "$DATA/MG1655.fasta" "$DATA/plasmids/NC_016840.1.fna" > "$WORK/two.fasta"
consensus options --ref "$WORK/two.fasta" --platform ont --long "$DATA/ERR14686362_third.fastq.gz" \
    --indels ignore --ambig iupac --config r10.4_sup --mindepth 3 --minmapq 20
if [ -f "$DATA/MG1655-mut.truth.tsv" ]; then
    echo "[test]   illumina: $(($(wc -l < "$WORK/wasm/illumina/illumina.changes.tsv") - 1)) differences found;" \
        "$(grep -vc '^#' "$DATA/MG1655-mut.truth.tsv") lines in MG1655-mut.truth.tsv"
fi

# --- mode B: contigs -> scaffolds -------------------------------------------------------
scaffold() { # case args...
    local name="$1"; shift
    echo "[test] scaffold: $name"
    (cd "$WORK/native" && PATH="$VENV/bin:$RAGTAG:$WORK/nbin:$PATH" timed "scaffold $name native" \
        "$VENV/bin/python" "$HERE/py/refasm_scaffold.py" --outdir "$name" --name "$name" --threads "$T" "$@" \
        > "$name.log" 2>&1) || { tail -20 "$WORK/native/$name.log"; exit 1; }
    (cd "$WORK/wasm" && timed "scaffold $name wasm (Pyodide)" node "$HERE/ragtag-node.mjs" "$WMM" "$RAGTAG" "$WHEELS" \
        "$BUILD_ROOT" -- --outdir "$name" --name "$name" --threads "$T" "$@" > "$name.log" 2>&1) \
        || { tail -20 "$WORK/wasm/$name.log"; exit 1; }
    local N="$WORK/native/$name" W="$WORK/wasm/$name" f
    for f in "$name.scaffolds.fasta" "$name.scaffolds.agp" "$name.placement.tsv" "$name.unplaced.tsv" \
             "$name.scaffolds.tsv" "$name.placement.bed" "$name.summary.tsv" "$name.ragtag.stats" \
             ragtag_scaffold/ragtag.scaffold.asm.paf ragtag_scaffold/ragtag.scaffold.confidence.txt \
             "$name.corrected.fa" "$name.corrected.agp"; do
        [ -e "$N/$f" ] || [ -e "$W/$f" ] || continue
        same "$f" "$N/$f" "$W/$f"
    done
    grep -h '^\[refasm\] Scaffolds:' "$W.log" | sed 's/^/[test]   /'
    echo "[test]   orientations: $(awk -F'\t' 'NR > 1 { n[$7]++ } END { printf "%d forward, %d reverse", n["+"], n["-"] }' "$W/$name.placement.tsv")"
}
scaffold ecoli --ref "$DATA/MG1655.fasta" --contigs "$BUILD_ROOT/spades-real-native/contigs.fasta"
scaffold kleb --ref "$DATA/plasmids/HS11286.fasta" --contigs "$KLEB"
scaffold kleb-fix --ref "$DATA/plasmids/HS11286.fasta" --contigs "$KLEB" --correct --infer-gaps

cat "$WORK/times.txt"
if [ "$fails" -eq 0 ]; then echo "[test] all outputs identical"; else echo "[test] $fails output(s) differ"; exit 1; fi
