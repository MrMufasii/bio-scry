#!/usr/bin/env bash
#
# Lay out an unpacked Bakta database as a mirror the web app can download from
# (web/js/engine/datastore.js installFromUrl): <out>/manifest.json plus every
# file at its relative path, gzip-compressed (<path>.gz) so the browser streams
# and decompresses it (DecompressionStream) while saving to its storage.
#
# Upload <out>/ to any static host that sends CORS and
# Cross-Origin-Resource-Policy: cross-origin headers (e.g. Cloudflare R2), then
# set BENCHTOP_CONFIG.baktaDbMirror to its URL.
#
# Usage: tools/bakta/make-db-mirror.sh <db-light dir> <out dir> [--link]
#   --link: symlink files uncompressed instead (fast, for the local dev server)
set -euo pipefail
SRC="$(cd "$1" && pwd)"; OUT="$2"; MODE="${3:-}"
mkdir -p "$OUT"
python3 - "$SRC" "$OUT" "$MODE" <<'EOF'
import gzip, json, os, shutil, sys
src, out, mode = sys.argv[1], sys.argv[2], sys.argv[3]
vfile = os.path.join(src, "version.json")
if os.path.exists(vfile):  # Bakta's database
    v = json.load(open(vfile)); version = f"{v['major']}.{v['minor']} {v['type']}"
else:                      # e.g. an AMRFinderPlus database: its directory name
    version = os.path.basename(os.path.normpath(src))
files = []
for root, dirs, names in os.walk(src):
    dirs[:] = sorted(d for d in dirs if not d.startswith("."))
    for n in sorted(names):
        if n.startswith("."):
            continue
        full = os.path.join(root, n)
        rel = os.path.relpath(full, src)
        dst = os.path.join(out, rel)
        os.makedirs(os.path.dirname(dst), exist_ok=True)
        entry = {"path": rel, "size": os.path.getsize(full)}
        if mode == "--link":
            if os.path.lexists(dst):
                os.remove(dst)
            os.symlink(full, dst)
        else:
            with open(full, "rb") as fi, gzip.open(dst + ".gz", "wb", compresslevel=6) as fo:
                shutil.copyfileobj(fi, fo, 1 << 20)
            entry["gzip"] = True
        files.append(entry)
manifest = {"name": os.path.basename(os.path.normpath(src)), "version": version, "files": files}
json.dump(manifest, open(os.path.join(out, "manifest.json"), "w"), indent=1)
print(f"{len(files)} files, {sum(f['size'] for f in files)/1e9:.2f} GB -> {out}")
EOF
