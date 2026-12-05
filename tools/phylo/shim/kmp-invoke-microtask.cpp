/*
 * Emscripten's build of LLVM's OpenMP runtime calls a parallel region's body
 * through __kmp_invoke_microtask, which there is a switch over the number of
 * shared variables and stops at 32 ("Too many args to microtask", then exit).
 * IQ-TREE's likelihood kernels have parallel regions with more (36 in a
 * GTR+G run). This is the same function with room for 96; linked ahead of
 * libopenmp.a, it replaces the library's (that object file holds nothing else).
 *
 * WebAssembly's call_indirect needs the exact callee type, so the variadic
 * microtask pointer is cast to the fixed-arity type that matches argc.
 */
#include <cstddef>
#include <cstdio>
#include <cstdlib>
#include <utility>

typedef void (*microtask_t)(int *gtid, int *tid, ...);
template <size_t> using microtask_argument_t = void *;

template <size_t... I>
static void invoke(microtask_t fn, int *gtid, int *tid, void *argv[], std::index_sequence<I...>) {
    using typed_t = void (*)(int *, int *, microtask_argument_t<I>...);
    (*(typed_t)fn)(gtid, tid, argv[I]...);
}

template <size_t... N>
static bool dispatch(microtask_t fn, int *gtid, int *tid, int argc, void *argv[], std::index_sequence<N...>) {
    return ((argc == (int)N ? (invoke(fn, gtid, tid, argv, std::make_index_sequence<N>{}), true) : false) || ...);
}

extern "C" int __kmp_invoke_microtask(microtask_t fn, int gtid, int tid, int argc, void *argv[]) {
    if (!dispatch(fn, &gtid, &tid, argc, argv, std::make_index_sequence<97>{})) {
        fprintf(stderr, "Too many args to microtask: %d!\n", argc);
        fflush(stderr);
        exit(-1);
    }
    return 1;
}
