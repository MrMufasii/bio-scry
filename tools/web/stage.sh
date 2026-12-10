#!/usr/bin/env bash
# Copy built WebAssembly tools, the assemblers' Python drivers, Pyodide and example
# data into web/vendor/ (git-ignored) so the site can be served as static files.
#
# Needs: TARGET=web tools/flye/build-wasm.sh, TARGET=web tools/spades/build-wasm.sh,
# a native SPAdes install of the same commit at $BUILD_ROOT/native-spades (for
# spades.py and its configs; see README), and npm install.
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
BUILD_ROOT="${BUILD_ROOT:-$HOME/.cache/bioinfo-universal}"
DIST="$BUILD_ROOT/dist-web/flye"
VENDOR="$REPO/web/vendor"
[ -f "$DIST/flye-modules.wasm" ] || { echo "build first: TARGET=web tools/flye/build-wasm.sh" >&2; exit 1; }
SPADES_DIST="$BUILD_ROOT/dist-web/spades"
SPADES_NATIVE="$BUILD_ROOT/native-spades"
[ -f "$SPADES_DIST/spades-core.wasm" ] || { echo "build first: TARGET=web tools/spades/build-wasm.sh" >&2; exit 1; }
[ -f "$SPADES_NATIVE/bin/spades.py" ] || { echo "native SPAdes install missing at $SPADES_NATIVE" >&2; exit 1; }
[ -d "$REPO/node_modules/pyodide" ] || { echo "run: npm install" >&2; exit 1; }

BAKTA_DIST="$BUILD_ROOT/dist-web/bakta"
BAKTA_SRC="$BUILD_ROOT/src/bakta"
WHEELS="$BUILD_ROOT/pyodide-wheels"
[ -f "$BAKTA_DIST/diamond.wasm" ] || { echo "build first: TARGET=web tools/bakta/build-tools.sh" >&2; exit 1; }
[ -d "$BAKTA_SRC/bakta" ] || { echo "Bakta 1.12.0 source missing at $BAKTA_SRC (git clone --branch v1.12.0)" >&2; exit 1; }
ls "$WHEELS"/pyhmmer-*.whl >/dev/null 2>&1 || { echo "build first: tools/bakta/build-pyodide-wheels.sh" >&2; exit 1; }

PERL_WEB="$BUILD_ROOT/build-perl/web"
[ -f "$PERL_WEB/perl.wasm" ] || { echo "build first: tools/perl/build.sh" >&2; exit 1; }
[ -f "$BUILD_ROOT/dist-web/trnascan/trnascan.zip" ] || { echo "build first: TARGET=web tools/trnascan/build.sh" >&2; exit 1; }
[ -f "$BUILD_ROOT/dist-web/snippy/freebayes.wasm" ] || { echo "build first: TARGET=web tools/snippy/build-tools.sh (all tools)" >&2; exit 1; }

