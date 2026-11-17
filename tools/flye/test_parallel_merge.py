#!/usr/bin/env python3
"""
Deterministic check of biobridge's parallel stages (web/py/biobridge.py).

Runs Flye's real consensus and bubble stages natively in CPython on a real
alignment twice:
  1. sequentially (one process: results in region order), and
  2. through biobridge's parallel path, where every region is a separate job
     run by run_job() and the jobs complete in *reverse* order, as if the
     helper workers finished out of order.
The outputs must be byte-identical, which shows that merging per-region
results in region order reproduces the sequential run exactly.

Usage:
  python3 tools/flye/test_parallel_merge.py FLYE_SRC CONTIGS READS PLATFORM READ_TYPE WORKDIR
    FLYE_SRC   a native Flye build (with bin/flye-minimap2, bin/flye-samtools)
    CONTIGS    sequences to polish, e.g. a run's 00-assembly/draft_assembly.fasta
    PLATFORM   nano | pacbio       READ_TYPE  raw | nano_hq | corrected | hifi
"""
import os
import sys
import types

flye_src, contigs, reads, platform, read_type, work = sys.argv[1:7]
repo = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path[:0] = [flye_src, os.path.join(repo, "web", "py")]
os.environ["PATH"] = os.path.join(flye_src, "bin") + os.pathsep + os.environ["PATH"]
os.makedirs(work, exist_ok=True)


# --- stand-ins for the browser-only modules biobridge imports ------------------------
class _JsBytes:
    def __init__(self, b):
        self._b = b

    def to_py(self):
        return memoryview(self._b)


def _parallel_map(module, func, ctx, njobs, externals, workers):
    import biobridge
    ctx = bytes(ctx)
    out = [None] * njobs
    for job in reversed(range(njobs)):  # complete out of order on purpose
        out[job] = _JsBytes(biobridge.run_job(module, func, ctx, id(ctx), job))
    print("  %s.%s: %d regions as separate jobs" % (module.split(".")[-1], func, njobs))
    return out


js = types.ModuleType("js")
js.bioParallelMap = _parallel_map
ffi = types.ModuleType("pyodide.ffi")
ffi.run_sync = lambda x: x
ffi.to_js = lambda x: x
sys.modules.update({"js": js, "pyodide": types.ModuleType("pyodide"), "pyodide.ffi": ffi})

import biobridge  # noqa: E402
# Same single-process multiprocessing stand-in the browser uses (subprocess stays
# real here, so the native samtools/minimap2 are used).
sys.modules["multiprocessing"] = biobridge._make_multiprocessing()
import flye.polishing.alignment as aln  # noqa: E402
import flye.polishing.consensus as cons  # noqa: E402
import flye.polishing.bubbles as bub  # noqa: E402

THREADS = 8
bam = os.path.join(work, "minimap.bam")
if not os.path.exists(bam):
    aln.make_alignment(contigs, [reads], THREADS, platform, read_type, bam)
info = aln.get_contigs_info(contigs)


def run_consensus():
    seqs = cons.get_consensus(bam, contigs, info, THREADS, platform)
    return "".join(">%s\n%s\n" % (k, seqs[k]) for k in seqs)


def run_bubbles(out):
    if os.path.exists(out):
        os.remove(out)
    cov, err = bub.make_bubbles(bam, info, contigs, platform, THREADS, out)
    with open(out) as f:
        return f.read(), cov, err


# 1. sequential: process_in_parallel replaced by a single in-process call
import flye.utils.utils as fu  # noqa: E402


def _sequential(function, arguments, num_proc):
    function(*arguments)


for mod in (cons, bub, fu):
    if hasattr(mod, "process_in_parallel"):
        mod.process_in_parallel = _sequential
seq_cons = run_consensus()
seq_bub = run_bubbles(os.path.join(work, "bubbles_seq.fasta"))

# 2. biobridge parallel path
biobridge.enable_parallel(8)
par_cons = run_consensus()
par_bub = run_bubbles(os.path.join(work, "bubbles_par.fasta"))

ok_cons = seq_cons == par_cons
ok_bub = seq_bub == par_bub
print("consensus identical: %s (%d bytes)" % (ok_cons, len(seq_cons)))
print("bubbles identical:   %s (%d bytes, coverage and error stats %s)"
      % (seq_bub[0] == par_bub[0], len(seq_bub[0]), "equal" if seq_bub[1:] == par_bub[1:] else "DIFFER"))
sys.exit(0 if ok_cons and ok_bub else 1)
