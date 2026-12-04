# Sourced by WebAssembly builds: builds the stdio-buffers archive (see
# stdio-buffers.c) under $1 and sets STDIO_LINK to the flags that link it.
# Usage: . tools/common/stdio-lib.sh <dir> [memory flag: -sMEMORY64=1 (default) or ""]
# (one directory per memory model: the archive is built for one)
_stdio_dir="$1"
_stdio_mem="${2--sMEMORY64=1}"
_stdio_src="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/stdio-buffers.c"
mkdir -p "$_stdio_dir"
if [ ! "$_stdio_dir/libbiostdio.a" -nt "$_stdio_src" ]; then
    # musl's internal headers (its FILE struct), as Emscripten builds its libc
    _musl="$(dirname "$(command -v emcc)")/system/lib/libc/musl"
    emcc -O2 -pthread $_stdio_mem -I"$_musl/src/internal" -I"$_musl/src/include" -I"$_musl/arch/emscripten" \
        -c "$_stdio_src" -o "$_stdio_dir/stdio-buffers.o"
    rm -f "$_stdio_dir/libbiostdio.a"; emar rcs "$_stdio_dir/libbiostdio.a" "$_stdio_dir/stdio-buffers.o"
fi
STDIO_LINK="$_stdio_dir/libbiostdio.a -Wl,-u,bio_stdio_buffers,--wrap=fopen,--wrap=fdopen,--wrap=fclose,--wrap=fstat"
