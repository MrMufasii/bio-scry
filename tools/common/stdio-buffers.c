/*
 * Linked into every WebAssembly tool, as an archive (some Makefiles repeat the
 * link flags), with -Wl,-u,bio_stdio_buffers,--wrap=fopen,--wrap=fdopen,
 * --wrap=fclose,--wrap=fstat,--wrap=fileno,--wrap=fileno_unlocked,--wrap=ungetc;
 * see stdio-lib.sh.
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
 *
 * Positions: a FILE opened for reading only (fopen "r") keeps its file position
 * itself and reads with pread, so ftell and fseek make no round trip (musl asks
 * the file for its position at every ftell; HMMER records each sequence's offset:
 * hmmsearch over 104 models made 310,000 of them, most of its 12 s). A seek to a
 * place still in the buffer reads from the buffer, as glibc's does (musl reads
 * again), and a file of up to SMALL_FILE gets a buffer that holds all of it (an
 * SSI index: hmmfetch's binary searches made 78,000 round trips). The FILE goes
 * back to the file's own position as soon as the program asks for its
 * descriptor (fileno), which may read or seek on its own.
 */
#define _GNU_SOURCE /* preadv */
#include "stdio_impl.h" /* musl's FILE (Emscripten: system/lib/libc/musl/src/internal) */
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <pthread.h>
#include <unistd.h>
#include <sys/stat.h>
#include <sys/uio.h>

#define FILE_BUF (256 << 10)
#define SEEK_WINDOW 4096
#define SLOTS 256
#define SMALL_FILE (2 << 20)   /* a file up to this size is read whole */
#define SMALL_TOTAL (64 << 20) /* ... while all such buffers together stay under this */

/* not static: the link names it (-u) so it is taken from the archive */
__attribute__((constructor)) void bio_stdio_buffers(void) {
    static char in[1 << 20], out[1 << 20];
    setvbuf(stdin, in, _IOFBF, sizeof in);
    setvbuf(stdout, out, _IOFBF, sizeof out);
}

/* Buffers by FILE, freed at fclose. Past SLOTS open files, stdio's own buffer.
 * window: read-ahead of the next refill (0: the whole buffer).
 * own: 0 not decided, 1 the FILE keeps its position (pos) and reads with pread,
 *      -1 the file's position is used (not a regular file, or fileno was called).
 * pos: where the next refill reads (the end of the buffered bytes).
 * at, have: the file offset and length of the bytes in the FILE's buffer. */
struct slot {
    FILE *f;
    char *buf;
    size_t size;
    size_t window;
    size_t (*read)(FILE *, unsigned char *, size_t);
    off_t (*seek)(FILE *, off_t, int);
    int own;
    off_t pos, at;
    size_t have;
};
static struct slot slots[SLOTS];
static size_t small_total;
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

/* First use of a FILE opened for reading: a file that can seek keeps its own position. */
static void decide(FILE *f, struct slot *s) {
    off_t size = lseek(f->fd, 0, SEEK_END); /* (fails on a pipe or a terminal; pread ignores it) */
    if (size < 0) { s->own = -1; return; }
    s->own = 1;
    s->pos = 0;
    s->have = 0;
    size_t want = (size_t)size + UNGET + 1;
    if (want > s->size && size <= SMALL_FILE) {
        char *buf = NULL;
        pthread_mutex_lock(&lock);
        if (small_total + want <= SMALL_TOTAL) { buf = malloc(want); if (buf) small_total += want; }
        pthread_mutex_unlock(&lock);
        if (buf) { /* (nothing is buffered yet: as setvbuf) */
            free(s->buf);
            s->buf = buf;
            s->size = want;
            f->buf = (unsigned char *)buf + UNGET;
            f->buf_size = want - UNGET;
            if (f->rend) f->rpos = f->rend = f->buf + f->buf_size;
        }
    }
}

