#!/usr/bin/env bash
#
# Build the public site: the web app at /, the iPhone app's pages Apple links to
# (/privacy, /terms, /support, /acknowledgements) and the web app's own legal pages.
# The result is a folder of static files for Cloudflare Pages.
#
#   tools/web/build-site.sh [out-dir]          (default: site/dist, which site/wrangler.jsonc serves)
#
#   DATA_BASE=data | https://...         where the reference database mirrors are hosted
#                                        ("data": this site's /data, served from R2 by site/worker.js)
#                                        (one folder per database, see the list printed
#                                        at the end). Without it the app offers no
#                                        database downloads, only "use a folder".
#   BRAND=infex                          a build under another name (site/brands/<name>/:
#                                        brand.env, brand.css and its images), without the
#                                        iPhone app's pages; goes to site/dist-<name>
#   SOURCE_URL=https://...               public address of this repository (default: the
#                                        GitHub one; the GPL programs require the source
#                                        to be offered).
#
# Run tools/web/stage.sh first. Nothing here uploads anything.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
BUILD_ROOT="${BUILD_ROOT:-$HOME/.cache/bioinfo-universal}"
BRAND="${BRAND:-}"
OUT="${1:-$ROOT/site/dist${BRAND:+-$BRAND}}"
if [ -n "$BRAND" ]; then
    BRAND_DIR="$ROOT/site/brands/$BRAND"
    [ -f "$BRAND_DIR/brand.env" ] || { echo "no $BRAND_DIR/brand.env" >&2; exit 1; }
    . "$BRAND_DIR/brand.env"
fi
WEB="$ROOT/web"
SOURCE_URL="${SOURCE_URL-https://github.com/MrMufasii/bio-scry}"   # (set it empty to leave the link out)
MAX=$((25 * 1024 * 1024))          # Cloudflare Pages: 25 MiB a file
APPSTORE="https://apps.apple.com/gb/app/bio-scry/id6788542112"
# database mirrors: hosted apart from the site (too large for it)
MIRRORS=(bakta-db-light amrfinderplus-db mobsuite-db checkm/db gtdb-sketches)

[ -d "$WEB/vendor/flye" ] || { echo "run tools/web/stage.sh first" >&2; exit 1; }
case "$OUT" in "$ROOT"|"$WEB"|"$ROOT/site"|"$HOME"|/) echo "refusing to build into $OUT" >&2; exit 1;; esac

rm -rf "$OUT"; mkdir -p "$OUT"
EXCL=(--exclude .DS_Store --exclude 'bench*.html' --exclude 'vendor/test-data' --exclude 'vendor/_t'
      --exclude 'js/dev-autorun.js')
for m in "${MIRRORS[@]}"; do EXCL+=(--exclude "vendor/$m"); done
rsync -a --copy-links "${EXCL[@]}" "$WEB/" "$OUT/"

