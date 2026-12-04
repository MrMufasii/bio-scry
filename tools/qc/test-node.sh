#!/usr/bin/env bash
#
# Validate the read-QC tools on WebAssembly against native builds of the same
# sources: fastp on Illumina pairs, Filtlong on nanopore reads. Outputs are
# compared after decompression; fastp's JSON report without its timing and
# command-line fields.
#
# (stdout goes to a file: Node's NODERAWFS drops output written to a full pipe.)
#
# Usage: tools/qc/test-node.sh [threads] [R1] [R2] [long.fastq.gz]
set -euo pipefail

BUILD_ROOT="${BUILD_ROOT:-$HOME/.cache/bioinfo-universal}"
T="${1:-8}"
R1="${2:-$BUILD_ROOT/data/SRR4189641_650k_1.fastq.gz}"
R2="${3:-$BUILD_ROOT/data/SRR4189641_650k_2.fastq.gz}"
LONG="${4:-$BUILD_ROOT/data/ERR14686362.fastq.gz}"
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
filtlong_run native "$N/filtlong"
filtlong_run wasm node "$W/filtlong.js"

same() { # label file-a file-b
    if cmp -s "$2" "$3"; then echo "[test] $1 identical"; else echo "[test] $1 DIFFERS"; fi
}
for f in out_1.fq.gz out_2.fq.gz long.fq.gz; do
    same "$f (decompressed)" <(gzip -dc "$WORK/native/$f") <(gzip -dc "$WORK/wasm/$f")
done
strip() { python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); d.pop("command",None); d["summary"].pop("fastp_version",None); [d["summary"].pop(k,None) for k in ("time_used","start_time")]; print(json.dumps(d,sort_keys=True))' "$1"; }
same "fastp.json (without command/timing)" <(strip "$WORK/native/fastp.json") <(strip "$WORK/wasm/fastp.json")
same "filtlong log" "$WORK/native/filtlong.log" "$WORK/wasm/filtlong.log"
grep -A3 '"after_filtering"' "$WORK/wasm/fastp.json" | head -4
cat "$WORK/times.txt"
