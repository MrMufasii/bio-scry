#!/usr/bin/env bash
#
# Package the part of CheckM's reference data (checkm_data_2015_01_16, 289 MB
# download, 1.4 GB unpacked) that taxonomy_wf and lineage_wf --reduced_tree read:
#
#   taxon_marker_sets.tsv, selected_marker_sets.tsv, pfam/Pfam-A.hmm.dat
#   hmms/checkm.hmm   only the models any marker set can search for (with Pfam
#                     clan mates; tools/checkm/db-markers.py), rewritten by hmmfetch
#                     (as CheckM itself does for every search) and re-indexed
#   hmms/phylo.hmm    the 43 tree markers
#   genome_tree/genome_tree_reduced.refpkg, genome_tree.metadata.tsv,
#   missing_duplicate_genes_50.tsv (lineage_wf only)
#
# The full tree (genome_tree_full.refpkg) is left out: pplacer needs 33.7 GB for it,
# beyond WebAssembly's 16 GB.
#
# Nearly every model of checkm.hmm is in some marker set (12,884 of 12,884), so
# the subset is 1.42 GB unpacked; as a mirror (tools/bakta/make-db-mirror.sh
# "$BUILD_ROOT/checkm-db" <out>: manifest.json + gzip files) it is 265 MB to download.
#
# Output: $BUILD_ROOT/checkm-db (same layout as CheckM's data directory).
# Needs: native hmmfetch (TARGET=native tools/checkm/build.sh), python3.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUILD_ROOT="${BUILD_ROOT:-$HOME/.cache/bioinfo-universal}"
DL="$BUILD_ROOT/dl"
FULL="$BUILD_ROOT/checkm-data"
DB="$BUILD_ROOT/checkm-db"
HMMFETCH="$BUILD_ROOT/native/checkm/hmmfetch"
say() { printf '\033[36m[checkm-db]\033[0m %s\n' "$*"; }

[ -x "$HMMFETCH" ] || { echo "run TARGET=native tools/checkm/build.sh first" >&2; exit 1; }
if [ ! -f "$FULL/selected_marker_sets.tsv" ]; then
    [ -f "$DL/checkm_data_2015_01_16.tar.gz" ] || { say "downloading CheckM data (289 MB)";
        curl -fsSL -o "$DL/checkm_data_2015_01_16.tar.gz" \
            https://data.ace.uq.edu.au/public/CheckM_databases/checkm_data_2015_01_16.tar.gz; }
    mkdir -p "$FULL"; tar xzf "$DL/checkm_data_2015_01_16.tar.gz" -C "$FULL"
fi

rm -rf "$DB"; mkdir -p "$DB/hmms" "$DB/pfam" "$DB/genome_tree"
cp "$FULL"/{taxon_marker_sets.tsv,selected_marker_sets.tsv} "$DB/"
cp "$FULL/pfam/Pfam-A.hmm.dat" "$DB/pfam/"
cp "$FULL"/hmms/phylo.hmm "$DB/hmms/"
cp -R "$FULL/genome_tree/genome_tree_reduced.refpkg" "$DB/genome_tree/"
cp "$FULL"/genome_tree/{genome_tree.metadata.tsv,missing_duplicate_genes_50.tsv} "$DB/genome_tree/"

say "selecting marker HMMs"
python3 "$HERE/db-markers.py" "$FULL" > "$DB/hmms/markers.txt"
"$HMMFETCH" -f -o "$DB/hmms/checkm.hmm" "$FULL/hmms/checkm.hmm" "$DB/hmms/markers.txt" > /dev/null
rm "$DB/hmms/markers.txt"
"$HMMFETCH" --index "$DB/hmms/checkm.hmm" > /dev/null
"$HMMFETCH" --index "$DB/hmms/phylo.hmm" > /dev/null
say "$(grep -c '^NAME' "$DB/hmms/checkm.hmm") of $(grep -c '^NAME' "$FULL/hmms/checkm.hmm") models kept"

du -sh "$DB"
