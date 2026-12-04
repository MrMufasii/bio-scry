#!/usr/bin/env bash
#
# Validate the read-QC tools on WebAssembly against native builds of the same
# sources: fastp on Illumina pairs, Filtlong, chopper and Porechop (our C++
# driver of Porechop_ABI) on nanopore reads, fracgather (species check) on both
# and on an assembly. Outputs are compared
# after decompression; fastp's JSON report without its timing and command-line
# fields.
#
# fracgather needs the GTDB database (made here once: the 232 MB sourmash LCA
# database gtdb-rs214-reps.k31, converted by make-gtdb-db.py). With
# SOURMASH=<path to the sourmash executable> its results are also compared with
# sourmash gather itself (needs ~10 GB of memory and a minute per sample).
#
# With PORECHOP_ABI=<upstream porechop_abi command> (e.g. "python porechop-runner.py")
# the Porechop driver's reads are also compared with upstream Porechop_ABI's
# (about 3 minutes with 8 threads on the default nanopore reads).
#
# (stdout goes to a file: Node's NODERAWFS drops output written to a full pipe.)
#
# Usage: tools/qc/test-node.sh [threads] [R1] [R2] [long.fastq.gz]
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUILD_ROOT="${BUILD_ROOT:-$HOME/.cache/bioinfo-universal}"
T="${1:-8}"
R1="${2:-$BUILD_ROOT/data/SRR4189641_650k_1.fastq.gz}"
R2="${3:-$BUILD_ROOT/data/SRR4189641_650k_2.fastq.gz}"
LONG="${4:-$BUILD_ROOT/data/ERR14686362.fastq.gz}"
ASM_A="$BUILD_ROOT/data/MG1655.fasta"                    # E. coli K-12
ASM_B="$BUILD_ROOT/data/typing/NC_003197.2.fna"          # Salmonella LT2 (a "contaminant")
GTDB="$BUILD_ROOT/data/sourmash"
LCA="$GTDB/gtdb-rs214-reps.k31.lca.json.gz"
FGDB="$GTDB/gtdb-rs214-reps.k31.fgdb"
N="$BUILD_ROOT/native/qc"
V="${WASM_VARIANT:+-$WASM_VARIANT}"   # test a variant build (toolchain.sh WASM_VARIANT)
W="$BUILD_ROOT/dist-node/qc$V"
WORK="$BUILD_ROOT/test-qc-node$V"
rm -rf "$WORK"; mkdir -p "$WORK/native" "$WORK/wasm"

timed() { # label command...
    local s; s=$(date +%s); "${@:2}"; echo "[test] $1: $(( $(date +%s) - s )) s" >> "$WORK/times.txt"
}
fastp_run() { # side exe...
    (cd "$WORK/$1" && timed "fastp $1" "${@:2}" -i "$R1" -I "$R2" -o out_1.fq.gz -O out_2.fq.gz \
        -w "$T" -j fastp.json -h fastp.html > fastp.log 2>&1) || { tail "$WORK/$1/fastp.log"; exit 1; }
}
filtlong_run() { # side exe...
    (cd "$WORK/$1" && timed "filtlong $1" "${@:2}" --min_length 1000 --keep_percent 90 "$LONG" \
        > long.fq 2> filtlong.log && gzip -1 long.fq) || { tail "$WORK/$1/filtlong.log"; exit 1; }
}
fastp_run native "$N/fastp"
fastp_run wasm node "$W/fastp.js"
chopper_run() { # side exe...  (-t 1: chopper's sequential, order-keeping path)
    (cd "$WORK/$1" && timed "chopper $1" "${@:2}" -q 10 -l 1000 -t 1 -i "$LONG" > chopper.fq 2> chopper.log \
        && timed "chopper trim $1" "${@:2}" -l 500 --trim-approach best-read-segment --cutoff 10 -t 1 -i "$LONG" \
        > chopper-trim.fq 2> chopper-trim.log) || { tail "$WORK/$1/chopper.log"; exit 1; }
}
gather_run() { # side exe...
    (cd "$WORK/$1" && timed "fracgather short $1" "${@:2}" gather -t "$T" --db "$FGDB" -o gather-short.csv "$R1" "$R2" \
        > gather-short.txt 2> gather.log \
        && timed "fracgather long $1" "${@:2}" gather -t "$T" --db "$FGDB" -o gather-long.csv "$LONG" > gather-long.txt 2>> gather.log \
        && timed "fracgather assembly $1" "${@:2}" gather -t "$T" --no-abund --db "$FGDB" -o gather-mixed.csv ../mixed.fasta \
        > gather-mixed.txt 2>> gather.log) || { tail "$WORK/$1/gather.log"; exit 1; }
}
filtlong_run native "$N/filtlong"
filtlong_run wasm node "$W/filtlong.js"
chopper_run native "$N/chopper"
chopper_run wasm node "$W/chopper.js"
# chopper with threads (native): the same reads, in another order
(cd "$WORK/native" && timed "chopper native -t $T" "$N/chopper" -q 10 -l 1000 -t "$T" -i "$LONG" > chopper-mt.fq 2> /dev/null)
porechop_run() { # side exe...
    (cd "$WORK/$1" && timed "porechop $1" "${@:2}" -i "$LONG" -t "$T" > porechop.fq 2> porechop.log) \
        || { tail "$WORK/$1/porechop.log"; exit 1; }
}
porechop_run native "$N/porechop"
porechop_run wasm node "$W/porechop.js"
if [ ! -f "$FGDB" ]; then
    mkdir -p "$GTDB"
    [ -f "$LCA" ] || curl -fsSL -o "$LCA" https://farm.cse.ucdavis.edu/~ctbrown/sourmash-db/gtdb-rs214/gtdb-rs214-reps.k31.lca.json.gz
    python3 "$HERE/make-gtdb-db.py" "$LCA" "$FGDB"
