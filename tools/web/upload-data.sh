#!/usr/bin/env bash
#
# Upload the reference database mirrors to the site's R2 bucket (served under /data by
# site/worker.js). Files over PART bytes go up in parts (<key>.part-0000, ...), which
# the Worker sends as one file. Already uploaded files (same size and date) are skipped.
#
#   tools/web/upload-data.sh [mirror ...]     (default: all five)
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
BUILD_ROOT="${BUILD_ROOT:-$HOME/.cache/bioinfo-universal}"
BUCKET="${BUCKET:-bioscry-data}"
PART=$((200 * 1024 * 1024))
STATE="$BUILD_ROOT/site-upload.$BUCKET.state"; touch "$STATE"
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
MIRRORS=("$@"); [ ${#MIRRORS[@]} -gt 0 ] || MIRRORS=(gtdb-sketches amrfinderplus-db mobsuite-db checkm/db bakta-db-light)

put() { # key file
    local n=0
    until (cd "$ROOT/site" && npx wrangler r2 object put "$BUCKET/$1" --file "$2" --remote >/dev/null 2>"$TMP/err"); do
        n=$((n + 1)); [ $n -lt 4 ] || { cat "$TMP/err" >&2; echo "failed: $1" >&2; exit 1; }
        sleep $((n * 5))
    done
}
for m in "${MIRRORS[@]}"; do
    dir="$ROOT/web/vendor/$m"; name="${m//\//-}"
    [ -f "$dir/manifest.json" ] || { echo "no mirror at $dir" >&2; exit 1; }
    python3 -c 'import json,sys; [print(f["path"]) for f in json.load(open(sys.argv[1]))["files"]]' "$dir/manifest.json" > "$TMP/list"
    echo "manifest.json" >> "$TMP/list"
    total=$(wc -l < "$TMP/list" | tr -d ' '); i=0
    while IFS= read -r rel; do
        i=$((i + 1)); f="$dir/$rel"; key="$name/$rel"
        sig="$key $(stat -L -f '%z %m' "$f")"
        if grep -qxF "$sig" "$STATE"; then continue; fi
        size=$(stat -L -f '%z' "$f")
        echo "[$name $i/$total] $rel ($((size / 1048576)) MB)"
        if [ "$size" -gt $((PART + PART / 4)) ]; then
            rm -f "$TMP"/p.*; split -b "$PART" -a 4 -d "$f" "$TMP/p." 2>/dev/null || split -b "$PART" -a 4 "$f" "$TMP/p."
            k=0
            for part in "$TMP"/p.*; do put "$key.part-$(printf '%04d' $k)" "$part"; k=$((k + 1)); done
            rm -f "$TMP"/p.*
        else
            put "$key" "$f"
        fi
        echo "$sig" >> "$STATE"
    done < "$TMP/list"
done
echo "uploaded to $BUCKET"
