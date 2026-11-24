#!/usr/bin/env bash
#
# Typing tools for the browser. mlst 2.35.0 is Perl and runs in the WebAssembly
# Perl (tools/perl) with the WebAssembly blastn (tools/blast); this script
# prepares its pieces:
#
#   $SRC/mlst              mlst 2.35.0 with its bundled PubMLST database (2025-12-29)
#   $SRC/perl-extra/lib    the CPAN modules mlst needs beyond core Perl (pure Perl):
#                          Moo, Role::Tiny, Class::Method::Modifiers, Sub::Quote, JSON,
#                          List::MoreUtils (its pure-Perl implementation), Exporter::Tiny
#   $OUT/mlst.zip          what the browser mounts at /opt/mlst: bin, perl5, the
#                          database parts mlst reads (BLAST db, scheme tables), and
#                          stubs/ (placeholders for mlst's "is blastn on PATH" check;
#                          the browser's shell runs the real tools)
#   $OUT/perl-extra.zip    the CPAN modules, mounted at /opt/perl-extra
#
# Usage: tools/typing/build.sh
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUILD_ROOT="${BUILD_ROOT:-$HOME/.cache/bioinfo-universal}"
TARGET=web
JOBS=1
DL="$BUILD_ROOT/dl"
SRC="$BUILD_ROOT/src/typing"
WORK="$BUILD_ROOT/build-typing"
OUT="$BUILD_ROOT/dist-web/typing"
NAME=typing
# shellcheck source=../common/toolchain.sh
TARGET=native source "$HERE/../common/toolchain.sh"

fetch https://github.com/tseemann/mlst/archive/refs/tags/v2.35.0.tar.gz mlst-2.35.0.tar.gz
unpack mlst-2.35.0.tar.gz mlst

CPAN=(HAARG/Moo-2.005005 HAARG/Role-Tiny-2.002005 ETHER/Class-Method-Modifiers-2.15
      HAARG/Sub-Quote-2.006009 ISHIGAKI/JSON-4.11 REHSACK/List-MoreUtils-0.430
      TOBYINK/Exporter-Tiny-1.006003)
rm -rf "$SRC/perl-extra"; mkdir -p "$SRC/perl-extra/lib"
for d in "${CPAN[@]}"; do
    a="${d%%/*}"; f="${d#*/}.tar.gz"
    fetch "https://cpan.metacpan.org/authors/id/${a:0:1}/${a:0:2}/$a/$f" "$f"
    rm -rf "$WORK/$f"; mkdir -p "$WORK/$f"; tar xzf "$DL/$f" -C "$WORK/$f" --strip-components=1
    cp -R "$WORK/$f/lib/." "$SRC/perl-extra/lib/"
done

python3 - "$SRC/mlst" "$SRC/perl-extra" "$OUT" <<'EOF'
import os, sys, zipfile
mlst, extra, out = sys.argv[1:4]
os.makedirs(out, exist_ok=True)
def add(z, path, arc):
    info = zipfile.ZipInfo.from_file(path, arc)
    info.compress_type = zipfile.ZIP_DEFLATED
    with open(path, "rb") as fh:
        z.writestr(info, fh.read())
def add_tree(z, root, prefix, keep=lambda rel: True):
    for d, dirs, files in os.walk(root):
        dirs[:] = sorted(x for x in dirs if not x.startswith("."))
        for f in sorted(files):
            full = os.path.join(d, f)
            rel = os.path.relpath(full, root)
            if keep(rel):
                add(z, full, prefix + rel)
with zipfile.ZipFile(os.path.join(out, "mlst.zip"), "w") as z:
    add_tree(z, os.path.join(mlst, "bin"), "bin/")
    add_tree(z, os.path.join(mlst, "perl5"), "perl5/")
    add_tree(z, os.path.join(mlst, "db", "blast"), "db/blast/")
    # per scheme, mlst reads only its profile table (<scheme>/<scheme>.txt); the
    # allele FASTA files are already in the BLAST database
    add_tree(z, os.path.join(mlst, "db", "pubmlst"), "db/pubmlst/",
             lambda rel: rel.endswith(".txt") and os.path.basename(rel) == os.path.dirname(rel) + ".txt")
    for f in ("scheme_species_map.tab", "VERSION.txt"):
        add(z, os.path.join(mlst, "db", f), "db/" + f)
    for exe in ("blastn", "any2fasta"):
        info = zipfile.ZipInfo("stubs/" + exe)
        info.external_attr = 0o100755 << 16
        z.writestr(info, "#!/bin/sh\n# placeholder: the browser's shell runs the WebAssembly " + exe + "\nexit 1\n")
with zipfile.ZipFile(os.path.join(out, "perl-extra.zip"), "w") as z:
    add_tree(z, os.path.join(extra, "lib"), "lib/")
EOF
say "done -> $OUT"
ls -la "$OUT"
