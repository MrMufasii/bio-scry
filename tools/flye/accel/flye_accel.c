/*
 * flye_accel: C versions of the per-base loops in Flye's Python polishing and
 * consensus stages (flye/polishing/bubbles.py, consensus.py, alignment.py and
 * utils/sam_parser.py, Flye 2.9.6). flye_fast.py swaps them in.
 *
 * Every function computes exactly what the Python it replaces computes, on the
 * same inputs, in the same order, with the same integer and IEEE double
 * arithmetic. Where the Python would index out of range, raise, or meet input
 * these loops do not handle (a non-ASCII string, an unexpected base), the
 * function returns None and the caller runs Flye's own Python instead, so odd
 * inputs behave exactly as before.
 *
 * Why: in the browser Flye's Python runs in Pyodide, about 2x slower than
 * native CPython, and each stage waits for its slowest 1 Mb region.
 */
#define PY_SSIZE_T_CLEAN
#include <Python.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

/* ---------------------------------------------------------------------------- */
/* helpers                                                                       */

/* ASCII data of a str, or NULL (no exception set) when it is not an ASCII str. */
static const char *ascii_data(PyObject *s, Py_ssize_t *len) {
    if (!PyUnicode_Check(s) || !PyUnicode_IS_ASCII(s)) return NULL;
    *len = PyUnicode_GET_LENGTH(s);
    return (const char *)PyUnicode_DATA(s);
}

/* alignment.shift_gaps on raw buffers: out = shifted copy of qry (len n). */
static void shift_gaps_buf(const char *trg, const char *qry, Py_ssize_t n, char *out) {
    /* Python works on "$" + s + "$" */
    Py_ssize_t m = n + 2;
    char *lq = out; /* out has room for m bytes; result is lq[1..m-2] */
    lq[0] = '$';
    memcpy(lq + 1, qry, n);
    lq[m - 1] = '$';
#define LT(i) ((i) == 0 || (i) == m - 1 ? '$' : trg[(i) - 1])
    int is_gap = 0;
    Py_ssize_t gap_start = 0;
    for (Py_ssize_t i = 0; i < m; i++) {
        if (is_gap && lq[i] != '-') {
            is_gap = 0;
            Py_ssize_t swap_left = gap_start - 1, swap_right = i - 1;
            while (swap_left > 0 && swap_right >= gap_start && lq[swap_left] == LT(swap_right)) {
                char t = lq[swap_left];
                lq[swap_left] = lq[swap_right];
                lq[swap_right] = t;
                swap_left--;
                swap_right--;
            }
        }
        if (!is_gap && lq[i] == '-') {
            is_gap = 1;
            gap_start = i;
        }
    }
#undef LT
    memmove(out, out + 1, n);
}

static PyObject *py_shift_gaps(PyObject *self, PyObject *args) {
    PyObject *t, *q;
    if (!PyArg_ParseTuple(args, "UU", &t, &q)) return NULL;
    Py_ssize_t nt, nq;
    const char *trg = ascii_data(t, &nt), *qry = ascii_data(q, &nq);
    if (!trg || !qry || nt != nq) Py_RETURN_NONE;
    char *buf = malloc(nq + 2);
    if (!buf) return PyErr_NoMemory();
    shift_gaps_buf(trg, qry, nq, buf);
    PyObject *r = PyUnicode_FromStringAndSize(buf, nq);
    free(buf);
    return r;
}

/* Both shifted sequences of an alignment, as Flye's profiles compute them:
 *   qry = shift_gaps(trg, qry); trg = shift_gaps(qry, trg)
 * Returns 0 if not applicable. *buf owns both (2 * (n + 2) bytes). */
static int shifted_pair(PyObject *trg_o, PyObject *qry_o, char **buf, const char **ts,
                        const char **qs, Py_ssize_t *n) {
    Py_ssize_t nt, nq;
    const char *trg = ascii_data(trg_o, &nt), *qry = ascii_data(qry_o, &nq);
    if (!trg || !qry || nt != nq) return 0;
    char *b = malloc(2 * (nq + 2));
    if (!b) return 0;
    char *q2 = b, *t2 = b + nq + 2;
    shift_gaps_buf(trg, qry, nq, q2);
    shift_gaps_buf(q2, trg, nq, t2);
    *buf = b;
    *ts = t2;
    *qs = q2;
    *n = nq;
    return 1;
}

/* Insertions recorded per (position, read), as Flye's per-position
 * defaultdict(str) keyed by read id. Chained per position. */
typedef struct {
    int32_t pos, read, next;
    int32_t len;      /* characters appended (all that bubbles needs) */
    int64_t off;      /* in the arena (consensus keeps the characters) */
} Ins;

typedef struct {
    Ins *v;
    int32_t n, cap;
    int32_t *head;    /* per position: first entry, -1 none */
    char *arena;      /* insertion characters, if kept */
    int64_t used, acap;
} InsTable;

static int ins_init(InsTable *t, Py_ssize_t genome_len, int keep_chars) {
    memset(t, 0, sizeof *t);
    t->head = malloc(sizeof(int32_t) * (genome_len > 0 ? genome_len : 1));
    if (!t->head) return 0;
    for (Py_ssize_t i = 0; i < genome_len; i++) t->head[i] = -1;
    if (keep_chars) {
        t->acap = 1 << 16;
        t->arena = malloc(t->acap);
        if (!t->arena) return 0;
    }
    return 1;
}

static void ins_free(InsTable *t) {
    free(t->v);
    free(t->head);
    free(t->arena);
}

