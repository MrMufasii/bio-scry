#!/usr/bin/env bash
#
# Validate long-read variant calling (tools/snippy/bin/snippy-long, the driver the
# browser runs for Nanopore and PacBio reads in "Variants vs reference") on
# WebAssembly against native builds of the same sources, and against known answers.
#
#   native: Perl; minimap2 2.30 (tools/refasm), samtools/bcftools/bgzip/tabix 1.25 (tools/snippy)
#   wasm:   the WebAssembly Perl under Node; the same tools as Node WebAssembly builds
#
#   cases   ont-mut   E. coli K-12 nanopore reads (ENA ERR14686362, 26x) against MG1655 with
#                     297 planted differences (MG1655-mut.fasta: 239 substitutions, 29
#                     insertions, 29 deletions; tools/snippy). The reads are of the
#                     original strain, so every planted difference must be called (as its
#                     reverse): this gives recall. Precision: calls that are not planted
#                     differences. Some of those are real (the sequenced culture against
#                     NC_000913.3) or systematic read errors; the case ont-ref tells which.
#           ont-ref   the same reads against MG1655 itself: nothing planted, so what is
#                     called here is the background (strain differences and systematic
#                     errors). Lifted to the coordinates of the mutated reference and
#                     counted among ont-mut's unexpected calls.
#           ont-hp    the same reads against MG1655 with 167 planted homopolymer length
#                     changes (MG1655-hp.fasta: runs of 3 to 10 bases made 1 or 2 bases
#                     longer or shorter, so that the run in the reference has 4 to 10;
#                     tools/snippy/long/plant-homopolymers.py, made here when missing):
#                     what the homopolymer rule keeps of real insertions and deletions.
#                     These reads (MinION, older basecalling) show many runs one base
#                     short: the hard case. ont-ref gives the false calls the rule lets by.
#           ont-drop  ont-hp with --hpindels drop (every homopolymer indel left out).
#           hifi-small, clr-small   a small read set (ERR_sub1500) run with the PacBio
#                     HiFi and CLR settings: exercises those presets (native =
#                     WebAssembly) when the PacBio read sets below are not there; these
#                     are nanopore reads, so the calls themselves mean nothing.
#           threads   ont-mut natively with 1 thread: the same VCF as with [threads].
#           With the read sets of tools/snippy/long/fetch-data.sh in $BUILD_ROOT/data
#           (each group is skipped when its reads are missing), the same design
#           (-mut for recall, -ref for the background, -hp for homopolymers):
#           r10-*     Nanopore R10.4.1, dorado sup v5 (ENA SRR30993108, 30x)
#           hifi-*    PacBio HiFi (ENA SRR10971019, 50x)
#           clr-*     PacBio CLR, RS II P5-C3 (ENA SRR1284073, 26x aligned); no -hp
#                     (insertions and deletions are not called from CLR reads)
#           genbank   (when $BUILD_ROOT/data/NC_000913.3.gbk is there: NCBI RefSeq MG1655 as
#                     GenBank with its sequence, 11 MB, efetch rettype=gbwithparts) the page's
#                     route for a GenBank reference: the FASTA made from it by the page's
#                     code (tools/snippy/long/effects.mjs), the same reads, then the gene
#                     effects (web/js/lib/variant-effects.js) on native and WebAssembly output.
#
# Each side writes into its own folder with the same relative names. BAM files are
# compared as SAM text without @PG lines (they record each program's path); VCF
# files without the ##bcftools_ header lines (versions, command lines and dates),
# every record and every other file byte for byte.
#
# Usage: tools/snippy/test-long-node.sh [threads]
#   needs: TARGET=native and TARGET=node builds of tools/refasm (minimap2), tools/snippy
#   (samtools, bcftools, bgzip, tabix) and tools/perl; the data of the README's
#   "Real data" sections in $BUILD_ROOT/data.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUILD_ROOT="${BUILD_ROOT:-$HOME/.cache/bioinfo-universal}"
T="${1:-8}"
DATA="$BUILD_ROOT/data"
NT="$BUILD_ROOT/native/snippy-tools"
WT="$BUILD_ROOT/dist-node/snippy"
NMM="$BUILD_ROOT/native/refasm/minimap2"
WMM="$BUILD_ROOT/dist-node/refasm/minimap2.js"
PERL="$BUILD_ROOT/build-perl"
WORK="${WORK:-$BUILD_ROOT/test-snippy-long-node}"
DRIVER="$HERE/bin/snippy-long"
for f in "$NT/bcftools" "$WT/bcftools.js" "$NMM" "$WMM" "$PERL/perl.js" "$DATA/MG1655-mut.truth.tsv" \
         "$DATA/ERR14686362.fastq.gz" "$DATA/ERR_sub1500.fastq.gz"; do
    [ -e "$f" ] || { echo "missing $f (see the header of this script)" >&2; exit 1; }
