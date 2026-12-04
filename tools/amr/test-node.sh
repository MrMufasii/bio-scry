#!/usr/bin/env bash
#
# AMR and virulence screening on WebAssembly vs native, byte for byte:
#
# 1. AMRFinderPlus 4.2.7, nucleotide mode with --organism and --plus (point
#    mutations, virulence/stress genes; StxTyper for Escherichia): native amrfinder
#    with Homebrew BLAST+ 2.17.0 vs the WebAssembly amrfinder, stxtyper, helpers,
#    blastx/tblastn/blastn/makeblastdb under Node.
# 2. AMRFinderPlus with Bakta's proteins + GFF3 + genome (--annotation_format bakta),
#    when a Bakta output prefix is given (BAKTA=<dir>/<prefix>, organism Escherichia).
# 3. abricate 1.4.0 (Perl) on every genome against each bundled database: native
#    Perl + Homebrew BLAST+ vs the WebAssembly Perl + WebAssembly BLAST+.
#
# Usage: tools/amr/test-node.sh <genome.fna>:<organism|-> ...
#        [BAKTA=~/.cache/bioinfo-universal/bakta-native-mg1655/mg1655] [THREADS=4]
#        [ABRICATE_DBS="vfdb ncbi card resfinder plasmidfinder ecoli_vf"]
set -euo pipefail

BUILD_ROOT="${BUILD_ROOT:-$HOME/.cache/bioinfo-universal}"
DB="${AMRDB:-$BUILD_ROOT/amrfinder-db/2026-10-29.1}"
THREADS="${THREADS:-4}"
DBS="${ABRICATE_DBS:-vfdb ncbi card resfinder plasmidfinder ecoli_vf}"
N="$BUILD_ROOT/dist-node"
NA="$BUILD_ROOT/native/amrfinder"
ABR="$BUILD_ROOT/src/amr/abricate"
EXTRA="$BUILD_ROOT/src/amr/perl-extra/lib:$BUILD_ROOT/src/typing/perl-extra/lib"
PERL="$BUILD_ROOT/build-perl"
NOARCH="$BUILD_ROOT/src/snippy/binaries/noarch"   # any2fasta
W="$BUILD_ROOT/test-amr-node"
rm -rf "$W"; mkdir -p "$W/bin/stx" "$W/native" "$W/wasm"

wrap() { # path js
    printf '#!/bin/sh\nexec node --stack-size=8000 "%s" "$@"\n' "$2" > "$1"; chmod +x "$1"
}
for p in blastp blastn blastx tblastn makeblastdb blastdbcmd; do wrap "$W/bin/$p" "$N/blast/$p.js"; done
wrap "$W/bin/hmmsearch" "$N/bakta/hmmsearch.js"
for p in amr_report fasta_check fasta_extract fasta2parts gff_check dna_mutation disruption2genesymbol; do
    wrap "$W/bin/$p" "$N/amrfinder/$p.js"
done
# StxTyper's directory: its driver, stx.prot, and (as in the browser) amrfinder's
# fasta_check/fasta_extract, which are the same source as StxTyper's own
wrap "$W/bin/stx/stxtyper" "$N/amrfinder/stxtyper.js"
cp "$W/bin/fasta_check" "$W/bin/fasta_extract" "$W/bin/stx/"
cp "$NA/stx/stx.prot" "$W/bin/stx/"
for p in amrfinder amrfinder_update; do : > "$W/bin/$p"; chmod +x "$W/bin/$p"; done
# Perl under Node (as in tools/typing/test-node.sh)
cat > "$W/bin/perl" <<EOF
#!/bin/sh
tmp=\$(mktemp -d)
if [ -t 0 ]; then : > "\$tmp/in"; else cat > "\$tmp/in"; fi
node --stack-size=8000 "$PERL/perl.js" -I"$PERL/lib" "\$@" < "\$tmp/in" > "\$tmp/out"
rc=\$?
cat "\$tmp/out"; rm -rf "\$tmp"; exit \$rc
EOF
chmod +x "$W/bin/perl"
WPATH="$W/bin:$NOARCH:$PATH"

now() { python3 -c 'import time; print(time.time())'; }
secs() { python3 -c "print(f'{$2 - $1:.1f}')"; }
ok=1
compare() { # label native wasm
    if cmp -s "$2" "$3"; then echo "  $1: identical ($(($(wc -l < "$2") - 1)) rows)"
    else echo "  $1: DIFFERENT"; diff "$2" "$3" | head -10; ok=0; fi
}

echo "== StxTyper 1.0.45 on its own test genomes (runs makeblastdb + tblastn)"
X="$BUILD_ROOT/src/amrfinder-tools/stxtyper/test"
for t in basic cases synthetics virulence_ecoli; do
    "$NA/stx/stxtyper" -n "$X/$t.fa" -o "$W/native/stx.$t.tsv" --threads "$THREADS" > /dev/null 2>&1
    STXTYPER_EXEC_DIR="$W/bin/stx" PATH="$WPATH" "$W/bin/stx/stxtyper" -n "$X/$t.fa" -o "$W/wasm/stx.$t.tsv" \
        --threads "$THREADS" > "$W/wasm/stx.$t.log" 2>&1 || { tail "$W/wasm/stx.$t.log"; exit 1; }
    compare "stxtyper $t" "$W/native/stx.$t.tsv" "$W/wasm/stx.$t.tsv"
    cmp -s "$W/native/stx.$t.tsv" "$X/$t.expected" || echo "  (native differs from StxTyper's expected output)"
