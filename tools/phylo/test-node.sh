#!/usr/bin/env bash
#
# Validate the phylogeny tools on WebAssembly: snippy-core (unmodified Perl, in the
# WebAssembly Perl, starting WebAssembly any2fasta/samtools/snp-sites), then
# snp-dists and FastTree, against the native builds of the same sources on the
# same Snippy output folders. Every output is compared byte for byte.
#
# Then IQ-TREE 2, with a fixed seed, on the core alignment (GTR+G with the
# constant-site counts of snp-sites -C as -fconst; GTR+G+ASC; ModelFinder with 1000
# ultrafast bootstraps) and on IQ-TREE's own example alignment (17 taxa, 1998
# sites; ModelFinder with 1000 ultrafast bootstraps), three ways:
#   wasm     the WebAssembly build in Node
#   native   the native build
#   musl     the native build linked with musl's exp, log, pow, sin and cos, the C
#            library of the WebAssembly build (iqtree2-musl-libm, tools/phylo/build.sh)
# One thread: wasm and musl must give the same tree, consensus tree, report and log
# (apart from the host, command, date and timing lines). wasm and native must give
# the same topology and a log-likelihood within 0.01; where their files differ it
# is by the C library's rounding of exp, log and pow (macOS's against musl's), which
# the musl run shows.
# $THREADS threads: the same topology and a log-likelihood within 0.01. IQ-TREE
# hands site patterns to its threads as they become free (OpenMP schedule(dynamic))
# and adds each thread's sum, so the last digits change from run to run, between
# two native runs as well.
# The trees are read with the app's parser (web/js/lib/tree.js).
#
# Usage: tools/phylo/test-node.sh <ref.fa> <snippy-dir | assembly.fasta>...
# (THREADS=n, default 4). An assembly is mapped with native Snippy first. The repo's
# test genomes:
#   D=web/vendor/test-data/phylo; tools/phylo/test-node.sh $D/ref_MG1655.fasta $D/[A-F].fasta
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUILD_ROOT="${BUILD_ROOT:-$HOME/.cache/bioinfo-universal}"
THREADS="${THREADS:-4}"
REF="$(cd "$(dirname "$1")" && pwd)/$(basename "$1")"; shift
SNIPPY="$BUILD_ROOT/src/snippy"
BIOPERL="$BUILD_ROOT/src/bioperl/lib"
PERL="$BUILD_ROOT/build-perl"
V="${WASM_VARIANT:+-$WASM_VARIANT}"   # test a variant build (toolchain.sh WASM_VARIANT)
WORK="$BUILD_ROOT/test-phylo-node$V"
NATIVE_PATH="$BUILD_ROOT/native/snippy-tools:$BUILD_ROOT/native/phylo"

rm -rf "$WORK"; mkdir -p "$WORK/bin" "$WORK/stubs" "$WORK/native" "$WORK/wasm"
wrap() { # name js [node args]
    cat > "$WORK/bin/$1" <<EOF
#!/bin/sh
tmp=\$(mktemp -d)
if [ -t 0 ]; then : > "\$tmp/in"; else cat > "\$tmp/in"; fi
node ${3:-} "$2" "\$@" < "\$tmp/in" > "\$tmp/out"
rc=\$?
cat "\$tmp/out"; rm -rf "\$tmp"; exit \$rc
EOF
    chmod +x "$WORK/bin/$1"
}
wrap samtools "$BUILD_ROOT/dist-node/snippy$V/samtools.js"
for t in snp-sites snp-dists FastTree iqtree2; do wrap "$t" "$BUILD_ROOT/dist-node/phylo$V/$t.js"; done
cat > "$WORK/bin/perl" <<EOF
#!/bin/sh
tmp=\$(mktemp -d)
if [ -t 0 ]; then : > "\$tmp/in"; else cat > "\$tmp/in"; fi
node --stack-size=8000 "$PERL/perl.js" -I"$PERL/lib" -I"$BIOPERL" "\$@" < "\$tmp/in" > "\$tmp/out"
rc=\$?
cat "\$tmp/out"; rm -rf "\$tmp"; exit \$rc
EOF
chmod +x "$WORK/bin/perl"
# snippy-core checks these exist; they are used only by --mask auto
for s in minimap2 bedtools; do printf '#!/bin/sh\necho "%s: not available" >&2; exit 1\n' $s > "$WORK/stubs/$s"; chmod +x "$WORK/stubs/$s"; done

