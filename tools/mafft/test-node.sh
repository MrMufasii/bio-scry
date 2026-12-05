#!/usr/bin/env bash
#
# Validate MAFFT on WebAssembly against the native build of the same source.
# Every case is run three ways:
#
#   native   upstream's `mafft` script with the native programs (the reference)
#   script   the same script with the Node WebAssembly programs
#            (checks the programs)
#   driver   web/js/lib/mafft.js, the page's stand-in for the script, with the
#            Node WebAssembly programs (checks the driver)
#
# and three things are compared: the alignments native/script and native/driver,
# byte for byte, and the list of programs started with their arguments,
# native/driver, line by line.
#
# Inputs: MAFFT's own protein and RNA samples, and DNA made here with a fixed seed
# (a 1.4 kb gene evolved along a tree, with indels, 16 sequences; the same with some
# reverse-complemented; 120 sequences of 1.5 kb; Sanger-like reads of the reference,
# both strands, 2 % errors).
# Further FASTA files given as arguments are run through every strategy too.
#
# Refinement (FFT-NS-i, L/G/E-INS-i) is compared on one thread (--threadit 0, what
# the driver passes by default): on several threads MAFFT's refinement is not
# reproducible, natively either, which the last lines of this test show.
#
# Usage: tools/mafft/test-node.sh [extra.fasta ...]   (THREADS=n, default 4)
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUILD_ROOT="${BUILD_ROOT:-$HOME/.cache/bioinfo-universal}"
THREADS="${THREADS:-4}"
V="${WASM_VARIANT:+-$WASM_VARIANT}"
NATIVE="$BUILD_ROOT/native/mafft"
DIST="$BUILD_ROOT/dist-node/mafft$V"
SAMPLES="$BUILD_ROOT/src/mafft/mafft-src/test"
WORK="$BUILD_ROOT/test-mafft-node$V"
DRIVER="$HERE/driver-node.mjs"
[ -x "$NATIVE/mafft" ] || { echo "build first: tools/mafft/build.sh" >&2; exit 1; }
[ -f "$DIST/tbfast.wasm" ] || { echo "build first: TARGET=node tools/mafft/build.sh" >&2; exit 1; }

rm -rf "$WORK"; mkdir -p "$WORK/traced" "$WORK/wasm" "$WORK/data" "$WORK/out"
PROGS="countlen f2cl makedirectionlist setdirection disttbfast tbfast dvtditr dndpre pairlocalalign addsingle"
for p in $PROGS; do
    printf '#!/bin/sh\n[ -n "$MAFFT_TRACE" ] && echo "%s${*:+ $*}" >> "$MAFFT_TRACE"\nexec "%s/libexec/%s" "$@"\n' "$p" "$NATIVE" "$p" > "$WORK/traced/$p"
    printf '#!/bin/sh\nexec node "%s/%s.js" "$@"\n' "$DIST" "$p" > "$WORK/wasm/$p"
