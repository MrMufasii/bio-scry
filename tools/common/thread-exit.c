/*
 * A tool's sleeping threads leave when the tool exits.
 *
 * A native program's threads end with the process. Here a tool is ended by
 * ending its workers (web/js/engine/tools.js: retireIfDone), and a browser ends
 * a worker that is blocked inside a WebAssembly wait (a thread pool's idle
 * threads: OpenMP's, a std::thread pool's) only by force, 2 seconds later. For
 * those 2 seconds the tool's whole memory stays, under the next tool's: SPAdes's
 * K55 stage (2.7 GB) was still there while K77 started, and that sum was the
 * run's peak (measured in Chrome: tools/web/memtrace.mjs, and `sample` shows the
 * threads in the wait).
 *
 * So at exit() every other thread is notified, and a thread that comes out of a
 * wait (or goes into one) after that steps out to its worker's event loop
 * instead of going on. Its worker is then idle and ends at once.
 *
 * Linked into every tool by tools/common/stdio-lib.sh
 * (-Wl,-u,bio_thread_exit,--wrap=emscripten_futex_wait). Only exit() does this:
 * a tool that ends by a trap or _exit() keeps the old behaviour.
 */
#include "pthread_impl.h" /* musl's struct pthread (Emscripten: system/lib/libc/musl/src/internal) */
#include <stdatomic.h>
#include <stdint.h>
#include <stdlib.h>
#include <emscripten/eventloop.h>
#include <emscripten/threading.h>

int __real_emscripten_futex_wait(volatile void *addr, uint32_t val, double max_wait_ms);
void _emscripten_thread_notify(pthread_t thread); /* (threading_internal.h) */

static _Atomic int ending;     /* exit() has run its handlers: threads leave */
static _Atomic(pthread_t) ender; /* the thread that called exit(): it goes on */

static int leaves(void) {
    return atomic_load(&ending) && pthread_self() != atomic_load(&ender) && !emscripten_is_main_runtime_thread();
}

int __wrap_emscripten_futex_wait(volatile void *addr, uint32_t val, double max_wait_ms) {
    if (leaves()) emscripten_unwind_to_js_event_loop();
    int r = __real_emscripten_futex_wait(addr, val, max_wait_ms);
    if (leaves()) emscripten_unwind_to_js_event_loop();
    return r;
}

static void at_exit(void) {
    pthread_t self = pthread_self();
    atomic_store(&ender, self);
    atomic_store(&ending, 1);
    /* Wake every other thread out of its wait, or keep it from starting one
     * (_emscripten_thread_notify covers both: see emscripten_futex_wait.c). */
    __tl_lock();
    for (pthread_t t = self->next; t != self; t = t->next) _emscripten_thread_notify(t);
    __tl_unlock();
}

/* Registered first, so it runs last: after the program's own exit handlers and
 * static destructors, which may still need its threads. */
__attribute__((constructor(101))) void bio_thread_exit(void) {
    if (emscripten_is_main_runtime_thread()) atexit(at_exit);
}
