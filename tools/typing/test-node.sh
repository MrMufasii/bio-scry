#!/usr/bin/env bash
#
# Validate mlst on WebAssembly: mlst 2.35.0 (unmodified Perl) in the WebAssembly
# Perl, with the WebAssembly blastn, against mlst with native Perl and native
# BLAST+ 2.17.0 (Homebrew) on the same genomes and database.
#
# Usage: tools/typing/test-node.sh <genome.fasta>...
set -euo pipefail

BUILD_ROOT="${BUILD_ROOT:-$HOME/.cache/bioinfo-universal}"
MLST="$BUILD_ROOT/src/typing/mlst"
EXTRA="$BUILD_ROOT/src/typing/perl-extra/lib"
PERL="$BUILD_ROOT/build-perl"
NOARCH="$BUILD_ROOT/src/snippy/binaries/noarch"   # any2fasta
WORK="$BUILD_ROOT/test-typing-node"
rm -rf "$WORK"; mkdir -p "$WORK/bin"

cat > "$WORK/bin/blastn" <<EOF
#!/bin/sh
node --stack-size=8000 "$BUILD_ROOT/dist-node/blast/blastn.js" "\$@" < /dev/null
EOF
cat > "$WORK/bin/perl" <<EOF
#!/bin/sh
tmp=\$(mktemp -d)
if [ -t 0 ]; then : > "\$tmp/in"; else cat > "\$tmp/in"; fi
node --stack-size=8000 "$PERL/perl.js" -I"$PERL/lib" -I"$EXTRA" "\$@" < "\$tmp/in" > "\$tmp/out"
rc=\$?
cat "\$tmp/out"; rm -rf "\$tmp"; exit \$rc
EOF
chmod +x "$WORK/bin/"*

ulimit -s 65520 2>/dev/null || true   # system Perl overflows the default 8 MB stack on some genomes
# one genome per run: the system Perl (5.34) crashes on several genomes in one run
tn=0; tw=0
for g in "$@"; do
    s=$(date +%s)
    PERL5LIB="$EXTRA" PERL_JSON_BACKEND=JSON::PP PATH="$NOARCH:$PATH" perl "$MLST/bin/mlst" --threads 4 "$g" \
        >> "$WORK/native.tsv" 2>> "$WORK/native.log" || { tail "$WORK/native.log"; exit 1; }
    tn=$(( tn + $(date +%s) - s )); s=$(date +%s)
    PATH="$WORK/bin:$NOARCH:$PATH" "$WORK/bin/perl" "$MLST/bin/mlst" --threads 4 "$g" < /dev/null \
        >> "$WORK/wasm.tsv" 2>> "$WORK/wasm.log" || { tail "$WORK/wasm.log"; exit 1; }
    tw=$(( tw + $(date +%s) - s ))
done
echo "[test] native: $tn s, wasm: $tw s"
if cmp -s "$WORK/native.tsv" "$WORK/wasm.tsv"; then echo "[test] mlst calls identical"; else echo "[test] mlst calls DIFFER"; diff "$WORK/native.tsv" "$WORK/wasm.tsv"; fi
cut -f2- "$WORK/wasm.tsv"