static size_t own_read(FILE *f, unsigned char *buf, size_t len) {
    struct slot *s = f->cookie;
    if (!s->own) decide(f, s);
    if (s->own < 0) return adaptive_read(f, buf, len);
    size_t first = len - !!f->buf_size;
    /* the bytes are in the buffer (after a seek back into it) */
    if (s->pos >= s->at && s->pos < s->at + (off_t)s->have) {
        size_t off = (size_t)(s->pos - s->at), avail = s->have - off;
        if (avail <= first) {
            memcpy(buf, f->buf + off, avail);
            s->pos += avail;
            return avail;
        }
        memcpy(buf, f->buf + off, first);
        f->rpos = f->buf + off + first;
        f->rend = f->buf + s->have;
        if (f->buf_size) buf[len - 1] = *f->rpos++;
        s->pos = s->at + s->have;
        return len;
    }
    size_t ahead = f->buf_size;
    if (s->window && s->window < ahead) {
        ahead = s->window;
        s->window = s->window * 2 >= f->buf_size ? 0 : s->window * 2;
    }
    struct iovec iov[2] = {
        { .iov_base = buf, .iov_len = first },
        { .iov_base = f->buf, .iov_len = ahead }
    };
    ssize_t cnt = first ? preadv(f->fd, iov, 2, s->pos) : pread(f->fd, f->buf, ahead, s->pos);
    if (cnt <= 0) {
        f->flags |= cnt ? F_ERR : F_EOF;
        return 0;
    }
    s->pos += cnt;
    if ((size_t)cnt <= first) return cnt;
    cnt -= first;
    s->at = s->pos - cnt;
    s->have = cnt;
    f->rpos = f->buf;
    f->rend = f->buf + cnt;
    if (f->buf_size) buf[len - 1] = *f->rpos++;
    return len;
}

static off_t own_seek(FILE *f, off_t off, int whence) {
    struct slot *s = f->cookie;
    if (!s->own) decide(f, s);
    if (s->own < 0) return adaptive_seek(f, off, whence);
    off_t to;
    if (whence == SEEK_SET) to = off;
    else if (whence == SEEK_CUR) to = s->pos + off;
    else if (whence == SEEK_END) { to = lseek(f->fd, off, SEEK_END); if (to < 0) return to; }
    else { errno = EINVAL; return -1; }
    if (to < 0) { errno = EINVAL; return -1; }
    if (!(whence == SEEK_CUR && off == 0)) s->window = SEEK_WINDOW;
    s->pos = to;
    return to;
}

/* Give the FILE back to the file's own position (the program asked for the descriptor). */
static void disown(FILE *f) {
    struct slot *s = f->cookie;
    if (s->own > 0) lseek(f->fd, s->pos, SEEK_SET); /* where stdio's reads would have left it */
    s->own = -1;
    s->have = 0;
}

static FILE *with_buffer(FILE *f, int reads_only) {
    if (!f) return f;
    pthread_mutex_lock(&lock);
    for (int i = 0; i < SLOTS; i++) {
        if (slots[i].f) continue;
        char *buf = malloc(FILE_BUF);
        if (buf && setvbuf(f, buf, _IOFBF, FILE_BUF) == 0) {
            slots[i] = (struct slot){ .f = f, .buf = buf, .size = FILE_BUF, .read = f->read, .seek = f->seek,
                                      .own = reads_only ? 0 : -1 };
            if (!f->cookie) { /* (unused by fopen/fdopen FILEs) */
                f->cookie = &slots[i];
                f->read = reads_only ? own_read : adaptive_read;
                f->seek = reads_only ? own_seek : adaptive_seek;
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

FILE *__wrap_fopen(const char *path, const char *mode) {
    return with_buffer(__real_fopen(path, mode), mode && mode[0] == 'r' && !strchr(mode, '+'));
}
FILE *__wrap_fdopen(int fd, const char *mode) { return with_buffer(__real_fdopen(fd, mode), 0); }

int __wrap_fclose(FILE *f) {
    int r = __real_fclose(f); /* flushes into the buffer's file first */
    pthread_mutex_lock(&lock);
    for (int i = 0; i < SLOTS; i++) {
        if (slots[i].f != f) continue;
        if (slots[i].size > FILE_BUF) small_total -= slots[i].size;
        free(slots[i].buf);
        slots[i] = (struct slot){ 0 };
        break;
    }
    pthread_mutex_unlock(&lock);
    return r;
}

int __real_fileno(FILE *f);
int __real_fileno_unlocked(FILE *f);
int __real_ungetc(int c, FILE *f);

int __wrap_fileno(FILE *f) {
    if (f && f->read == own_read) { flockfile(f); disown(f); funlockfile(f); }
    return __real_fileno(f);
}
int __wrap_fileno_unlocked(FILE *f) {
    if (f && f->read == own_read) disown(f);
    return __real_fileno_unlocked(f);
}

/* ungetc may put a byte the file does not have into the buffer: not for a later seek */
int __wrap_ungetc(int c, FILE *f) {
    if (f && f->read == own_read) {
        flockfile(f);
        int r = __real_ungetc(c, f);
        ((struct slot *)f->cookie)->have = 0;
        funlockfile(f);
        return r;
    }
    return __real_ungetc(c, f);
}

int __real_fstat(int fd, struct stat *st);

int __wrap_fstat(int fd, struct stat *st) {
    int r = __real_fstat(fd, st);
    if (r == 0 && S_ISREG(st->st_mode)) st->st_blksize = 1 << 20;
    return r;
}
