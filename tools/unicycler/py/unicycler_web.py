"""
Run Unicycler 0.5.1 inside Pyodide (the web app, and the Node validation run).

Unicycler's Python is unchanged apart from patches/; this module only sets up what a
process-less, thread-less Python lacks:

* biobridge (web/py/biobridge.py) turns subprocess calls into WebAssembly tool runs:
  racon, makeblastdb, tblastn and SPAdes' spades-hammer/spades-core. spades.py itself
  runs in this interpreter (spades_script.py gives it a fresh start each time, as a
  new process would have).
* Tools are found with shutil.which, so each gets a placeholder file on PATH.
* multiprocessing.dummy (Unicycler's thread pools): work runs in order on this thread.
  Each work item is independent (one read, one bridge), so results are the same.
  The long-read alignment pool can use helper Pythons instead (enable_parallel).
* Unicycler reads SPAdes' output line by line "while process.poll() is None"; tool
  runs here have finished before Popen returns, so poll() reports "running" until
  its output has been read, as for a live process.
* cpp_functions.so (Unicycler's C++, a Pyodide side module) is loaded by ctypes from
  the package directory, as natively.
"""

import os
import sys
import types

TOOLS = ("racon", "makeblastdb", "tblastn", "spades-hammer", "spades-core")
BIN_DIR = "/opt/unicycler-bin"


def setup(spades_py, cpp_functions=None):
    """spades_py: path of SPAdes' spades.py (its install's bin/). cpp_functions: the
    side module, copied next to the package if it is not there yet."""
    import biobridge
    import subprocess

    here = os.path.dirname(os.path.abspath(__file__))
    biobridge.register_tools(*TOOLS)
    os.environ["UNICYCLER_SPADES_PY"] = spades_py
    biobridge.register_scripts(**{"spades.py": os.path.join(here, "spades_script.py")})
    biobridge.install()

    # Placeholders so that shutil.which finds the tools (biobridge runs them by name).
    os.makedirs(BIN_DIR, exist_ok=True)
    for name in ("spades.py", "racon", "makeblastdb", "tblastn"):
        path = os.path.join(BIN_DIR, name)
        with open(path, "w") as f:
            f.write("#!/bin/sh\n")
        os.chmod(path, 0o755)
    os.environ["PATH"] = BIN_DIR + os.pathsep + os.environ.get("PATH", "/usr/bin")

    setup_helper()

    # poll() is None until the captured stdout has been read.
    base = subprocess.Popen

    class Popen(base):
        def poll(self):
            out = self.stdout
            raw = getattr(out, "buffer", out)
            if raw is not None and hasattr(raw, "getbuffer") and raw.tell() < len(raw.getbuffer()):
                return None
            return self.returncode

    subprocess.Popen = Popen

    pkg = os.path.join(here, "unicycler")
    target = os.path.join(pkg, "cpp_functions.so")
    if cpp_functions and os.path.abspath(cpp_functions) != target:
        with open(cpp_functions, "rb") as src, open(target, "wb") as dst:
            dst.write(src.read())


# --- long-read alignment across helper Pythons -----------------------------------------
#
# Natively Unicycler aligns long reads to the graph in a thread pool: per read, the C++
# semi-global alignment (semiGlobalAlignment, nearly all of the time), then Python
# filtering of that read's alignments. Pyodide has no threads, so with helper Pythons
# (the page's pool, or worker threads under Node) the C++ calls run there, in parallel,
# on chunks of reads; then the per-read Python runs here, in read order, using those
# results. The C++ call depends only on its arguments, so results are the same as
# calling it here (and as natively, where the per-read RNG patch makes the Python
# part independent of thread order).

_parallel_workers = 1
_CHUNKS_PER_WORKER = 6


def enable_parallel(workers):
    global _parallel_workers
    _parallel_workers = max(1, int(workers))


def _make_pool(base):
    class Pool(base):
        def imap(self, func, iterable, chunksize=None):
            name = getattr(func, "__name__", "")
            if _parallel_workers > 1 and name == "seqan_alignment_one_arg":
                return _parallel_seqan(func, list(iterable))
            if _parallel_workers > 1 and name == "finalise_bridge":
                return _parallel_finalise(list(iterable))
            return base.imap(self, func, iterable, chunksize)

        imap_unordered = imap
    return Pool


def _pmap(calls):
    """Run [(function, args, kwargs)] on the helper Pythons; results in call order."""
    import pickle
    import biobridge
    import js
    from pyodide.ffi import run_sync, to_js
    ctx = pickle.dumps(calls, protocol=pickle.HIGHEST_PROTOCOL)
    res = run_sync(js.bioParallelMap(biobridge._CALL_JOB, "", to_js(memoryview(ctx)), len(calls),
                                     to_js([]), _parallel_workers))
    out = []
    for r in res:
        ok, value = pickle.loads(bytes(r.to_py()))
        if not ok:
            raise value
        out.append(value)
    return out


def _chunks(items, nchunks, size):
    """Consecutive chunks of items, of about equal total size(item)."""
    nchunks = max(1, min(len(items), nchunks))
    total = sum(size(x) for x in items) or 1
    chunks, cur, acc = [], [], 0
    for x in items:
        cur.append(x)
        acc += size(x)
        if acc >= total * (len(chunks) + 1) / nchunks:
            chunks.append(cur)
            cur = []
    if cur:
        chunks.append(cur)
    return chunks


