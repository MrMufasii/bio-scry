/*
 * readstats: summary statistics of a FASTQ or FASTA file (gzipped or not, including
 * multi-member gzip such as bgzip or fastp output), for the web app's QC screens.
 *
 * Output (text):
 *   reads <n> bases <n> gc <n> qsum <n> qn <n>
 *   <length>\t<count>       one line per distinct read length, ascending
 *
 * Usage: readstats <file>
 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <stdint.h>
#include <zlib.h>

static int cmp_u64(const void *a, const void *b) {
    uint64_t x = *(const uint64_t *)a, y = *(const uint64_t *)b;
    return x < y ? -1 : x > y;
}

/*
 * The FASTQ loop works on whole lines (or the part of one that is in the buffer),
 * in functions of their own: per byte inside main() it ran 5 times slower in
 * WebAssembly than natively (V8 keeps a function that is entered once in its
 * unoptimised version to the end: docs/native-parity-audit.md, cause 11), and the
 * counting loops below are ones the compiler can vectorise.
 */
/* Part of a sequence line: its bases (carriage returns are not counted) and G/C. */
static void seq_part(const unsigned char *p, size_t n, uint64_t *cur, uint64_t *gc) {
    uint64_t cr = 0, g = 0;
    for (size_t i = 0; i < n; i++) {
        unsigned char c = p[i];
        cr += c == '\r';
        g += ((c | 32) == 'g') | ((c | 32) == 'c');
    }
    *cur += n - cr;
    *gc += g;
}

/* Part of a quality line: adds (c - 33) for every character but carriage returns. */
static void qual_part(const unsigned char *p, size_t n, uint64_t *qsum, uint64_t *qn) {
    uint64_t cr = 0, sum = 0;
    for (size_t i = 0; i < n; i++) {
        unsigned char c = p[i];
        cr += c == '\r';
        sum += c;
    }
    *qn += n - cr;
    *qsum += sum - 13 * cr - 33 * (n - cr);
}

int main(int argc, char **argv) {
    if (argc != 2) { fprintf(stderr, "usage: readstats <reads.fastq[.gz]|seqs.fasta[.gz]>\n"); return 2; }
    gzFile f = gzopen(argv[1], "rb");
    if (!f) { fprintf(stderr, "readstats: cannot open %s\n", argv[1]); return 1; }
    gzbuffer(f, 1 << 20);
    static unsigned char buf[1 << 20];
    size_t cap = 1 << 16, n = 0;
    uint64_t *lens = malloc(cap * sizeof *lens);
    uint64_t bases = 0, gc = 0, qsum = 0, qn = 0, cur = 0;
    int fasta = -1;   /* decided by the first character */
    int field = 0;    /* FASTQ: line within the record; FASTA: 0 header, 1 sequence */
    int atline = 1;   /* at the start of a line */
    int k;
    #define PUSH() do { if (n == cap) { cap *= 2; lens = realloc(lens, cap * sizeof *lens); } \
                        lens[n++] = cur; bases += cur; cur = 0; } while (0)
    while ((k = gzread(f, buf, sizeof buf)) > 0) {
        if (fasta < 0) fasta = buf[0] == '>';
        if (!fasta) {
            const unsigned char *p = buf, *end = buf + k;
            while (p < end) {
                const unsigned char *nl = memchr(p, '\n', (size_t)(end - p));
                size_t len = (size_t)((nl ? nl : end) - p);
                if (field == 1) seq_part(p, len, &cur, &gc);
                else if (field == 3) qual_part(p, len, &qsum, &qn);
                if (!nl) break;
                if (field == 1) PUSH();
                field = (field + 1) & 3;
                p = nl + 1;
            }
            continue;
        }
        for (int i = 0; i < k; i++) {
            unsigned char c = buf[i];
            if (atline && c == '>') { if (field) PUSH(); field = 0; }
            if (c == '\n') { if (field == 0) field = 1; atline = 1; continue; }
            atline = 0;
            if (field == 1 && c != '\r') {
                cur++;
                if ((c | 32) == 'g' || (c | 32) == 'c') gc++;
            }
        }
    }
    if (fasta == 1 && field == 1) PUSH();
    else if (fasta == 0 && field == 1 && cur) PUSH();  /* no final newline */
    int err;
    const char *msg = gzerror(f, &err);
    if (k < 0 || (err != Z_OK && err != Z_STREAM_END)) { fprintf(stderr, "readstats: %s\n", msg); return 1; }
    gzclose(f);
    printf("reads %zu bases %llu gc %llu qsum %llu qn %llu\n", n, (unsigned long long)bases,
           (unsigned long long)gc, (unsigned long long)qsum, (unsigned long long)qn);
    qsort(lens, n, sizeof *lens, cmp_u64);
    for (size_t i = 0; i < n;) {
        size_t j = i;
        while (j < n && lens[j] == lens[i]) j++;
        printf("%llu\t%zu\n", (unsigned long long)lens[i], j - i);
        i = j;
    }
    free(lens);
    return 0;
}
