#!/usr/bin/env bash
#
# A current AMRFinderPlus database, indexed (makeblastdb + hmmpress via
# amrfinder_index), for Bakta in the browser: the light DB v6.0 carries
# 2024-12-18.1 and AMRFinderPlus 4.2.7 needs 2025-09-22.2 or newer.
# Then lay it out as a mirror (tools/bakta/make-db-mirror.sh).
#
# Usage: tools/amrfinder/make-db.sh [version]     (default: the version below)
# Needs: TARGET=native tools/amrfinder/build.sh, makeblastdb (BLAST+ 2.17),
#        hmmpress (native Infernal build in tools/bakta)
set -euo pipefail
BUILD_ROOT="${BUILD_ROOT:-$HOME/.cache/bioinfo-universal}"
V="${1:-2026-10-29.1}"
U="https://ftp.ncbi.nlm.nih.gov/pathogen/Antimicrobial_resistance/AMRFinderPlus/database/4.2/$V/"
D="$BUILD_ROOT/amrfinder-db/$V"
mkdir -p "$D"
for f in $(curl -fsS "$U" | grep -o 'href="[^"/?][^"]*"' | sed 's/href="//;s/"//' | grep -v '^http\|^mailto'); do
    [ -s "$D/$f" ] || curl -fsS -o "$D/$f" "$U$f"
done
cp "$BUILD_ROOT/build-bakta-native/infernal/hmmer/src/hmmpress" "$BUILD_ROOT/native/bakta-tools/" 2>/dev/null || true
PATH="$BUILD_ROOT/native/amrfinder:$BUILD_ROOT/native/bakta-tools:$PATH" \
    "$BUILD_ROOT/native/amrfinder/amrfinder_index" "$D"
echo "indexed: $D"
