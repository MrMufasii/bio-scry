#!/usr/bin/env bash
#
# MOB-suite's database, built the way mob_init builds it, and the subset the
# browser needs.
#
#   full/  everything mob_init makes (the native reference can use it):
#          Zenodo record 10304948 (data.tar.gz, 473 MB: the plasmid sequences, marker
#          sequences, cluster table), plus BLAST databases (makeblastdb, version 4 as
#          the patched mob_init makes them), the Mash sketch of all plasmids
#          (mash sketch -i -k 21 -s 1000) and ete3's taxa.sqlite from NCBI's
#          taxonomy dump (dated, kept in $DL).
#   web/   what mob_recon and mob_typer read, and nothing else:
#          - the plasmid BLAST database, not its FASTA (1.6 GB; BLAST reads only the
#            database files)
#          - taxa.sqlite cut down to the lineages of the taxa in clusters.txt and
#            the host-range literature table (every taxon MOB-suite can look up)
#   mirror/ web/ laid out for the web app's database installer
#          (web/js/engine/datastore.js): manifest.json plus each file as .zst
#          (zstd -19 --long=27: the plasmid sequences and sketches are highly
#          redundant, 0.62 GB -> about 0.28 GB; gzip only reaches 0.59 GB).
#          MIRROR_MODE=--link: symlinks to web/ instead (local dev server).
#
# Usage: tools/mobsuite/make-db.sh   (needs TARGET=native tools/mash/build.sh,
#        tools/mobsuite/build.sh, and makeblastdb 2.17 on PATH)
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
BUILD_ROOT="${BUILD_ROOT:-$HOME/.cache/bioinfo-universal}"
DL="$BUILD_ROOT/dl"
DB="$BUILD_ROOT/mobsuite-db"
PY="$BUILD_ROOT/mobsuite-venv/bin/python"
MASH="$BUILD_ROOT/native/mash/mash"
TAXDUMP="${TAXDUMP:-$DL/ncbi-taxdump-2026-12-04.tar.gz}"
JOBS="${JOBS:-4}"
say() { printf '\033[36m[mobsuite-db]\033[0m %s\n' "$*"; }
die() { printf '\033[31m[mobsuite-db] ERROR:\033[0m %s\n' "$*" >&2; exit 1; }
[ -x "$MASH" ] || die "build first: TARGET=native tools/mash/build.sh"
[ -x "$PY" ] || die "build first: tools/mobsuite/build.sh"

ARCHIVE="$DL/mobsuite-db-10304948.tar.gz"
[ -f "$ARCHIVE" ] || { say "downloading the MOB-suite database (473 MB)"; \
    curl -fsSL -o "$ARCHIVE" "https://zenodo.org/records/10304948/files/data.tar.gz?download=1"; }
[ -f "$TAXDUMP" ] || { say "downloading NCBI taxonomy (80 MB)"; \
    curl -fsSL -o "$TAXDUMP" "https://ftp.ncbi.nlm.nih.gov/pub/taxonomy/taxdump.tar.gz"; }

# --- full database (as mob_init) -------------------------------------------------------------
F="$DB/full"
if [ ! -f "$F/status.txt" ]; then
    rm -rf "$F"; mkdir -p "$F"
    tar xzf "$ARCHIVE" -C "$F" --strip-components=1
    rm -f "$F/.DS_Store"
    say "makeblastdb (repetitive elements, plasmids)"
    (cd "$F" && makeblastdb -in repetitive.dna.fas -blastdb_version 4 -dbtype nucl > mk-rep.log 2>&1 \
        && makeblastdb -in ncbi_plasmid_full_seqs.fas -parse_seqids -blastdb_version 4 -dbtype nucl > mk-plasmid.log 2>&1)
    say "mash sketch"
    "$MASH" sketch -p "$JOBS" -i -o "$F/ncbi_plasmid_full_seqs.fas.msh" -k 21 -s 1000 "$F/ncbi_plasmid_full_seqs.fas" \
        > "$F/sketch.log" 2>&1
    say "taxa.sqlite ($(basename "$TAXDUMP"))"
    (cd "$F" && "$PY" -c "import sys; from ete3 import NCBITaxa; NCBITaxa(dbfile=sys.argv[1], taxdump_file=sys.argv[2])" \
        "$F/taxa.sqlite" "$TAXDUMP" > taxa.log 2>&1)
    rm -f "$F/taxa.sqlite.traverse.pkl"
    echo "Download date: Zenodo 10304948; taxonomy $(basename "$TAXDUMP")" > "$F/status.txt"
fi

# --- browser subset ------------------------------------------------------------------------------
W="$DB/web"
rm -rf "$W"; mkdir -p "$W"
for f in "$F"/ncbi_plasmid_full_seqs.fas.* "$F"/repetitive.dna.fas* "$F"/rep.dna.fas "$F"/mob.proteins.faa \
         "$F"/mpf.proteins.faa "$F"/orit.fas "$F"/clusters.txt "$F"/host_range_literature_plasmidDB.txt "$F"/status.txt; do
    ln "$f" "$W/" 2>/dev/null || cp "$f" "$W/"
done
say "taxa.sqlite subset"
"$PY" "$HERE/subset-taxa.py" "$F/taxa.sqlite" "$W/taxa.sqlite" "$F/clusters.txt" "$F/host_range_literature_plasmidDB.txt"
du -sh "$F" "$W"

# --- mirror for the web app (zstd per file) -----------------------------------------------------
M="$DB/mirror"
rm -rf "$M"; mkdir -p "$M"
python3 "$HERE/make-mirror.py" "$W" "$M" "${MIRROR_MODE:-}" "$JOBS"
