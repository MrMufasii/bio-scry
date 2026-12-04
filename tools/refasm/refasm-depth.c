/*
 * refasm-depth: the depth profile of the "Reference-guided assembly" results.
 *
 *   samtools depth -aa in.bam | refasm-depth <min depth> <ref.fa.fai> <windows.tsv> <totals.tsv>
 *
 * Reads samtools depth's text (reference, position, depth; every position of
 * every reference sequence, in order) and writes
 *   windows.tsv  reference, start, end, mean_depth, pct_at_min_depth for windows of
 *                ceil(length / 1000) positions (at least 100): the depth plot
 *   totals.tsv   reference, sum of depths, positions at or above the minimum depth
 *
 * The Perl driver did this itself at first; over the 4.6 million lines of an
 * E. coli genome the WebAssembly Perl took about three times as long as the native
 * one (1.7 s against 0.5 s), which this removes.
 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define MAX_WINDOWS 1000
#define MIN_WINDOW 100

typedef struct { char *name; long long len; } ref_t;

static ref_t *refs;
static int n_refs;

static void die(const char *msg, const char *arg) {
    fprintf(stderr, "refasm-depth: %s%s\n", msg, arg ? arg : "");
    exit(1);
}

static void read_fai(const char *path) {
    FILE *f = fopen(path, "r");
    char line[4096];
    int cap = 0;
    if (!f) die("cannot read ", path);
    while (fgets(line, sizeof line, f)) {
        char *tab = strchr(line, '\t');
        if (!tab) continue;
        *tab = 0;
        if (n_refs == cap) {
            cap = cap ? cap * 2 : 64;
            refs = realloc(refs, cap * sizeof *refs);
            if (!refs) die("out of memory", NULL);
        }
        refs[n_refs].name = strdup(line);
        refs[n_refs].len = atoll(tab + 1);
        n_refs++;
    }
    fclose(f);
}

int main(int argc, char **argv) {
    static char inbuf[1 << 20], line[1 << 16];
    char cur[1 << 12] = "";
    size_t cur_len = 0;
    long long min_depth, window = MIN_WINDOW, pos = 0, sum = 0, cov = 0, n = 0, tot_sum = 0, tot_cov = 0;
    int next_ref = 0, have = 0;
    FILE *win, *tot;

    if (argc != 5) die("usage: samtools depth -aa in.bam | refasm-depth <min depth> <ref.fa.fai> <windows.tsv> <totals.tsv>", NULL);
    min_depth = atoll(argv[1]);
    read_fai(argv[2]);
    if (!(win = fopen(argv[3], "w"))) die("cannot write ", argv[3]);
    if (!(tot = fopen(argv[4], "w"))) die("cannot write ", argv[4]);
    setvbuf(stdin, inbuf, _IOFBF, sizeof inbuf);
    fputs("reference\tstart\tend\tmean_depth\tpct_at_min_depth\n", win);

#define FLUSH_WINDOW() do { if (n) { \
        fprintf(win, "%s\t%lld\t%lld\t%.2f\t%.2f\n", cur, pos - n + 1, pos, (double)sum / (double)n, \
                100.0 * (double)cov / (double)n); \
        tot_sum += sum; tot_cov += cov; sum = cov = n = 0; } } while (0)
#define FLUSH_REF() do { FLUSH_WINDOW(); \
        if (have) fprintf(tot, "%s\t%lld\t%lld\n", cur, tot_sum, tot_cov); \
        tot_sum = tot_cov = 0; } while (0)

    while (fgets(line, sizeof line, stdin)) {
        char *t1 = strchr(line, '\t'), *t2;
        long long d = 0;
        size_t name_len;
        if (!t1) continue;
        name_len = (size_t)(t1 - line);
        t2 = strchr(t1 + 1, '\t');
        if (!t2) continue;
        for (const char *p = t2 + 1; *p >= '0' && *p <= '9'; p++) d = d * 10 + (*p - '0');
        if (!have || name_len != cur_len || memcmp(line, cur, cur_len) != 0) {
            int i;
            FLUSH_REF();
            if (name_len >= sizeof cur) die("reference name too long", NULL);
            memcpy(cur, line, name_len);
            cur[name_len] = 0;
            cur_len = name_len;
            have = 1;
            pos = 0;
            /* the sequences come in the order of the index; look further only if not */
            for (i = 0; i < n_refs; i++) {
                int k = (next_ref + i) % n_refs;
                if (strcmp(refs[k].name, cur) == 0) { next_ref = k; break; }
            }
            if (i == n_refs) die("sequence not in the reference index: ", cur);
            window = (refs[next_ref].len + MAX_WINDOWS - 1) / MAX_WINDOWS;
            if (window < MIN_WINDOW) window = MIN_WINDOW;
            next_ref = (next_ref + 1) % n_refs;
        }
        pos++; sum += d; n++;
        if (d >= min_depth) cov++;
        if (n == window) FLUSH_WINDOW();
    }
    FLUSH_REF();
    if (ferror(stdin)) die("error reading the depths", NULL);
    if (fclose(win) || fclose(tot)) die("error writing the tables", NULL);
    return 0;
}
