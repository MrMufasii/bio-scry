/* POSIX functions OCaml's unix library references that Emscripten does not
 * provide. pplacer and guppy never call them (Unix.sigsuspend). */
#include <errno.h>
#include <signal.h>

int sigsuspend(const sigset_t *mask)
{
    (void)mask;
    errno = ENOSYS;
    return -1;
}
