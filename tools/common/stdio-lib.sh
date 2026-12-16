# Sourced by WebAssembly builds: builds the archive of the shared C layer (see
# stdio-buffers.c and thread-exit.c) under $1 and sets STDIO_LINK to the flags
# that link it.
# Usage: . tools/common/stdio-lib.sh <dir> [memory flag: -sMEMORY64=1 (default) or ""]
# (one directory per memory model: the archive is built for one)
_stdio_dir="$1"
_stdio_mem="${2--sMEMORY64=1}"
_stdio_here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
_stdio_src="$_stdio_here/stdio-buffers.c"
_thread_src="$_stdio_here/thread-exit.c"
mkdir -p "$_stdio_dir"
if [ ! "$_stdio_dir/libbiostdio.a" -nt "$_stdio_src" ] || [ ! "$_stdio_dir/libbiostdio.a" -nt "$_thread_src" ]; then
    # musl's internal headers (its FILE and thread structs), as Emscripten builds its libc
    _musl="$(dirname "$(command -v emcc)")/system/lib/libc/musl"
    for _f in stdio-buffers thread-exit; do
        emcc -O2 -pthread $_stdio_mem -I"$_musl/src/internal" -I"$_musl/src/include" -I"$_musl/arch/emscripten" -I"$_musl/../../pthread" \
            -c "$_stdio_here/$_f.c" -o "$_stdio_dir/$_f.o"
    done
    rm -f "$_stdio_dir/libbiostdio.a"; emar rcs "$_stdio_dir/libbiostdio.a" "$_stdio_dir/stdio-buffers.o" "$_stdio_dir/thread-exit.o"
fi
STDIO_LINK="$_stdio_dir/libbiostdio.a -Wl,-u,bio_stdio_buffers,--wrap=fopen,--wrap=fdopen,--wrap=fclose,--wrap=fstat,--wrap=fileno,--wrap=fileno_unlocked,--wrap=ungetc"
# (threads: a tool without them has no emscripten_futex_wait to wrap, which is fine)
STDIO_LINK="$STDIO_LINK -Wl,-u,bio_thread_exit,--wrap=emscripten_futex_wait"
