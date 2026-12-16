#!/usr/bin/env bash
# fast-strtod.c gives the same double and end pointer as musl's strtod (WebAssembly, node),
# and, given HMM files as arguments, the same bits as the system's native strtod on every token
# of those files (e.g. ~/.cache/bioinfo-universal/checkm-db/hmms/checkm.hmm).
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUILD_ROOT="${BUILD_ROOT:-$HOME/.cache/bioinfo-universal}"
command -v emcc >/dev/null || { echo "emcc not found; run: source ~/.local/emsdk/emsdk_env.sh" >&2; exit 1; }
W="$BUILD_ROOT/test-fast-strtod"; mkdir -p "$W"
trap 'rm -rf "$W"' EXIT   # (programs only; removed when done)
for mem in "-sMEMORY64=1" ""; do
    # shellcheck disable=SC2086
    emcc -O2 -Wno-deprecated $mem "$HERE/fast-strtod.c" "$HERE/test-fast-strtod.c" -Wl,--wrap=strtod,--wrap=atof \
        -sENVIRONMENT=node -o "$W/test.js"
    echo "memory model: ${mem:-32-bit}"; node "$W/test.js"
done

[ $# -gt 0 ] || exit 0
cc -O2 "$HERE/test-strtod-tokens.c" -o "$W/tokens-native"
emcc -O2 -Wno-deprecated -sMEMORY64=1 -sNODERAWFS=1 -sENVIRONMENT=node "$HERE/fast-strtod.c" "$HERE/test-strtod-tokens.c" \
    -Wl,--wrap=strtod,--wrap=atof -o "$W/tokens.js"
# the two listings (~5 GB each for CheckM's file) are compared as streams, never written out
for f in "$@"; do
    if cmp -s <("$W/tokens-native" "$f") <(node "$W/tokens.js" "$f"); then
        echo "$f: native and wasm strtod/atof identical on every token"
    else echo "$f: DIFFER (first difference: $(cmp <("$W/tokens-native" "$f") <(node "$W/tokens.js" "$f") 2>&1 | head -1))"; exit 1; fi
done