[ -f "$BUILD_ROOT/dist-web/blast/blastp.wasm" ] || { echo "build first: TARGET=web tools/blast/build.sh" >&2; exit 1; }
[ -f "$BUILD_ROOT/dist-web/amrfinder/amrfinder.wasm" ] || { echo "build first: TARGET=web tools/amrfinder/build.sh" >&2; exit 1; }
[ -f "$BUILD_ROOT/dist-web/phylo/FastTree.wasm" ] && [ -f "$BUILD_ROOT/dist-web/phylo/iqtree2.wasm" ] || { echo "build first: TARGET=web tools/phylo/build.sh" >&2; exit 1; }
[ -f "$BUILD_ROOT/dist-web/qc/fastp.wasm" ] || { echo "build first: TARGET=web tools/qc/build.sh" >&2; exit 1; }
[ -f "$BUILD_ROOT/dist-web/typing/perl-extra.zip" ] || { echo "build first: tools/typing/build.sh" >&2; exit 1; }
[ -f "$BUILD_ROOT/dist-web/raven/raven.wasm" ] || { echo "build first: TARGET=web tools/raven/build.sh" >&2; exit 1; }
[ -f "$BUILD_ROOT/dist-web/polish/polypolish.wasm" ] || { echo "build first: TARGET=web tools/polish/build.sh" >&2; exit 1; }
ls "$BUILD_ROOT"/polish-wheels/pypolca-*.whl >/dev/null 2>&1 || { echo "run first: tools/polish/setup-python.sh" >&2; exit 1; }
[ -f "$BUILD_ROOT/dist-web/refasm/minimap2.wasm" ] && [ -f "$BUILD_ROOT/dist-web/refasm/refasm.zip" ] || { echo "build first: TARGET=web tools/refasm/build.sh, tools/refasm/setup.sh" >&2; exit 1; }
[ -f "$BUILD_ROOT/dist-web/amr/abricate.zip" ] || { echo "build first: tools/amr/build.sh" >&2; exit 1; }
[ -f "$BUILD_ROOT/dist-web/blast/blastdbcmd.wasm" ] || { echo "build first: TARGET=web tools/blast/build.sh (blastx, tblastn, makeblastdb, blastdbcmd too)" >&2; exit 1; }
[ -f "$BUILD_ROOT/dist-web/amrfinder/stxtyper.wasm" ] || { echo "build first: TARGET=web tools/amrfinder/build.sh (with StxTyper)" >&2; exit 1; }

[ -f "$BUILD_ROOT/dist-web/checkm/pplacer.wasm" ] && [ -f "$BUILD_ROOT/dist-web/checkm/checkm-py.zip" ] || {
    echo "build first: TARGET=web tools/checkm/build.sh, TARGET=web tools/checkm/build-pplacer.sh, tools/checkm/build-py.sh" >&2; exit 1; }

rm -rf "$VENDOR"/{flye,spades,bakta,perl,trnascan,snippy,blast,amrfinder,phylo,qc,typing,raven,amr,checkm,pyodide,examples}
mkdir -p "$VENDOR/flye" "$VENDOR/spades" "$VENDOR/bakta/wheels" "$VENDOR/pyodide" "$VENDOR/examples" \
    "$VENDOR/perl" "$VENDOR/trnascan" "$VENDOR/snippy" "$VENDOR/blast" "$VENDOR/amrfinder" "$VENDOR/phylo" "$VENDOR/qc" "$VENDOR/typing" "$VENDOR/raven" "$VENDOR/amr" "$VENDOR/checkm"

cp "$DIST"/flye-{modules,minimap2,samtools}.{js,wasm} "$VENDOR/flye/"

# Flye's Python package (driver, configs); tests and the optional Trestle module stay out.
# At the zip root: flye_accel (C versions of the consensus and bubble loops, built
# by tools/flye/build-accel.sh) and flye_fast.py, which swaps them in.
python3 - "$DIST" "$VENDOR/flye/flye-py.zip" "$BUILD_ROOT/dist-web/flye-accel" \
    "$REPO/tools/flye/accel/flye_fast.py" <<'EOF'
import os, sys, zipfile
src, dst, accel, fast = sys.argv[1:5]
with zipfile.ZipFile(dst, "w", zipfile.ZIP_DEFLATED) as z:
    for root, dirs, files in os.walk(os.path.join(src, "flye")):
        dirs[:] = [d for d in dirs if d not in ("tests", "__pycache__")]
        for f in files:
            if f.endswith((".pyc", ".swo", ".swp")):
                continue
            full = os.path.join(root, f)
            z.write(full, os.path.relpath(full, src))
    for f in sorted(os.listdir(accel)):
        z.write(os.path.join(accel, f), f)
    z.write(fast, "flye_fast.py")
EOF

cp "$SPADES_DIST"/spades-{hammer,core}.{js,wasm} "$VENDOR/spades/"

