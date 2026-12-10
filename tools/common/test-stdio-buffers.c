/*
 * Check of stdio-buffers.c (tools/common/test-stdio-buffers.sh): random seeks
 * (SEEK_SET/CUR/END, fseeko, rewind, fsetpos), reads of every size (fread, getc,
 * fgets, ungetc) and ftell, each checked against the file's bytes read with
 * pread(); then a write/read/seek mix on a "w+" file. Prints a checksum of all
 * bytes read, which must be the same natively and in WebAssembly.
 * Usage: test-stdio-buffers <file> <scratch file>
 */
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static unsigned long long rng = 88172645463325252ULL;
static unsigned long long next(void) { rng ^= rng << 13; rng ^= rng >> 7; rng ^= rng << 17; return rng; }

static void fail(const char *what, long pos) { fprintf(stderr, "FAIL: %s at %ld\n", what, pos); exit(1); }

int main(int argc, char **argv) {
    if (argc < 3) return 2;
    int fd = open(argv[1], O_RDONLY);
    off_t size = lseek(fd, 0, SEEK_END);
    unsigned char *want = malloc(size), *got = malloc(1 << 21);
    if (pread(fd, want, size, 0) != size) fail("pread", 0);
    FILE *f = fopen(argv[1], "rb");
    unsigned long long sum = 0;
    long pos = 0;
    for (int it = 0; it < 20000; it++) {
        unsigned long long r = next();
        switch (r % 10) {
        case 0: pos = (long)(next() % (size + 1)); if (fseek(f, pos, SEEK_SET)) fail("fseek", pos); break;
        case 1: { long d = (long)(next() % 20001) - 10000; if (pos + d < 0) d = -pos; if (pos + d > size) d = size - pos;
                  if (fseek(f, d, SEEK_CUR)) fail("fseek cur", pos); pos += d; break; }
        case 2: { long d = (long)(next() % 5000); if (d > size) d = size;
                  if (fseeko(f, -d, SEEK_END)) fail("fseeko end", pos); pos = size - d; break; }
        case 3: if (it % 50 == 0) { rewind(f); pos = 0; } break;
        case 4: { fpos_t p; fgetpos(f, &p); size_t n = fread(got, 1, 100, f);
                  fsetpos(f, &p); size_t m = fread(got + 100, 1, 100, f);
                  if (n != m || memcmp(got, got + 100, n)) fail("fsetpos", pos);
                  pos += m; break; }
        default: {
            size_t n = (r >> 8) % 7 == 0 ? (size_t)(next() % (1 << 21)) : (size_t)(next() % 600);
            size_t k;
            if ((r >> 4) % 3 == 0) { /* getc */
                for (k = 0; k < n; k++) { int c = getc(f); if (c == EOF) break; got[k] = c; }
                if (k && (r >> 12) % 2) { ungetc(got[k - 1], f); k--; }
            } else if ((r >> 4) % 3 == 1 && n > 1) { /* fgets */
                if (n > 4096) n = 4096;
                k = fgets((char *)got, n, f) ? strlen((char *)got) : 0;
                if (k && memchr(want + pos, 0, k)) { /* NUL in data: fgets length is ambiguous */
                    fseek(f, pos, SEEK_SET); k = 0;
                }
            } else {
                k = fread(got, 1, n, f);
            }
            long expect = size - pos < (long)n ? size - pos : (long)n;
            if ((long)k != expect && (r >> 4) % 3 == 2) fail("short read", pos); /* fread */
            if (memcmp(got, want + pos, k)) fail("bytes", pos);
            for (size_t i = 0; i < k; i++) sum = sum * 31 + got[i];
            pos += k;
        }
        }
        if (ftell(f) != pos) fail("ftell", pos);
    }
    fclose(f);

    /* write, then read back and overwrite in place */
    FILE *w = fopen(argv[2], "w+");
    for (int i = 0; i < 300000; i++) fputc('a' + i % 26, w);
    fseek(w, 1000, SEEK_SET);
    fputs("HELLO", w);
    fseek(w, 995, SEEK_SET);
    char buf[16] = {0};
    fread(buf, 1, 15, w);
    if (memcmp(buf + 5, "HELLO", 5)) fail("w+ read back", 995);
    fseek(w, 0, SEEK_END);
    if (ftell(w) != 300000) fail("w+ size", 300000);
    fclose(w);

    /* the descriptor, after stdio read and sought: the file is where stdio left it */
    f = fopen(argv[1], "rb");
    long mid = (long)(size / 2);
    if (fread(got, 1, 10, f) != 10 || fseek(f, mid, SEEK_SET)) fail("fseek", mid);
    long n = size - mid < 100 ? size - mid : 100;
#ifdef __EMSCRIPTEN__ /* (musl seeks at once; macOS's fseek may wait for the next read) */
    if (read(fileno(f), got, n) != n || memcmp(got, want + mid, n)) fail("read by descriptor", mid);
#else
    (void)n; fileno(f);
#endif
    if (fseek(f, 7, SEEK_SET) || fread(got, 1, 50, f) != 50 || memcmp(got, want + 7, 50)) fail("after fileno", 7);
    if (ftell(f) != 57) fail("ftell after fileno", 57);
    fclose(f);

    /* a file that grows while it is open for reading */
    w = fopen(argv[2], "w");
    fputs("one\n", w); fflush(w);
    f = fopen(argv[2], "r");
    if (!fgets(buf, 16, f) || strcmp(buf, "one\n")) fail("first line", 0);
    if (fgets(buf, 16, f)) fail("end of file", 4);
    fputs("two\n", w); fflush(w);
    clearerr(f);
    if (!fgets(buf, 16, f) || strcmp(buf, "two\n")) fail("line added later", 4);
    if (ftell(f) != 8) fail("ftell after growth", 8);
    fclose(f); fclose(w);
    printf("ok %llu\n", sum);
    return 0;
}
