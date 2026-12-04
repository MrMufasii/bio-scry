#!/usr/bin/env bash
# Vendor igv.js (MIT) for the genome browser view: the ES module build and its
# licence go to web/vendor/igv. Nothing is loaded from a CDN at run time.
set -euo pipefail
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
BUILD_ROOT="${BUILD_ROOT:-$HOME/.cache/bioinfo-universal}"
VERSION=3.8.10
SHA256=8db17d607a7ac355a73ebdd6beb9e0203c1e260b03b47fca81c267e46afa79aa
DL="$BUILD_ROOT/dl"
TGZ="$DL/igv-$VERSION.tgz"
mkdir -p "$DL"
[ -f "$TGZ" ] || curl -fsSL -o "$TGZ" "https://registry.npmjs.org/igv/-/igv-$VERSION.tgz"
echo "$SHA256  $TGZ" | shasum -a 256 -c - >/dev/null || { echo "igv.js checksum mismatch" >&2; exit 1; }
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
tar xzf "$TGZ" -C "$TMP"
OUT="$REPO/web/vendor/igv"
rm -rf "$OUT"
mkdir -p "$OUT"
cp "$TMP/package/dist/igv.esm.min.js" "$OUT/igv.esm.min.js"
cp "$TMP/package/LICENSE" "$OUT/LICENSE"
echo "$VERSION" > "$OUT/VERSION"
echo "igv.js $VERSION -> $OUT"
