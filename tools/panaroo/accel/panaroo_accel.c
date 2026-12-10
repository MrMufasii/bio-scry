/* C versions of Panaroo's hot Python loops (see panaroo_fast.py, which swaps
 * them in, and tools/common/PY-ACCEL.md). Each function returns exactly what
 * the Python it stands for returns, or None for anything it does not handle;
 * the caller then runs the original Python. */
#define PY_SSIZE_T_CLEAN
#include <Python.h>

/* bfs_distance(adj, source, target) -> int | -1 | None
 *
 * Number of edges on a shortest path from source to target in an undirected
 * graph given as networkx keeps it (Graph._adj: {node: {neighbour: attrs}}):
 * what len(nx.bidirectional_shortest_path(G, source, target)) - 1 is, and so
 * nx.shortest_path_length(G, source, target) without weights. -1 when there is
 * no path (networkx raises NetworkXNoPath); None when a node is missing or
 * adj is not a dict of dicts (networkx then decides what to raise).
 * Plain breadth-first search from the source; the length of a shortest path
 * does not depend on the search order. */
static PyObject *py_bfs_distance(PyObject *self, PyObject *args)
{
    PyObject *adj, *source, *target;
    if (!PyArg_ParseTuple(args, "OOO", &adj, &source, &target)) return NULL;
    if (!PyDict_CheckExact(adj)) Py_RETURN_NONE;
    int has = PyDict_Contains(adj, source);
    if (has < 0) return NULL;
    if (!has) Py_RETURN_NONE;
    has = PyDict_Contains(adj, target);
    if (has < 0) return NULL;
    if (!has) Py_RETURN_NONE;
    /* int nodes only (Panaroo's): comparing them runs no Python code */
    if (!PyLong_CheckExact(source) || !PyLong_CheckExact(target)) Py_RETURN_NONE;
    int eq = PyObject_RichCompareBool(source, target, Py_EQ);
    if (eq < 0) return NULL;
    if (eq) return PyLong_FromLong(0);

    PyObject *seen = PySet_New(NULL), *fringe = PyList_New(0), *next = NULL, *result = NULL;
    if (!seen || !fringe) goto done;
    if (PySet_Add(seen, source) < 0 || PyList_Append(fringe, source) < 0) goto done;
    long depth = 0;
    while (PyList_GET_SIZE(fringe) > 0) {
        depth++;
        next = PyList_New(0);
        if (!next) goto done;
        Py_ssize_t n = PyList_GET_SIZE(fringe);
        for (Py_ssize_t i = 0; i < n; i++) {
            PyObject *nbrs = PyDict_GetItemWithError(adj, PyList_GET_ITEM(fringe, i));   /* borrowed */
            if (!nbrs) { if (!PyErr_Occurred()) result = Py_NewRef(Py_None); goto done; }
            if (!PyDict_CheckExact(nbrs)) { result = Py_NewRef(Py_None); goto done; }
            PyObject *w; Py_ssize_t pos = 0;
            while (PyDict_Next(nbrs, &pos, &w, NULL)) {
                if (!PyLong_CheckExact(w)) { result = Py_NewRef(Py_None); goto done; }
                int in = PySet_Contains(seen, w);
                if (in < 0) goto done;
                if (in) continue;
                eq = PyObject_RichCompareBool(w, target, Py_EQ);
                if (eq < 0) goto done;
                if (eq) { result = PyLong_FromLong(depth); goto done; }
                if (PySet_Add(seen, w) < 0 || PyList_Append(next, w) < 0) goto done;
            }
        }
        Py_SETREF(fringe, next); next = NULL;
    }
    result = PyLong_FromLong(-1);
done:
    Py_XDECREF(seen); Py_XDECREF(fringe); Py_XDECREF(next);
    return result;
}

static PyMethodDef methods[] = {
    {"bfs_distance", py_bfs_distance, METH_VARARGS,
     "edges on a shortest path between two nodes of Graph._adj; -1 without a path; None if not handled"},
    {NULL, NULL, 0, NULL},
};

static struct PyModuleDef module = {PyModuleDef_HEAD_INIT, "panaroo_accel", NULL, -1, methods};

PyMODINIT_FUNC PyInit_panaroo_accel(void) { return PyModule_Create(&module); }
