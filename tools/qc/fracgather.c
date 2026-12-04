/*
 * fracgather: species identification and contamination check from reads or
 * assemblies, computing what `sourmash sketch dna` + `sourmash gather` compute.
 *
 *   sketch   FracMinHash sketch of FASTA/FASTQ (gzipped or not) files, merged:
 *            canonical k-mers (the lexicographically smaller of a k-mer and its
 *            reverse complement), MurmurHash3 x64_128 with seed 42 (first 64 bits),
 *            kept when <= 2^64 / scaled; k-mers with bases other than ACGT are
 *            skipped, as in `sourmash sketch dna` (force=True). Abundances counted.
 *   gather   the greedy minimum set cover of the sketch by the database's genomes,
 *            as `sourmash gather` (prefetch on, threshold 50 kbp): at each step the
 *            genome containing most of the remaining hashes; its hashes are then
 *            removed. Same CSV columns (a subset) and the genome's GTDB lineage.
 *
 * The database is a sourmash LCA database converted by make-gtdb-db.py (.fgdb).
 * Ties (genomes with equally many remaining hashes) go to the larger first
 * overlap, then to the earlier genome in the database; sourmash orders those by
 * Python set iteration, so on an exact tie the two may name different genomes.
 *
 * Usage:
 *   fracgather sketch [-k 31] [-s 10000] [--no-abund] [-t threads] -o hashes.tsv seqs...
 *   fracgather gather --db db.fgdb [--threshold-bp 50000] [--no-abund] [-t threads]
 *                     [-o gather.csv] seqs...
 * With -t N, N threads hash k-mers while the main thread reads the input.
 *
 * Licence: BSD-3-Clause (sourmash's licence). MurmurHash3 by Austin Appleby is in
 * the public domain.
 */
#include <errno.h>
#include <inttypes.h>
#include <math.h>
#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <zlib.h>

static void die(const char *msg, const char *arg) {
    fprintf(stderr, "fracgather: %s%s%s\n", msg, arg ? ": " : "", arg ? arg : "");
    exit(1);
}
static void *xmalloc(size_t n) {
    void *p = malloc(n ? n : 1);
    if (!p) die("out of memory", NULL);
    return p;
}
static void *xrealloc(void *p, size_t n) {
    p = realloc(p, n ? n : 1);
    if (!p) die("out of memory", NULL);
    return p;
}

/* --- MurmurHash3 x64_128 (first 64 bits) ---------------------------------------- */
static inline uint64_t rotl64(uint64_t x, int r) { return (x << r) | (x >> (64 - r)); }
static inline uint64_t fmix64(uint64_t k) {
    k ^= k >> 33; k *= 0xff51afd7ed558ccdULL;
    k ^= k >> 33; k *= 0xc4ceb9fe1a85ec53ULL;
    k ^= k >> 33; return k;
}
static inline uint64_t getblock64(const uint8_t *p, size_t i) {
    uint64_t v; memcpy(&v, p + i * 8, 8); return v; /* little-endian targets */
}
static uint64_t murmur3_64(const uint8_t *data, size_t len, uint32_t seed) {
    const size_t nblocks = len / 16;
    uint64_t h1 = seed, h2 = seed;
    const uint64_t c1 = 0x87c37b91114253d5ULL, c2 = 0x4cf5ad432745937fULL;
    for (size_t i = 0; i < nblocks; i++) {
        uint64_t k1 = getblock64(data, i * 2), k2 = getblock64(data, i * 2 + 1);
        k1 *= c1; k1 = rotl64(k1, 31); k1 *= c2; h1 ^= k1;
        h1 = rotl64(h1, 27); h1 += h2; h1 = h1 * 5 + 0x52dce729;
        k2 *= c2; k2 = rotl64(k2, 33); k2 *= c1; h2 ^= k2;
        h2 = rotl64(h2, 31); h2 += h1; h2 = h2 * 5 + 0x38495ab5;
    }
    const uint8_t *tail = data + nblocks * 16;
    uint64_t k1 = 0, k2 = 0;
    switch (len & 15) {
    case 15: k2 ^= (uint64_t)tail[14] << 48; /* fall through */
    case 14: k2 ^= (uint64_t)tail[13] << 40; /* fall through */
    case 13: k2 ^= (uint64_t)tail[12] << 32; /* fall through */
    case 12: k2 ^= (uint64_t)tail[11] << 24; /* fall through */
    case 11: k2 ^= (uint64_t)tail[10] << 16; /* fall through */
    case 10: k2 ^= (uint64_t)tail[9] << 8;   /* fall through */
    case 9:  k2 ^= (uint64_t)tail[8];
             k2 *= c2; k2 = rotl64(k2, 33); k2 *= c1; h2 ^= k2; /* fall through */
    case 8:  k1 ^= (uint64_t)tail[7] << 56; /* fall through */
    case 7:  k1 ^= (uint64_t)tail[6] << 48; /* fall through */
    case 6:  k1 ^= (uint64_t)tail[5] << 40; /* fall through */
    case 5:  k1 ^= (uint64_t)tail[4] << 32; /* fall through */
    case 4:  k1 ^= (uint64_t)tail[3] << 24; /* fall through */
    case 3:  k1 ^= (uint64_t)tail[2] << 16; /* fall through */
    case 2:  k1 ^= (uint64_t)tail[1] << 8;  /* fall through */
    case 1:  k1 ^= (uint64_t)tail[0];
             k1 *= c1; k1 = rotl64(k1, 31); k1 *= c2; h1 ^= k1;
    }
    h1 ^= len; h2 ^= len;
    h1 += h2; h2 += h1;
    h1 = fmix64(h1); h2 = fmix64(h2);
    h1 += h2;
    return h1;
}

