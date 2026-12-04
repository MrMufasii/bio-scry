"""
Run CheckM 1.2.10 (unmodified) in Pyodide, after biobridge.install().

CheckM's process patterns, run in one Python:

* mp.Process workers + a writer process joined by Queues: the writer is started
  first and only stops at a None that is queued after the workers are joined.
  Here a Process runs its target when it is joined (workers first, then the
  writer), so every queue is complete when its reader runs. Results and order
  are those of CheckM's own single-threaded run (-t 1).
* concurrent.futures.ProcessPoolExecutor (marker gene search): biobridge runs
  each call at submit(); the futures are done when cf.wait() looks at them.
* bins are searched one at a time, each hmmsearch with all -t threads.
* the marker HMMs for the tree are extracted with one hmmfetch -f, not one
  hmmfetch per HMM; CheckM's "is the tool on PATH" runs (-h) are skipped.
* matplotlib plots (checkm.plot) and pysam (coverage) are not used by the
  workflows run here and are not loaded.

Used by web/js/engine/checkm-worker.js and tools/checkm/test-node.sh.
"""

import os
import queue as _queue
import runpy
import sys
import types


class _Queue(_queue.Queue):
    """multiprocessing.Queue: also close/join_thread/cancel_join_thread."""

    def close(self):
        pass

    def join_thread(self):
        pass

    def cancel_join_thread(self):
        pass


class _DeferredProcess:
    """A Process that runs its target when joined (see module docstring)."""

    def __init__(self, group=None, target=None, name=None, args=(), kwargs=None, daemon=None):
        self._target, self._args, self._kwargs = target, args, kwargs or {}
        self.exitcode = None
        self.daemon = daemon
        self.name = name or "Process"
        self._started = False

    def start(self):
        self._started = True

    def run(self):
        if self._target:
            self._target(*self._args, **self._kwargs)

    def join(self, timeout=None):
        if not self._started or self.exitcode is not None:
            return
        try:
            self.run()
            self.exitcode = 0
        except SystemExit as e:
            self.exitcode = e.code if isinstance(e.code, int) else 1
        except Exception:
            import traceback
            traceback.print_exc()
            self.exitcode = 1

    def is_alive(self):
        return self._started and self.exitcode is None

    def terminate(self):
        if self.exitcode is None and self._started:
            self.exitcode = -15

    kill = terminate


def _stub_plots():
    """checkm.plot.* import matplotlib at module level; the workflows here draw nothing."""

    class _NoPlots:
        def __init__(self, *a, **k):
            raise RuntimeError("CheckM plots are not available in the browser build")

    names = {"gcPlots": "GcPlots", "codingDensityPlots": "CodingDensityPlots",
             "tetraDistPlots": "TetraDistPlots", "distributionPlots": "DistributionPlots",
             "nxPlot": "NxPlot", "lengthHistogram": "LengthHistogram",
             "markerGenePosPlot": "MarkerGenePosPlot", "gcBiasPlots": "GcBiasPlot"}
    for mod, cls in names.items():
        m = types.ModuleType("checkm.plot." + mod)
        setattr(m, cls, _NoPlots)
        sys.modules[m.__name__] = m


def _whole_threads_per_search():
    """CheckM splits -t among bins searched at once (threadsPerSearch = t / bins).
    Here bins are searched one after another, so each hmmsearch gets all t threads.
    (HMMER's tables do not depend on --cpu, only the '#' command-line comment.)"""
    import checkm.markerGeneFinder as mgf
    threads = {"t": 1}
    init, search = mgf.MarkerGeneFinder.__init__, mgf._searchBin

    def __init__(self, threads_, *a, **k):
        threads["t"] = threads_
        init(self, threads_, *a, **k)

    def _searchBin(*args):
        return search(*args[:-1], max(1, threads["t"]))

    mgf.MarkerGeneFinder.__init__ = __init__
    mgf._searchBin = _searchBin


