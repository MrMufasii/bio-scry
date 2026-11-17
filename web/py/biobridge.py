"""
biobridge: run unmodified bioinformatics Python drivers (Flye first) inside
Pyodide, where there are no processes.

* ``subprocess``: Popen/check_call/check_output/call for registered tools are
  executed as WebAssembly modules through the JavaScript function
  ``bioRunTool(name, args, stdin)``. That function returns a Promise; JSPI
  (``pyodide.ffi.run_sync``) lets this synchronous Python wait on it.
  stdout/stdin pipes are bytes buffers. A Popen runs to completion when it
  is constructed, so ``a | b`` chains still work (b reads a's buffered output).
* ``multiprocessing``: Process.start() runs the target inline. Manager, Lock,
  Value and Queue are local equivalents. Flye's workers pull jobs from a shared
  feeder until it is empty, so running them one after another gives the same
  results. The parallelism that matters is inside the WebAssembly tools, which
  use real threads.
"""

import io
import queue as _queue
import subprocess as _subprocess
import sys
import types

from pyodide.ffi import run_sync, to_js
import js

_TOOLS = set()


def register_tools(*names):
    _TOOLS.update(names)


class _ToolResult:
    def __init__(self, code, stdout, stderr):
        self.code, self.stdout, self.stderr = code, stdout, stderr


def _run_tool(cmd, stdin_bytes):
    name, args = cmd[0], [str(a) for a in cmd[1:]]
    if name not in _TOOLS:
        raise FileNotFoundError(2, "No such tool in the browser build", name)
    stdin_js = to_js(memoryview(stdin_bytes)) if stdin_bytes else None
    res = run_sync(js.bioRunTool(name, to_js(args), stdin_js))
    return _ToolResult(int(res.code), bytes(res.stdout.to_py()), bytes(res.stderr.to_py()))


def _read_stdin(stdin):
    if stdin is None or stdin == _subprocess.DEVNULL:
        return b""
    if isinstance(stdin, (bytes, bytearray)):
        return bytes(stdin)
    if hasattr(stdin, "_bio_buffer"):          # stdout of an earlier Popen
        return stdin._bio_buffer
    data = stdin.read()
    return data.encode() if isinstance(data, str) else data


def _emit(target, data, text):
    """Deliver captured output to a Popen stdout/stderr argument."""
    if target is None or target == _subprocess.DEVNULL or target == _subprocess.PIPE:
        return
    if target == _subprocess.STDOUT:
        return
    if hasattr(target, "write"):
        try:
            target.write(data.decode("utf-8", "replace") if "b" not in getattr(target, "mode", "w") else data)
        except TypeError:
            target.write(data)
        target.flush()


class _PipeReader(io.BytesIO):
    def __init__(self, data):
        super().__init__(data)
        self._bio_buffer = data


class Popen:
    def __init__(self, args, stdin=None, stdout=None, stderr=None, text=None,
                 universal_newlines=None, **_kwargs):
        if isinstance(args, str):
            args = args.split()
        self.args = list(args)
        text_mode = bool(text or universal_newlines)
        res = _run_tool(self.args, _read_stdin(stdin))
        self.returncode = res.code
        self.pid = 0
        self._out, self._err = res.stdout, res.stderr
        if stderr == _subprocess.STDOUT:
            self._out = self._out + self._err
            self._err = b""

        self.stdout = None
        self.stderr = None
        if stdout == _subprocess.PIPE:
            self.stdout = (io.TextIOWrapper(_PipeReader(self._out), encoding="utf-8")
                           if text_mode else _PipeReader(self._out))
        else:
            _emit(stdout, self._out, text_mode)
        if stderr == _subprocess.PIPE:
            self.stderr = (io.StringIO(self._err.decode("utf-8", "replace"))
                           if text_mode else io.BytesIO(self._err))
        else:
            _emit(stderr, self._err, text_mode)
        self.stdin = None

    def wait(self, timeout=None):
        return self.returncode

    def poll(self):
        return self.returncode

    def communicate(self, input=None, timeout=None):
        out = self.stdout.read() if self.stdout else None
        err = self.stderr.read() if self.stderr else None
        return out, err

    def kill(self):
        pass

    terminate = kill

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


def call(args, **kwargs):
    return Popen(args, **kwargs).returncode


def check_call(args, **kwargs):
    rc = call(args, **kwargs)
    if rc != 0:
        raise _subprocess.CalledProcessError(rc, args)
    return 0


