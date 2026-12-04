#!/usr/bin/env bash
#
# Check web/js/lib/quast.js against QUAST 5.2.0 (reference-free metrics): QUAST's
# report.tsv and the module's must be the same bytes.
#
# Assemblies: real SPAdes (contigs, scaffolds), Flye and Raven assemblies of E. coli
# K-12 when present, plus a generated one with QUAST's edge cases (lower case,
# IUPAC codes, N runs, contigs under 500 bp, a duplicated name, CRLF line ends).
#
# Usage: tools/checkm/test-quast.sh [assembly.fasta ...]
#   needs: QUAST in $BUILD_ROOT/quast-venv (python3.13 -m venv; pip install setuptools quast)
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
BUILD_ROOT="${BUILD_ROOT:-$HOME/.cache/bioinfo-universal}"
WORK="$BUILD_ROOT/test-quast"
QUAST="$BUILD_ROOT/quast-venv/bin/quast.py"
[ -x "$QUAST" ] || { /opt/homebrew/bin/python3.13 -m venv "$BUILD_ROOT/quast-venv";
    "$BUILD_ROOT/quast-venv/bin/pip" install -q setuptools quast==5.2.0; }

rm -rf "$WORK"; mkdir -p "$WORK/in"
ASM=("$@")
if [ ${#ASM[@]} -eq 0 ]; then
    for f in spades-real-native/contigs.fasta:spades_contigs spades-real-native/scaffolds.fasta:spades_scaffolds \
             real-native/assembly.fasta:flye test-raven/native.fasta:raven; do
        [ -f "$BUILD_ROOT/${f%%:*}" ] && cp "$BUILD_ROOT/${f%%:*}" "$WORK/in/${f##*:}.fasta"
    done
else
    for f in "${ASM[@]}"; do cp "$f" "$WORK/in/"; done
fi
python3 - "$WORK/in/edge_cases.fasta" <<'EOF'
import random, sys
random.seed(7)
def seq(n, alphabet="ACGT"):
    return "".join(random.choice(alphabet) for _ in range(n))
recs = [("ctg1 some description", seq(120000)),
        ("ctg2", seq(30000).lower() + "N" * 500 + seq(20000)),
        ("ctg3", seq(6000) + "RYKMSWBDHV" + seq(4000)),
        ("short1", seq(499)), ("short2", seq(120)),
        ("ctg2", seq(52000)),                      # duplicate name
        ("ctg4", seq(800, "GC") + seq(700, "AT")),
        ("ctg5", "N" * 600 + seq(1000))]
with open(sys.argv[1], "w", newline="") as f:
    for name, s in recs:
        f.write(">" + name + "\r\n")
        for i in range(0, len(s), 61):
            f.write(s[i:i + 61] + "\r\n")
EOF

(cd "$WORK" && "$QUAST" -o quast -t 1 in/*.fasta > quast.log 2>&1) || { tail -20 "$WORK/quast.log"; exit 1; }
node --input-type=module - "$REPO/web/js/lib/quast.js" "$WORK"/in/*.fasta > "$WORK/module.tsv" <<'EOF'
import { readFileSync } from "node:fs";
import path from "node:path";
const [mod, ...files] = process.argv.slice(2);
const { quastBasic, quastReportTsv, quastLabel } = await import(mod);
const t0 = performance.now();
const results = files.map((f) => quastBasic(readFileSync(f, "utf8"), { label: quastLabel(path.basename(f)) }));
process.stdout.write(quastReportTsv(results));
console.error(`[test] module: ${files.length} assemblies in ${((performance.now() - t0) / 1000).toFixed(2)} s`);
EOF
if cmp "$WORK/quast/report.tsv" "$WORK/module.tsv"; then
    echo "[test] report.tsv identical to QUAST's ($(head -1 "$WORK/module.tsv" | cut -f2- | tr '\t' ' '))"
else
    diff "$WORK/quast/report.tsv" "$WORK/module.tsv"; exit 1
fi
