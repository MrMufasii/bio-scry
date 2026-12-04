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
#           hifi, clr a small read set (ERR_sub1500) run with the PacBio HiFi and CLR
#                     settings: exercises those presets (native = WebAssembly); these
#                     are nanopore reads, so the calls themselves mean nothing.
#           threads   ont-mut natively with 1 thread: the same VCF as with [threads].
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
WORK="$BUILD_ROOT/test-snippy-long-node"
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
    local s e; s=$(python3 -c 'import time; print(time.time())')
    "${@:2}"
    e=$(python3 -c 'import time; print(time.time())')
    python3 -c "import sys; print(f'[time] {sys.argv[1]}: {float(sys.argv[3]) - float(sys.argv[2]):.1f} s')" "$1" "$s" "$e" >> "$WORK/times.txt"
}
fails=0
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
    same "snps.bam (as SAM, without @PG)" <("$NT/samtools" view -h "$N/snps.bam" | grep -v '^@PG') \
        <("$NT/samtools" view -h "$W/snps.bam" | grep -v '^@PG')
    for f in snps.raw.vcf snps.vcf; do same "$f (without ##bcftools_ lines)" <(novers "$N/$f") <(novers "$W/$f"); done
    for f in snps.tab snps.consensus.fa snps.txt snps.log; do same "$f" "$N/$f" "$W/$f"; done
    grep -h 'call(s);' "$W/snps.log" | sed 's/^/[test]   /'
}

run_case ont-mut --ref "$DATA/MG1655-mut.fasta" --platform ont --reads "$DATA/ERR14686362.fastq.gz"
run_case ont-ref --ref "$DATA/MG1655.fasta" --platform ont --reads "$DATA/ERR14686362.fastq.gz"
run_case hifi --ref "$DATA/MG1655.fasta" --platform hifi --reads "$DATA/ERR_sub1500.fastq.gz" --mincov 2
run_case clr --ref "$DATA/MG1655.fasta" --platform clr --reads "$DATA/ERR_sub1500.fastq.gz" --mincov 2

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
echo "[test] ont-mut against the planted differences (MG1655-mut.truth.tsv)"
E="$WORK/eval"; mkdir -p "$E"
python3 "$HERE/long/truth-on-mut.py" "$DATA/MG1655.fasta" "$DATA/MG1655-mut.fasta" "$DATA/MG1655-mut.truth.tsv" \
    | "$NT/bcftools" norm -f "$DATA/MG1655-mut.fasta" 2> /dev/null | grep -v '^#' | cut -f1,2,3,4,5 | sort > "$E/expected.tsv"
grep -v '^#' "$WORK/wasm/ont-mut/snps.vcf" | cut -f1,2,4,5 | sort > "$E/calls.tsv"
grep -v '^#' "$WORK/wasm/ont-mut/snps.raw.vcf" | cut -f1,2,4,5 | sort > "$E/raw.tsv"
grep -v '^#' "$WORK/wasm/ont-ref/snps.vcf" | cut -f1,2,4,5 \
    | python3 "$HERE/long/truth-on-mut.py" --lift "$DATA/MG1655.fasta" "$DATA/MG1655-mut.fasta" "$DATA/MG1655-mut.truth.tsv" | sort > "$E/background.tsv"
python3 - "$E" <<'PY'
import sys
E = sys.argv[1]
rows = lambda f: [tuple(l.rstrip("\n").split("\t")) for l in open(f"{E}/{f}")]
expected = {(c, p, r, a): kind for c, p, kind, r, a in rows("expected.tsv")}
background = set(rows("background.tsv"))
indel = lambda k: len(k[2]) != len(k[3])
def report(label, calls):
    calls = set(calls)
    for kinds, name in ((("snp",), "substitutions"), (("ins", "del"), "indels"), (("snp", "ins", "del"), "all")):
        want = {k for k, v in expected.items() if v in kinds}
        got = {k for k in calls if name == "all" or indel(k) == (name == "indels")}
        tp = len(got & want); fp = got - want; fn = len(want - got)
        bg = len(fp & background)
        prec = tp / len(got) if got else 1
        prec2 = tp / (len(got) - bg) if len(got) - bg else 1
        print(f"[test]   {label:<10} {name:<13} expected {len(want):3d}  found {tp:3d}  missed {fn:2d}  other calls {len(fp):3d} "
              f"({bg} also called against MG1655 itself)  recall {tp / len(want):.3f}  precision {prec:.3f} "
              f"(without those: {prec2:.3f})")
report("filtered", rows("calls.tsv"))
report("unfiltered", rows("raw.tsv"))
PY

cat "$WORK/times.txt"
if [ "$fails" -eq 0 ]; then echo "[test] all outputs identical"; else echo "[test] $fails output(s) differ"; exit 1; fi