/* the entry for (pos, read), created if missing; -1 on allocation failure */
static int32_t ins_entry(InsTable *t, int32_t pos, int32_t read) {
    for (int32_t e = t->head[pos]; e >= 0; e = t->v[e].next)
        if (t->v[e].read == read) return e;
    if (t->n == t->cap) {
        int32_t cap = t->cap ? t->cap * 2 : 1 << 12;
        Ins *v = realloc(t->v, sizeof(Ins) * cap);
        if (!v) return -1;
        t->v = v;
        t->cap = cap;
    }
    /* append to the end of the chain: keeps dict insertion order */
    int32_t e = t->n++;
    t->v[e] = (Ins){pos, read, -1, 0, -1};
    if (t->head[pos] < 0) {
        t->head[pos] = e;
    } else {
        int32_t last = t->head[pos];
        while (t->v[last].next >= 0) last = t->v[last].next;
        t->v[last].next = e;
    }
    return e;
}

/* append one character to an entry's string (consensus) */
static int ins_putc(InsTable *t, int32_t e, char c) {
    Ins *x = &t->v[e];
    if (x->off < 0 || x->off + x->len != t->used) {
        /* not at the arena's end: move it there first */
        if (t->used + x->len + 1 > t->acap) {
            while (t->used + x->len + 1 > t->acap) t->acap *= 2;
            char *a = realloc(t->arena, t->acap);
            if (!a) return 0;
            t->arena = a;
        }
        if (x->len) memmove(t->arena + t->used, t->arena + x->off, x->len);
        x->off = t->used;
        t->used += x->len;
    }
    if (t->used + 1 > t->acap) {
        t->acap *= 2;
        char *a = realloc(t->arena, t->acap);
        if (!a) return 0;
        t->arena = a;
    }
    t->arena[t->used++] = c;
    x->len++;
    return 1;
}

/* Python list index semantics for profile[trg_pos]: -1 if it would raise */
static inline Py_ssize_t py_index(Py_ssize_t i, Py_ssize_t n) {
    if (i < 0) i += n;
    return (i < 0 || i >= n) ? -1 : i;
}

/* alignments as a list of (read_index, trg_start, trg_seq, qry_seq) */
static int unpack_aln(PyObject *item, long *read, Py_ssize_t *start, PyObject **trg, PyObject **qry) {
    if (!PyTuple_Check(item) || PyTuple_GET_SIZE(item) != 4) return 0;
    *read = PyLong_AsLong(PyTuple_GET_ITEM(item, 0));
    *start = PyLong_AsSsize_t(PyTuple_GET_ITEM(item, 1));
    if (PyErr_Occurred()) { PyErr_Clear(); return 0; }
    *trg = PyTuple_GET_ITEM(item, 2);
    *qry = PyTuple_GET_ITEM(item, 3);
    return 1;
}

/* ---------------------------------------------------------------------------- */
/* sam_parser.SynchronizedSamReader._parse_cigar                                 */

static inline char up(char c) { return (c >= 'a' && c <= 'z') ? c - 32 : c; }

static PyObject *py_parse_cigar(PyObject *self, PyObject *args) {
    const char *cig, *read, *ctg;
    Py_ssize_t ncig, nread, nctg;
    Py_ssize_t ctg_pos;
    if (!PyArg_ParseTuple(args, "y#y#y#n", &cig, &ncig, &read, &nread, &ctg, &nctg, &ctg_pos))
        return NULL;

    /* sizes first: one pass to validate and measure */
    Py_ssize_t out_len = 0;
    for (Py_ssize_t i = 0; i < ncig;) {
        if (cig[i] < '0' || cig[i] > '9') Py_RETURN_NONE;
        Py_ssize_t size = 0;
        while (i < ncig && cig[i] >= '0' && cig[i] <= '9') {
            /* Py_ssize_t is 32 bits in Pyodide (wasm32) */
            if (size > (PY_SSIZE_T_MAX - 9) / 10) Py_RETURN_NONE;
            size = size * 10 + (cig[i] - '0');
            i++;
        }
        if (i >= ncig) Py_RETURN_NONE;
        char op = cig[i++];
        if (op == 'M' || op == 'X' || op == '=' || op == 'I' || op == 'D') {
            if (size > PY_SSIZE_T_MAX / 2 - out_len) Py_RETURN_NONE;
            out_len += size;
        }
        else if (op != 'H' && op != 'S') Py_RETURN_NONE; /* N, P: Flye raises */
    }

    PyObject *trg_b = PyBytes_FromStringAndSize(NULL, out_len);
    PyObject *qry_b = PyBytes_FromStringAndSize(NULL, out_len);
    if (!trg_b || !qry_b) { Py_XDECREF(trg_b); Py_XDECREF(qry_b); return NULL; }
    char *ts = PyBytes_AS_STRING(trg_b), *qs = PyBytes_AS_STRING(qry_b);

    Py_ssize_t trg_start = ctg_pos - 1, trg_pos = ctg_pos - 1, qry_start = 0, qry_pos = 0;
    int left_hard = 1, left_soft = 1;
    Py_ssize_t hard_l = 0, hard_r = 0, soft_l = 0, soft_r = 0, k = 0;
    if (trg_pos < 0) goto fallback;
    for (Py_ssize_t i = 0; i < ncig;) {
        Py_ssize_t size = 0;
        while (cig[i] >= '0' && cig[i] <= '9') size = size * 10 + (cig[i++] - '0');
        char op = cig[i++];
        if (op == 'H') {
            if (left_hard) { qry_start += size; hard_l += size; }
            else hard_r += size;
        } else if (op == 'S') {
            qry_pos += size;
            if (left_soft) soft_l += size;
            else soft_r += size;
        } else if (op == 'M' || op == 'X' || op == '=') {
            /* Python slices would come back short here: let Python handle it */
            if (qry_pos + size > nread || trg_pos + size > nctg) goto fallback;
            for (Py_ssize_t j = 0; j < size; j++) {
                qs[k + j] = up(read[qry_pos + j]);
                ts[k + j] = up(ctg[trg_pos + j]);
            }
            k += size; qry_pos += size; trg_pos += size;
        } else if (op == 'I') {
            if (qry_pos + size > nread) goto fallback;
            for (Py_ssize_t j = 0; j < size; j++) { qs[k + j] = up(read[qry_pos + j]); ts[k + j] = '-'; }
            k += size; qry_pos += size;
        } else { /* D */
            if (trg_pos + size > nctg) goto fallback;
            for (Py_ssize_t j = 0; j < size; j++) { qs[k + j] = '-'; ts[k + j] = up(ctg[trg_pos + j]); }
            k += size; trg_pos += size;
        }
        left_hard = 0;
        if (op != 'H') left_soft = 0;
    }
    if (out_len == 0) goto fallback; /* Python divides by zero */

    Py_ssize_t matches = 0;
    for (Py_ssize_t i = 0; i < out_len; i++) matches += ts[i] == qs[i];
    double err_rate = 1.0 - (double)matches / (double)out_len;

    Py_ssize_t qry_end = qry_pos + hard_l;
    Py_ssize_t qry_len = qry_end + hard_r;
    qry_start += soft_l;
    qry_end -= soft_r;
    return Py_BuildValue("(nnnNnnnNd)", trg_start, trg_pos, nctg, trg_b,
                         qry_start, qry_end, qry_len, qry_b, err_rate);
fallback:
    Py_DECREF(trg_b);
    Py_DECREF(qry_b);
    Py_RETURN_NONE;
}