done

echo "== AMRFinderPlus, nucleotide mode (--plus, --organism, $THREADS threads)"
tn=0; tw=0
for arg in "$@"; do
    g="${arg%%:*}"; org="${arg##*:}"; [ "$org" = "$arg" ] && org=-
    g="$(cd "$(dirname "$g")" && pwd)/$(basename "$g")"
    name="$(basename "$g")"; name="${name%.*}"
    args=(--database "$DB" -n "$g" --plus --threads "$THREADS" --name "$name")
    [ "$org" != - ] && args+=(-O "$org")
    s=$(now)
    "$NA/amrfinder" "${args[@]}" -o "$W/native/$name.amr.tsv" > "$W/native/$name.amr.log" 2>&1 \
        || { tail "$W/native/$name.amr.log"; exit 1; }
    m=$(now)
    (cd "$W/wasm" && AMRFINDER_EXEC_DIR="$W/bin" STXTYPER_EXEC_DIR="$W/bin/stx" PATH="$WPATH" \
        node --stack-size=8000 "$N/amrfinder/amrfinder.js" "${args[@]}" -o "$W/wasm/$name.amr.tsv" \
        > "$W/wasm/$name.amr.log" 2>&1) || { tail -20 "$W/wasm/$name.amr.log"; exit 1; }
    e=$(now)
    echo " $name ($org): native $(secs "$s" "$m") s, wasm $(secs "$m" "$e") s"
    compare "$name" "$W/native/$name.amr.tsv" "$W/wasm/$name.amr.tsv"
    tn=$(python3 -c "print($tn + $m - $s)"); tw=$(python3 -c "print($tw + $e - $m)")
done
echo " total: native $(secs 0 "$tn") s, wasm $(secs 0 "$tw") s"

if [ -n "${BAKTA:-}" ]; then
    echo "== AMRFinderPlus, Bakta proteins + GFF3 + genome (-O Escherichia)"
    args=(--database "$DB" -p "$BAKTA.faa" -g "$BAKTA.gff3" -n "$BAKTA.fna" --annotation_format bakta
          -O Escherichia --plus --threads "$THREADS" --name "$(basename "$BAKTA")")
    s=$(now)
    "$NA/amrfinder" "${args[@]}" -o "$W/native/bakta.amr.tsv" > "$W/native/bakta.amr.log" 2>&1 \
        || { tail "$W/native/bakta.amr.log"; exit 1; }
    m=$(now)
    (cd "$W/wasm" && AMRFINDER_EXEC_DIR="$W/bin" STXTYPER_EXEC_DIR="$W/bin/stx" PATH="$WPATH" \
        node --stack-size=8000 "$N/amrfinder/amrfinder.js" "${args[@]}" -o "$W/wasm/bakta.amr.tsv" \
        > "$W/wasm/bakta.amr.log" 2>&1) || { tail -20 "$W/wasm/bakta.amr.log"; exit 1; }
    e=$(now)
    echo " native $(secs "$s" "$m") s, wasm $(secs "$m" "$e") s"
    compare "bakta mode" "$W/native/bakta.amr.tsv" "$W/wasm/bakta.amr.tsv"
fi

echo "== abricate 1.4.0 ($THREADS BLAST threads)"
ulimit -s 65520 2>/dev/null || true   # system Perl overflows the default 8 MB stack on some genomes
genomes=()
for arg in "$@"; do g="${arg%%:*}"; genomes+=("$(cd "$(dirname "$g")" && pwd)/$(basename "$g")"); done
tn=0; tw=0
for db in $DBS; do
    s=$(now)
    PERL5LIB="$EXTRA" PATH="$NOARCH:$PATH" perl "$ABR/bin/abricate" --db "$db" --threads "$THREADS" \
        "${genomes[@]}" > "$W/native/abricate.$db.tsv" 2> "$W/native/abricate.$db.log" \
        || { tail "$W/native/abricate.$db.log"; exit 1; }
    m=$(now)
    PATH="$WPATH" "$W/bin/perl" -I"${EXTRA%%:*}" -I"${EXTRA##*:}" "$ABR/bin/abricate" --db "$db" --threads "$THREADS" \
        "${genomes[@]}" < /dev/null > "$W/wasm/abricate.$db.tsv" 2> "$W/wasm/abricate.$db.log" \
        || { tail "$W/wasm/abricate.$db.log"; exit 1; }
    e=$(now)
    echo " $db: native $(secs "$s" "$m") s, wasm $(secs "$m" "$e") s"
    compare "abricate $db" "$W/native/abricate.$db.tsv" "$W/wasm/abricate.$db.tsv"
    tn=$(python3 -c "print($tn + $m - $s)"); tw=$(python3 -c "print($tw + $e - $m)")
done
echo " total: native $(secs 0 "$tn") s, wasm $(secs 0 "$tw") s"
[ "$ok" = 1 ] && echo "ALL IDENTICAL" || { echo "SOME OUTPUTS DIFFER"; exit 1; }