/* --- hash -> abundance table (open addressing) ---------------------------------- */
typedef struct { uint64_t *key; uint32_t *val; uint8_t *used; size_t cap, n; } table_t;

static void table_init(table_t *t, size_t cap) {
    t->cap = cap; t->n = 0;
    t->key = xmalloc(cap * sizeof(uint64_t));
    t->val = xmalloc(cap * sizeof(uint32_t));
    t->used = calloc(cap, 1);
    if (!t->used) die("out of memory", NULL);
}
static void table_add(table_t *t, uint64_t h, uint32_t by);
static void table_grow(table_t *t) {
    table_t n; table_init(&n, t->cap * 2);
    for (size_t i = 0; i < t->cap; i++) if (t->used[i]) table_add(&n, t->key[i], t->val[i]);
    free(t->key); free(t->val); free(t->used); *t = n;
}
static void table_add(table_t *t, uint64_t h, uint32_t by) {
    if ((t->n + 1) * 2 > t->cap) table_grow(t);
    size_t i = (size_t)(fmix64(h) & (t->cap - 1));
    while (t->used[i]) {
        if (t->key[i] == h) { t->val[i] += by; return; }
        i = (i + 1) & (t->cap - 1);
    }
    t->used[i] = 1; t->key[i] = h; t->val[i] = by; t->n++;
}

/* --- sequences -------------------------------------------------------------------- */
/* Input is decompressed in blocks; with threads, by a thread of its own, a few
 * blocks ahead of the parser (decompression is the slowest serial step). */
#define NBLOCKS 4
#define BLOCK (1 << 20)
typedef struct {
    gzFile f; char *buf; size_t len, pos; int eof;
    int threaded, cur;                       /* threaded: blocks come from inflater() */
    char *blk[NBLOCKS]; int blen[NBLOCKS];   /* blen: bytes, 0 = free, -1 = end, -2 = error */
    pthread_t th; pthread_mutex_t mu; pthread_cond_t cv;
} reader_t;

static void *inflater(void *arg) {
    reader_t *r = arg;
    for (int i = 0;; i = (i + 1) % NBLOCKS) {
        pthread_mutex_lock(&r->mu);
        while (r->blen[i]) pthread_cond_wait(&r->cv, &r->mu);
        pthread_mutex_unlock(&r->mu);
        int n = gzread(r->f, r->blk[i], BLOCK);
        pthread_mutex_lock(&r->mu);
        r->blen[i] = n > 0 ? n : n == 0 ? -1 : -2;
        pthread_cond_broadcast(&r->cv);
        pthread_mutex_unlock(&r->mu);
        if (n <= 0) return NULL;
    }
}
static void rd_open(reader_t *r, const char *path, int threaded) {
    memset(r, 0, sizeof *r);
    r->f = gzopen(path, "rb");
    if (!r->f) die("cannot open", path);
    gzbuffer(r->f, BLOCK);
    r->threaded = threaded;
    if (!threaded) { r->buf = xmalloc(BLOCK); return; }
    for (int i = 0; i < NBLOCKS; i++) r->blk[i] = xmalloc(BLOCK);
    r->cur = -1;
    pthread_mutex_init(&r->mu, NULL); pthread_cond_init(&r->cv, NULL);
    if (pthread_create(&r->th, NULL, inflater, r)) die("cannot start a thread", NULL);
}
static void rd_close(reader_t *r) {
    if (r->threaded) {
        pthread_join(r->th, NULL); /* it stops at the end of the file, which was reached */
        for (int i = 0; i < NBLOCKS; i++) free(r->blk[i]);
    } else free(r->buf);
    gzclose(r->f);
}
static int rd_getc(reader_t *r) {
    if (r->pos == r->len) {
        if (r->eof) return -1;
        int n;
        if (!r->threaded) {
            n = gzread(r->f, r->buf, BLOCK);
        } else {
            pthread_mutex_lock(&r->mu);
            if (r->cur >= 0) { r->blen[r->cur] = 0; pthread_cond_broadcast(&r->cv); } /* release */
            r->cur = (r->cur + 1) % NBLOCKS;
            while (!r->blen[r->cur]) pthread_cond_wait(&r->cv, &r->mu);
            n = r->blen[r->cur];
            pthread_mutex_unlock(&r->mu);
            if (n == -1) n = 0;
            r->buf = r->blk[r->cur];
        }
        if (n < 0) die("cannot read input", NULL);
        if (n == 0) { r->eof = 1; return -1; }
        r->len = (size_t)n; r->pos = 0;
    }
    return (unsigned char)r->buf[r->pos++];
}
/* one line without its newline (and \r); returns -1 at end of file */
static long rd_line(reader_t *r, char **line, size_t *cap) {
    size_t n = 0;
    int any = 0;
    for (;;) {
        if (r->pos == r->len) {
            if (rd_getc(r) == -1) break;
            r->pos--; /* refilled: take the byte back */
        }
        const char *start = r->buf + r->pos;
        const char *nl = memchr(start, '\n', r->len - r->pos);
        size_t take = nl ? (size_t)(nl - start) : r->len - r->pos;
        if (n + take + 1 > *cap) { *cap = (n + take + 1) * 2; *line = xrealloc(*line, *cap); }
        memcpy(*line + n, start, take); n += take;
        r->pos += take + (nl ? 1 : 0);
        any = 1;
        if (nl) break;
    }
    if (!any) return -1;
    if (!*line) { *cap = 1024; *line = xmalloc(*cap); }
    if (n && (*line)[n - 1] == '\r') n--;
    (*line)[n] = 0;
    return (long)n;
}

