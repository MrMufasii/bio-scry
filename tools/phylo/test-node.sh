#!/usr/bin/env bash
#
# Validate the phylogeny tools on WebAssembly: snippy-core (unmodified Perl, in the
# WebAssembly Perl, starting WebAssembly any2fasta/samtools/snp-sites), then
# snp-dists and FastTree, against the native builds of the same sources on the
# same Snippy output folders. Every output is compared byte for byte.
#
# Usage: tools/phylo/test-node.sh <ref.fa> <snippy-dir>... (THREADS=n, default 4)
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUILD_ROOT="${BUILD_ROOT:-$HOME/.cache/bioinfo-universal}"
THREADS="${THREADS:-4}"
REF="$1"; shift
SNIPPY="$BUILD_ROOT/src/snippy"
BIOPERL="$BUILD_ROOT/src/bioperl/lib"
PERL="$BUILD_ROOT/build-perl"
V="${WASM_VARIANT:+-$WASM_VARIANT}"   # test a variant build (toolchain.sh WASM_VARIANT)
WORK="$BUILD_ROOT/test-phylo-node$V"
NATIVE_PATH="$BUILD_ROOT/native/snippy-tools:$BUILD_ROOT/native/phylo"

rm -rf "$WORK"; mkdir -p "$WORK/bin" "$WORK/stubs" "$WORK/native" "$WORK/wasm"
wrap() { # name js [node args]
    cat > "$WORK/bin/$1" <<EOF
#!/bin/sh
tmp=\$(mktemp -d)
if [ -t 0 ]; then : > "\$tmp/in"; else cat > "\$tmp/in"; fi
node ${3:-} "$2" "\$@" < "\$tmp/in" > "\$tmp/out"
rc=\$?
cat "\$tmp/out"; rm -rf "\$tmp"; exit \$rc
EOF
    chmod +x "$WORK/bin/$1"
}
wrap samtools "$BUILD_ROOT/dist-node/snippy$V/samtools.js"
for t in snp-sites snp-dists FastTree; do wrap "$t" "$BUILD_ROOT/dist-node/phylo$V/$t.js"; done
cat > "$WORK/bin/perl" <<EOF
#!/bin/sh
tmp=\$(mktemp -d)
if [ -t 0 ]; then : > "\$tmp/in"; else cat > "\$tmp/in"; fi
node --stack-size=8000 "$PERL/perl.js" -I"$PERL/lib" -I"$BIOPERL" "\$@" < "\$tmp/in" > "\$tmp/out"
rc=\$?
cat "\$tmp/out"; rm -rf "\$tmp"; exit \$rc
EOF
chmod +x "$WORK/bin/perl"
# snippy-core checks these exist; they are used only by --mask auto
for s in minimap2 bedtools; do printf '#!/bin/sh\necho "%s: not available" >&2; exit 1\n' $s > "$WORK/stubs/$s"; chmod +x "$WORK/stubs/$s"; done

dirs=(); for d in "$@"; do dirs+=("$(cd "$d" && pwd)"); done
run() { # side PATH-prefix perl
    local start; start=$(date +%s)
    (cd "$WORK/$1" && export PATH="$2:$SNIPPY/bin:$SNIPPY/binaries/noarch:$WORK/stubs:$PATH" PERL5LIB="$BIOPERL" \
        && "$3" "$SNIPPY/bin/snippy-core" --ref "$REF" --prefix core "${dirs[@]}" > core.log 2>&1 \
        && snp-dists core.aln > dists.tsv 2> dists.log \
        && snp-dists -a -j "$THREADS" core.full.aln > dists.full.tsv 2>> dists.log \
        && OMP_NUM_THREADS="$THREADS" FastTree -nt -gtr core.aln > core.nwk 2> fasttree.log) \
        || { tail -20 "$WORK/$1"/*.log; exit 1; }
    echo "[test] $1: $(( $(date +%s) - start )) s"
}
run native "$NATIVE_PATH" perl
run wasm "$WORK/bin" "$WORK/bin/perl"

for f in core.aln core.full.aln core.tab core.txt core.vcf core.ref.fa dists.tsv dists.full.tsv core.nwk; do
    if cmp -s "$WORK/native/$f" "$WORK/wasm/$f"; then echo "[test] $f identical"
    else echo "[test] $f DIFFERS"; diff "$WORK/native/$f" "$WORK/wasm/$f" | head -6 || true; fi
done
cat "$WORK/wasm/core.nwk"