# SPAdes' pipeline as installed (bin/spades.py + share/spades), extracted at
# /opt/spades. The compiled stages are placeholders there: spades.py checks they
# exist, and biobridge runs the WebAssembly builds instead. Data for modes not
# offered in the browser (HMMs for biosynthetic/corona SPAdes, sewage) stays out.
python3 - "$SPADES_NATIVE" "$VENDOR/spades/spades-py.zip" <<'EOF'
import os, sys, zipfile
src, dst = sys.argv[1], sys.argv[2]
skip = {"sewage", "coronaspades_hmms", "biosynthetic_spades_hmms", "test_dataset_plasmid",
        "tests", "__pycache__"}
with zipfile.ZipFile(dst, "w", zipfile.ZIP_DEFLATED) as z:
    for f in ("spades.py", "spades_init.py"):
        z.write(os.path.join(src, "bin", f), "bin/" + f)
    for f in ("spades-hammer", "spades-ionhammer", "spades-core", "spades-bwa"):
        z.writestr("bin/" + f, "")
    share = os.path.join(src, "share", "spades")
    for root, dirs, files in os.walk(share):
        dirs[:] = [d for d in dirs if d not in skip]
        for f in files:
            if f.endswith(".pyc"):
                continue
            full = os.path.join(root, f)
            rel = os.path.relpath(full, src)
            if rel.endswith("configs/debruijn/construction.info"):
                # K-mer splitting buffers of 128 MB a thread, not 512 MB: a stage
                # then holds 1.8 GB where it held 3.5 GB (native: 2.5 GB), in the
                # same time and with the same output (docs/native-parity-audit.md).
                # Memory a tool has used cannot be given back here before it exits.
                text = open(full).read()
                assert "read_buffer_size 0" in text
                z.writestr(rel, text.replace("read_buffer_size 0", "read_buffer_size 128"))
                continue
            if rel.endswith("configs/hammer/config.info"):
                # The same for spades-hammer (here in bytes): its default of 512 MB a
                # thread made the read-correction step hold 4.4 GB (native peak 1.4 GB).
                text = open(full).read()
                assert "count_split_buffer\t\t\t0\n" in text
                z.writestr(rel, text.replace("count_split_buffer\t\t\t0\n", "count_split_buffer\t\t\t134217728\n"))
                continue
            z.write(full, rel)
EOF
cp "$SPADES_NATIVE"/share/spades/test_dataset/ecoli_1K_{1,2}.fq.gz "$VENDOR/examples/"