typedef struct {
    int k; uint64_t max_hash; table_t hashes;
    uint64_t n_seqs, n_bases;
    char *rc; size_t rc_cap;
} sketch_t;

static const uint8_t CODE[256] = {
    ['A'] = 1, ['C'] = 2, ['G'] = 3, ['T'] = 4,
};

static void add_sequence(sketch_t *s, char *seq, size_t len) {
    const int k = s->k;
    if (len < (size_t)k) return;
    for (size_t i = 0; i < len; i++) { char c = seq[i]; if (c >= 'a' && c <= 'z') seq[i] = c - 32; }
    if (len > s->rc_cap) { s->rc_cap = len * 2; s->rc = xrealloc(s->rc, s->rc_cap); }
    char *rc = s->rc;
    for (size_t i = 0; i < len; i++) {
        char c = seq[len - 1 - i];
        rc[i] = c == 'A' ? 'T' : c == 'C' ? 'G' : c == 'G' ? 'C' : c == 'T' ? 'A' : c;
    }
    /* forward/reverse 2-bit codes for k <= 32 decide the smaller k-mer quickly
     * (A<C<G<T in both orders); longer k-mers are compared with memcmp */
    const int packed = k <= 32;
    const uint64_t mask = k == 32 ? ~0ULL : ((1ULL << (2 * k)) - 1);
    uint64_t fw = 0, rv = 0;
    size_t bad = 0; /* position after the last non-ACGT base */
    for (size_t i = 0; i < len; i++) {
        uint8_t c = CODE[(uint8_t)seq[i]];
        if (!c) { bad = i + 1; fw = rv = 0; continue; }
        c--;
        fw = ((fw << 2) | c) & mask;
        rv = (rv >> 2) | ((uint64_t)(3 - c) << (2 * (k - 1)));
        if (i + 1 < bad + (size_t)k) continue;
        size_t start = i + 1 - k;
        const char *f = seq + start, *r = rc + (len - start - k);
        int use_fw = packed ? fw <= rv : memcmp(f, r, k) <= 0;
        uint64_t h = murmur3_64((const uint8_t *)(use_fw ? f : r), k, 42);
        if (h <= s->max_hash) table_add(&s->hashes, h, 1);
    }
}

/* Sequences go to worker threads in batches; each worker sketches into its own
 * table and the tables are summed at the end (the same counts in any order). */
#define BATCH_BYTES (4 << 20)
typedef struct { char *seq; size_t len, cap; size_t *lens; size_t n, ncap; } batch_t;
typedef struct {
    sketch_t *w; int nthreads;
    batch_t *slot; int nslots, *full;
    size_t produced, consumed; int done;
    pthread_mutex_t mu; pthread_cond_t cv;
    batch_t *cur;
    uint64_t n_seqs, n_bases;
} pool_t;

