#!/usr/bin/env bash
#
# AMR and virulence screening for the browser. AMRFinderPlus is built in
# tools/amrfinder (with StxTyper); this script prepares abricate:
#
#   abricate 1.4.0 (Perl) runs in the WebAssembly Perl (tools/perl) with the
#   WebAssembly blastn/blastdbcmd (tools/blast), as mlst does (tools/typing).
#
#   $SRC/abricate          abricate 1.4.0 with its bundled databases, BLAST-indexed
#                          here by abricate --setupdb (native Perl, Homebrew BLAST+
#                          2.17.0, the same BLAST+ version as the WebAssembly one)
#   $SRC/perl-extra/lib    Path::Tiny 0.150 (pure Perl; abricate's one CPAN module
#                          beyond List::MoreUtils, which tools/typing packages)
#   $OUT/abricate.zip      what the browser mounts at /opt/abricate: bin, the BLAST
#                          indexes of the databases offered in the app (not the
#                          FASTA files: blastn reads the index), and stubs/
#                          (placeholders for abricate's "is it on PATH" checks)
#   $OUT/perl-extra.zip    Path::Tiny, mounted at /opt/abricate-perl
#
# Usage: tools/amr/build.sh            (needs: tools/typing/build.sh for the
#                                       other CPAN modules, makeblastdb on PATH)
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUILD_ROOT="${BUILD_ROOT:-$HOME/.cache/bioinfo-universal}"
JOBS=1
DL="$BUILD_ROOT/dl"
SRC="$BUILD_ROOT/src/amr"
WORK="$BUILD_ROOT/build-amr"
OUT="$BUILD_ROOT/dist-web/amr"
NAME=amr
# shellcheck source=../common/toolchain.sh
TARGET=native source "$HERE/../common/toolchain.sh"
TARGET=web

# Databases offered in the browser (all of abricate's are indexed for the native runs)
DBS="${ABRICATE_DBS:-vfdb ncbi card resfinder plasmidfinder ecoli_vf}"

fetch https://github.com/tseemann/abricate/archive/refs/tags/v1.4.0.tar.gz abricate-1.4.0.tar.gz
unpack abricate-1.4.0.tar.gz abricate

fetch https://cpan.metacpan.org/authors/id/D/DA/DAGOLDEN/Path-Tiny-0.150.tar.gz Path-Tiny-0.150.tar.gz
rm -rf "$SRC/perl-extra" "$WORK/Path-Tiny"; mkdir -p "$SRC/perl-extra/lib" "$WORK/Path-Tiny"
tar xzf "$DL/Path-Tiny-0.150.tar.gz" -C "$WORK/Path-Tiny" --strip-components=1
cp -R "$WORK/Path-Tiny/lib/." "$SRC/perl-extra/lib/"

TYPING_EXTRA="$BUILD_ROOT/src/typing/perl-extra/lib"
[ -d "$TYPING_EXTRA/List" ] || die "build first: tools/typing/build.sh (List::MoreUtils)"
command -v makeblastdb >/dev/null || die "makeblastdb (BLAST+ 2.17.0) not on PATH"
if [ ! -f "$SRC/abricate/db/vfdb/sequences.nsq" ]; then
    say "indexing the databases (abricate --setupdb)"
    PERL5LIB="$SRC/perl-extra/lib:$TYPING_EXTRA" PATH="$BUILD_ROOT/src/snippy/binaries/noarch:$PATH" \
        perl "$SRC/abricate/bin/abricate" --setupdb > "$WORK/setupdb.log" 2>&1 || { tail "$WORK/setupdb.log"; exit 1; }
fi

python3 - "$SRC/abricate" "$SRC/perl-extra" "$OUT" $DBS <<'EOF'
import os, sys, zipfile
abr, extra, out, *dbs = sys.argv[1:]
os.makedirs(out, exist_ok=True)
def add(z, path, arc):
    info = zipfile.ZipInfo.from_file(path, arc)
    info.compress_type = zipfile.ZIP_DEFLATED
    with open(path, "rb") as fh:
        z.writestr(info, fh.read())
with zipfile.ZipFile(os.path.join(out, "abricate.zip"), "w") as z:
    add(z, os.path.join(abr, "bin", "abricate"), "bin/abricate")
    for db in dbs:
        d = os.path.join(abr, "db", db)
        for f in sorted(os.listdir(d)):
            if f.startswith("sequences."):   # the BLAST index (the FASTA itself stays out)
                add(z, os.path.join(d, f), f"db/{db}/{f}")
    for exe in ("blastn", "blastx", "makeblastdb", "blastdbcmd", "any2fasta", "gzip", "unzip"):
        info = zipfile.ZipInfo("stubs/" + exe)
        info.external_attr = 0o100755 << 16
        z.writestr(info, "#!/bin/sh\n# placeholder: the browser's shell runs the real " + exe + "\nexit 1\n")
with zipfile.ZipFile(os.path.join(out, "perl-extra.zip"), "w") as z:
    for d, dirs, files in os.walk(os.path.join(extra, "lib")):
        dirs.sort()
        for f in sorted(files):
            full = os.path.join(d, f)
            add(z, full, "lib/" + os.path.relpath(full, os.path.join(extra, "lib")))
EOF
say "done -> $OUT"
ls -la "$OUT"