done

rm -rf "$WORK"; mkdir -p "$WORK/nbin" "$WORK/wbin" "$WORK/native" "$WORK/wasm"
: > "$WORK/times.txt"
for t in samtools bcftools bgzip tabix; do ln -s "$NT/$t" "$WORK/nbin/$t"; done
ln -s "$NMM" "$WORK/nbin/minimap2"
# wasm side: each tool is `node <tool>.js`; stdin/stdout through temp files
# (NODERAWFS cannot read or write pipes reliably), so here the stages of a
# pipeline run one after another; in the browser they stream
wrap() { # name command...
    local name="$1"; shift
    cat > "$WORK/wbin/$name" <<EOS
#!/bin/sh
tmp=\$(mktemp -d)
if [ -t 0 ]; then : > "\$tmp/in"; else cat > "\$tmp/in"; fi
$* "\$@" < "\$tmp/in" > "\$tmp/out"
rc=\$?
cat "\$tmp/out"; rm -rf "\$tmp"; exit \$rc
EOS
    chmod +x "$WORK/wbin/$name"
}
for t in samtools bcftools bgzip tabix; do wrap "$t" node "$WT/$t.js"; done
wrap minimap2 node "$WMM"
wrap perl node --stack-size=8000 "$PERL/perl.js" -I"$PERL/lib"

timed() { # label command...
    local s e rc=0; s=$(python3 -c 'import time; print(time.time())')
    "${@:2}" || rc=$?
    [ "$rc" -eq 0 ] || return "$rc"
    e=$(python3 -c 'import time; print(time.time())')
    python3 -c "import sys; print(f'[time] {sys.argv[1]}: {float(sys.argv[3]) - float(sys.argv[2]):.1f} s')" "$1" "$s" "$e" >> "$WORK/times.txt"
}
fails=0
notes=0
noms() { perl -pe 's/\tms:i:\d+//' "$1"; }
same() { # label file-a file-b
    if cmp -s "$2" "$3"; then echo "[test]   $1 identical"; else echo "[test]   $1 DIFFERS"; fails=$((fails + 1)); fi
}
novers() { grep -v '^##bcftools_' "$1"; }