static void *worker_main(void *arg) {
    void **a = arg; pool_t *p = a[0]; sketch_t *s = a[1];
    for (;;) {
        pthread_mutex_lock(&p->mu);
        while (p->consumed == p->produced && !p->done) pthread_cond_wait(&p->cv, &p->mu);
        if (p->consumed == p->produced) { pthread_mutex_unlock(&p->mu); return NULL; }
        int i = (int)(p->consumed++ % (size_t)p->nslots);
        pthread_mutex_unlock(&p->mu);
        batch_t *b = &p->slot[i];
        char *seq = b->seq;
        for (size_t j = 0; j < b->n; j++) { add_sequence(s, seq, b->lens[j]); seq += b->lens[j]; }
        pthread_mutex_lock(&p->mu);
        p->full[i] = 0;
        pthread_cond_broadcast(&p->cv);
        pthread_mutex_unlock(&p->mu);
    }
}
static void pool_flush(pool_t *p) {
    if (!p->cur->n) return;
    pthread_mutex_lock(&p->mu);
    p->full[p->produced % (size_t)p->nslots] = 1;
    p->produced++;
    int next = (int)(p->produced % (size_t)p->nslots);
    pthread_cond_broadcast(&p->cv);
    while (p->full[next]) pthread_cond_wait(&p->cv, &p->mu);
    pthread_mutex_unlock(&p->mu);
    p->cur = &p->slot[next];
    p->cur->len = p->cur->n = 0;
}
static void emit(pool_t *p, char *seq, size_t len) {
    p->n_seqs++; p->n_bases += len;
    if (p->nthreads == 1) { add_sequence(&p->w[0], seq, len); return; }
    batch_t *b = p->cur;
    if (b->len + len > b->cap) { b->cap = b->len + len > BATCH_BYTES ? b->len + len : BATCH_BYTES; b->seq = xrealloc(b->seq, b->cap); }
    if (b->n == b->ncap) { b->ncap = b->ncap ? b->ncap * 2 : 4096; b->lens = xrealloc(b->lens, b->ncap * sizeof(size_t)); }
    memcpy(b->seq + b->len, seq, len); b->len += len; b->lens[b->n++] = len;
    if (b->len >= BATCH_BYTES) pool_flush(p);
}

static void sketch_file(pool_t *s, const char *path) {
    reader_t r;
    rd_open(&r, path, s->nthreads > 1);
    char *line = NULL, *seq = NULL; size_t cap = 0, scap = 0, slen = 0;
    long n;
    int fasta = -1, in_seq = 0;
    while ((n = rd_line(&r, &line, &cap)) >= 0) {
        if (fasta < 0) {
            if (n == 0) continue;
            if (line[0] == '>') fasta = 1;
            else if (line[0] == '@') fasta = 0;
            else die("not FASTA or FASTQ", path);
        }
        if (fasta) {
            if (n && line[0] == '>') {
                if (in_seq) emit(s, seq, slen);
                in_seq = 1; slen = 0;
                continue;
            }
            if (slen + (size_t)n + 1 > scap) { scap = (slen + n + 1) * 2; seq = xrealloc(seq, scap); }
            memcpy(seq + slen, line, (size_t)n); slen += (size_t)n;
        } else {
            if (n == 0) continue;
            if (line[0] != '@') die("malformed FASTQ record", path);
            if ((n = rd_line(&r, &line, &cap)) < 0) die("truncated FASTQ", path);
            if ((size_t)n + 1 > scap) { scap = (size_t)n * 2 + 1; seq = xrealloc(seq, scap); }
            memcpy(seq, line, (size_t)n); slen = (size_t)n;
            emit(s, seq, slen);
            if (rd_line(&r, &line, &cap) < 0 || rd_line(&r, &line, &cap) < 0) die("truncated FASTQ", path);
        }
    }
    if (fasta == 1 && in_seq) emit(s, seq, slen);
    if (!r.eof) while (rd_getc(&r) != -1) {} /* drain (a FASTQ ends at its last record) */
    free(line); free(seq);
    rd_close(&r);
}

typedef struct { uint64_t hash; uint32_t abund; } hv_t;
static int cmp_hv(const void *a, const void *b) {
    uint64_t x = ((const hv_t *)a)->hash, y = ((const hv_t *)b)->hash;
    return x < y ? -1 : x > y;
}
/* sorted (hash, abundance) pairs; abundance 1 for all when !abund */
static hv_t *sketch_pairs(sketch_t *s, int abund, size_t *n) {
    hv_t *v = xmalloc(s->hashes.n * sizeof(hv_t));
    size_t j = 0;
    for (size_t i = 0; i < s->hashes.cap; i++)
        if (s->hashes.used[i]) { v[j].hash = s->hashes.key[i]; v[j].abund = abund ? s->hashes.val[i] : 1; j++; }
    qsort(v, j, sizeof(hv_t), cmp_hv);
    *n = j;
    return v;
}

static uint64_t max_hash_for_scaled(uint64_t scaled) {
    if (scaled <= 1) return UINT64_MAX;
    return (uint64_t)((double)UINT64_MAX / (double)scaled); /* as sourmash */
}