if [ -z "$BRAND" ]; then
    # the iPhone app's pages, at the addresses App Store Connect has
    cp "$ROOT"/site/ios/*.html "$ROOT/site/ios/support.js" "$OUT/"
    mkdir -p "$OUT/assets"; cp "$ROOT"/site/ios/assets/* "$OUT/assets/"
    cp "$ROOT"/site/pages/*.html "$OUT/"
else
    # another name: its images and colours, and its name in the page itself (what the
    # scripts show comes from config.js, below)
    mkdir -p "$OUT/brand"
    cp "$BRAND_DIR/brand.css" "$BRAND_DIR/$BRAND_MARK" "$BRAND_DIR/$BRAND_ICON" "$OUT/brand/"
    BRAND_NAME="$BRAND_NAME" BRAND_DESCRIPTION="$BRAND_DESCRIPTION" BRAND_ICON="$BRAND_ICON" \
        python3 "$HERE/brand-page.py" "$OUT/index.html"
fi

# site settings
{
    echo "// written by tools/web/build-site.sh"
    echo "globalThis.BENCHTOP_CONFIG = {"
    if [ -z "$BRAND" ]; then echo "  legal: true,"
    else echo "  brand: { name: \"$BRAND_NAME\", slug: \"$BRAND_SLUG\", ext: \"$BRAND_EXT\", site: \"$BRAND_SITE\", mark: \"brand/$BRAND_MARK\"${BRAND_ACCENT:+, accent: \"$BRAND_ACCENT\"}${BRAND_NOTICE:+, notice: [\"$BRAND_NOTICE\", \"$BRAND_NOTICE_FULL\"]} },"; fi
    [ -n "${SOURCE_URL:-}" ] && echo "  sourceUrl: \"$SOURCE_URL\","
    if [ -n "${DATA_BASE:-}" ]; then
        B="${DATA_BASE%/}"
        echo "  baktaDbMirror: \"$B/bakta-db-light\","
        echo "  amrDbMirror: \"$B/amrfinderplus-db\","
        echo "  mobsuiteDbMirror: \"$B/mobsuite-db\","
        echo "  checkmDbMirror: \"$B/checkm-db\","
        echo "  gtdbSketchMirror: \"$B/gtdb-sketches\","
    else   # no mirror: point at a folder that does not exist, so no download is offered
        for k in baktaDbMirror amrDbMirror mobsuiteDbMirror checkmDbMirror gtdbSketchMirror; do
            echo "  $k: \"no-mirror\","
        done
    fi
    echo "};"
} > "$OUT/config.js"

# Headers. The app needs cross-origin isolation (threads in WebAssembly); the iPhone
# app's pages load fonts and a script from other sites, so they are left out of it.
# Everything is revalidated on each load: the program files are not content-addressed,
# and a fresh page with a stale module would be a silent version skew.
{
    cat <<'H'
/*
  Cross-Origin-Opener-Policy: same-origin
  Cross-Origin-Embedder-Policy: require-corp
  Cross-Origin-Resource-Policy: same-origin
  X-Content-Type-Options: nosniff
  Referrer-Policy: strict-origin-when-cross-origin
  Cache-Control: public, max-age=0, must-revalidate

/assets/*
  ! Cross-Origin-Resource-Policy
  Cache-Control: public, max-age=86400

H
    [ -n "$BRAND" ] || for p in privacy terms support acknowledgements; do
        printf '/%s\n  ! Cross-Origin-Opener-Policy\n  ! Cross-Origin-Embedder-Policy\n  ! Cross-Origin-Resource-Policy\n\n' "$p"
    done
} > "$OUT/_headers"

# The retired pages of the old site lead to the app (302 until this is settled).
[ -n "$BRAND" ] || {
    for p in about features assembler faq for-learners for-researchers glossary guide \
             how-it-works pricing studio studio.html; do
        echo "/$p / 302"
    done
    echo "/download $APPSTORE 302"
} > "$OUT/_redirects"

if [ -z "$BRAND" ]; then
cat > "$OUT/404.html" <<'H'
<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Not found · Bio-Scry</title>
<body style="font:16px/1.6 system-ui,sans-serif;max-width:40ch;margin:18vh auto;padding:0 20px">
<h1 style="font-size:22px">This page does not exist.</h1>
<p><a href="/">Open Bio-Scry</a> · <a href="/support">iPhone app support</a></p>
</body></html>
H
printf 'User-agent: *\nAllow: /\n' > "$OUT/robots.txt"
else
cat > "$OUT/404.html" <<H
<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Not found · $BRAND_NAME</title>
<body style="font:16px/1.6 system-ui,sans-serif;max-width:40ch;margin:18vh auto;padding:0 20px">
<h1 style="font-size:22px">This page does not exist.</h1>
<p><a href="/">Open $BRAND_NAME</a></p>
</body></html>
H
printf 'User-agent: *\nDisallow: /\n' > "$OUT/robots.txt"   # (a private site: not for search engines)
fi

# checks
BIG="$(find "$OUT" -type f -size +"$MAX"c)"
if [ -n "$BIG" ]; then echo "over 25 MiB (Cloudflare Pages will refuse these):" >&2; echo "$BIG" >&2; exit 1; fi
NEED="index.html privacy.html terms.html support.html acknowledgements.html app-privacy.html app-terms.html config.js"
[ -z "$BRAND" ] || NEED="index.html config.js brand/brand.css"
for f in $NEED; do
    [ -f "$OUT/$f" ] || { echo "missing $f" >&2; exit 1; }
done
N="$(find "$OUT" -type f | wc -l | tr -d ' ')"
[ "$N" -lt 20000 ] || { echo "$N files: over the Pages limit of 20,000" >&2; exit 1; }

echo "site: $OUT  ($N files, $(du -sh "$OUT" | cut -f1))"
echo "database mirrors to host apart from the site${DATA_BASE:+ at $DATA_BASE}:"
for m in "${MIRRORS[@]}"; do
    d="$WEB/vendor/$m"; name="${m//\//-}"
    if [ -e "$d" ]; then echo "  $name/  $(du -shL "$d" | cut -f1)  (from $d)"; else echo "  $name/  not built here"; fi
done
[ -n "${SOURCE_URL:-}" ] || echo "note: SOURCE_URL is not set; the licences page will have no source link."
