#!/usr/bin/env bash
#
# Validate the WebAssembly Primer3 (primer3_core 2.6.1) against the native build
# of the same source: every output must be byte-identical.
#
# Inputs (Boulder-IO):
#   - the genome browser's own designs on E. coli K-12 MG1655, written by
#     make-inputs.mjs with the code the web page uses (flanking and inside
#     designs, a qPCR design with a probe, other salt conditions, check_primers);
#     their answers are also checked against the genome (primer positions,
#     product sizes);
#   - Primer3's example and its own test inputs for primer3_core (test/*_input,
#     run from its test directory so that their relative paths to mispriming
#     libraries, settings files and ../src/primer3_config resolve); inputs that
#     Primer3 rejects must be rejected with the same messages and exit status;
#   - two of the designs again with PRIMER_THERMODYNAMIC_PARAMETERS_PATH set to the
#     primer3_config directory (parameters read from files instead of the
#     compiled-in copy): same output as without.
#
# Some of Primer3's own inputs take many minutes of CPU: an input the native build
# has not finished in LIMIT seconds (default 20) is left out and named at the end.
# FULL=1 runs everything.
#
# (stdout goes to a file: Node's NODERAWFS drops output written to a full pipe.)
#
# Usage: [FULL=1] [LIMIT=seconds] tools/primer3/test-node.sh [genome.fasta]
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUILD_ROOT="${BUILD_ROOT:-$HOME/.cache/bioinfo-universal}"
GENOME="${1:-$BUILD_ROOT/data/MG1655.fasta}"
N="$BUILD_ROOT/native/primer3"
W="$BUILD_ROOT/dist-node/primer3"
P3TEST="$BUILD_ROOT/src/primer3/primer3-src/test"
WORK="$BUILD_ROOT/test-primer3-node"
rm -rf "$WORK"; mkdir -p "$WORK/native" "$WORK/wasm" "$WORK/in"
[ -x "$N/primer3_core" ] || { echo "build first: TARGET=native tools/primer3/build.sh" >&2; exit 1; }
[ -f "$W/primer3_core.js" ] || { echo "build first: TARGET=node tools/primer3/build.sh" >&2; exit 1; }
[ -f "$GENOME" ] || { echo "no genome at $GENOME" >&2; exit 1; }

node "$HERE/make-inputs.mjs" write "$GENOME" "$WORK/in" || exit 1
cp "$BUILD_ROOT/src/primer3/primer3-src/example" "$WORK/in/p3-example.in"

fail=0; count=0; tn=0; tw=0; skipped=""
LIMIT="${LIMIT:-20}"; [ "${FULL:-0}" = 1 ] && LIMIT=0
ms() { perl -MTime::HiRes=time -e 'printf "%d\n", time*1000'; }
limited() { perl -e 'alarm shift; exec @ARGV' "$@"; }   # seconds command...  (0: no limit)
run_both() { # name input cwd [args...]
    local name="$1" in="$2" cwd="$3"; shift 3
    local s cn cw
    s=$(ms); (cd "$cwd" && limited "$LIMIT" "$N/primer3_core" "$@" < "$in" > "$WORK/native/$name.out" 2> "$WORK/native/$name.err"); cn=$?
    if [ "$cn" = 142 ]; then skipped="$skipped ${name#p3test-}"; rm -f "$WORK/native/$name.out" "$WORK/native/$name.err"; return; fi
    tn=$(( tn + $(ms) - s ))
    s=$(ms); (cd "$cwd" && node "$W/primer3_core.js" "$@" < "$in" > "$WORK/wasm/$name.out" 2> "$WORK/wasm/$name.err"); cw=$?
    tw=$(( tw + $(ms) - s ))
    count=$((count + 1))
    if [ "$cn" != "$cw" ]; then echo "DIFFERENT exit status: $name (native $cn, wasm $cw)"; fail=1; fi
    cmp -s "$WORK/native/$name.out" "$WORK/wasm/$name.out" || { echo "DIFFERENT output: $name"; fail=1; }
    # (error messages start with the program's own path: compared without it)
    sed "s|^$N/primer3_core:|primer3_core:|" "$WORK/native/$name.err" > "$WORK/native/$name.msg"
    sed "s|^$W/primer3_core.js:|primer3_core:|" "$WORK/wasm/$name.err" > "$WORK/wasm/$name.msg"
    cmp -s "$WORK/native/$name.msg" "$WORK/wasm/$name.msg" || { echo "DIFFERENT messages: $name"; fail=1; }
}

for f in "$WORK"/in/*.in; do
    run_both "$(basename "$f" .in)" "$f" "$WORK"
done
gb_n=$tn; gb_w=$tw; gb_count=$count

# thermodynamic parameters from the directory instead of the compiled-in copy
for name in gb-flank-gene gb-inside-qpcr-probe; do
    { echo "PRIMER_THERMODYNAMIC_PARAMETERS_PATH=$N/primer3_config/"; cat "$WORK/in/$name.in"; } > "$WORK/in/$name.path"
    run_both "$name-path" "$WORK/in/$name.path" "$WORK"
    for side in native wasm; do
        grep -v '^PRIMER_THERMODYNAMIC_PARAMETERS_PATH=' "$WORK/$side/$name-path.out" | cmp -s - "$WORK/$side/$name.out" \
            || { echo "DIFFERENT with the parameters directory ($side): $name"; fail=1; }
    done
done

# Primer3's own test inputs for primer3_core
for f in "$P3TEST"/primer*_input "$P3TEST"/p3*_input "$P3TEST"/test_*_input "$P3TEST"/th-w-other-tasks_input; do
    [ -f "$f" ] || continue
    name="$(basename "$f" _input)"
    case "$name" in primer_masker*|*_formatted*) continue ;; esac   # need options of their own
    run_both "p3test-$name" "$f" "$P3TEST"
done

node "$HERE/make-inputs.mjs" check "$GENOME" "$WORK/native" || fail=1
node "$HERE/make-inputs.mjs" check "$GENOME" "$WORK/wasm" || fail=1

echo "[test] $count inputs compared; primer3_core time in total: native ${tn} ms, WebAssembly (Node, start-up included) ${tw} ms"
echo "[test] the genome browser's own $gb_count designs: native ${gb_n} ms, WebAssembly ${gb_w} ms"
[ -z "$skipped" ] || echo "[test] left out (native needs more than ${LIMIT} s; FULL=1 runs them):$skipped"
if [ "$fail" = 0 ]; then echo "[test] PASS: all outputs, messages and exit statuses identical"; else echo "[test] FAIL"; exit 1; fi