/* ---------------------------------------------------------------------------- */
/* bubbles._compute_profile                                                      */
/*
 * bubble_profile(alignments, genome_len) for the alignments that pass the length
 * filter. Returns (coverage, num_deletions, num_missmatch, propagated_ins) as
 * bytes of int32 per position, or None.
 */
static PyObject *py_bubble_profile(PyObject *self, PyObject *args) {
    PyObject *alns;
    Py_ssize_t glen;
    if (!PyArg_ParseTuple(args, "O!n", &PyList_Type, &alns, &glen)) return NULL;
    if (glen <= 0 || glen > INT32_MAX / 8 || glen > PY_SSIZE_T_MAX / 8) Py_RETURN_NONE;

    PyObject *cov_b = PyBytes_FromStringAndSize(NULL, glen * 4);
    PyObject *del_b = PyBytes_FromStringAndSize(NULL, glen * 4);
    PyObject *mm_b = PyBytes_FromStringAndSize(NULL, glen * 4);
    PyObject *pi_b = PyBytes_FromStringAndSize(NULL, glen * 4);
    int32_t *diff = calloc(glen + 1, sizeof(int32_t));
    InsTable ins;
    int ok_ins = ins_init(&ins, glen, 0);
    if (!cov_b || !del_b || !mm_b || !pi_b || !diff || !ok_ins) {
        Py_XDECREF(cov_b); Py_XDECREF(del_b); Py_XDECREF(mm_b); Py_XDECREF(pi_b);
        free(diff); ins_free(&ins);
        return PyErr_NoMemory();
    }
    int32_t *cov = (int32_t *)PyBytes_AS_STRING(cov_b), *ndel = (int32_t *)PyBytes_AS_STRING(del_b);
    int32_t *nmm = (int32_t *)PyBytes_AS_STRING(mm_b), *pins = (int32_t *)PyBytes_AS_STRING(pi_b);
    memset(cov, 0, glen * 4); memset(ndel, 0, glen * 4); memset(nmm, 0, glen * 4);

    Py_ssize_t na = PyList_GET_SIZE(alns);
    for (Py_ssize_t a = 0; a < na; a++) {
        long read; Py_ssize_t trg_pos; PyObject *to, *qo;
        char *buf = NULL; const char *ts, *qs; Py_ssize_t n;
        if (!unpack_aln(PyList_GET_ITEM(alns, a), &read, &trg_pos, &to, &qo)) goto fallback;
        if (!shifted_pair(to, qo, &buf, &ts, &qs, &n)) goto fallback;
        int32_t cur_e = -1; Py_ssize_t cur_p = -1;
        for (Py_ssize_t i = 0; i < n; i++) {
            char t = ts[i], q = qs[i];
            if (t == '-') trg_pos--;
            Py_ssize_t p = py_index(trg_pos, glen);
            if (p < 0) { free(buf); goto fallback; }
            if (t == '-') {
                if (p != cur_p) { cur_e = ins_entry(&ins, (int32_t)p, (int32_t)read); cur_p = p; }
                if (cur_e < 0) { free(buf); goto fallback; }
                ins.v[cur_e].len++;
            } else {
                cur_p = -1;
                cov[p]++;
                if (q == '-') ndel[p]++;
                else if (t != q) nmm[p]++;
            }
            trg_pos++;
        }
        free(buf);
    }

    /* propagated_ins: each (position, read) insertion of length span adds 1 to
     * positions [i - span, i + span] clipped to the contig (one range, so a
     * difference array gives the same integers) */
    for (int32_t e = 0; e < ins.n; e++) {
        Py_ssize_t i = ins.v[e].pos, span = ins.v[e].len;
        Py_ssize_t lo = i - span < 0 ? 0 : i - span;
        Py_ssize_t hi = i + span + 1 > glen ? glen : i + span + 1;
        diff[lo]++;
        diff[hi]--;
    }
    int32_t run = 0;
    for (Py_ssize_t i = 0; i < glen; i++) { run += diff[i]; pins[i] = run; }

    free(diff); ins_free(&ins);
    return Py_BuildValue("(NNNN)", cov_b, del_b, mm_b, pi_b);
fallback:
    PyErr_Clear();
    Py_DECREF(cov_b); Py_DECREF(del_b); Py_DECREF(mm_b); Py_DECREF(pi_b);
    free(diff); ins_free(&ins);
    Py_RETURN_NONE;
}