def check_output(args, stderr=None, text=None, universal_newlines=None, **kwargs):
    p = Popen(args, stdout=_subprocess.PIPE, stderr=stderr, text=text,
              universal_newlines=universal_newlines, **kwargs)
    out = p.stdout.read()
    if p.returncode != 0:
        raise _subprocess.CalledProcessError(p.returncode, args, output=out)
    return out


def run(args, stdin=None, stdout=None, stderr=None, check=False, capture_output=False,
        text=None, universal_newlines=None, input=None, **kwargs):
    if capture_output:
        stdout = stderr = _subprocess.PIPE
    p = Popen(args, stdin=input if input is not None else stdin, stdout=stdout,
              stderr=stderr, text=text, universal_newlines=universal_newlines)
    out, err = p.communicate()
    if check and p.returncode != 0:
        raise _subprocess.CalledProcessError(p.returncode, args, output=out, stderr=err)
    return _subprocess.CompletedProcess(args, p.returncode, out, err)


def _patch_subprocess():
    for name, fn in (("Popen", Popen), ("call", call), ("check_call", check_call),
                     ("check_output", check_output), ("run", run)):
        setattr(_subprocess, name, fn)


# --- multiprocessing ---------------------------------------------------------------

class _Lock:
    def acquire(self, *a, **k):
        return True

    def release(self):
        pass

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


class _Value:
    def __init__(self, _typecode, value=0, lock=True):
        self.value = value
        self._lock = _Lock()

    def get_lock(self):
        return self._lock


class _Process:
    def __init__(self, group=None, target=None, name=None, args=(), kwargs=None, daemon=None):
        self._target, self._args, self._kwargs = target, args, kwargs or {}
        self.exitcode = None
        self.daemon = daemon
        self.name = name or "Process"

    def start(self):
        try:
            if self._target:
                self._target(*self._args, **self._kwargs)
            self.exitcode = 0
        except SystemExit as e:
            self.exitcode = e.code if isinstance(e.code, int) else 1
        except Exception:
            import traceback
            traceback.print_exc()
            self.exitcode = 1

    def run(self):
        self.start()

    def join(self, timeout=None):
        pass

    def is_alive(self):
        return False

    def terminate(self):
        pass

    kill = terminate


class _Manager:
    def dict(self, *a, **k):
        return dict(*a, **k)

    def list(self, *a):
        return list(*a)

    def Queue(self, maxsize=0):
        return _queue.Queue(maxsize)

    def Lock(self):
        return _Lock()

    RLock = Lock

    def Value(self, typecode, value=0):
        return _Value(typecode, value)

    def shutdown(self):
        pass

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


def _make_multiprocessing():
    mp = types.ModuleType("multiprocessing")
    mp.Process = _Process
    mp.Manager = _Manager
    mp.Lock = _Lock
    mp.RLock = _Lock
    mp.Value = _Value
    mp.Queue = _queue.Queue
    mp.cpu_count = lambda: 1
    mp.current_process = lambda: _Process(name="MainProcess")
    return mp


def install():
    """Patch subprocess and replace multiprocessing. Call before importing a driver."""
    _patch_subprocess()
    sys.modules["multiprocessing"] = _make_multiprocessing()
    import signal
    _orig_signal = signal.signal

    def _safe_signal(sig, handler):
        try:
            return _orig_signal(sig, handler)
        except (ValueError, OSError):
            return signal.SIG_DFL
    signal.signal = _safe_signal


# --- parallel stages across helper Pyodide workers -----------------------------------
#
# Flye's parallel Python stages run `process_in_parallel(worker, args, n)`: n
# processes pull 1 Mb contig regions from a shared feeder and put results on
# shared queues. In the browser there are no processes, so for the worker
# functions listed in PARALLEL_SPECS the coordinator instead hands each region to
# the next free helper worker (each a separate Pyodide), then replays the
# results into the real queues *in region order*. That is exactly the order a
# single process produces, so output is identical to the sequential run.
#
# A spec gives argument positions: the chunk feeder, the results and error
# queues, and (for bubbles) the output file workers append to and its lock.

import pickle as _pickle

PARALLEL_SPECS = {
    ("flye.polishing.consensus", "_thread_worker"):
        {"feeder": 1, "results": 3, "errors": 4, "outfile": None, "lock": None},
    ("flye.polishing.bubbles", "_thread_worker"):
        {"feeder": 1, "results": 4, "errors": 5, "outfile": 6, "lock": 7},
}

