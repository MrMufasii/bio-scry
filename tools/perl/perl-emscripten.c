/*
 * Perl on Emscripten: running other programs without processes.
 *
 * WebAssembly has no fork/exec. Perl's system(), backticks (qx//), and pipe
 * opens (open $fh, "cmd |" / "| cmd" / '-|', @list) are routed here by small
 * patches to pp_sys.c and util.c (tools/perl/patches). The command line goes to
 * the host (Module.bioSpawn, JavaScript), which runs it - shell syntax such as
 * pipes and redirections included - and returns the exit status:
 *
 *   int bioSpawn(cmd, stdinPath | null, stdoutPath | null, cwd)   (async)
 *
 * stdin/stdout given as paths in this Perl's filesystem; when stdoutPath is
 * null the host writes the command's output to this Perl's fd 1 (which follows
 * any redirection of STDOUT), and its stderr to fd 2. The host waits
 * asynchronously (JSPI), so Perl itself just sees a blocking call.
 *
 * Read pipes ("cmd |") run the command to completion first and hand Perl a
 * file with its output; write pipes ("| cmd") collect what Perl prints and run
 * the command with it as stdin at close().
 */
#include <errno.h>
#include <signal.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>
#include <emscripten.h>

#define PERL_NO_GET_CONTEXT
#include "EXTERN.h"
#include "perl.h"

/* No signals to wait for in WebAssembly (POSIX::sigsuspend). */
int sigsuspend(const sigset_t *mask) {
    (void) mask;
    errno = ENOSYS;
    return -1;
}

EM_ASYNC_JS(int, bio_spawn_js, (const char *cmd, const char *inPath, const char *outPath, const char *cwdPath), {
    const spawn = Module.bioSpawn || globalThis.bioDefaultSpawn;
    if (!spawn) {
        err("perl: no process host (Module.bioSpawn) for: " + UTF8ToString(cmd));
        return 127 << 8;
    }
    try {
        return await spawn(UTF8ToString(cmd), inPath ? UTF8ToString(inPath) : null,
                           outPath ? UTF8ToString(outPath) : null, UTF8ToString(cwdPath), FS);
    } catch (e) {
        err("perl: running '" + UTF8ToString(cmd) + "' failed: " + e);
        return 127 << 8;
    }
});

static int bio_spawn(const char *cmd, const char *in, const char *out) {
    char cwd[4096];
    if (!getcwd(cwd, sizeof cwd)) strcpy(cwd, "/");
    fflush(NULL);
    return bio_spawn_js(cmd, in, out, cwd);
}

/* Single-quote one word for the host's shell. */
static void shell_quote(pTHX_ SV *dst, const char *s, STRLEN len) {
    sv_catpvs(dst, "'");
    for (STRLEN i = 0; i < len; i++) {
        if (s[i] == '\'') sv_catpvs(dst, "'\\''");
        else sv_catpvn(dst, s + i, 1);
    }
    sv_catpvs(dst, "'");
}

static SV *command_line(pTHX_ SV **first, SV **last) {
    SV *cmd = sv_2mortal(newSVpvs(""));
    if (first == last) { /* one argument: a shell command line */
        STRLEN len;
        const char *pv = SvPV(*first, len);
        sv_setpvn(cmd, pv, len);
        return cmd;
    }
    for (SV **p = first; p <= last; p++) { /* a list: argv, no shell */
        STRLEN len;
        const char *pv = SvPV(*p, len);
        if (p != first) sv_catpvs(cmd, " ");
        shell_quote(aTHX_ cmd, pv, len);
    }
    return cmd;
}

/* system LIST: returns a wait status. */
int Perl_bio_system(pTHX_ SV **first, SV **last) {
    PerlIO_flush((PerlIO *) NULL);
    if (first > last) return -1;
    return bio_spawn(SvPV_nolen(command_line(aTHX_ first, last)), NULL, NULL);
}

/* --- pipes -------------------------------------------------------------------- */

#define MAX_PIPES 64
static struct {
    PerlIO *f;
    char mode;           /* 'r' or 'w' */
    int status;          /* read pipes: the command's wait status */
    char path[64];
    SV *cmd;             /* write pipes: run at close */
} pipes[MAX_PIPES];
static unsigned pipe_seq = 0;

static PerlIO *bio_popen_cmd(pTHX_ const char *cmd, const char *mode) {
    int slot = -1;
    for (int i = 0; i < MAX_PIPES; i++) if (!pipes[i].f) { slot = i; break; }
    if (slot < 0) { errno = EMFILE; return NULL; }
    mkdir("/tmp", 0777);
    snprintf(pipes[slot].path, sizeof pipes[slot].path, "/tmp/.perl-pipe-%u-%d", ++pipe_seq, getpid());
    PerlIO *f;
    if (*mode == 'r') {
        PerlIO_flush((PerlIO *) NULL);
        pipes[slot].status = bio_spawn(cmd, NULL, pipes[slot].path);
        f = PerlIO_open(pipes[slot].path, "r");
        if (!f) { /* the command produced no output file: read nothing */
            FILE *e = fopen(pipes[slot].path, "w");
            if (e) fclose(e);
            f = PerlIO_open(pipes[slot].path, "r");
        }
        unlink(pipes[slot].path); /* stays readable while open */
        pipes[slot].cmd = NULL;
    } else {
        f = PerlIO_open(pipes[slot].path, "w");
        pipes[slot].cmd = newSVpv(cmd, 0);
        pipes[slot].status = 0;
    }
    if (!f) return NULL;
    pipes[slot].f = f;
    pipes[slot].mode = *mode;
    return f;
}

PerlIO *Perl_bio_popen(pTHX_ const char *cmd, const char *mode) {
    return bio_popen_cmd(aTHX_ cmd, mode);
}

PerlIO *Perl_bio_popen_list(pTHX_ const char *mode, int n, SV **args) {
    if (n <= 0) return NULL;
    SV *cmd = command_line(aTHX_ args, args + n - 1);
    return bio_popen_cmd(aTHX_ SvPV_nolen(cmd), mode);
}

/* Returns the wait status, or -1 if f is not one of ours. */
I32 Perl_bio_pclose(pTHX_ PerlIO *f) {
    for (int i = 0; i < MAX_PIPES; i++) {
        if (pipes[i].f != f) continue;
        int status = pipes[i].status;
        PerlIO_close(f);
        pipes[i].f = NULL;
        if (pipes[i].mode == 'w') {
            status = bio_spawn(SvPV_nolen(pipes[i].cmd), pipes[i].path, NULL);
            SvREFCNT_dec(pipes[i].cmd);
            pipes[i].cmd = NULL;
            unlink(pipes[i].path);
        }
        return status;
    }
    PerlIO_close(f);
    return -1;
}