static void sketch_all(sketch_t *s, int k, uint64_t max_hash, int nthreads, char **files, int nfiles) {
    pool_t p = { .nthreads = nthreads < 1 ? 1 : nthreads };
    p.w = calloc((size_t)p.nthreads, sizeof(sketch_t));
    if (!p.w) die("out of memory", NULL);
    for (int i = 0; i < p.nthreads; i++) {
        p.w[i].k = k; p.w[i].max_hash = max_hash;
        table_init(&p.w[i].hashes, 1 << 16);
    }
    pthread_t *th = NULL; void **args = NULL;
    if (p.nthreads > 1) {
        p.nslots = 2 * p.nthreads;
        p.slot = calloc((size_t)p.nslots, sizeof(batch_t)); p.full = calloc((size_t)p.nslots, sizeof(int));
        if (!p.slot || !p.full) die("out of memory", NULL);
        p.cur = &p.slot[0];
        pthread_mutex_init(&p.mu, NULL); pthread_cond_init(&p.cv, NULL);
        th = xmalloc(sizeof(pthread_t) * p.nthreads); args = xmalloc(sizeof(void *) * 2 * p.nthreads);
        for (int i = 0; i < p.nthreads; i++) {
            args[2 * i] = &p; args[2 * i + 1] = &p.w[i];
            if (pthread_create(&th[i], NULL, worker_main, &args[2 * i])) die("cannot start a thread", NULL);
        }
    }
    for (int i = 0; i < nfiles; i++) sketch_file(&p, files[i]);
    if (p.nthreads > 1) {
        pool_flush(&p);
        pthread_mutex_lock(&p.mu); p.done = 1; pthread_cond_broadcast(&p.cv); pthread_mutex_unlock(&p.mu);
        for (int i = 0; i < p.nthreads; i++) pthread_join(th[i], NULL);
        for (int i = 0; i < p.nslots; i++) { free(p.slot[i].seq); free(p.slot[i].lens); }
        free(p.slot); free(p.full); free(th); free(args);
    }
    *s = p.w[0];
    for (int i = 1; i < p.nthreads; i++) {
        table_t *t = &p.w[i].hashes;
        for (size_t j = 0; j < t->cap; j++) if (t->used[j]) table_add(&s->hashes, t->key[j], t->val[j]);
        free(t->key); free(t->val); free(t->used); free(p.w[i].rc);
    }
    s->n_seqs = p.n_seqs; s->n_bases = p.n_bases;
    free(p.w);
}

/* --- database ---------------------------------------------------------------------- */
typedef struct { FILE *f; } db_t;
static void rd_exact(FILE *f, void *p, size_t n) {
    if (n && fread(p, 1, n, f) != n) die("database file is truncated", NULL);
}
static uint32_t rd_u32(FILE *f) { uint8_t b[4]; rd_exact(f, b, 4); return b[0] | b[1] << 8 | b[2] << 16 | (uint32_t)b[3] << 24; }
static uint64_t rd_u64(FILE *f) { uint64_t lo = rd_u32(f); return lo | (uint64_t)rd_u32(f) << 32; }

typedef struct {
    uint32_t idx, lineage, n_hashes, n_common;  /* n_common: overlap with the whole query */
    char *name;
    uint32_t *common;                           /* indices into the query of shared hashes */
    uint32_t count;                             /* overlap with the remaining query */
} match_t;

static uint32_t le32(const uint8_t *b) { return b[0] | b[1] << 8 | b[2] << 16 | (uint32_t)b[3] << 24; }

/* one thread's share of the database: genomes [from, to) */
typedef struct {
    const uint8_t *blob; const size_t *offs; size_t blob_n; uint32_t from, to;
    const hv_t *q; size_t nq; double n_threshold;
    match_t *m; size_t nm;
} scan_t;
static void *scan_range(void *arg) {
    scan_t *sc = arg;
    size_t mcap = 0;
    uint32_t *common = xmalloc(sizeof(uint32_t) * (sc->nq + 1));
    for (uint32_t idx = sc->from; idx < sc->to; idx++) {
        const uint8_t *r = sc->blob + sc->offs[idx];
        uint32_t lin = le32(r), nlen = le32(r + 4);
        const char *name = (const char *)r + 8;
        const uint8_t *h8 = r + 8 + nlen;
        uint32_t nh = le32(h8), nb = le32(h8 + 4);
        const uint8_t *v = h8 + 8;
        /* merge the genome's sorted hashes with the sorted query */
        uint64_t h = 0; size_t p = 0, qi = 0; uint32_t nc = 0;
        for (uint32_t j = 0; j < nh; j++) {
            uint64_t d = 0; int sh = 0;
            for (;;) {
                if (p >= nb) die("database file is corrupt", NULL);
                uint8_t b = v[p++]; d |= (uint64_t)(b & 0x7f) << sh;
                if (!(b & 0x80)) break;
                sh += 7;
            }
            h += d;
            while (qi < sc->nq && sc->q[qi].hash < h) qi++;
            if (qi == sc->nq) break;
            if (sc->q[qi].hash == h) common[nc++] = (uint32_t)qi;
        }
        if (nc && (double)nc >= sc->n_threshold) {
            if (sc->nm == mcap) { mcap = mcap ? mcap * 2 : 64; sc->m = xrealloc(sc->m, mcap * sizeof(match_t)); }
            match_t *x = &sc->m[sc->nm++];
            x->idx = idx; x->lineage = lin; x->n_hashes = nh; x->n_common = nc;
            x->name = xmalloc(nlen + 1); memcpy(x->name, name, nlen); x->name[nlen] = 0;
            x->common = xmalloc(nc * sizeof(uint32_t)); memcpy(x->common, common, nc * sizeof(uint32_t));
        }
    }
    free(common);
    return NULL;
}