/* ---------------------------------------------------------------------------- */
/* bubbles._get_partition (with _is_solid_kmer and _is_simple_kmer)             */

static PyObject *py_bubble_partition(PyObject *self, PyObject *args) {
    const char *cov_c, *del_c, *mm_c, *pi_c; Py_ssize_t n1, n2, n3, n4;
    PyObject *ref_o;
    Py_ssize_t SOLID, SIMPLE, MAXB;
    double MISS, INS;
    if (!PyArg_ParseTuple(args, "y#y#y#y#Unnndd", &cov_c, &n1, &del_c, &n2, &mm_c, &n3, &pi_c, &n4,
                          &ref_o, &SOLID, &SIMPLE, &MAXB, &MISS, &INS))
        return NULL;
    Py_ssize_t len = n1 / 4, nref;
    const char *ref = ascii_data(ref_o, &nref);
    if (!ref || n2 != n1 || n3 != n1 || n4 != n1 || nref < len || SOLID <= 0 || SIMPLE <= 0)
        Py_RETURN_NONE;
    const int32_t *cov = (const int32_t *)cov_c, *ndel = (const int32_t *)del_c;
    const int32_t *nmm = (const int32_t *)mm_c, *pins = (const int32_t *)pi_c;

    char *solid = calloc(len + 1, 1);
    if (!solid) return PyErr_NoMemory();
    Py_ssize_t pos = 0;
    while (pos < len - SOLID) {
        int is_solid = 1;
        for (Py_ssize_t i = pos; i < pos + SOLID; i++) {
            if (cov[i] == 0) { is_solid = 0; break; }
            double miss = (double)(nmm[i] + ndel[i]) / (double)cov[i];
            double ins = (double)pins[i] / (double)cov[i];
            if (miss > MISS || ins > INS) { is_solid = 0; break; }
        }
        if (is_solid) {
            for (Py_ssize_t i = pos; i < pos + SOLID; i++) solid[i] = 1;
            pos += SOLID;
        } else {
            pos++;
        }
    }

    PyObject *partition = PyList_New(0);
    if (!partition) { free(solid); return NULL; }
    Py_ssize_t prev = SOLID, long_bubbles = 0, ext = SIMPLE * 2;
    pos = SOLID;
    while (pos < len - SOLID) {
        Py_ssize_t cur = pos + SIMPLE / 2;
        int landmark = 1;
        for (Py_ssize_t i = pos; i < pos + SIMPLE && i < len; i++)
            if (!solid[i]) { landmark = 0; break; }
        if (landmark) {
            /* _is_simple_kmer(profile, cur): nucl_str = profile[cur - ext/2 : cur + ext/2] */
            Py_ssize_t s = cur - ext / 2, e = cur + ext / 2;
            if (s < 0 || e > len) goto fallback; /* Python slices would differ */
            const char *nu = ref + s;
            Py_ssize_t nn = e - s;
            for (Py_ssize_t i = ext / 2 - SIMPLE / 2; i < ext / 2 + SIMPLE / 2 - 1; i++) {
                if (i < 0 || i + 1 >= nn) goto fallback;
                if (nu[i] == nu[i + 1]) { landmark = 0; break; }
            }
            for (int shift = 0; landmark && shift < 2; shift++) {
                for (Py_ssize_t i = 0; i < SIMPLE - shift - 1; i++) {
                    Py_ssize_t p = ext / 2 - SIMPLE + shift + i * 2;
                    if (p < 0 || p + 4 > nn) goto fallback;
                    if (nu[p] == nu[p + 2] && nu[p + 1] == nu[p + 3]) { landmark = 0; break; }
                }
            }
        }
        if (pos - prev > MAXB) long_bubbles++;
        if (landmark || pos - prev > MAXB) {
            PyObject *v = PyLong_FromSsize_t(cur);
            if (!v || PyList_Append(partition, v) < 0) { Py_XDECREF(v); goto error; }
            Py_DECREF(v);
            prev = cur;
            pos += SOLID;
        } else {
            pos++;
        }
    }
    free(solid);
    return Py_BuildValue("(Nn)", partition, long_bubbles);
fallback:
    free(solid);
    Py_DECREF(partition);
    Py_RETURN_NONE;
error:
    free(solid);
    Py_DECREF(partition);
    return NULL;
}