dirs=()
for d in "$@"; do
    if [ -d "$d" ]; then dirs+=("$(cd "$d" && pwd)"); continue; fi
    # an assembly: native Snippy (both sides then read the same folder)
    name="$(basename "${d%.*}")"; mkdir -p "$WORK/snippy"
    (PATH="$HERE/../snippy/bin:$BUILD_ROOT/native/snippy-tools:$SNIPPY/bin:$SNIPPY/binaries/noarch:$PATH" PERL5LIB="$BIOPERL" \
        "$SNIPPY/bin/snippy" --cpus "$THREADS" --outdir "$WORK/snippy/$name" --prefix snps --ref "$REF" --ctgs "$d" \
        > "$WORK/snippy/$name.log" 2>&1) || { tail -20 "$WORK/snippy/$name.log"; exit 1; }
    echo "[test] snippy: $name"
    dirs+=("$WORK/snippy/$name")
done
run() { # side PATH-prefix perl
    local start; start=$(date +%s)
    (cd "$WORK/$1" && export PATH="$2:$SNIPPY/bin:$SNIPPY/binaries/noarch:$WORK/stubs:$PATH" PERL5LIB="$BIOPERL" \
        && "$3" "$SNIPPY/bin/snippy-core" --ref "$REF" --prefix core "${dirs[@]}" > core.log 2>&1 \
        && snp-dists core.aln > dists.tsv 2> dists.log \
        && snp-dists -a -j "$THREADS" core.full.aln > dists.full.tsv 2>> dists.log \
        && OMP_NUM_THREADS="$THREADS" FastTree -nt -gtr core.aln > core.nwk 2> fasttree.log) \
        || { tail -20 "$WORK/$1"/*.log; exit 1; }
    echo "[test] $1: $(( $(date +%s) - start )) s"
}
run native "$NATIVE_PATH" perl
run wasm "$WORK/bin" "$WORK/bin/perl"

for f in core.aln core.full.aln core.tab core.txt core.vcf core.ref.fa dists.tsv dists.full.tsv core.nwk; do
    if cmp -s "$WORK/native/$f" "$WORK/wasm/$f"; then echo "[test] $f identical"
    else echo "[test] $f DIFFERS"; diff "$WORK/native/$f" "$WORK/wasm/$f" | head -6 || true; fi
done
cat "$WORK/wasm/core.nwk"

# --- IQ-TREE 2 -------------------------------------------------------------------
fail=0
EXAMPLE="$BUILD_ROOT/src/phylo/iqtree/example/example.phy"
sides=(native wasm)
if [ -x "$BUILD_ROOT/native/phylo/iqtree2-musl-libm" ]; then
    sides=(native musl wasm)
    mkdir -p "$WORK/musl" "$WORK/muslbin"
    ln -s "$BUILD_ROOT/native/phylo/iqtree2-musl-libm" "$WORK/muslbin/iqtree2"
    cp "$WORK/native/core.aln" "$WORK/native/core.full.aln" "$WORK/musl/"
else
    echo "[test] no iqtree2-musl-libm (TARGET=native tools/phylo/build.sh iqtree, with emcc on PATH): wasm is compared with native only"
fi
iq() { # side PATH-prefix
    local start; start=$(date +%s)
    (cd "$WORK/$1" && export PATH="$2:$PATH" && consts="$(snp-sites -C core.full.aln)" && echo "$consts" > iq.consts \
        && iqtree2 -s core.aln -m GTR+G -fconst "$consts" -seed 1 -T 1 --prefix iq.fconst > /dev/null 2> iq.err \
        && iqtree2 -s core.aln -m GTR+G+ASC -seed 1 -T 1 --prefix iq.asc > /dev/null 2>> iq.err \
        && iqtree2 -s core.aln -m MFP -fconst "$consts" -B 1000 -seed 1 -T 1 --prefix iq.mfp > /dev/null 2>> iq.err \
        && iqtree2 -s core.aln -m GTR+G -fconst "$consts" -seed 1 -T "$THREADS" --prefix iq.threads > /dev/null 2>> iq.err \
        && cp "$EXAMPLE" example.phy \
        && iqtree2 -s example.phy -m MFP -B 1000 -seed 1 -T 1 --prefix iq.example > /dev/null 2>> iq.err) \
        || { tail -20 "$WORK/$1"/iq.err "$WORK/$1"/iq.*.log; exit 1; }
    echo "[test] iqtree $1: $(( $(date +%s) - start )) s"
}
for side in "${sides[@]}"; do
    case $side in
        native) iq native "$NATIVE_PATH" ;;
        musl) iq musl "$WORK/muslbin:$NATIVE_PATH" ;;
        wasm) iq wasm "$WORK/bin" ;;
    esac
done
# host, command line, date and timings differ by nature
plain() { grep -v -E '^(Host|Command|Time|Kernel|Date and Time|IQ-TREE multicore version)|sec|[Tt]ime' "$1"; }
FILES=(iq.consts)
for k in fconst asc mfp example; do
    FILES+=("iq.$k.treefile" "iq.$k.iqtree" "iq.$k.log")
    case $k in mfp|example) FILES+=("iq.$k.contree") ;; esac
done
for side in "${sides[@]}"; do
    [ "$side" = wasm ] && continue
    differ=()
    for f in "${FILES[@]}"; do cmp -s <(plain "$WORK/$side/$f") <(plain "$WORK/wasm/$f") || differ+=("$f"); done
    if [ ${#differ[@]} = 0 ]; then
        echo "[test] WebAssembly vs $side, one thread: all ${#FILES[@]} files identical (trees, consensus trees, reports and logs without their host, date and timing lines)"
    elif [ "$side" = musl ]; then
        echo "[test] WebAssembly vs musl DIFFERS: ${differ[*]}"; fail=1
        diff <(plain "$WORK/musl/${differ[0]}") <(plain "$WORK/wasm/${differ[0]}") | head -6 || true
    else
        echo "[test] WebAssembly vs native: differ in digits (the C library's exp, log and pow; see the musl run): ${differ[*]}"
    fi
done
for k in fconst asc mfp example threads; do
    for side in "${sides[@]}"; do
        printf '[test] iq.%s %s: %s; %s\n' "$k" "$side" \
            "$(grep -h 'BEST SCORE FOUND' "$WORK/$side/iq.$k.log")" "$(grep -h 'Best-fit model' "$WORK/$side/iq.$k.log" || echo "model as given")"
    done
done
# topologies and log-likelihoods, and the app's Newick parser on every tree
node --input-type=module - "$HERE/../../web/js/lib/tree.js" "$WORK" <<'JS' || fail=1
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
const [lib, work] = process.argv.slice(2);
const { parseNewick, leaves } = await import(pathToFileURL(lib).href);
const read = (side, f) => readFileSync(`${work}/${side}/${f}`, "utf8");
/** A tree's splits: the tip sets below its inner branches (the side without the first tip). */
function splits(tree) {
  const all = leaves(tree).map((l) => l.name).sort();
  const out = new Set();
  (function walk(n) {
    for (const c of n.children) walk(c);
    if (!n.children.length || n === tree) return;
    let tips = leaves(n).map((l) => l.name).sort();
    if (tips.includes(all[0])) tips = all.filter((t) => !tips.includes(t));
    if (tips.length > 1 && tips.length < all.length - 1) out.add(tips.join(","));
  })(tree);
  return out;
}
const supports = (tree) => { const v = []; (function w(n) { if (n.support != null) v.push(n.support); n.children.forEach(w); })(tree); return v; };
const score = (side, k) => Number(/BEST SCORE FOUND : (\S+)/.exec(read(side, `iq.${k}.log`))[1]);
const eq = (x, y) => x.size === y.size && [...x].every((s) => y.has(s));
let bad = 0;
for (const f of ["iq.fconst.treefile", "iq.asc.treefile", "iq.mfp.treefile", "iq.mfp.contree", "iq.threads.treefile", "iq.example.treefile", "core.nwk"]) {
  const t = parseNewick(read("wasm", f));
  console.log(`[test] parseNewick ${f}: ${leaves(t).length} tips, ${splits(t).size} inner splits, support values: ${supports(t).join(" ") || "none"}`);
}
for (const [f, n] of [["iq.mfp.treefile", 4], ["iq.example.treefile", 14]]) {
  if (supports(parseNewick(read("wasm", f))).length !== n) { console.log(`[test] ${f}: bootstrap support values LOST in parsing`); bad = 1; }
}
for (const k of ["fconst", "asc", "mfp", "example", "threads"]) {
  const a = splits(parseNewick(read("native", `iq.${k}.treefile`))), b = splits(parseNewick(read("wasm", `iq.${k}.treefile`)));
  const d = Math.abs(score("native", k) - score("wasm", k));
  const ok = eq(a, b) && d <= 0.01;
  console.log(`[test] iq.${k} native vs WebAssembly: topology ${eq(a, b) ? "the same" : "DIFFERS"}, log-likelihood difference ${d.toFixed(3)}${ok ? "" : "  FAILED"}`);
  if (!ok) bad = 1;
}
const one = splits(parseNewick(read("wasm", "iq.fconst.treefile")));
if (!eq(splits(parseNewick(read("wasm", "iq.threads.treefile"))), one)) { console.log("[test] iq.threads: topology differs from the one-thread run"); bad = 1; }
console.log(`[test] IQ-TREE (GTR+G, -fconst) vs FastTree topology: ${eq(one, splits(parseNewick(read("wasm", "core.nwk")))) ? "the same" : "different"}`);
process.exit(bad);
JS
cat "$WORK/wasm/iq.mfp.treefile"
if [ "$fail" = 0 ]; then echo "[test] IQ-TREE: native and WebAssembly agree"; else echo "[test] IQ-TREE: FAILED"; exit 1; fi
