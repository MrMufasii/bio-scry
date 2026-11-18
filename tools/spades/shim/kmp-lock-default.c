/*
 * Emscripten's build of LLVM's OpenMP runtime (libomp) has broken default
 * locks: under contention `#pragma omp critical` (queuing / futex locks) lets
 * two threads in at once and then deadlocks. SPAdes takes a critical section
 * for every graph edge it creates, so assembly hung at "Collecting link
 * records". The ticket lock is correct; make it the default unless the user
 * chose another via KMP_LOCK_KIND. libomp reads this on its first use, which
 * is after static constructors run.
 */
#include <stdlib.h>

__attribute__((constructor)) static void bio_default_kmp_lock_kind(void) {
    setenv("KMP_LOCK_KIND", "ticket", 0);
}