/* ---------------------------------------------------------------------------- */
/* bubbles._get_bubble_seqs: the branches                                        */
/*
 * bubble_branches(alignments, ext_partition, to_acgt) with alignments as
 * (trg_start, trg_end, trg_seq, qry_seq) (unshifted). Returns a list with one
 * list of branch strings per bubble, or None.
 */

static Py_ssize_t bisect_right(const Py_ssize_t *a, Py_ssize_t n, Py_ssize_t x) {
    Py_ssize_t lo = 0, hi = n;
    while (lo < hi) {
        Py_ssize_t mid = (lo + hi) / 2;
        if (x < a[mid]) hi = mid;
        else lo = mid + 1;
    }
    return lo;
}

static int is_acgt(const char *s, Py_ssize_t n) {
    for (Py_ssize_t i = 0; i < n; i++) {
        switch (s[i]) {
        case 'A': case 'C': case 'G': case 'T': case 'a': case 'c': case 'g': case 't': break;
        default: return 0;
        }
    }
    return 1;
}

/* qry[from:to].replace("-", "") through to_acgt, appended to lists[bid] */
static int add_branch(PyObject *lists, Py_ssize_t bid, const char *q, Py_ssize_t from, Py_ssize_t to,
                      PyObject *to_acgt, char *tmp) {
    Py_ssize_t k = 0;
    for (Py_ssize_t i = from; i < to; i++) if (q[i] != '-') tmp[k++] = q[i];
    PyObject *s = PyUnicode_FromStringAndSize(tmp, k);
    if (!s) return 0;
    if (!is_acgt(tmp, k)) {
        PyObject *c = PyObject_CallOneArg(to_acgt, s);
        Py_DECREF(s);
        if (!c) return 0;
        s = c;
    }
    int r = PyList_Append(PyList_GET_ITEM(lists, bid), s);
    Py_DECREF(s);
    return r == 0;
}

static PyObject *py_bubble_branches(PyObject *self, PyObject *args) {
    PyObject *alns, *part_o, *to_acgt;
    if (!PyArg_ParseTuple(args, "O!O!O", &PyList_Type, &alns, &PyList_Type, &part_o, &to_acgt))
        return NULL;
    Py_ssize_t np = PyList_GET_SIZE(part_o);
    if (np < 2) Py_RETURN_NONE;
    Py_ssize_t *ext = malloc(sizeof(Py_ssize_t) * np);
    PyObject *lists = PyList_New(np - 1);
    char *tmp = NULL;
    if (!ext || !lists) { free(ext); Py_XDECREF(lists); return PyErr_NoMemory(); }
    for (Py_ssize_t i = 0; i < np; i++) {
        ext[i] = PyLong_AsSsize_t(PyList_GET_ITEM(part_o, i));
        if (PyErr_Occurred()) goto fallback;
    }
    for (Py_ssize_t i = 0; i < np - 1; i++) {
        PyObject *l = PyList_New(0);
        if (!l) goto error;
        PyList_SET_ITEM(lists, i, l);
    }
    Py_ssize_t tmpcap = 0;
    Py_ssize_t na = PyList_GET_SIZE(alns);
    for (Py_ssize_t a = 0; a < na; a++) {
        PyObject *item = PyList_GET_ITEM(alns, a);
        if (!PyTuple_Check(item) || PyTuple_GET_SIZE(item) != 4) goto fallback;
        Py_ssize_t trg_start = PyLong_AsSsize_t(PyTuple_GET_ITEM(item, 0));
        Py_ssize_t trg_end = PyLong_AsSsize_t(PyTuple_GET_ITEM(item, 1));
        if (PyErr_Occurred()) goto fallback;
        Py_ssize_t nt, nq;
        const char *t = ascii_data(PyTuple_GET_ITEM(item, 2), &nt);
        const char *q = ascii_data(PyTuple_GET_ITEM(item, 3), &nq);
        if (!t || !q || nt != nq) goto fallback;
        if (nq + 1 > tmpcap) {
            tmpcap = nq + 1;
            char *nt2 = realloc(tmp, tmpcap);
            if (!nt2) goto nomem;
            tmp = nt2;
        }

        Py_ssize_t bid = bisect_right(ext, np, trg_start) - 1;
        if (bid < 0 || bid + 1 >= np) goto fallback; /* Python would index differently or raise */
        Py_ssize_t next_start = ext[bid + 1];
        int chrom_end = trg_end >= ext[np - 1];
        int incomplete = trg_start > ext[bid];
        Py_ssize_t trg_pos = trg_start, branch_start = 0;
        for (Py_ssize_t i = 0; i < nt; i++) {
            if (t[i] == '-') continue;
            if (trg_pos >= next_start) {
                if (!incomplete && !add_branch(lists, bid, q, branch_start, i, to_acgt, tmp)) goto error;
                incomplete = 0;
                bid = bisect_right(ext, np, trg_pos) - 1;
                if (bid < 0 || bid + 1 >= np) goto fallback;
                next_start = ext[bid + 1];
                branch_start = i;
            }
            trg_pos++;
        }
        if (chrom_end && !add_branch(lists, np - 2, q, branch_start, nq, to_acgt, tmp)) goto error;
    }
    free(ext); free(tmp);
    return lists;
fallback:
    PyErr_Clear();
    free(ext); free(tmp); Py_DECREF(lists);
    Py_RETURN_NONE;
nomem:
    PyErr_NoMemory();
error:
    free(ext); free(tmp); Py_DECREF(lists);
    return NULL;
}