static int cmp_match_initial(const void *a, const void *b) {
    const match_t *x = a, *y = b;
    if (x->n_common != y->n_common) return x->n_common > y->n_common ? -1 : 1;
    return x->idx < y->idx ? -1 : x->idx > y->idx;
}

static void csv_field(FILE *o, const char *s) {
    if (!strpbrk(s, ",\"\n\r")) { fputs(s, o); return; }
    fputc('"', o);
    for (; *s; s++) { if (*s == '"') fputc('"', o); fputc(*s, o); }
    fputc('"', o);
}
static void format_bp(char *out, size_t n, double bp) { /* as sourmash's format_bp */
    if (bp < 500) snprintf(out, n, "%.0f bp", bp);
    else if (bp <= 500e3) snprintf(out, n, "%.1f kbp", bp / 1e3);
    else if (bp < 500e6) snprintf(out, n, "%.1f Mbp", bp / 1e6);
    else snprintf(out, n, "%.1f Gbp", bp / 1e9);
}
static int cmp_u32(const void *a, const void *b) {
    uint32_t x = *(const uint32_t *)a, y = *(const uint32_t *)b; return x < y ? -1 : x > y;
}
/* containment -> ANI point estimate, as sourmash (1 - (1 - c^(1/k))) */
static double ani(double c, int k) {
    if (c == 0) return 0;
    if (c == 1) return 1;
    return 1.0 - (1.0 - pow(c, 1.0 / k));
}