run_case() { # case args...
    local name="$1"; shift
    echo "[test] $name"
    (PATH="$WORK/nbin:$PATH" timed "$name native" perl "$DRIVER" --outdir "$WORK/native/$name" --cpus "$T" "$@" \
        < /dev/null > "$WORK/native/$name.log" 2>&1) || { tail -20 "$WORK/native/$name.log"; exit 1; }
    (PATH="$WORK/wbin:$PATH" timed "$name wasm" "$WORK/wbin/perl" "$DRIVER" --outdir "$WORK/wasm/$name" --cpus "$T" "$@" \
        < /dev/null > "$WORK/wasm/$name.log" 2>&1) || { tail -20 "$WORK/wasm/$name.log"; exit 1; }
    local N="$WORK/native/$name" W="$WORK/wasm/$name" f
    "$NT/samtools" view -h "$N/snps.bam" | grep -v '^@PG' > "$WORK/n.sam"
    "$NT/samtools" view -h "$W/snps.bam" | grep -v '^@PG' > "$WORK/w.sam"
    if cmp -s "$WORK/n.sam" "$WORK/w.sam" || ! cmp -s <(noms "$WORK/n.sam") <(noms "$WORK/w.sam"); then
        same "snps.bam (as SAM, without @PG)" "$WORK/n.sam" "$WORK/w.sam"
    else
        # seen with raw CLR reads: minimap2's ms tag (score of the best segment; nothing here
        # reads it) one apart in a record, every other field the same. Reported, not counted.
        echo "[test]   snps.bam (as SAM, without @PG) identical except the ms tag of $(diff "$WORK/n.sam" "$WORK/w.sam" | grep -c '^<') of $(grep -vc '^@' "$WORK/n.sam") record(s)"
        notes=$((notes + 1))
    fi
    rm -f "$WORK/n.sam" "$WORK/w.sam"
    for f in snps.raw.vcf snps.vcf; do same "$f (without ##bcftools_ lines)" <(novers "$N/$f") <(novers "$W/$f"); done
    for f in snps.tab snps.consensus.fa snps.txt snps.log; do same "$f" "$N/$f" "$W/$f"; done
    if [ -f "$N/snps.homopolymer.vcf" ] || [ -f "$W/snps.homopolymer.vcf" ]; then
        same "snps.homopolymer.vcf (without ##bcftools_ lines)" <(novers "$N/snps.homopolymer.vcf") <(novers "$W/snps.homopolymer.vcf")
    fi
    grep -h 'call(s);' "$W/snps.log" | sed 's/^/[test]   /'
}

if [ ! -s "$DATA/MG1655-hp.fasta" ] || [ ! -s "$DATA/MG1655-hp.truth.tsv" ]; then
    python3 "$HERE/long/plant-homopolymers.py" "$DATA/MG1655.fasta" "$DATA/MG1655-hp.fasta" "$DATA/MG1655-hp.truth.tsv"
fi
score() { # label truth-set(mut|hp) run-on-mutated run-on-original
    PATH="$WORK/nbin:$PATH" python3 "$HERE/long/score-truth.py" "$1" "$DATA/MG1655.fasta" "$DATA/MG1655-$2.fasta" \
        "$DATA/MG1655-$2.truth.tsv" "$WORK/wasm/$3" "$WORK/wasm/$4" >> "$WORK/scores.txt"
}
: > "$WORK/scores.txt"
truth_cases() { # name platform reads [hp]: NAME-mut, NAME-ref (and NAME-hp) and their scores
    local name="$1" platform="$2" reads="$3"
    run_case "$name-mut" --ref "$DATA/MG1655-mut.fasta" --platform "$platform" --reads "$reads"
    run_case "$name-ref" --ref "$DATA/MG1655.fasta" --platform "$platform" --reads "$reads"
    score "$name-mut" mut "$name-mut" "$name-ref"
    if [ "${4:-}" = hp ]; then
        run_case "$name-hp" --ref "$DATA/MG1655-hp.fasta" --platform "$platform" --reads "$reads"
        score "$name-hp" hp "$name-hp" "$name-ref"
    fi
}

