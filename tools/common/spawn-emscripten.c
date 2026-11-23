/*
 * system() for WebAssembly programs that run other programs (e.g. AMRFinderPlus's
 * amrfinder): the command line goes to the host (Module.bioSpawn, the page's
 * shell, web/js/engine/shell.js), which runs it and returns a wait status; the
 * program waits with JSPI. Link with -sJSPI; replaces libc's system().
 * Same host interface as Perl's bridge (tools/perl/perl-emscripten.c).
 */
#include <stdio.h>
#include <string.h>
#include <unistd.h>
#include <emscripten.h>

EM_ASYNC_JS(int, bio_system_js, (const char *cmd, const char *cwdPath), {
    // 64-bit builds (MEMORY64) pass pointers as BigInt
    cmd = Number(cmd); cwdPath = Number(cwdPath);
    const spawn = Module.bioSpawn || globalThis.bioDefaultSpawn;
    if (!spawn) {
        err("no process host (Module.bioSpawn) for: " + UTF8ToString(cmd));
        return 127 << 8;
    }
    try {
        return await spawn(UTF8ToString(cmd), null, null, UTF8ToString(cwdPath), FS);
    } catch (e) {
        err("running '" + UTF8ToString(cmd) + "' failed: " + e);
        return 127 << 8;
    }
});

int system(const char *cmd) {
    if (!cmd) return 1; /* a shell is available */
    char cwd[4096];
    if (!getcwd(cwd, sizeof cwd)) strcpy(cwd, "/");
    fflush(NULL);
    return bio_system_js(cmd, cwd);
}
