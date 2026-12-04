"""
Lay out MOB-suite's browser database as a mirror for the web app's installer
(web/js/engine/datastore.js installFromUrl): <out>/manifest.json plus every file
as <name>.zst (zstd -19 --long=27; decompressed in the browser while saved).

Usage: make-mirror.py <web db dir> <out dir> [--link] [threads]
  --link: symlink the files uncompressed instead (fast, for the local dev server)
"""
import json
import os
import subprocess
import sys

src, out = sys.argv[1], sys.argv[2]
mode = sys.argv[3] if len(sys.argv) > 3 else ""
jobs = sys.argv[4] if len(sys.argv) > 4 else "4"
os.makedirs(out, exist_ok=True)
files = []
for name in sorted(os.listdir(src)):
    full = os.path.join(src, name)
    entry = {"path": name, "size": os.path.getsize(full)}
    if mode == "--link":
        os.symlink(full, os.path.join(out, name))
    else:
        subprocess.run(["zstd", "-q", "-f", "-19", "--long=27", f"-T{jobs}", "-o",
                        os.path.join(out, name + ".zst"), full], check=True)
        entry["zstd"] = True
    files.append(entry)
manifest = {"name": "mobsuite-db-10304948", "version": "Zenodo 10304948 (2023-12-08)", "files": files}
json.dump(manifest, open(os.path.join(out, "manifest.json"), "w"), indent=1)
packed = sum(os.path.getsize(os.path.join(out, f)) for f in os.listdir(out) if f.endswith(".zst"))
print(f"{len(files)} files, {sum(f['size'] for f in files) / 1e9:.2f} GB"
      + (f", {packed / 1e9:.2f} GB as zstd" if packed else "") + f" -> {out}")