static int gather(const char *dbpath, uint64_t threshold_bp, int abund, int nthreads, const char *csv,
                  char **files, int nfiles) {
    FILE *f = fopen(dbpath, "rb");
    if (!f) die("cannot open database", dbpath);
    setvbuf(f, NULL, _IOFBF, 4 << 20);
    char magic[8]; rd_exact(f, magic, 8);
    if (memcmp(magic, "FGDB\x01", 5)) die("not a fracgather database (make-gtdb-db.py)", dbpath);
    int k = (int)rd_u32(f);
    uint32_t n_sigs = rd_u32(f);
    uint64_t scaled = rd_u64(f), max_hash = rd_u64(f);
    uint32_t n_lin = rd_u32(f);
    char **lineages = xmalloc(n_lin * sizeof(char *));
    for (uint32_t i = 0; i < n_lin; i++) {
        uint32_t len = rd_u32(f);
        lineages[i] = xmalloc(len + 1); rd_exact(f, lineages[i], len); lineages[i][len] = 0;
    }

    sketch_t s;
    sketch_all(&s, k, max_hash, nthreads, files, nfiles);
    size_t nq;
    hv_t *q = sketch_pairs(&s, abund, &nq);
    fprintf(stderr, "sketched %" PRIu64 " sequences, %" PRIu64 " bp: %zu hashes (k=%d, scaled=%" PRIu64 ")\n",
            s.n_seqs, s.n_bases, nq, k, scaled);
    if (!nq) die("no hashes in the input (sequences shorter than k?)", NULL);
    const double n_threshold = (double)threshold_bp / (double)scaled;

    /* prefetch: every genome sharing >= threshold hashes with the query; the
     * genomes are read into memory and split between threads */
    long here = ftell(f);
    if (fseek(f, 0, SEEK_END)) die("cannot read database", dbpath);
    size_t blob_n = (size_t)(ftell(f) - here);
    fseek(f, here, SEEK_SET);
    uint8_t *blob = xmalloc(blob_n);
    rd_exact(f, blob, blob_n);
    size_t *offs = xmalloc(sizeof(size_t) * (n_sigs + 1));
    for (size_t p = 0, i = 0; i <= n_sigs; i++) {
        offs[i] = p;
        if (i == n_sigs) { if (p != blob_n) die("database file is corrupt", NULL); break; }
        if (p + 8 > blob_n) die("database file is corrupt", NULL);
        p += 8 + le32(blob + p + 4);
        if (p + 8 > blob_n) die("database file is corrupt", NULL);
        p += 8 + le32(blob + p + 4);
    }
    int nt = nthreads < 1 ? 1 : nthreads;
    scan_t *sc = calloc((size_t)nt, sizeof(scan_t));
    pthread_t *th = xmalloc(sizeof(pthread_t) * nt);
    for (int t = 0; t < nt; t++) {
        sc[t] = (scan_t){ .blob = blob, .offs = offs, .from = (uint32_t)((uint64_t)n_sigs * t / nt),
                          .to = (uint32_t)((uint64_t)n_sigs * (t + 1) / nt), .q = q, .nq = nq,
                          .n_threshold = n_threshold, .blob_n = blob_n };
        if (nt == 1) scan_range(&sc[t]);
        else if (pthread_create(&th[t], NULL, scan_range, &sc[t])) die("cannot start a thread", NULL);
    }
    match_t *m = NULL; size_t nm = 0;
    for (int t = 0; t < nt; t++) {
        if (nt > 1) pthread_join(th[t], NULL);
        m = xrealloc(m, (nm + sc[t].nm) * sizeof(match_t));
        memcpy(m + nm, sc[t].m, sc[t].nm * sizeof(match_t)); nm += sc[t].nm;
        free(sc[t].m);
    }
    free(sc); free(th); free(offs); free(blob);
    fclose(f);
    fprintf(stderr, "prefetch: %zu of %u genomes share >= %" PRIu64 " bp with the query\n",
            nm, n_sigs, threshold_bp);
    qsort(m, nm, sizeof(match_t), cmp_match_initial);

    /* identified hashes (in any prefetch match) vs not */
    uint8_t *remaining = calloc(nq, 1);
    if (!remaining) die("out of memory", NULL);
    for (size_t i = 0; i < nm; i++) for (uint32_t j = 0; j < m[i].n_common; j++) remaining[m[i].common[j]] = 1;
    uint64_t total_weighted = 0, noident_sum = 0; size_t n_ident = 0;
    for (size_t i = 0; i < nq; i++) {
        total_weighted += q[i].abund;
        if (remaining[i]) n_ident++; else noident_sum += q[i].abund;
    }
    const size_t noident_n = nq - n_ident;

    FILE *o = NULL;
    if (csv) {
        o = fopen(csv, "w");
        if (!o) die("cannot write", csv);
        fputs("intersect_bp,f_orig_query,f_match,f_unique_to_query,f_unique_weighted,average_abund,"
              "median_abund,std_abund,name,f_match_orig,unique_intersect_bp,gather_result_rank,"
              "remaining_bp,query_bp,ksize,scaled,query_n_hashes,query_containment_ani,"
              "match_containment_ani,average_containment_ani,max_containment_ani,"
              "n_unique_weighted_found,sum_weighted_found,total_weighted_hashes,lineage\n", o);
    }
    printf("\noverlap     p_query p_match%s\n---------   ------- -------%s\n",
           abund ? " avg_abund" : "", abund ? " ---------" : "");
    size_t n_remaining = n_ident;
    uint32_t *ab = xmalloc(sizeof(uint32_t) * (nq + 1));
    double sum_f_unique = 0, sum_f_weighted = 0;
    int rank = 0;
    for (;;) {
        if (!n_remaining || n_threshold > (double)n_remaining) break;
        size_t best = SIZE_MAX;
        for (size_t i = 0; i < nm; i++) {
            uint32_t c = 0;
            for (uint32_t j = 0; j < m[i].n_common; j++) c += remaining[m[i].common[j]];
            m[i].count = c;
            if (c && (best == SIZE_MAX || c > m[best].count)) best = i;
        }
        if (best == SIZE_MAX || (double)m[best].count < n_threshold) break;
        match_t *x = &m[best];
        /* the match's hashes among the remaining ones: abundances, then remove */
        uint64_t wsum = 0; uint32_t na = 0;
        size_t cur_len = n_remaining;
        for (uint32_t j = 0; j < x->n_common; j++) {
            uint32_t qi = x->common[j];
            if (!remaining[qi]) continue;
            ab[na++] = q[qi].abund; wsum += q[qi].abund;
            remaining[qi] = 0; n_remaining--;
        }
        uint64_t missed = noident_sum;
        for (size_t i = 0; i < nq; i++) if (remaining[i]) missed += q[i].abund;
        const uint64_t sum_weighted_found = total_weighted - missed;

        const double f_unique_to_query = (double)na / (double)nq;
        const double f_orig_query = (double)x->n_common / (double)nq;
        const double f_match = (double)na / (double)x->n_hashes;
        const double f_match_orig = (double)x->n_common / (double)x->n_hashes;
        const double f_unique_weighted = abund ? (double)wsum / (double)total_weighted : f_unique_to_query;
        double mean = 0, median = 0, sd = 0;
        if (abund) {
            mean = (double)wsum / na;
            qsort(ab, na, sizeof(uint32_t), cmp_u32);
            median = na % 2 ? ab[na / 2] : ((double)ab[na / 2 - 1] + ab[na / 2]) / 2;
            double ss = 0;
            for (uint32_t j = 0; j < na; j++) { double d = ab[j] - mean; ss += d * d; }
            sd = sqrt(ss / na);
        }
        const double qani = ani(f_orig_query, k), mani = ani(f_match_orig, k);
        const uint64_t remaining_bp = noident_n * scaled + cur_len * scaled - (uint64_t)na * scaled;
        sum_f_unique += f_unique_to_query; sum_f_weighted += f_unique_weighted;

        char bp[32]; format_bp(bp, sizeof bp, (double)x->n_common * scaled);
        char pq[16], pm[16];
        snprintf(pq, sizeof pq, "%.1f%%", f_unique_weighted * 100);
        snprintf(pm, sizeof pm, "%.1f%%", f_match * 100);
        if (abund) printf("%-9s   %7s %7s %9.1f    %s\n", bp, pq, pm, mean, x->name);
        else printf("%-9s   %7s %7s    %s\n", bp, pq, pm, x->name);
        if (o) {
            fprintf(o, "%" PRIu64 ",%.17g,%.17g,%.17g,%.17g,", (uint64_t)x->n_common * scaled,
                    f_orig_query, f_match, f_unique_to_query, f_unique_weighted);
            if (abund) fprintf(o, "%.17g,%.17g,%.17g,", mean, median, sd); else fputs(",,,", o);
            csv_field(o, x->name);
            fprintf(o, ",%.17g,%" PRIu64 ",%d,%" PRIu64 ",%" PRIu64 ",%d,%" PRIu64 ",%zu,%.4f,%.4f,%.4f,%.4f,",
                    f_match_orig, (uint64_t)na * scaled, rank, remaining_bp, (uint64_t)nq * scaled,
                    k, scaled, nq, qani, mani, (qani + mani) / 2, qani > mani ? qani : mani);
            if (abund) fprintf(o, "%" PRIu64, wsum);
            fprintf(o, ",%" PRIu64 ",%" PRIu64 ",", sum_weighted_found, total_weighted);
            csv_field(o, x->lineage < n_lin ? lineages[x->lineage] : "");
            fputc('\n', o);
        }
        rank++;
    }
    printf("\nfound %d matches total;\n", rank);
    if (abund) printf("the recovered matches hit %.1f%% of the abundance-weighted query.\n", sum_f_weighted * 100);
    printf("the recovered matches hit %.1f%% of the query k-mers (unweighted).\n", sum_f_unique * 100);
    if (o) fclose(o);
    return 0;
}