truth_cases ont ont "$DATA/ERR14686362.fastq.gz" hp
run_case ont-drop --ref "$DATA/MG1655-hp.fasta" --platform ont --hpindels drop --reads "$DATA/ERR14686362.fastq.gz"
score ont-drop hp ont-drop ont-ref
run_case hifi-small --ref "$DATA/MG1655.fasta" --platform hifi --reads "$DATA/ERR_sub1500.fastq.gz" --mincov 2
run_case clr-small --ref "$DATA/MG1655.fasta" --platform clr --reads "$DATA/ERR_sub1500.fastq.gz" --mincov 2
skipped=""
for spec in "r10 ont SRR30993108_30x.fastq.gz hp" "hifi hifi SRR10971019_hifi_16k.fastq.gz hp" "clr clr SRR1284073_clr_40x.fastq.gz"; do
    set -- $spec
    if [ -s "$DATA/$3" ]; then truth_cases "$1" "$2" "$DATA/$3" "${4:-}"; else skipped="$skipped $1 ($3)"; fi
done

echo "[test] threads"
(PATH="$WORK/nbin:$PATH" perl "$DRIVER" --outdir "$WORK/native/one-thread" --cpus 1 --ref "$DATA/MG1655-mut.fasta" \
    --platform ont --reads "$DATA/ERR14686362.fastq.gz" < /dev/null > "$WORK/native/one-thread.log" 2>&1)
same "snps.vcf with 1 thread = with $T threads (native)" <(novers "$WORK/native/one-thread/snps.vcf") <(novers "$WORK/native/ont-mut/snps.vcf")

# --- a GenBank reference, with gene effects ----------------------------------------------
if [ -f "$DATA/NC_000913.3.gbk" ]; then
    mkdir -p "$WORK/gb"
    echo "[test] genbank: $(node "$HERE/long/effects.mjs" fasta "$DATA/NC_000913.3.gbk" "$WORK/gb/NC_000913.ref.fa" "$WORK/gb/reference.gff3")"
    run_case genbank --ref "$WORK/gb/NC_000913.ref.fa" --platform ont --reads "$DATA/ERR14686362.fastq.gz"
    for side in native wasm; do
        node "$HERE/long/effects.mjs" annotate "$DATA/NC_000913.3.gbk" "$WORK/$side/genbank/snps.tab" "$WORK/$side/genbank/snps.vcf" \
            "$WORK/$side/genbank" > "$WORK/$side/genbank/effects.txt"
    done
    same "snps.annotated.tab" "$WORK/native/genbank/snps.annotated.tab" "$WORK/wasm/genbank/snps.annotated.tab"
    same "snps.annotated.vcf (without ##bcftools_ lines)" <(novers "$WORK/native/genbank/snps.annotated.vcf") <(novers "$WORK/wasm/genbank/snps.annotated.vcf")
    sed 's/^/[test]   /' "$WORK/wasm/genbank/effects.txt"
    # the annotated VCF is still a VCF bcftools reads, and Snippy's own table reader finds ANN in it
    "$NT/bcftools" view -H "$WORK/wasm/genbank/snps.annotated.vcf" | grep -c 'ANN=' | sed 's/^/[test]   records with ANN read back by bcftools: /'
fi

# --- against the planted differences ----------------------------------------------------
echo "[test] against the planted differences (WebAssembly output; -mut: MG1655-mut.truth.tsv, -hp and -drop: MG1655-hp.truth.tsv)"
grep -v 'expected   0 ' "$WORK/scores.txt" | grep -v -E ' unfiltered +(substitutions|indels) ' || true
for c in ont-hp r10-hp; do
    [ -f "$WORK/wasm/$c/snps.log" ] && grep -h 'Homopolymers' "$WORK/wasm/$c/snps.log" | sed "s/^\[snippy-long\]/[test]   $c:/"
done
[ -z "$skipped" ] || echo "[test] not run (reads missing, see tools/snippy/long/fetch-data.sh):$skipped"

cat "$WORK/times.txt"
[ "$notes" -eq 0 ] || echo "[test] $notes alignment file(s) differ in minimap2's ms tag only (listed above)"
if [ "$fails" -eq 0 ]; then if [ "$notes" -eq 0 ]; then echo "[test] all outputs identical"; else echo "[test] all other outputs identical"; fi; else echo "[test] $fails output(s) differ"; exit 1; fi