def _parallel_seqan(func, arg_list):
    import unicycler.unicycler_align as ua

    if not arg_list:
        return iter(())
    first = arg_list[0]
    reference_dict, scoring = first[1], first[2]
    low_score_threshold, keep_bad, min_align_length, sensitivity = first[4], first[5], first[6], first[10]
    refs = [(r.name, r.sequence) for r in reference_dict.values()]
    params = (ua.VERBOSITY, scoring.match, scoring.mismatch, scoring.gap_open, scoring.gap_extend,
              low_score_threshold, keep_bad, sensitivity or 0)
    reads = [(a[0].name, a[0].sequence, ';'.join(x.get_concise_string() for x in a[9]))
             for a in arg_list if a[0].get_length() >= min_align_length]

    chunks = _chunks(reads, _parallel_workers * _CHUNKS_PER_WORKER, lambda r: len(r[1]))
    results = _pmap([(align_chunk, (refs, params, chunk), {}) for chunk in chunks])
    done = {}
    for chunk, value in zip(chunks, results):
        for (name, _seq, _mm), per_sensitivity in zip(chunk, value):
            for s, out in enumerate(per_sensitivity):
                done[(name, s)] = out

    real = ua.semi_global_alignment

    def precomputed(read_name, read_sequence, verbosity, minimap_alignments_str, *rest):
        out = done.pop((read_name, rest[-1]), None)
        return out if out is not None else real(read_name, read_sequence, verbosity,
                                                minimap_alignments_str, *rest)

    def results():
        ua.semi_global_alignment = precomputed
        try:
            for a in arg_list:
                yield func(a)
        finally:
            ua.semi_global_alignment = real
    return results()


_refs_cache = {"refs": None, "ptr": None}


def align_chunk(refs, params, chunk):
    """Helper side: the C++ alignment of each read in chunk, at each sensitivity level."""
    from unicycler.cpp_wrappers import new_ref_seqs, add_ref_seq, delete_ref_seqs, \
        semi_global_alignment
    if _refs_cache["refs"] is not refs:
        if _refs_cache["ptr"] is not None:
            delete_ref_seqs(_refs_cache["ptr"])
        ptr = new_ref_seqs()
        for name, seq in refs:
            add_ref_seq(ptr, name, seq)
        _refs_cache.update(refs=refs, ptr=ptr)
    ptr = _refs_cache["ptr"]
    verbosity, match, mismatch, gap_open, gap_extend, threshold, keep_bad, sensitivity = params
    return [[semi_global_alignment(name, seq, verbosity, mm, ptr, match, mismatch, gap_open,
                                   gap_extend, threshold, keep_bad, s)
             for s in range(sensitivity + 1)]
            for name, seq, mm in chunk]


# Long-read bridges: each bridge's finalise() (consensus of its reads, then the best
# graph path for it; C++ alignment and Python path search) depends only on that bridge
# and the graph, and sets attributes of the bridge. Helpers finalise chunks of bridges
# and return each bridge's new attributes, set here in the original order.

def _parallel_finalise(arg_list):
    if not arg_list:
        return iter(())
    chunks = _chunks(list(range(len(arg_list))), _parallel_workers * _CHUNKS_PER_WORKER * 2,
                     lambda i: arg_list[i][0].predicted_time_to_finalise() + 0.01)
    # Spread the slow bridges (Unicycler lists them first) over the chunks.
    order = [i for c in chunks for i in c]
    n = len(chunks)
    chunks = [order[k::n] for k in range(n)]
    results = _pmap([(finalise_chunk, ([arg_list[i] for i in c],), {}) for c in chunks])
    outputs = [None] * len(arg_list)
    for c, value in zip(chunks, results):
        for i, (output, state) in zip(c, value):
            arg_list[i][0].__dict__.update(state)
            outputs[i] = output
    return iter(outputs)


def finalise_chunk(chunk):
    """Helper side: finalise each bridge; return its output and its attributes."""
    from unicycler.bridge_long_read import finalise_bridge
    out = []
    for args in chunk:
        output = finalise_bridge(args)
        state = {k: v for k, v in args[0].__dict__.items() if k != "graph"}
        out.append((output, state))
    return out


def setup_helper():
    """multiprocessing.dummy.Pool: Unicycler's thread pools (long-read alignment and
    bridges go to helper Pythons when enable_parallel() was called; see above). Also
    all a helper Python needs, after biobridge.install()."""
    import biobridge
    mp = sys.modules["multiprocessing"]
    dummy = types.ModuleType("multiprocessing.dummy")
    dummy.Pool = _make_pool(biobridge._Pool)
    mp.dummy = dummy
    sys.modules["multiprocessing.dummy"] = dummy


def run(args):
    """Run Unicycler with these command-line arguments; returns the exit code."""
    from unicycler.unicycler import main
    sys.argv = ["unicycler"] + list(args)
    try:
        main()
        return 0
    except SystemExit as e:
        if e.code is None:
            return 0
        if isinstance(e.code, int):
            return e.code
        print(e.code, file=sys.stderr)
        return 1