static void usage(void) {
    fputs("usage: fracgather sketch [-k 31] [-s 10000] [--no-abund] [-t threads] -o hashes.tsv seqs...\n"
          "       fracgather gather --db db.fgdb [--threshold-bp 50000] [--no-abund] [-t threads] [-o gather.csv] seqs...\n",
          stderr);
    exit(2);
}

int main(int argc, char **argv) {
    if (argc < 2) usage();
    const char *cmd = argv[1], *out = NULL, *db = NULL;
    int k = 31, abund = 1, nthreads = 1;
    uint64_t scaled = 10000, threshold_bp = 50000;
    char **files = xmalloc(sizeof(char *) * argc); int nf = 0;
    for (int i = 2; i < argc; i++) {
        const char *a = argv[i];
        int more = i + 1 < argc;
        if (!strcmp(a, "-k") && more) k = atoi(argv[++i]);
        else if (!strcmp(a, "-s") && more) scaled = strtoull(argv[++i], NULL, 10);
        else if (!strcmp(a, "-o") && more) out = argv[++i];
        else if (!strcmp(a, "--db") && more) db = argv[++i];
        else if (!strcmp(a, "--threshold-bp") && more) threshold_bp = strtoull(argv[++i], NULL, 10);
        else if (!strcmp(a, "--no-abund")) abund = 0;
        else if (!strcmp(a, "-t") && more) nthreads = atoi(argv[++i]);
        else if (a[0] == '-' && a[1]) usage();
        else files[nf++] = argv[i];
    }
    if (!nf || k < 1 || k > 255 || !scaled) usage();
    if (!strcmp(cmd, "gather")) {
        if (!db) usage();
        return gather(db, threshold_bp, abund, nthreads, out, files, nf);
    }
    if (!strcmp(cmd, "sketch")) {
        if (!out) usage();
        sketch_t s;
        sketch_all(&s, k, max_hash_for_scaled(scaled), nthreads, files, nf);
        size_t n; hv_t *v = sketch_pairs(&s, abund, &n);
        FILE *o = fopen(out, "w");
        if (!o) die("cannot write", out);
        for (size_t i = 0; i < n; i++) fprintf(o, "%" PRIu64 "\t%u\n", v[i].hash, v[i].abund);
        fclose(o);
        fprintf(stderr, "sketched %" PRIu64 " sequences, %" PRIu64 " bp: %zu hashes\n", s.n_seqs, s.n_bases, n);
        return 0;
    }
    usage();
}