done
# the script's version check (`version` is not built for WebAssembly)
cp "$NATIVE/libexec/version" "$WORK/traced/version"; cp "$NATIVE/libexec/version" "$WORK/wasm/version"
chmod +x "$WORK"/traced/* "$WORK"/wasm/*

python3 - "$WORK/data" "$SAMPLES/sample" <<'PY'
import random, sys
out, sample = sys.argv[1:3]
rnd = random.Random(7526)
def mutate(s, subs, indels):
    s = list(s)
    for _ in range(subs):
        i = rnd.randrange(len(s)); s[i] = rnd.choice("ACGT")
    for _ in range(indels):
        i = rnd.randrange(len(s)); n = rnd.randint(1, 12)
        if rnd.random() < 0.5: del s[i:i + n]
        else: s[i:i] = [rnd.choice("ACGT") for _ in range(n)]
    return "".join(s)
def rc(s): return s[::-1].translate(str.maketrans("ACGT", "TGCA"))
def write(name, recs, width=70):
    with open(f"{out}/{name}", "w") as fh:
        for n, s in recs:
            fh.write(f">{n}\n")
            for i in range(0, len(s), width): fh.write(s[i:i + width] + "\n")
root = "".join(rnd.choice("ACGT") for _ in range(1400))
# a tree: 4 clades of 4, each sequence a few percent from its clade's ancestor
dna = []
for c in range(4):
    anc = mutate(root, 90, 4)
    for k in range(4):
        dna.append((f"gene_c{c + 1}_{k + 1} clade {c + 1}", mutate(anc, 35, 2)))
write("dna.fa", dna)
write("dna-rc.fa", [(n, rc(s) if i % 3 == 1 else s) for i, (n, s) in enumerate(dna)])
write("dna-first.fa", dna[:10]); write("dna-rest.fa", dna[10:])
# Sanger-like reads of the first sequence: 450-800 bases, both strands, 2 % errors
ref = dna[0][1]
reads = []
for i in range(12):
    n = rnd.randint(450, 800); a = rnd.randrange(0, len(ref) - n)
    r = mutate(ref[a:a + n], n // 50, 1)
    reads.append((f"read{i + 1}_{'rev' if i % 2 else 'fwd'}", rc(r) if i % 2 else r))
write("reads.fa", reads)
write("reads-fwd.fa", [(n, rc(s) if n.endswith("rev") else s) for n, s in reads])
write("ref.fa", [dna[0]])
# a larger DNA set: 120 sequences of 1.5 kb in 12 clades
root2 = "".join(rnd.choice("ACGT") for _ in range(1500))
big = []
for c in range(12):
    anc = mutate(root2, 120, 5)
    for k in range(10):
        big.append((f"big_c{c + 1}_{k + 1}", mutate(anc, 40, 2)))
write("dna120.fa", big)
# protein: MAFFT's sample (36 sequences), split for --add; fragments of it
recs, name = [], None
for line in open(sample):
    line = line.rstrip()
    if line.startswith(">"): name = line[1:]; recs.append([name, ""])
    elif name is not None: recs[-1][1] += line
write("prot.fa", recs, 60)
write("prot-first.fa", recs[:24], 60); write("prot-rest.fa", recs[24:], 60)
write("prot-frag.fa", [(f"frag{i + 1}", s[len(s) // 4: len(s) // 4 + 120]) for i, (n, s) in enumerate(recs[24:30])], 60)
PY
cp "$SAMPLES/samplerna" "$WORK/data/rna.fa"

pass=0; fail=0
# case <label> <options json> <input> [add file]
case_() {
    local label="$1" json="$2" input="$3" add="${4:-}"
    local o="$WORK/out/$label"; mkdir -p "$o"
    local cli=(); while IFS= read -r a; do cli+=("$a"); done < <(node "$DRIVER" cli "$json" $add)
    : > "$o/native.trace"; : > "$o/driver.trace"
    MAFFT_BINARIES="$WORK/traced" MAFFT_TRACE="$o/native.trace" "$NATIVE/mafft" "${cli[@]}" "$input" > "$o/native.fa" 2> "$o/native.log"; local rn=$?
    MAFFT_BINARIES="$WORK/wasm" "$NATIVE/mafft" "${cli[@]}" "$input" > "$o/script.fa" 2> "$o/script.log"; local rs=$?
    # shellcheck disable=SC2086
    MAFFT_TRACE="$o/driver.trace" node "$DRIVER" run "$DIST" "$json" "$input" $add > "$o/driver.fa" 2> "$o/driver.log"; local rd=$?
    local res="" ok=1
    [ $rn -eq 0 ] && [ -s "$o/native.fa" ] || { res="native FAILED ($rn); "; ok=0; }
    cmp -s "$o/native.fa" "$o/script.fa" && [ $rs -eq 0 ] && res+="script identical, " || { res+="script DIFFERS, "; ok=0; }
    cmp -s "$o/native.fa" "$o/driver.fa" && [ $rd -eq 0 ] && res+="driver identical, " || { res+="driver DIFFERS, "; ok=0; }
    # (the script's word splitting leaves single spaces; so does the driver)
    cmp -s "$o/native.trace" "$o/driver.trace" && res+="commands identical" || { res+="commands DIFFER"; ok=0; }
    if [ $ok -eq 1 ]; then pass=$((pass + 1)); else fail=$((fail + 1)); fi
    printf '[test] %-34s %s  (%s seqs, %s columns; %s programs; mafft %s)\n' "$label" "$res" \
        "$(grep -c '^>' "$o/native.fa")" "$(awk '/^>/{n++; next} n==1{l+=length($0)} END{print l+0}' "$o/native.fa")" \
        "$(wc -l < "$o/native.trace" | tr -d ' ')" "${cli[*]}"
    [ $ok -eq 1 ] || { diff "$o/native.trace" "$o/driver.trace" | head -6; tail -3 "$o/driver.log"; }
}

D="$WORK/data"
for set in dna prot rna; do
    for st in auto fftns1 fftns2 fftnsi linsi ginsi einsi; do
        case_ "$set-$st" "{\"strategy\":\"$st\",\"threads\":0}" "$D/$set.fa"
        case_ "$set-$st-t$THREADS" "{\"strategy\":\"$st\",\"threads\":$THREADS}" "$D/$set.fa"
    done
done
for f in "$@"; do
    b="$(basename "$f")"; b="${b%.*}"
    for st in auto fftns2 linsi ginsi; do case_ "$b-$st-t$THREADS" "{\"strategy\":\"$st\",\"threads\":$THREADS}" "$f"; done
done
# 120 sequences (--auto takes FFT-NS-i here)
for st in auto fftns2 linsi; do case_ "dna120-$st-t$THREADS" "{\"strategy\":\"$st\",\"threads\":$THREADS}" "$D/dna120.fa"; done
# gap penalties, sequence type
case_ dna-fftns2-op-ep '{"strategy":"fftns2","threads":0,"op":2.4,"ep":0.123}' "$D/dna.fa"
case_ prot-linsi-op-ep '{"strategy":"linsi","threads":0,"op":"3","ep":"0.5"}' "$D/prot.fa"
case_ prot-ginsi-op-ep "{\"strategy\":\"ginsi\",\"threads\":$THREADS,\"op\":1.0,\"ep\":0.2}" "$D/prot.fa"
case_ dna-auto-nuc "{\"strategy\":\"auto\",\"threads\":$THREADS,\"seqType\":\"dna\"}" "$D/dna.fa"
case_ prot-fftns2-amino "{\"strategy\":\"fftns2\",\"threads\":$THREADS,\"seqType\":\"protein\"}" "$D/prot.fa"
# --adjustdirection (some sequences reverse-complemented)
for st in auto fftns2 linsi ginsi; do
    case_ "dnarc-$st-adjust" "{\"strategy\":\"$st\",\"threads\":$THREADS,\"adjustDirection\":true}" "$D/dna-rc.fa"
done
case_ dnarc-fftns2-adjust-accurately '{"strategy":"fftns2","threads":0,"adjustDirection":"accurately"}' "$D/dna-rc.fa"
# --add to an existing alignment (made natively with L-INS-i), with and without --keeplength
"$NATIVE/mafft" --localpair --maxiterate 1000 "$D/dna-first.fa" > "$D/dna-first.aln" 2> /dev/null
"$NATIVE/mafft" --localpair --maxiterate 1000 "$D/prot-first.fa" > "$D/prot-first.aln" 2> /dev/null
"$NATIVE/mafft" --retree 2 "$D/dna.fa" > "$D/dna.aln" 2> /dev/null
for set in dna prot; do
    for st in auto fftns2 linsi ginsi; do
        case_ "$set-$st-add" "{\"strategy\":\"$st\",\"threads\":$THREADS,\"add\":{\"mode\":\"add\"}}" "$D/$set-first.aln" "$D/$set-rest.fa"
        case_ "$set-$st-add-keeplength" "{\"strategy\":\"$st\",\"threads\":$THREADS,\"keepLength\":true,\"add\":{\"mode\":\"add\"}}" "$D/$set-first.aln" "$D/$set-rest.fa"
    done
done
# --addfragments: reads against a reference sequence and against an alignment
for st in auto fftns2 linsi; do
    case_ "reads-ref-$st-fragments" "{\"strategy\":\"$st\",\"threads\":$THREADS,\"add\":{\"mode\":\"fragments\"}}" "$D/ref.fa" "$D/reads-fwd.fa"
    case_ "reads-ref-$st-fragments-adjust-keep" "{\"strategy\":\"$st\",\"threads\":$THREADS,\"adjustDirection\":true,\"keepLength\":true,\"add\":{\"mode\":\"fragments\"}}" "$D/ref.fa" "$D/reads.fa"
    case_ "reads-aln-$st-fragments-adjust" "{\"strategy\":\"$st\",\"threads\":$THREADS,\"adjustDirection\":true,\"add\":{\"mode\":\"fragments\"}}" "$D/dna.aln" "$D/reads.fa"
    case_ "prot-$st-fragments" "{\"strategy\":\"$st\",\"threads\":$THREADS,\"add\":{\"mode\":\"fragments\"}}" "$D/prot-first.aln" "$D/prot-frag.fa"
done
case_ reads-ref-auto-fragments-t0 '{"strategy":"auto","threads":0,"keepLength":true,"add":{"mode":"fragments"}}' "$D/ref.fa" "$D/reads-fwd.fa"
case_ dna-auto-addfull "{\"strategy\":\"auto\",\"threads\":$THREADS,\"add\":{\"mode\":\"full\"}}" "$D/dna-first.aln" "$D/dna-rest.fa"
case_ dna-auto-addlong-keeplength "{\"strategy\":\"auto\",\"threads\":$THREADS,\"keepLength\":true,\"add\":{\"mode\":\"long\"}}" "$D/dna-first.aln" "$D/dna-rest.fa"

# keepLength keeps the reference's columns; adjustDirection marks reversed reads
o="$WORK/out/reads-ref-auto-fragments-adjust-keep/driver.fa"
echo "[test] keeplength: reference $(awk '/^>/{n++; next} n==1{l+=length($0)} END{print l}' "$D/ref.fa") bases," \
    "alignment $(awk '/^>/{n++; next} n==1{l+=length($0)} END{print l}' "$o") columns;" \
    "adjustdirection: $(grep -c '^>_R_' "$o") of $(grep -c '^>' "$D/reads.fa") reads reversed (6 were made reversed)"

# an error must come back as MAFFT's message
node "$DRIVER" run "$DIST" '{"strategy":"auto","keepLength":true}' "$D/dna.fa" > /dev/null 2> "$WORK/out/err.log" \
    && { echo "[test] keepLength without add: no error  WRONG"; fail=$((fail + 1)); } \
    || echo "[test] keepLength without add: $(tail -1 "$WORK/out/err.log")"

# Why refinement is compared on one thread: natively, two runs on several threads differ
for st in "--localpair --maxiterate 1000" "--globalpair --maxiterate 1000"; do
    # shellcheck disable=SC2086
    "$NATIVE/mafft" --thread "$THREADS" $st "$D/prot.fa" > "$WORK/out/mt1.fa" 2> /dev/null
    same=0
    for i in 1 2 3 4 5; do
        # shellcheck disable=SC2086
        "$NATIVE/mafft" --thread "$THREADS" $st "$D/prot.fa" > "$WORK/out/mt2.fa" 2> /dev/null
        cmp -s "$WORK/out/mt1.fa" "$WORK/out/mt2.fa" && same=$((same + 1))
    done
    echo "[info] native, --thread $THREADS $st, without --threadit 0: $same of 5 repeat runs identical to the first"
done

echo "[test] $pass cases identical, $fail with differences"
[ "$fail" -eq 0 ]
