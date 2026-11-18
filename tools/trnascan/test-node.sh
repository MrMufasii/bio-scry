#!/usr/bin/env bash
#
# Validate tRNAscan-SE on WebAssembly: tRNAscan-SE 2.0.12 runs in the
# WebAssembly Perl, and cmsearch/cmscan (Infernal) and its four C programs are
# WebAssembly builds run by Node. Compared with the native install on the same
# genome, in Bakta's mode (-B).
#
# Usage: tools/trnascan/test-node.sh [threads] [genome.fasta]
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUILD_ROOT="${BUILD_ROOT:-$HOME/.cache/bioinfo-universal}"
THREADS="${1:-8}"
GENOME="${2:-$BUILD_ROOT/data/MG1655.fasta}"
PERL="$BUILD_ROOT/build-perl"
WORK="$BUILD_ROOT/test-trnascan-node"
NATIVE="$BUILD_ROOT/native/trnascan"

rm -rf "$WORK"; mkdir -p "$WORK"
# A second install whose programs are WebAssembly (the script records its paths).
cp -R "$BUILD_ROOT/src/trnascan-tools/trnascan" "$WORK/src"
(cd "$WORK/src" && ./configure --prefix="$WORK/inst" > /dev/null 2>&1 && make -j1 > /dev/null 2>&1 \
    && make install > /dev/null 2>&1) || { echo "install failed" >&2; exit 1; }
wrap() { # name js
    cat > "$WORK/inst/bin/$1" <<EOF
#!/bin/sh
tmp=\$(mktemp -d)
if [ -t 0 ]; then : > "\$tmp/in"; else cat > "\$tmp/in"; fi
node "$2" "\$@" < "\$tmp/in" > "\$tmp/out"
rc=\$?
cat "\$tmp/out"; rm -rf "\$tmp"; exit \$rc
EOF
    chmod +x "$WORK/inst/bin/$1"
}
for p in eufindtRNA trnascan-1.4 covels-SE coves-SE; do wrap "$p" "$BUILD_ROOT/dist-node/trnascan/$p.js"; done
for p in cmsearch cmscan; do wrap "$p" "$BUILD_ROOT/dist-node/bakta/$p.js"; done
cat > "$WORK/perl" <<EOF
#!/bin/sh
exec node --stack-size=8000 "$PERL/perl.js" -I"$PERL/lib" "\$@"
EOF
chmod +x "$WORK/perl"

run() { # name script perl
    local start; start=$(date +%s)
    (cd "$WORK" && "$3" "$2" -B --output "$WORK/$1.tsv" --fasta "$WORK/$1.fa" --thread "$THREADS" \
        -q --forceow "$GENOME" > "$WORK/$1.log" 2>&1) || { tail -20 "$WORK/$1.log"; exit 1; }
    echo "[test] $1: $(( $(date +%s) - start )) s, $(tail -n +4 "$WORK/$1.tsv" | wc -l | tr -d ' ') tRNAs"
}
run native "$NATIVE/bin/tRNAscan-SE" perl
run wasm "$WORK/inst/bin/tRNAscan-SE" "$WORK/perl"
for f in tsv fa; do
    cmp -s "$WORK/native.$f" "$WORK/wasm.$f" && echo "[test] .$f identical" \
        || { echo "[test] .$f DIFFERS"; diff "$WORK/native.$f" "$WORK/wasm.$f" | head -6; }
done