/* ---------------------------------------------------------------------------- */
/* consensus._contig_profile + consensus._flatten_profile                        */
/*
 * consensus_sequence(alignments, genome_len) with alignments as
 * (read_index, trg_start, trg_seq, qry_seq). Returns the flattened consensus
 * string, or None.
 */

/* match keys in Python's sorted() order of one-character strings */
static const char KEYS[] = "-ACGNT";
#define NK 6

static int key_slot(char c) {
    switch (c) {
    case '-': return 0; case 'A': return 1; case 'C': return 2;
    case 'G': return 3; case 'N': return 4; case 'T': return 5;
    default: return -1;
    }
}

static int str_less(const char *a, int32_t na, const char *b, int32_t nb) {
    int32_t m = na < nb ? na : nb;
    int c = memcmp(a, b, m);
    return c < 0 || (c == 0 && na < nb);
}

static PyObject *py_consensus_sequence(PyObject *self, PyObject *args) {
    PyObject *alns;
    Py_ssize_t glen;
    if (!PyArg_ParseTuple(args, "O!n", &PyList_Type, &alns, &glen)) return NULL;
    if (glen <= 0 || glen > INT32_MAX / 8 || glen > PY_SSIZE_T_MAX / 8) Py_RETURN_NONE;

    int32_t *counts = calloc((size_t)glen * NK, sizeof(int32_t));
    InsTable ins;
    int ok_ins = ins_init(&ins, glen, 1);
    char *out = NULL;
    if (!counts || !ok_ins) { free(counts); ins_free(&ins); return PyErr_NoMemory(); }

    Py_ssize_t na = PyList_GET_SIZE(alns);
    for (Py_ssize_t a = 0; a < na; a++) {
        long read; Py_ssize_t trg_pos; PyObject *to, *qo;
        char *buf = NULL; const char *ts, *qs; Py_ssize_t n;
        if (!unpack_aln(PyList_GET_ITEM(alns, a), &read, &trg_pos, &to, &qo)) goto fallback;
        if (!shifted_pair(to, qo, &buf, &ts, &qs, &n)) goto fallback;
        int32_t cur_e = -1; Py_ssize_t cur_p = -1;
        for (Py_ssize_t i = 0; i < n; i++) {
            char t = ts[i], q = qs[i];
            if (t == '-') trg_pos--;
            if (trg_pos >= glen) trg_pos -= glen;
            Py_ssize_t p = py_index(trg_pos, glen);
            if (p < 0) { free(buf); goto fallback; }
            if (t == '-' && q != '-') {
                if (p != cur_p) { cur_e = ins_entry(&ins, (int32_t)p, (int32_t)read); cur_p = p; }
                if (cur_e < 0 || !ins_putc(&ins, cur_e, q)) { free(buf); goto fallback; }
            } else {
                cur_p = -1;
                int k = key_slot(q);
                if (k < 0) { free(buf); goto fallback; }
                counts[(size_t)p * NK + k]++;
            }
            trg_pos++;
        }
        free(buf);
    }

    /* flatten */
    int64_t cap = glen + (int64_t)ins.used + 16, used = 0;
    out = malloc(cap);
    int32_t *grp = malloc(sizeof(int32_t) * (ins.n > 0 ? ins.n : 1));
    int32_t *grp_n = malloc(sizeof(int32_t) * (ins.n > 0 ? ins.n : 1));
    if (!out || !grp || !grp_n) { free(grp); free(grp_n); goto nomem; }
    for (Py_ssize_t p = 0; p < glen; p++) {
        const int32_t *c = counts + (size_t)p * NK;
        int32_t total = 0;
        for (int k = 0; k < NK; k++) total += c[k];
        /* max(sorted(pos_matches), key=pos_matches.get): "-" is always a key
         * (pos_matches["-"] on a defaultdict adds it); other keys have count > 0 */
        int best = 0;
        for (int k = 1; k < NK; k++) if (c[k] > 0 && c[k] > c[best]) best = k;
        int32_t del_num = c[0];

        /* ins_group: count equal insertion strings; first group of max count in
         * sorted string order */
        int32_t ngrp = 0, num_ins = 0;
        for (int32_t e = ins.head[p]; e >= 0; e = ins.v[e].next) {
            num_ins++;
            const Ins *x = &ins.v[e];
            int32_t g;
            for (g = 0; g < ngrp; g++) {
                const Ins *y = &ins.v[grp[g]];
                if (y->len == x->len && memcmp(ins.arena + y->off, ins.arena + x->off, x->len) == 0) break;
            }
            if (g == ngrp) { grp[ngrp] = e; grp_n[ngrp] = 0; ngrp++; }
            grp_n[g]++;
        }
        int32_t bi = -1;
        for (int32_t g = 0; g < ngrp; g++) {
            if (bi < 0 || grp_n[g] > grp_n[bi]) { bi = g; continue; }
            if (grp_n[g] == grp_n[bi]) {
                const Ins *x = &ins.v[grp[g]], *y = &ins.v[grp[bi]];
                if (str_less(ins.arena + x->off, x->len, ins.arena + y->off, y->len)) bi = g;
            }
        }
        int is_deletion = best == 0 || del_num > total / 3;
        int is_insertion = 0;
        if (bi >= 0) {
            const Ins *x = &ins.v[grp[bi]];
            int is_dash = x->len == 1 && ins.arena[x->off] == '-';
            is_insertion = x->len > 0 && !is_dash && num_ins > total / 3;
        }
        if (!is_deletion) out[used++] = KEYS[best];
        if (is_insertion) {
            const Ins *x = &ins.v[grp[bi]];
            memcpy(out + used, ins.arena + x->off, x->len);
            used += x->len;
        }
    }
    free(grp); free(grp_n);
    PyObject *r = PyUnicode_FromStringAndSize(out, used);
    free(out); free(counts); ins_free(&ins);
    return r;
fallback:
    PyErr_Clear();
    free(out); free(counts); ins_free(&ins);
    Py_RETURN_NONE;
nomem:
    free(out); free(counts); ins_free(&ins);
    return PyErr_NoMemory();
}