_parallel_workers = 1


def enable_parallel(num_workers):
    """Route known parallel stages to helper workers (coordinator side)."""
    global _parallel_workers
    _parallel_workers = max(1, int(num_workers))
    # Flye modules bind process_in_parallel at import; patch every binding.
    for name, mod in list(sys.modules.items()):
        if name.startswith("flye") and getattr(mod, "process_in_parallel", None) is not None:
            if getattr(mod.process_in_parallel, "_biobridge", False):
                continue
            original = mod.process_in_parallel
            mod.process_in_parallel = _make_parallel(original)


def _make_parallel(original):
    def process_in_parallel(function, arguments, num_proc):
        key = (function.__module__, function.__name__)
        spec = PARALLEL_SPECS.get(key)
        # The helper count comes from enable_parallel(), not num_proc: results
        # do not depend on it, and the page caps it by available memory.
        if spec is None or _parallel_workers <= 1:
            return original(function, arguments, num_proc)
        return _run_parallel(key, spec, function, list(arguments), _parallel_workers)
    process_in_parallel._biobridge = True
    return process_in_parallel


def _run_parallel(key, spec, function, args, num_workers):
    import os
    import flye.config.py_cfg as py_cfg

    feeder = args[spec["feeder"]]
    jobs = list(feeder.fetch_list)
    results_q, errors_q = args[spec["results"]], args[spec["errors"]]
    outfile = args[spec["outfile"]] if spec["outfile"] is not None else None

    template = list(args)
    for k in ("feeder", "results", "errors", "outfile", "lock"):
        if spec[k] is not None:
            template[spec[k]] = None

    # The alignment (and its index) is read by samtools in every job: keep one
    # copy on the page and let helpers refer to it.
    aln_path = args[0].aln_path
    externals = [p for p in (aln_path, aln_path + ".csi", aln_path + ".bai") if os.path.exists(p)]

    ctx = _pickle.dumps({"args": template, "cfg": py_cfg.vals, "jobs": jobs},
                        protocol=_pickle.HIGHEST_PROTOCOL)
    res = run_sync(js.bioParallelMap(key[0], key[1], to_js(memoryview(ctx)),
                                     len(jobs), to_js(externals), num_workers))
    outputs = [bytes(r.to_py()) for r in res]

    appended = []
    for blob in outputs:
        r = _pickle.loads(blob)
        for item in r["results"]:
            results_q.put(item)
        for err in r["errors"]:
            errors_q.put(err)
        if r["append"]:
            appended.append(r["append"])
    if outfile and appended:
        with open(outfile, "a") as fout:
            fout.write("".join(appended))


class _OneChunk:
    """Chunk feeder that hands out a single region."""
    def __init__(self, region):
        self._region = region

    def get_chunk(self):
        region, self._region = self._region, None
        return region


_ctx_cache = {}


def run_job(module, func, ctx_bytes, call_id, job_index):
    """Helper side: run one region of a parallel stage, return pickled results."""
    import importlib
    import os
    import flye.config.py_cfg as py_cfg

    if call_id not in _ctx_cache:
        _ctx_cache.clear()
        raw = ctx_bytes.to_bytes() if hasattr(ctx_bytes, "to_bytes") else bytes(ctx_bytes)
        ctx = _pickle.loads(raw)
        py_cfg.vals.clear()
        py_cfg.vals.update(ctx["cfg"])
        _ctx_cache[call_id] = ctx
    ctx = _ctx_cache[call_id]
    spec = PARALLEL_SPECS[(module, func)]
    function = getattr(importlib.import_module(module), func)

    args = list(ctx["args"])
    args[spec["feeder"]] = _OneChunk(ctx["jobs"][job_index])
    results_q, errors_q = _queue.Queue(), _queue.Queue()
    args[spec["results"]] = results_q
    args[spec["errors"]] = errors_q
    out_path = None
    if spec["outfile"] is not None:
        out_path = "/tmp/biobridge_job_%d.out" % job_index
        open(out_path, "w").close()
        args[spec["outfile"]] = out_path

    function(*args)

    appended = None
    if out_path:
        with open(out_path) as f:
            appended = f.read()
        os.remove(out_path)
    return _pickle.dumps({"results": list(results_q.queue), "errors": list(errors_q.queue),
                          "append": appended}, protocol=_pickle.HIGHEST_PROTOCOL)