fi
cat "$ASM_A" "$ASM_B" > "$WORK/mixed.fasta"
gather_run native "$N/fracgather"
gather_run wasm node "$W/fracgather.js"

same() { # label file-a file-b
    if cmp -s "$2" "$3"; then echo "[test] $1 identical"; else echo "[test] $1 DIFFERS"; fi
}
for f in out_1.fq.gz out_2.fq.gz long.fq.gz; do
    same "$f (decompressed)" <(gzip -dc "$WORK/native/$f") <(gzip -dc "$WORK/wasm/$f")
done
strip() { python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); d.pop("command",None); d["summary"].pop("fastp_version",None); [d["summary"].pop(k,None) for k in ("time_used","start_time")]; print(json.dumps(d,sort_keys=True))' "$1"; }
same "fastp.json (without command/timing)" <(strip "$WORK/native/fastp.json") <(strip "$WORK/wasm/fastp.json")
same "filtlong log" "$WORK/native/filtlong.log" "$WORK/wasm/filtlong.log"
for f in chopper.fq chopper.log chopper-trim.fq chopper-trim.log; do same "$f" "$WORK/native/$f" "$WORK/wasm/$f"; done
for f in porechop.fq porechop.log; do same "$f" "$WORK/native/$f" "$WORK/wasm/$f"; done
if [ -n "${PORECHOP_ABI:-}" ]; then # the reference: upstream Porechop_ABI (Python)
    # shellcheck disable=SC2086
    (cd "$WORK" && timed "porechop_abi upstream" $PORECHOP_ABI -i "$LONG" -t "$T" > porechop-upstream.fq 2> /dev/null)
    same "porechop.fq vs upstream Porechop_ABI" "$WORK/porechop-upstream.fq" "$WORK/wasm/porechop.fq"
fi
sorted() { paste - - - - < "$1" | LC_ALL=C sort; }
same "chopper -t $T (native, sorted) vs -t 1" <(sorted "$WORK/native/chopper-mt.fq") <(sorted "$WORK/native/chopper.fq")
for f in gather-short gather-long gather-mixed; do
    same "fracgather $f.csv" "$WORK/native/$f.csv" "$WORK/wasm/$f.csv"
    same "fracgather $f.txt" "$WORK/native/$f.txt" "$WORK/wasm/$f.txt"
done
if [ -n "${SOURMASH:-}" ]; then # the reference: sourmash itself
    S="$WORK/sourmash"; mkdir -p "$S"
    "$SOURMASH" sketch dna -p k=31,scaled=10000,abund "$R1" "$R2" --name short -o "$S/short.sig.gz" 2> /dev/null
    "$SOURMASH" sketch dna -p k=31,scaled=10000,abund "$LONG" --name long -o "$S/long.sig.gz" 2> /dev/null
    "$SOURMASH" sketch dna -p k=31,scaled=10000 "$WORK/mixed.fasta" --name mixed -o "$S/mixed.sig.gz" 2> /dev/null
    for x in short long mixed; do
        (cd "$S" && timed "sourmash gather $x" "$SOURMASH" gather -q "$x.sig.gz" "$LCA" -o "$x.csv" > /dev/null 2>&1)
        printf '[test] sourmash vs fracgather (%s): ' "$x"
        python3 "$HERE/compare-gather.py" "$WORK/wasm/gather-$x.csv" "$S/$x.csv" || true
    done
fi
sed -n 4p "$WORK/wasm/gather-mixed.txt"
grep -A3 '"after_filtering"' "$WORK/wasm/fastp.json" | head -4
cat "$WORK/times.txt"