/* ---------------------------------------------------------------------------- */
/* bubble_finish: bubbles._postprocess_bubbles, _split_long_bubbles, the        */
/* position shift in _thread_worker and _output_bubbles, on the bubbles that    */
/* _get_bubble_seqs makes from (ext_partition, ref, branches).                  */
/*                                                                              */
/* bubble_finish(contig_id, ext_partition, ref, branches, max_bubble,           */
/*               max_branches, offset) -> (text, n_bubbles, n_empty, n_long)    */
/* or None (non-ASCII strings, unexpected types).                               */

typedef struct { const char *s; Py_ssize_t n; } piece;
typedef struct { Py_ssize_t len, idx; } len_idx;

static int cmp_len_idx(const void *a, const void *b) {
    const len_idx *x = a, *y = b;
    if (x->len != y->len) return x->len < y->len ? -1 : 1;
    return x->idx < y->idx ? -1 : (x->idx > y->idx);
}

/* sorted(items, key=len) (stable) as an index order into `order` */
static void stable_len_order(const piece *items, Py_ssize_t n, len_idx *tmp, Py_ssize_t *order) {
    for (Py_ssize_t i = 0; i < n; i++) { tmp[i].len = items[i].n; tmp[i].idx = i; }
    qsort(tmp, (size_t)n, sizeof *tmp, cmp_len_idx);
    for (Py_ssize_t i = 0; i < n; i++) order[i] = tmp[i].idx;
}

typedef struct { char *buf; size_t len, cap; } sbuf;

static int sb_put(sbuf *b, const char *s, size_t n) {
    if (b->len + n > b->cap) {
        size_t cap = b->cap ? b->cap : 1 << 20;
        while (cap < b->len + n) cap *= 2;
        char *nb = realloc(b->buf, cap);
        if (!nb) return -1;
        b->buf = nb; b->cap = cap;
    }
    memcpy(b->buf + b->len, s, n);
    b->len += n;
    return 0;
}

static int sb_header(sbuf *b, const char *ctg, Py_ssize_t nctg, long long pos, Py_ssize_t nbr, long long sub) {
    char num[96];
    if (sb_put(b, ">", 1) || sb_put(b, ctg, (size_t)nctg)) return -1;
    int k = snprintf(num, sizeof num, " %lld %zd %lld\n", pos, nbr, sub);
    return sb_put(b, num, (size_t)k);
}

static int sb_bubble(sbuf *b, const char *ctg, Py_ssize_t nctg, long long pos, long long sub,
                     piece cons, const piece *br, Py_ssize_t nbr) {
    char num[32];
    if (sb_header(b, ctg, nctg, pos, nbr, sub)) return -1;
    if (sb_put(b, cons.s, (size_t)cons.n) || sb_put(b, "\n", 1)) return -1;
    for (Py_ssize_t i = 0; i < nbr; i++) {
        int k = snprintf(num, sizeof num, ">%zd\n", i);
        if (sb_put(b, num, (size_t)k) || sb_put(b, br[i].s, (size_t)br[i].n) || sb_put(b, "\n", 1)) return -1;
    }
    return 0;
}

