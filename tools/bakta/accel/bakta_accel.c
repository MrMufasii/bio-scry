/*
 * bakta_accel: C versions of Bakta's per-base / per-pair Python loops.
 * Built for native CPython and for Pyodide (tools/bakta/build-accel.sh);
 * bakta_fast.py swaps them in. Each function computes exactly what the Python
 * it replaces computes, or returns None so the caller runs Bakta's own Python.
 *
 *   translate(nt: str, lut: bytes) -> str | None
 *       Codon-by-codon translation of an A/C/G/T string (length a multiple of
 *       3) with a 64-entry lookup table (index 16*a + 4*b + c, A=0 C=1 G=2 T=3).
 *       None if nt holds any other character.
 *
 *   sorf_overlaps(sorfs, cdss, others) -> list[int]
 *       s_orf.filter_sorf: indices of the sORFs to discard. sorfs and cdss are
 *       sequences of (start, stop, frame) int tuples, others of (start, stop).
 *       None if a value is not an int that fits in 64 bits.
 */
#define PY_SSIZE_T_CLEAN
#include <Python.h>
#include <stdint.h>
#include <stdlib.h>

/* ---------------------------------------------------------------- translate */

static PyObject *translate(PyObject *self, PyObject *args) {
    PyObject *nt;
    Py_buffer lut;
    if (!PyArg_ParseTuple(args, "Uy*", &nt, &lut)) return NULL;
    if (lut.len != 64 || PyUnicode_KIND(nt) != PyUnicode_1BYTE_KIND) {
        PyBuffer_Release(&lut);
        Py_RETURN_NONE;
    }
    Py_ssize_t n = PyUnicode_GET_LENGTH(nt);
    if (n % 3) {
        PyBuffer_Release(&lut);
        Py_RETURN_NONE;
    }
    const unsigned char *s = PyUnicode_1BYTE_DATA(nt);
    const unsigned char *t = lut.buf;
    for (int i = 0; i < 64; i++)
        if (t[i] >= 128) { PyBuffer_Release(&lut); Py_RETURN_NONE; }
    signed char code[256];
    memset(code, -1, sizeof code);
    code['A'] = 0; code['C'] = 1; code['G'] = 2; code['T'] = 3;
    PyObject *out = PyUnicode_New(n / 3, 127);
    if (!out) { PyBuffer_Release(&lut); return NULL; }
    unsigned char *o = PyUnicode_1BYTE_DATA(out);
    for (Py_ssize_t i = 0, j = 0; i < n; i += 3, j++) {
        int a = code[s[i]], b = code[s[i + 1]], c = code[s[i + 2]];
        if ((a | b | c) < 0) {
            Py_DECREF(out);
            PyBuffer_Release(&lut);
            Py_RETURN_NONE;
        }
        o[j] = t[(a << 4) | (b << 2) | c];
    }
    PyBuffer_Release(&lut);
    return out;
}

/* ------------------------------------------------------------ sorf_overlaps */

/* Read a sequence of int tuples (width fields each) into a flat int64 array.
 * Returns 1 on success, 0 if a value is not a plain int in range (no error set),
 * -1 on a Python error. */
static int read_tuples(PyObject *seq, int width, int64_t **out, Py_ssize_t *count) {
    PyObject *fast = PySequence_Fast(seq, "expected a sequence");
    if (!fast) return -1;
    Py_ssize_t n = PySequence_Fast_GET_SIZE(fast);
    int64_t *v = malloc(sizeof(int64_t) * (size_t)(n * width + 1));
    if (!v) { Py_DECREF(fast); PyErr_NoMemory(); return -1; }
    for (Py_ssize_t i = 0; i < n; i++) {
        PyObject *t = PySequence_Fast_GET_ITEM(fast, i);
        if (!PyTuple_CheckExact(t) || PyTuple_GET_SIZE(t) != width) goto giveup;
        for (int k = 0; k < width; k++) {
            PyObject *x = PyTuple_GET_ITEM(t, k);
            if (!PyLong_CheckExact(x)) goto giveup;
            int overflow = 0;
            long long y = PyLong_AsLongLongAndOverflow(x, &overflow);
            if (overflow || (y == -1 && PyErr_Occurred())) { PyErr_Clear(); goto giveup; }
            v[i * width + k] = y;
        }
    }
    Py_DECREF(fast);
    *out = v;
    *count = n;
    return 1;
giveup:
    Py_DECREF(fast);
    free(v);
    return 0;
}

static PyObject *sorf_overlaps(PyObject *self, PyObject *args) {
    PyObject *sorfs_o, *cdss_o, *others_o;
    if (!PyArg_ParseTuple(args, "OOO", &sorfs_o, &cdss_o, &others_o)) return NULL;
    int64_t *sorfs = NULL, *cdss = NULL, *others = NULL;
    Py_ssize_t ns, nc, no;
    int r;
    PyObject *result = NULL;
    if ((r = read_tuples(sorfs_o, 3, &sorfs, &ns)) != 1) goto done;
    if ((r = read_tuples(cdss_o, 3, &cdss, &nc)) != 1) goto done;
    if ((r = read_tuples(others_o, 2, &others, &no)) != 1) goto done;
    result = PyList_New(0);
    if (!result) goto done;
    for (Py_ssize_t i = 0; i < ns; i++) {
        int64_t s_start = sorfs[3 * i], s_stop = sorfs[3 * i + 1], s_frame = sorfs[3 * i + 2];
        int discard = 0;
        /* filter_sorf, CDS loop: the same-strand and opposite-strand branches
         * apply the same two tests, so the strand does not enter. */
        for (Py_ssize_t j = 0; j < nc && !discard; j++) {
            int64_t c_start = cdss[3 * j], c_stop = cdss[3 * j + 1], c_frame = cdss[3 * j + 2];
            if (s_frame == c_frame) {
                if (!(c_stop < s_start || c_start > s_stop)) discard = 1;
            } else if (s_start >= c_start && s_stop <= c_stop) {
                discard = 1;
            }
        }
        /* rRNAs, then tRNAs/tmRNAs, then CRISPR arrays: plain overlap */
        for (Py_ssize_t j = 0; j < no && !discard; j++) {
            if (!(s_stop < others[2 * j] || s_start > others[2 * j + 1])) discard = 1;
        }
        if (discard) {
            PyObject *k = PyLong_FromSsize_t(i);
            if (!k || PyList_Append(result, k) < 0) {
                Py_XDECREF(k);
                Py_CLEAR(result);
                goto done;
            }
            Py_DECREF(k);
        }
    }
done:
    free(sorfs);
    free(cdss);
    free(others);
    if (r == -1) return NULL;
    if (r == 0) Py_RETURN_NONE;
    return result;
}

static PyMethodDef methods[] = {
    {"translate", translate, METH_VARARGS, "Translate an A/C/G/T string with a 64-codon table."},
    {"sorf_overlaps", sorf_overlaps, METH_VARARGS, "Indices of sORFs that s_orf.filter_sorf discards."},
    {NULL, NULL, 0, NULL},
};

static struct PyModuleDef module = {PyModuleDef_HEAD_INIT, "bakta_accel", NULL, -1, methods};

PyMODINIT_FUNC PyInit_bakta_accel(void) { return PyModule_Create(&module); }
