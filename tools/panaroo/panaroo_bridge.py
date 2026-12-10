"""
Run Panaroo (unmodified) inside Pyodide.

* biobridge turns Panaroo's subprocess calls (cd-hit, cd-hit-est) into runs of the
  WebAssembly builds. Panaroo writes its commands as shell strings and adds
  "> /dev/null" when it is not verbose: the string is split into arguments here and
  the redirection dropped (the tool's output is simply not shown).
* joblib.Parallel: there are no processes or threads in Pyodide. The calls run one
  after another in this Python, in the order given, which is the order joblib
  returns results in. (They are a small part of a run: reading the GFF3 files, the
  pairwise edlib alignments and the search for missed genes; most of the time goes
  to CD-HIT, which has real threads. So no helper Pythons are used.)

Used by the browser worker (web/js/engine/panaroo-worker.js) and by the Node
validation runner (tools/panaroo/run-pyodide.mjs).
"""

import shlex
import sys

TOOLS = ("cd-hit", "cd-hit-est")


def _shell_strings(subprocess):
    """subprocess.run("cmd args > /dev/null", shell=True) -> run(["cmd", "args"])."""
    run = subprocess.run

    def _run(args, *a, **k):
        if isinstance(args, str):
            args = shlex.split(args)
            if len(args) >= 2 and args[-2] == ">" and args[-1] == "/dev/null":
                args = args[:-2]
        k.pop("shell", None)
        return run(args, *a, **k)

    subprocess.run = _run


def _joblib():
    import joblib

    class Parallel:
        """joblib.Parallel with the calls run here, one after another, in order."""

        def __init__(self, n_jobs=None, **_kwargs):
            pass

        def __call__(self, iterable):
            return [f(*a, **k) for f, a, k in iterable]

    joblib.Parallel = Parallel


def setup():
    """Call before importing panaroo."""
    import subprocess
    import joblib  # before biobridge replaces multiprocessing: joblib imports parts of the real one
    import biobridge
    biobridge.register_tools(*TOOLS)
    biobridge.install()
    _shell_strings(subprocess)
    _joblib()
    # faster versions of Panaroo's hot functions, same results (tools/panaroo/accel);
    # PANAROO_FAST=0 runs Panaroo as it is, PANAROO_FAST=check runs both and compares
    import os
    mode = os.environ.get("PANAROO_FAST", "1")
    if mode != "0":
        try:
            import panaroo_fast
            panaroo_fast.install(check=(mode == "check"))
        except ImportError:
            pass


def run(argv):
    """Run panaroo's main() with this argv; returns the exit code."""
    sys.argv = ["panaroo"] + [str(a) for a in argv]
    import panaroo.__main__ as main
    try:
        main.main()
        rc = 0
    except SystemExit as e:
        rc = e.code
        if isinstance(rc, str):
            print(rc, file=sys.stderr)
    if "panaroo_fast" in sys.modules:
        sys.modules["panaroo_fast"].report()
    if rc is None:
        return 0
    return rc if isinstance(rc, int) else 1
