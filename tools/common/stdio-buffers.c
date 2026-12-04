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
 *
 * Seeks: stdio empties its buffer at every seek, so a program that seeks and then
 * reads a few bytes (a binary search in an index: HMMER's SSI lookups) would read
 * 256 KB per seek. After a seek, the read-ahead of a FILE from fopen/fdopen starts
 * at 4 KB (what native stdio reads) and doubles with every refill up to the whole
 * buffer, so sequential reads still get it. This replaces the FILE's read and seek
 * functions (musl's FILE, stdio_impl.h); the bytes a program reads are the same,
 * only how many are read from the file at a time changes.
 * (hmmfetch -f, 650 models by SSI index from a 1.3 GB file: 30 s -> see CheckM.)
 */
#include "stdio_impl.h" /* musl's FILE (Emscripten: system/lib/libc/musl/src/internal) */
#include <stdio.h>
#include <stdlib.h>
#include <pthread.h>
#include <sys/stat.h>

#define FILE_BUF (256 << 10)
#define SEEK_WINDOW 4096
#define SLOTS 256

/* not static: the link names it (-u) so it is taken from the archive */
__attribute__((constructor)) void bio_stdio_buffers(void) {
    static char in[1 << 20], out[1 << 20];
    setvbuf(stdin, in, _IOFBF, sizeof in);
    setvbuf(stdout, out, _IOFBF, sizeof out);
}

/* Buffers by FILE, freed at fclose. Past SLOTS open files, stdio's own buffer.
 * window: read-ahead of the next refill (0: the whole buffer). */
struct slot {
    FILE *f;
    char *buf;
    size_t window;
    size_t (*read)(FILE *, unsigned char *, size_t);
    off_t (*seek)(FILE *, off_t, int);
};
static struct slot slots[SLOTS];
static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;

/* stdio calls these with the FILE locked */
static size_t adaptive_read(FILE *f, unsigned char *buf, size_t len) {
    struct slot *s = f->cookie;
    size_t full = f->buf_size;
    if (!s->window || s->window >= full) return s->read(f, buf, len);
    f->buf_size = s->window; /* the buffer is empty here: refills only */
    size_t r = s->read(f, buf, len);
    f->buf_size = full;
    s->window = s->window * 2 >= full ? 0 : s->window * 2;
    return r;
}

static off_t adaptive_seek(FILE *f, off_t off, int whence) {
    struct slot *s = f->cookie;
    if (!(whence == SEEK_CUR && off == 0)) s->window = SEEK_WINDOW; /* (ftell: SEEK_CUR 0) */
    return s->seek(f, off, whence);
}

static FILE *with_buffer(FILE *f) {
    if (!f) return f;
    pthread_mutex_lock(&lock);
    for (int i = 0; i < SLOTS; i++) {
        if (slots[i].f) continue;
        char *buf = malloc(FILE_BUF);
        if (buf && setvbuf(f, buf, _IOFBF, FILE_BUF) == 0) {
            slots[i] = (struct slot){ f, buf, 0, f->read, f->seek };
            if (!f->cookie) { /* (unused by fopen/fdopen FILEs) */
                f->cookie = &slots[i];
                f->read = adaptive_read;
                f->seek = adaptive_seek;
            }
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
        slots[i] = (struct slot){ 0 };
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
