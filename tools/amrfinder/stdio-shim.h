/* AMRFinderPlus names class members "stderr". Emscripten's C library defines
 * stderr as "(stderr)", which breaks those declarations; make it a plain name
 * again (as on macOS, where it is __stderrp). Force-included (-include). */
#include <stdio.h>
#undef stderr
#define stderr stderr