static PyObject *py_bubble_finish(PyObject *self, PyObject *args) {
    PyObject *ctg_o, *ext_o, *ref_o, *branches_o;
    long long max_bubble, max_branches, offset;
    if (!PyArg_ParseTuple(args, "OOOOLLL", &ctg_o, &ext_o, &ref_o, &branches_o,
                          &max_bubble, &max_branches, &offset)) return NULL;
    Py_ssize_t nctg, nref;
    const char *ctg = ascii_data(ctg_o, &nctg), *ref = ascii_data(ref_o, &nref);
    if (!ctg || !ref || !PyList_CheckExact(ext_o) || !PyList_CheckExact(branches_o)
        || max_bubble <= 0 || max_branches <= 0) Py_RETURN_NONE;
    Py_ssize_t nb = PyList_GET_SIZE(branches_o);
    if (PyList_GET_SIZE(ext_o) != nb + 1) Py_RETURN_NONE;

    sbuf out = {0};
    long long n_bubbles = 0, n_empty = 0, n_long = 0;
    Py_ssize_t cap = 0;
    piece *br = NULL, *kept = NULL, *tmpb = NULL, *chunk = NULL;
    len_idx *tmp = NULL;
    Py_ssize_t *order = NULL;
    int fail = 0; /* 1: give up (None), -1: memory */

    for (Py_ssize_t i = 0; i < nb && !fail; i++) {
        PyObject *lo = PyList_GET_ITEM(ext_o, i), *hi = PyList_GET_ITEM(ext_o, i + 1);
        PyObject *bl = PyList_GET_ITEM(branches_o, i);
        if (!PyLong_CheckExact(lo) || !PyLong_CheckExact(hi) || !PyList_CheckExact(bl)) { fail = 1; break; }
        long long p_left = PyLong_AsLongLong(lo), p_right = PyLong_AsLongLong(hi);
        if (PyErr_Occurred()) { PyErr_Clear(); fail = 1; break; }
        /* consensus = ref[p_left:p_right] (Python slice semantics, both >= 0 here) */
        if (p_left < 0 || p_right < 0) { fail = 1; break; }
        Py_ssize_t a = (Py_ssize_t)(p_left < nref ? p_left : nref), z = (Py_ssize_t)(p_right < nref ? p_right : nref);
        piece cons = {ref + a, z > a ? z - a : 0};
        Py_ssize_t n = PyList_GET_SIZE(bl);
        if (n > cap) {
            cap = n * 2;
            free(br); free(kept); free(tmpb); free(chunk); free(tmp); free(order);
            br = malloc(sizeof *br * cap); kept = malloc(sizeof *kept * cap);
            tmpb = malloc(sizeof *tmpb * cap); chunk = malloc(sizeof *chunk * cap);
            tmp = malloc(sizeof *tmp * cap); order = malloc(sizeof *order * cap);
            if (!br || !kept || !tmpb || !chunk || !tmp || !order) { fail = -1; break; }
        }
        for (Py_ssize_t k = 0; k < n; k++) {
            br[k].s = ascii_data(PyList_GET_ITEM(bl, k), &br[k].n);
            if (!br[k].s) { fail = 1; break; }
        }
        if (fail) break;

        /* _postprocess_bubbles */
        if (n == 0) { n_empty++; continue; }
        stable_len_order(br, n, tmp, order);
        piece median = br[order[n / 2]];
        if (median.n == 0) { n_empty++; continue; }
        Py_ssize_t nk = 0;
        for (Py_ssize_t k = 0; k < n; k++) {
            Py_ssize_t d = br[k].n - median.n;
            if (d < 0) d = -d;
            double incons = (double)d / (double)median.n;
            if (incons < 0.5 && br[k].n > 0) kept[nk++] = br[k];
        }
        if (nk == 0) { n_empty++; continue; }
        {
            Py_ssize_t d = median.n - cons.n;
            if (d < 0) d = -d;
            if (d > median.n / 2) cons = median;  /* lengths >= 0: // is / */
        }
        if (nk > max_branches) {
            Py_ssize_t left = nk / 2 - (Py_ssize_t)(max_branches / 2), right = left + (Py_ssize_t)max_branches;
            stable_len_order(kept, nk, tmp, order);
            for (Py_ssize_t k = left; k < right; k++) tmpb[k - left] = kept[order[k]];
            nk = right - left;
            memcpy(kept, tmpb, sizeof *kept * nk);
        }

        /* _split_long_bubbles */
        stable_len_order(kept, nk, tmp, order);
        piece median2 = kept[order[nk / 2]];
        Py_ssize_t num_chunks = median2.n / (Py_ssize_t)max_bubble;
        long long pos = p_left + offset;  /* b.position += ctg_region.start */
        if (num_chunks > 1) {
            n_long++;
            for (Py_ssize_t part = 0; part < num_chunks; part++) {
                for (Py_ssize_t k = 0; k < nk; k++) {
                    Py_ssize_t cl = kept[k].n / num_chunks, s = part * cl;
                    Py_ssize_t e = part != num_chunks - 1 ? (part + 1) * cl : kept[k].n;
                    chunk[k].s = kept[k].s + s;
                    chunk[k].n = e > s ? e - s : 0;
                }
                if (sb_bubble(&out, ctg, nctg, pos, part, chunk[0], chunk, nk)) { fail = -1; break; }
                n_bubbles++;
            }
        } else {
            if (sb_bubble(&out, ctg, nctg, pos, 0, cons, kept, nk)) fail = -1;
            n_bubbles++;
        }
    }
    free(br); free(kept); free(tmpb); free(chunk); free(tmp); free(order);
    if (fail) {
        free(out.buf);
        if (fail < 0) return PyErr_NoMemory();
        Py_RETURN_NONE;
    }
    PyObject *text = PyUnicode_DecodeASCII(out.buf ? out.buf : "", (Py_ssize_t)out.len, NULL);
    free(out.buf);
    if (!text) return NULL;
    return Py_BuildValue("(NLLL)", text, n_bubbles, n_empty, n_long);
}

/* ---------------------------------------------------------------------------- */

static PyMethodDef methods[] = {
    {"bubble_finish", py_bubble_finish, METH_VARARGS,
     "bubbles: postprocess, split, shift and output of the _get_bubble_seqs bubbles, or None"},
    {"shift_gaps", py_shift_gaps, METH_VARARGS, "alignment.shift_gaps, or None"},
    {"parse_cigar", py_parse_cigar, METH_VARARGS, "SynchronizedSamReader._parse_cigar, or None"},
    {"bubble_profile", py_bubble_profile, METH_VARARGS, "bubbles._compute_profile counts, or None"},
    {"bubble_partition", py_bubble_partition, METH_VARARGS, "bubbles._get_partition, or None"},
    {"bubble_branches", py_bubble_branches, METH_VARARGS, "bubbles._get_bubble_seqs branches, or None"},
    {"consensus_sequence", py_consensus_sequence, METH_VARARGS,
     "consensus._flatten_profile(_contig_profile(...)), or None"},
    {NULL, NULL, 0, NULL},
};

static struct PyModuleDef module = {PyModuleDef_HEAD_INIT, "flye_accel", NULL, -1, methods};

PyMODINIT_FUNC PyInit_flye_accel(void) { return PyModule_Create(&module); }