def _batched_model_extraction():
    """HmmerAligner._makeAlignmentModels: one hmmfetch -f for all HMMs (CheckM runs
    one hmmfetch per HMM), written to the same per-HMM files: hmmfetch writes each
    HMM as for a single key, in key order (SSI index)."""
    import tempfile
    import uuid
    import checkm.hmmerAligner as ha
    from checkm.hmmer import HMMERRunner

    def _makeAlignmentModels(self, hmmModelFile, modelKeys, hmmModelFiles, bReportProgress=True):
        if bReportProgress:
            self.logger.info("Extracting %d HMMs with %d threads:" % (len(modelKeys), self.totalThreads))
        keys = list(modelKeys)
        for modelId in keys:
            hmmModelFiles[modelId] = os.path.join(tempfile.gettempdir(), str(uuid.uuid4()))
        if not keys:
            return
        base = os.path.join(tempfile.gettempdir(), str(uuid.uuid4()))
        with open(base + ".keys", "w") as f:
            f.write("".join(k + "\n" for k in keys))
        HMMERRunner(mode="fetch").fetch(hmmModelFile, base + ".keys", base + ".hmm", bKeyFile=True)
        with open(base + ".hmm") as f:
            parts = f.read().split("//\n")
        os.remove(base + ".keys")
        os.remove(base + ".hmm")
        if len(parts) - 1 != len(keys) or parts[-1]:
            self.logger.error("hmmfetch returned %d of %d HMMs." % (len(parts) - 1, len(keys)))
            sys.exit(1)
        for modelId, model in zip(keys, parts):
            with open(hmmModelFiles[modelId], "w") as f:
                f.write(model + "//\n")
        if bReportProgress and self.logger.getEffectiveLevel() <= 20:
            sys.stderr.write("    Finished extracting %d of %d (100.00%%) HMMs.\n" % (len(keys), len(keys)))

    ha.HmmerAligner._makeAlignmentModels = _makeAlignmentModels


def _skip_tool_checks():
    """CheckM runs a tool with -h each time it makes a runner (18 times per run) to
    check it is on PATH; the tools here are always there."""
    import checkm.hmmer, checkm.prodigal, checkm.pplacer
    checkm.hmmer.HMMERRunner.checkForHMMER = lambda self: None
    checkm.prodigal.ProdigalRunner.checkForProdigal = lambda self: None
    checkm.pplacer.PplacerRunner._checkForPplacer = lambda self: None
    checkm.pplacer.PplacerRunner._checkForGuppy = lambda self: None


def install(tmpdir=None):
    """Patch multiprocessing (biobridge's) for CheckM; call after biobridge.install()."""
    mp = sys.modules["multiprocessing"]
    mp.Process = _DeferredProcess
    mp.Queue = _Queue
    mp.get_all_start_methods = lambda: ["spawn"]
    mp.get_context = lambda method=None: mp
    conn = types.ModuleType("multiprocessing.connection")
    conn.wait = lambda objects, timeout=None: list(objects)
    mp.connection = conn
    sys.modules["multiprocessing.connection"] = conn
    util = types.ModuleType("multiprocessing.util")  # checkm's --tmpdir option
    util.get_temp_dir = lambda: tmpdir or "/tmp"
    mp.util = util
    sys.modules["multiprocessing.util"] = util

    pysam = types.ModuleType("pysam")  # coverage commands only
    sys.modules["pysam"] = pysam
    _stub_plots()
    _whole_threads_per_search()
    _batched_model_extraction()
    _skip_tool_checks()

    if tmpdir:
        import tempfile
        os.makedirs(tmpdir, exist_ok=True)
        os.environ["TMPDIR"] = tmpdir
        tempfile.tempdir = tmpdir


def run(argv, script):
    """Run CheckM's command-line script with argv; returns the exit code."""
    sys.argv = ["checkm"] + list(argv)
    try:
        runpy.run_path(script, run_name="__main__")
        rc = 0
    except SystemExit as e:
        rc = e.code
        if isinstance(rc, str):
            print(rc, file=sys.stderr)
    # CheckM logs through 'timestamp' handlers that hold its log file open
    import logging
    logging.shutdown()
    return 0 if rc is None else (rc if isinstance(rc, int) else 1)
