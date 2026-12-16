#!/usr/bin/env bash
#
# Validate Snippy on WebAssembly: Snippy 4.6.0 (unmodified) runs in the
# WebAssembly Perl (tools/perl), and every program it starts - samtools,
# bcftools, bwa, seqtk, freebayes, vt, bgzip, tabix, and its Perl helpers
# (samclip, any2fasta, ...) - is a WebAssembly build run by Node. Compares with
# the native reference run on the same input (same sources, built natively).
#
# Both runs use the Perl helpers in tools/snippy/bin (freebayes-parallel,
# vcffirstheader, fasta_generate_regions.py), which replace bash/GNU parallel/
# Python pieces with the same output, and vcflib's vcfstreamsort and vcfuniq
# (C++, build-tools.sh vcflib), as the web app does.
#
# Usage: tools/snippy/test-node.sh [cpus] [ref.fa] [R1] [R2]
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUILD_ROOT="${BUILD_ROOT:-$HOME/.cache/bioinfo-universal}"
CPUS="${1:-8}"
REF="${2:-$BUILD_ROOT/data/MG1655-mut.fasta}"
R1="${3:-$BUILD_ROOT/data/SRR4189641_650k_1.fastq.gz}"
R2="${4:-$BUILD_ROOT/data/SRR4189641_650k_2.fastq.gz}"
SNIPPY="$BUILD_ROOT/src/snippy"
BIOPERL="$BUILD_ROOT/src/bioperl/lib"
PERL="$BUILD_ROOT/build-perl"
V="${WASM_VARIANT:+-$WASM_VARIANT}"   # test a variant build (toolchain.sh WASM_VARIANT)
DIST="$BUILD_ROOT/dist-node/snippy$V"
NATIVE="$BUILD_ROOT/native/snippy-tools"
WORK="$BUILD_ROOT/test-snippy-node$V"

rm -rf "$WORK"; mkdir -p "$WORK/bin"
for tool in samtools bcftools bwa seqtk freebayes vt bgzip tabix vcfstreamsort vcfuniq; do
    # stdin/stdout through temp files: NODERAWFS cannot read or write pipes reliably
    cat > "$WORK/bin/$tool" <<EOF
#!/bin/sh
tmp=\$(mktemp -d)
if [ -t 0 ]; then : > "\$tmp/in"; else cat > "\$tmp/in"; fi
node "$DIST/$tool.js" "\$@" < "\$tmp/in" > "\$tmp/out"
rc=\$?
cat "\$tmp/out"; rm -rf "\$tmp"; exit \$rc
EOF
    chmod +x "$WORK/bin/$tool"
done
cat > "$WORK/bin/perl" <<EOF
#!/bin/sh
tmp=\$(mktemp -d)
if [ -t 0 ]; then : > "\$tmp/in"; else cat > "\$tmp/in"; fi
node --stack-size=8000 "$PERL/perl.js" -I"$PERL/lib" -I"$BIOPERL" "\$@" < "\$tmp/in" > "\$tmp/out"
rc=\$?
cat "\$tmp/out"; rm -rf "\$tmp"; exit \$rc
EOF
chmod +x "$WORK/bin/perl"

run() { # name PATH-prefix perl
    local start; start=$(date +%s)
    (cd "$WORK" && PATH="$2:$PATH" PERL5LIB="$BIOPERL" "$3" "$SNIPPY/bin/snippy" --cpus "$CPUS" \
        --outdir "$WORK/$1/sample" --prefix snps --ref "$REF" --R1 "$R1" --R2 "$R2" > "$WORK/$1.log" 2>&1) \
        || { tail -20 "$WORK/$1.log"; tail -20 "$WORK/$1/snps.log" 2>/dev/null; exit 1; }
    echo "[test] $1: $(( $(date +%s) - start )) s"
}
mkdir -p "$BUILD_ROOT/native/pyshim"
run native "$NATIVE:$HERE/bin:$SNIPPY/bin:$SNIPPY/binaries/noarch" perl
run wasm "$WORK/bin:$HERE/bin:$SNIPPY/bin:$SNIPPY/binaries/noarch" "$WORK/bin/perl"

# Same sample name on both sides (from the output folder "sample"); ## header
# lines hold paths and dates.
for f in snps.vcf snps.raw.vcf snps.filt.vcf snps.tab snps.consensus.fa snps.consensus.subs.fa \
         snps.aligned.fa snps.bed snps.gff snps.csv; do
    if cmp -s <(grep -v '^##' "$WORK/native/sample/$f") <(grep -v '^##' "$WORK/wasm/sample/$f"); then
        echo "[test] $f identical"
    else
        echo "[test] $f DIFFERS"
        diff <(grep -v '^##' "$WORK/native/sample/$f") <(grep -v '^##' "$WORK/wasm/sample/$f") | head -6 || true
    fi
done
grep -v '^#' "$WORK/wasm/sample/snps.vcf" | grep -o 'TYPE=[a-z]*' | sort | uniq -c