# Bakta: WebAssembly tools, its Python package (+ the AMRFinderPlus placeholder),
# and the Pyodide wheels Pyodide does not ship.
cp "$BAKTA_DIST"/{aragorn,pilercr,cmscan,cmsearch,hmmsearch,diamond}.{js,wasm} "$VENDOR/bakta/"
# BLAST+ (blastn: oriC/oriT; blastp: AMRFinderPlus) and AMRFinderPlus
cp "$BUILD_ROOT"/dist-web/blast/{blastn,blastp,blastx,tblastn,makeblastdb,blastdbcmd}.{js,wasm} "$VENDOR/blast/"
cp "$BUILD_ROOT"/dist-web/amrfinder/*.{js,wasm} "$VENDOR/amrfinder/"
# amrfinder checks its programs exist in its own directory: placeholders there,
# and in StxTyper's (stx/: its protein file and placeholders)
python3 - "$VENDOR/amrfinder/amrfinder-bin.zip" "$BUILD_ROOT/dist-web/amrfinder/stx/stx.prot" <<'EOF'
import sys, zipfile
progs = ["blastp", "blastn", "blastx", "tblastn", "hmmsearch", "amr_report", "fasta_check", "fasta_extract",
         "fasta2parts", "gff_check", "dna_mutation", "disruption2genesymbol", "amrfinder", "amrfinder_update",
         "stx/stxtyper", "stx/fasta_check", "stx/fasta_extract", "stx/makeblastdb", "stx/tblastn"]
with zipfile.ZipFile(sys.argv[1], "w") as z:
    for p in progs:
        info = zipfile.ZipInfo(p)
        info.external_attr = 0o100755 << 16
        z.writestr(info, b"")
    z.write(sys.argv[2], "stx/stx.prot")
EOF
# At the zip root, if built (tools/bakta/build-accel.sh): bakta_accel (C loops for
# the sORF stage) and bakta_fast.py, which swaps them in.
python3 - "$BAKTA_SRC" "$REPO/tools/bakta/stubs" "$VENDOR/bakta/bakta-py.zip" "$BUILD_ROOT/dist-web/bakta-accel" <<'EOF'
import os, sys, zipfile
src, stubs, dst, accel = sys.argv[1:5]
with zipfile.ZipFile(dst, "w", zipfile.ZIP_DEFLATED) as z:
    if os.path.isdir(accel):
        for f in sorted(os.listdir(accel)):
            if f.endswith(".so") or f == "bakta_fast.py":
                z.write(os.path.join(accel, f), f)
    for root, dirs, files in os.walk(os.path.join(src, "bakta")):
        dirs[:] = [d for d in dirs if d != "__pycache__"]
        for f in files:
            if f.endswith(".pyc"):
                continue
            full = os.path.join(root, f)
            z.write(full, os.path.relpath(full, src))
    z.write(os.path.join(stubs, "amrfinder"), "stubs/amrfinder")
EOF
cp "$WHEELS"/*.whl "$VENDOR/bakta/wheels/"
(cd "$VENDOR/bakta/wheels" && python3 -c "import json,glob; print(json.dumps(sorted(glob.glob('*.whl'))))") > "$VENDOR/bakta/wheels.json"
cp "$BAKTA_SRC/test/data/GCF_000008865.2.fna.gz" "$VENDOR/examples/"
# Local dev only: the database as a download mirror (tools/bakta/make-db-mirror.sh --link).
[ -d "$BUILD_ROOT/bakta-db/mirror-dev" ] && ln -sfn "$BUILD_ROOT/bakta-db/mirror-dev" "$VENDOR/bakta-db-light"
AMRDB="$BUILD_ROOT/amrfinder-db/2026-10-29.1"
if [ -f "$AMRDB/AMRProt.fa.psq" ]; then
    "$REPO/tools/bakta/make-db-mirror.sh" "$AMRDB" "$BUILD_ROOT/amrfinder-db/mirror-dev" --link > /dev/null
    ln -sfn "$BUILD_ROOT/amrfinder-db/mirror-dev" "$VENDOR/amrfinderplus-db"
fi

# Perl (WebAssembly, runs tRNAscan-SE and Snippy) and its modules
cp "$PERL_WEB"/{perl.js,perl.wasm,perl-lib.zip} "$VENDOR/perl/"

# tRNAscan-SE: its C programs and the Perl part (/opt/trnascan)
cp "$BUILD_ROOT"/dist-web/trnascan/{eufindtRNA,trnascan-1.4,covels-SE,coves-SE}.{js,wasm} \
   "$BUILD_ROOT/dist-web/trnascan/trnascan.zip" "$VENDOR/trnascan/"

# Snippy: its tools, and its Perl (/opt/snippy) with our helpers (/opt/snippy/helpers),
# and BioPerl (/opt/bioperl/lib)
cp "$BUILD_ROOT"/dist-web/snippy/{samtools,bcftools,bwa,seqtk,freebayes,vt,bgzip,tabix}.{js,wasm} "$VENDOR/snippy/"
# vcflib's vcfstreamsort and vcfuniq (freebayes-parallel's merge; build-tools.sh vcflib)
cp "$BUILD_ROOT"/dist-web/snippy/{vcfstreamsort,vcfuniq}.{js,wasm} "$VENDOR/snippy/"
python3 - "$BUILD_ROOT/src/snippy" "$REPO/tools/snippy/bin" "$BUILD_ROOT/src/bioperl/lib" "$VENDOR/snippy" <<'EOF'
import os, stat, sys, zipfile
snippy, helpers, bioperl, out = sys.argv[1:5]
def add(z, path, arc):
    info = zipfile.ZipInfo.from_file(path, arc)
    info.compress_type = zipfile.ZIP_DEFLATED
    with open(path, "rb") as fh:
        z.writestr(info, fh.read())
def add_tree(z, root, prefix, skip=()):
    for d, dirs, files in os.walk(root):
        dirs[:] = [x for x in dirs if x not in skip and not x.startswith(".")]
        for f in files:
            full = os.path.join(d, f)
            add(z, full, prefix + os.path.relpath(full, root))
with zipfile.ZipFile(os.path.join(out, "snippy.zip"), "w") as z:
    add_tree(z, os.path.join(snippy, "bin"), "bin/")
    add_tree(z, os.path.join(snippy, "perl5"), "perl5/")
    add_tree(z, os.path.join(snippy, "etc"), "etc/")
    for f in ("samclip", "any2fasta"):
        add(z, os.path.join(snippy, "binaries", "noarch", f), "binaries/noarch/" + f)
    add_tree(z, helpers, "helpers/")
with zipfile.ZipFile(os.path.join(out, "bioperl.zip"), "w") as z:
    add_tree(z, bioperl, "lib/")
EOF

# Phylogeny: snp-sites, snp-dists, FastTree, IQ-TREE 2 (snippy-core is in snippy.zip)
cp "$BUILD_ROOT"/dist-web/phylo/{snp-sites,snp-dists,FastTree,iqtree2}.{js,wasm} "$VENDOR/phylo/"
# Read QC: fastp, Filtlong, readstats, chopper, fracgather (species check), porechop
cp "$BUILD_ROOT"/dist-web/qc/{fastp,filtlong,readstats,chopper,fracgather,porechop}.{js,wasm} "$VENDOR/qc/"
# Species-check database mirror (GTDB R214 reps, from tools/qc/make-gtdb-db.py), if built:
# installed into the browser's storage from vendor/gtdb-sketches on request.
FGDB="$BUILD_ROOT/data/sourmash/gtdb-rs214-reps.k31.fgdb"
if [ -f "$FGDB" ]; then
    rm -rf "$VENDOR/gtdb-sketches"; mkdir -p "$VENDOR/gtdb-sketches"
    ln "$FGDB" "$VENDOR/gtdb-sketches/" 2>/dev/null || cp "$FGDB" "$VENDOR/gtdb-sketches/"
    printf '{"version": "GTDB R214 reps, k=31, scaled 10000", "files": [{"path": "%s", "size": %s}]}\n' \
        "$(basename "$FGDB")" "$(wc -c < "$FGDB" | tr -d ' ')" > "$VENDOR/gtdb-sketches/manifest.json"
fi
# Raven
cp "$BUILD_ROOT"/dist-web/raven/raven.{js,wasm} "$VENDOR/raven/"
# Polishing: Polypolish (WebAssembly); pypolca, click and loguru wheels for Pyodide
rm -rf "$VENDOR/polish"; mkdir -p "$VENDOR/polish/wheels"
cp "$BUILD_ROOT"/dist-web/polish/polypolish.{js,wasm} "$VENDOR/polish/"
cp "$BUILD_ROOT"/polish-wheels/*.whl "$VENDOR/polish/wheels/"
# Reference-guided assembly: minimap2 2.30 and refasm-depth (WebAssembly); the Perl
# consensus driver, RagTag and the pysam stand-in (refasm.zip); wheels for RagTag correct
rm -rf "$VENDOR/refasm"; mkdir -p "$VENDOR/refasm/wheels"
cp "$BUILD_ROOT"/dist-web/refasm/{minimap2,refasm-depth}.{js,wasm} "$BUILD_ROOT/dist-web/refasm/refasm.zip" "$VENDOR/refasm/"
cp "$BUILD_ROOT"/refasm-wheels/*.whl "$VENDOR/refasm/wheels/"

# Plasmids: MOB-suite (Python, for Pyodide), Mash, the BLAST+ programs it adds, and
# the zstd decoder for databases served as .zst (datastore.js)
for f in mash/mash.wasm mobsuite/mobsuite-py.zip blast/tblastn.wasm blast/makeblastdb.wasm zstd/zstd-stream.wasm; do
    [ -f "$BUILD_ROOT/dist-web/$f" ] || { echo "build first: dist-web/$f (TARGET=web tools/{mash,blast,zstd}/build.sh, tools/mobsuite/build.sh)" >&2; exit 1; }
done
rm -rf "$VENDOR"/{mash,mobsuite,zstd,mobsuite-db}
mkdir -p "$VENDOR/mash" "$VENDOR/mobsuite" "$VENDOR/zstd"
cp "$BUILD_ROOT"/dist-web/mash/mash.{js,wasm} "$VENDOR/mash/"
cp "$BUILD_ROOT"/dist-web/blast/{tblastn,makeblastdb}.{js,wasm} "$VENDOR/blast/"
cp "$BUILD_ROOT/dist-web/mobsuite/mobsuite-py.zip" "$VENDOR/mobsuite/"
cp "$BUILD_ROOT"/dist-web/zstd/zstd-stream.{js,wasm} "$VENDOR/zstd/"
# Local dev only: the database as a download mirror (MIRROR_MODE=--link tools/mobsuite/make-db.sh)
[ -d "$BUILD_ROOT/mobsuite-db/mirror" ] && ln -sfn "$BUILD_ROOT/mobsuite-db/mirror" "$VENDOR/mobsuite-db"
# Hybrid assembly: Unicycler (Python package, cpp_functions side module, racon,
# makeblastdb, tblastn; SPAdes from vendor/spades) and Unicycler's sample data.
U="$BUILD_ROOT/dist-web/unicycler"
if [ -f "$U/racon.wasm" ] && [ -f "$U/cpp_functions.so" ]; then
    rm -rf "$VENDOR/unicycler"; mkdir -p "$VENDOR/unicycler/examples"
    cp "$U"/{racon,makeblastdb,tblastn}.{js,wasm} "$U"/cpp_functions.so "$U"/unicycler-py.zip "$VENDOR/unicycler/"
    cp "$BUILD_ROOT"/src/unicycler/unicycler-src/sample_data/{short_reads_1,short_reads_2,long_reads_low_depth}.fastq.gz \
        "$VENDOR/unicycler/examples/"
else
    echo "skipping Unicycler (build: TARGET=web tools/unicycler/build.sh)" >&2
fi
# CPAN modules ABRicate needs (built by tools/typing/build.sh). mlst and its PubMLST
# database are not shipped: PubMLST data from 2025 on may not be redistributed.
cp "$BUILD_ROOT"/dist-web/typing/perl-extra.zip "$VENDOR/typing/"
# AMR and virulence: abricate (Perl, its BLAST databases, Path::Tiny); AMRFinderPlus is above
cp "$BUILD_ROOT"/dist-web/amr/{abricate,perl-extra}.zip "$VENDOR/amr/"
# Assembly quality: CheckM's tools and its Python (+ DendroPy); its data as a local
# dev mirror (tools/checkm/make-db.sh, then make-db-mirror.sh --link)
cp "$BUILD_ROOT"/dist-web/checkm/{prodigal,hmmsearch,hmmfetch,hmmalign,pplacer,guppy}.{js,wasm} \
   "$BUILD_ROOT/dist-web/checkm/checkm-py.zip" "$VENDOR/checkm/"
if [ -f "$BUILD_ROOT/checkm-db/hmms/checkm.hmm" ]; then
    "$REPO/tools/bakta/make-db-mirror.sh" "$BUILD_ROOT/checkm-db" "$BUILD_ROOT/checkm-db-mirror-dev" --link > /dev/null
    ln -sfn "$BUILD_ROOT/checkm-db-mirror-dev" "$VENDOR/checkm/db"
fi

P="$REPO/node_modules/pyodide"
cp "$P"/{pyodide.mjs,pyodide.asm.mjs,pyodide.asm.wasm,python_stdlib.zip,pyodide-lock.json} "$VENDOR/pyodide/"

# Pyodide's own packages the drivers load (and their dependencies, per the lock
# file), served from this site: npm's pyodide has only the core. Downloaded once
# from Pyodide's release CDN into the build cache and checked against the lock.
python3 - "$P/pyodide-lock.json" "$BUILD_ROOT/pyodide-packages" "$VENDOR/pyodide" \
    pyrodigal biopython matplotlib pandas numpy pyyaml requests \
    networkx scipy joblib tqdm simplejson <<'EOF'
import hashlib, json, os, shutil, sys, urllib.request
lock_path, cache, dest, *want = sys.argv[1:]
lock = json.load(open(lock_path))
pkgs, version = lock["packages"], json.load(open(os.path.join(os.path.dirname(lock_path), "package.json")))["version"]
seen, order = set(), []
def visit(n):
    n = n.lower()
    if n not in seen:
        seen.add(n)
        for d in pkgs[n].get("depends", []):
            visit(d)
        order.append(n)
for w in want:
    visit(w)
os.makedirs(cache, exist_ok=True)
for n in order:
    f, sha = pkgs[n]["file_name"], pkgs[n]["sha256"]
    path = os.path.join(cache, f)
    if not os.path.exists(path) or hashlib.sha256(open(path, "rb").read()).hexdigest() != sha:
        urllib.request.urlretrieve(f"https://cdn.jsdelivr.net/pyodide/v{version}/full/{f}", path)
        if hashlib.sha256(open(path, "rb").read()).hexdigest() != sha:
            sys.exit(f"checksum mismatch: {f}")
    shutil.copy(path, os.path.join(dest, f))
print(f"pyodide packages: {len(order)}")
EOF

cp "$DIST/flye/tests/data/ecoli_500kb_reads.fastq.gz" "$VENDOR/examples/"

du -sh "$VENDOR"/*

# Genome browser tools: Primer3 (primer3_core 2.6.1) for primer design (web/vendor/primer3)
if [ -f "$BUILD_ROOT/dist-web/primer3/primer3_core.wasm" ]; then
    mkdir -p "$VENDOR/primer3"
    cp "$BUILD_ROOT"/dist-web/primer3/primer3_core.{js,wasm} "$BUILD_ROOT/dist-web/primer3/LICENSE" "$VENDOR/primer3/"
else
    echo "skipping Primer3 (build: TARGET=web tools/primer3/build.sh)" >&2
fi

# Multiple sequence alignment: MAFFT 7.526's programs (web/js/lib/mafft.js starts them
# as the `mafft` script would) (web/vendor/mafft)
if [ -f "$BUILD_ROOT/dist-web/mafft/tbfast.wasm" ]; then
    rm -rf "$VENDOR/mafft"; mkdir -p "$VENDOR/mafft"
    cp "$BUILD_ROOT"/dist-web/mafft/{countlen,f2cl,makedirectionlist,setdirection,disttbfast,tbfast,dvtditr,dndpre,pairlocalalign,addsingle}.{js,wasm} \
        "$BUILD_ROOT/dist-web/mafft/LICENSE" "$VENDOR/mafft/"
else
    echo "skipping MAFFT (build: TARGET=web tools/mafft/build.sh)" >&2
fi

# Pan-genome: Panaroo (Python, for Pyodide; networkx, scipy, joblib, tqdm and simplejson
# are Pyodide's own, above), CD-HIT, and the edlib and intbitset wheels built for
# Pyodide; wheels.json names the wheels of this build (web/vendor/panaroo)
PAN="$BUILD_ROOT/dist-web/panaroo"
if [ -f "$PAN/cd-hit.wasm" ] && [ -f "$PAN/panaroo-py.zip" ]; then
    mkdir -p "$VENDOR/panaroo"
    cp "$PAN"/{cd-hit,cd-hit-est}.{js,wasm} "$PAN/panaroo-py.zip" "$PAN"/{edlib,intbitset}-*.whl "$VENDOR/panaroo/"
    (cd "$PAN" && python3 -c "import json,glob; print(json.dumps(sorted(glob.glob('*.whl'))))") > "$VENDOR/panaroo/wheels.json"
else
    echo "skipping Panaroo (build: TARGET=web tools/panaroo/build.sh)" >&2
fi

# Python bytecode made ahead of time (tools/web/pyc-pack.mjs), so that a Python in
# the browser does not compile every module it imports at every start (Pyodide
# writes no bytecode cache): .pyc beside each .py in python_stdlib.zip, and one
# pack per Python driver, X.pyc.pack beside its X.zip, with only that driver's
# modules and what they import (web/js/engine/pyc-packs.js mounts it). Checked-hash
# .pyc: Python uses one only while its source is unchanged, so results are the same.
# (SPAdes and Unicycler: not packed yet. Flye and Bakta: none, see below.)
PYC=(node "$REPO/tools/web/pyc-pack.mjs")
"${PYC[@]}" stdlib "$VENDOR/pyodide"
pyc_pack() { # zip extract-dir [pyc-pack.mjs options...]: X.pyc.pack beside X.zip
    local zip="$1" dir="$2"; shift 2
    [ -f "$zip" ] || return 0
    "${PYC[@]}" tree "$VENDOR/pyodide" "${zip%.zip}.pyc.pack" --zip "$zip=$dir" --import-zips "$@" 2>/dev/null
}
pyc_wheels() { # array-name folder wheels.json: the array gets --wheel arguments for the wheels it names
    local w; eval "$1=()"
    for w in $(python3 -c 'import json, sys; print(" ".join(json.load(open(sys.argv[1]))))' "$3"); do
        eval "$1+=(--wheel \"\$2/$w\")"
    done
}
# Flye: no pack (start-up gain 1.4 s of 62 s; its small-set runs with the pack gave
# the 85,297 bp contig 3 times in 4, without it 85,304 every time: not proven to be
# the pack, but not kept while in doubt).
rm -f "$VENDOR/flye/flye-py.pyc.pack"
pyc_pack "$VENDOR/checkm/checkm-py.zip" /opt/checkm --packages numpy
pyc_pack "$VENDOR/mobsuite/mobsuite-py.zip" /opt/mobsuite --packages pandas,biopython,numpy,six,python-dateutil,pytz
# Bakta: no pack (22 MB; its run's peak went 3.83 -> 3.95 GB with it, in the
# protein search after its first parallel stage, for no time gained).
rm -f "$VENDOR/bakta/bakta-py.pyc.pack"
if [ -f "$VENDOR/panaroo/wheels.json" ]; then
    NX=$(python3 -c 'import json, sys; print(json.load(open(sys.argv[1]))["packages"]["networkx"]["file_name"])' "$VENDOR/pyodide/pyodide-lock.json")
    pyc_wheels PW "$VENDOR/panaroo" "$VENDOR/panaroo/wheels.json"
    pyc_pack "$VENDOR/panaroo/panaroo-py.zip" /opt/panaroo --packages scipy,joblib,tqdm,biopython,numpy,simplejson \
        --wheel "$VENDOR/pyodide/$NX" "${PW[@]}"
fi
