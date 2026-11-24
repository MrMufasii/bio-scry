/*
 * Linked into every WebAssembly tool, as an archive (some Makefiles repeat the
 * link flags), with -Wl,-u,bio_stdio_buffers,--wrap=fopen,--wrap=fdopen,
 * --wrap=fclose,--wrap=fstat; see stdio-lib.sh.
 *
 * With PROXY_TO_PTHREAD every read() and write() is a synchronous round trip from
 * the tool's thread to the page's main thread (about 0.1-1 ms in a browser tab),
 * and stdio's buffers are 1 KB, or a line when stdout looks like a terminal.
 * samtools depth (100 MB of lines on stdout) made ~100,000 round trips and ran 90x
 * slower than native; bwa mem wrote its SAM output in 200,000 writes.
 *
 * Here stdin and stdout get 1 MB buffers and every file opened with fopen/fdopen
 * 256 KB. fstat() reports a 1 MB block size for regular files (Emscripten always
 * says 4 KB): htslib sizes its file buffers by it (samtools index read a 124 MB
 * BAM in 7,764 round trips). stdout is never a terminal in this setting (the page or a pipe reads
 * it), so full buffering is what a native program does in the same place; output
 * bytes are unchanged. stderr stays unbuffered (progress messages).
 */
#include <stdio.h>
#include <stdlib.h>
#include <pthread.h>
#include <sys/stat.h>

#define FILE_BUF (256 << 10)
#define SLOTS 256

/* not static: the link names it (-u) so it is taken from the archive */
__attribute__((constructor)) void bio_stdio_buffers(void) {
    static char in[1 << 20], out[1 << 20];
    setvbuf(stdin, in, _IOFBF, sizeof in);
    setvbuf(stdout, out, _IOFBF, sizeof out);
}

/* Buffers by FILE, freed at fclose. Past SLOTS open files, stdio's own buffer. */
static struct { FILE *f; char *buf; } slots[SLOTS];
static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;

static FILE *with_buffer(FILE *f) {
    if (!f) return f;
    pthread_mutex_lock(&lock);
    for (int i = 0; i < SLOTS; i++) {
        if (slots[i].f) continue;
        char *buf = malloc(FILE_BUF);
        if (buf && setvbuf(f, buf, _IOFBF, FILE_BUF) == 0) {
            slots[i].f = f;
            slots[i].buf = buf;
        } else {
            free(buf);
        }
        break;
    }
    pthread_mutex_unlock(&lock);
    return f;
}

FILE *__real_fopen(const char *path, const char *mode);
FILE *__real_fdopen(int fd, const char *mode);
int __real_fclose(FILE *f);

FILE *__wrap_fopen(const char *path, const char *mode) { return with_buffer(__real_fopen(path, mode)); }
FILE *__wrap_fdopen(int fd, const char *mode) { return with_buffer(__real_fdopen(fd, mode)); }

int __wrap_fclose(FILE *f) {
    int r = __real_fclose(f); /* flushes into the buffer's file first */
    pthread_mutex_lock(&lock);
    for (int i = 0; i < SLOTS; i++) {
        if (slots[i].f != f) continue;
        free(slots[i].buf);
        slots[i].f = NULL;
        slots[i].buf = NULL;
        break;
    }
    pthread_mutex_unlock(&lock);
    return r;
}

int __real_fstat(int fd, struct stat *st);

int __wrap_fstat(int fd, struct stat *st) {
    int r = __real_fstat(fd, st);
    if (r == 0 && S_ISREG(st->st_mode)) st->st_blksize = 1 << 20;
    return r;
}
