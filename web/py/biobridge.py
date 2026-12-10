"""
biobridge: run unmodified bioinformatics Python drivers (Flye first) inside
Pyodide, where there are no processes.

* ``subprocess``: Popen/check_call/check_output/call for registered tools are
  executed as WebAssembly modules through the JavaScript function
  ``bioRunTool(name, args, stdin)``. That function returns a Promise; JSPI
  (``pyodide.ffi.run_sync``) lets this synchronous Python wait on it.
  stdout/stdin pipes are bytes buffers. A Popen runs to completion when it
  is constructed, so ``a | b`` chains still work (b reads a's buffered output).
  Except: a tool started with ``stdout=PIPE`` waits until its output is wanted.
  When the next Popen takes it as stdin, both run at the same time connected by
  a real pipe (``bioRunPipeline``), so the stream between them (Flye: every
  read's alignment, several GB on a large read set) is never held whole.
  When Python reads that output itself, the tool starts then and its stdout
  comes through a pipe as it is written (``bioRunStreamed``), so Python holds
  what it keeps of it, as with a real process, not the whole output as well.
* ``multiprocessing``: Process.start() runs the target inline. Manager, Lock,
  Value and Queue are local equivalents. Flye's workers pull jobs from a shared
  feeder until it is empty, so running them one after another gives the same
  results. The parallelism that matters is inside the WebAssembly tools, which
  use real threads.
* Tools may be named by path (SPAdes runs ``<prefix>/bin/spades-core``); the
  file name is matched. ``python script.py ...`` (or ``sys.executable``) runs
  the script in this interpreter, as ``__main__``, with its output captured
  for the caller and also shown live.
"""

import contextlib
import io
import os
import queue as _queue
import subprocess as _subprocess
import sys
import types

from pyodide.ffi import run_sync, to_js
import js

_TOOLS = set()
_SCRIPTS = {}


def register_tools(*names):
    _TOOLS.update(names)


def register_scripts(**scripts):
    """Commands implemented as Python scripts run in this interpreter
    (e.g. amrfinder=/opt/bakta/stubs/amrfinder)."""
    _SCRIPTS.update(scripts)


def cpu_count():
    try:
        return int(js.navigator.hardwareConcurrency) or 1
    except Exception:
        return 1


def _tool_name(program):
    if program in _TOOLS:
        return program
    base = os.path.basename(program)
    return base if base in _TOOLS else None


def _is_python(program):
    return program == sys.executable or os.path.basename(program).startswith("python")


class _Tee(io.TextIOBase):
    """Captures a script's output and echoes it to the real console."""

    def __init__(self, sink, echo):
        self._sink, self._echo = sink, echo

    def writable(self):
        return True

    def write(self, text):
        self._sink.write(text)
        if self._echo is not None:
            self._echo.write(text)
        return len(text)

    def flush(self):
        if self._echo is not None:
            self._echo.flush()


def _run_python(argv, stdin_bytes, cwd):
    """Run `python argv...` in this interpreter, like a child process."""
    import runpy
    import traceback
    out, err = io.StringIO(), io.StringIO()
    saved = (sys.argv, list(sys.path), os.getcwd(), sys.stdin)
    code = 0
    try:
        if cwd:
            os.chdir(cwd)
        sys.stdin = io.TextIOWrapper(io.BytesIO(stdin_bytes or b""), encoding="utf-8")
        with contextlib.redirect_stdout(_Tee(out, sys.__stdout__)), \
                contextlib.redirect_stderr(_Tee(err, sys.__stderr__)):
            try:
                if argv and argv[0] == "-m":
                    sys.argv = argv[1:]
                    runpy.run_module(argv[1], run_name="__main__", alter_sys=True)
                elif argv and argv[0] == "-c":
                    sys.argv = ["-c"] + argv[2:]
                    exec(compile(argv[1], "<string>", "exec"), {"__name__": "__main__"})
                else:
                    script = os.path.abspath(argv[0])
                    sys.argv = [script] + argv[1:]
                    sys.path.insert(0, os.path.dirname(script))
                    runpy.run_path(script, run_name="__main__")
            except SystemExit as e:
                if e.code is None:
                    code = 0
                elif isinstance(e.code, int):
                    code = e.code
                else:
                    print(e.code, file=sys.stderr)
                    code = 1
            except BaseException:
                traceback.print_exc()
                code = 1
    finally:
        sys.argv, sys.path[:], sys.stdin = saved[0], saved[1], saved[3]
        os.chdir(saved[2])
    return _ToolResult(code, out.getvalue().encode(), err.getvalue().encode())


class _ToolResult:
    def __init__(self, code, stdout, stderr, combined=None, order=None):
        self.code, self.stdout, self.stderr = code, stdout, stderr
        self._combined, self._order = combined, order

    @property
    def combined(self):
        """Both streams in the order written (stderr=STDOUT), built when asked for:
        from the runs [fd, bytes, ...] the page records (tools.js: WriteOrder);
        without them, stdout then stderr."""
        if self._combined is None:
            if self._order:
                parts, pos = [], {1: 0, 2: 0}
                for fd, n in zip(self._order[0::2], self._order[1::2]):
                    src = self.stdout if fd == 1 else self.stderr
                    parts.append(src[pos[fd]:pos[fd] + n])
                    pos[fd] += n
                self._combined = b"".join(parts)
            else:
                self._combined = self.stdout + self.stderr
        return self._combined


def _result(res):
    """A tool run's result from the page (or the Node test harness) as _ToolResult."""
    combined = getattr(res, "combined", None)
    order = getattr(res, "order", None)
    return _ToolResult(int(res.code), _bytes(res.stdout), _bytes(res.stderr),
                       _bytes(combined) if combined is not None else None,
                       [int(x) for x in order] if order is not None else None)


def _bytes(js_array):
    """A tool's output (a JavaScript Uint8Array) as bytes, copied into Python once.
    (bytes(a.to_py()) copies twice, and Python's memory never shrinks: a
    helper reading a region's SAM text kept room for both copies for good.)"""
    return js_array.to_bytes()


def _run_tool(cmd, stdin_bytes, cwd=None):
    _flush_deferred()  # (tools run in the order the driver started them)
    program, args = str(cmd[0]), [str(a) for a in cmd[1:]]
    script = _SCRIPTS.get(os.path.basename(program))
    if script:
        return _run_python([script] + args, stdin_bytes, cwd)
    if _is_python(program) and _tool_name(program) is None:
        return _run_python(args, stdin_bytes, cwd)
    name = _tool_name(program)
    if name is None:
        raise FileNotFoundError(2, "No such tool in the browser build", program)
    stdin_js = to_js(memoryview(stdin_bytes)) if stdin_bytes else None
    cwd = os.path.abspath(cwd) if cwd else None
    return _result(run_sync(js.bioRunTool(name, to_js(args), stdin_js, cwd)))


def _is_wasm_tool(cmd):
    program = str(cmd[0])
    return (os.path.basename(program) not in _SCRIPTS and
            not (_is_python(program) and _tool_name(program) is None) and
            _tool_name(program) is not None)


def _run_pipeline(stages_in):
    """Run tools at once, each one's stdout into the next one's stdin; stages_in:
    (cmd, stdin_bytes, cwd), stdin only for the first. None if the page cannot
    stream (then the caller runs them one after another)."""
    runner = getattr(js, "bioRunPipeline", None)
    if runner is None or not all(_is_wasm_tool(cmd) for cmd, _, _ in stages_in):
        return None
    stages = []
    for cmd, stdin_bytes, cwd in stages_in:
        stages.append(to_js({
            "name": _tool_name(str(cmd[0])),
            "args": [str(a) for a in cmd[1:]],
            "stdin": to_js(memoryview(stdin_bytes)) if stdin_bytes else None,
            "cwd": os.path.abspath(cwd) if cwd else None,
        }, dict_converter=js.Object.fromEntries))
    res = run_sync(runner(to_js(stages)))
    if res is None or type(res).__name__ == "JsNull":  # (JavaScript null)
        return None
    return [_result(r) for r in res]


def _run_chain(procs):
    """Run Popens whose stdout feeds the next one's stdin (procs[0] has its own
    stdin): streamed when the page can, else one after another as before."""
    _flush_deferred()
    res = _run_pipeline([(p.args, p._stdin_bytes if i == 0 else b"", p._cwd)
                         for i, p in enumerate(procs)]) if len(procs) > 1 else None
    if res is not None:
        for p, r in zip(procs, res):
            p._finish(r)
        return
    data = procs[0]._stdin_bytes
    for p in procs:
        p._finish(_run_tool(p.args, data, p._cwd))
        data = p._out


_DEFERRED = []  # Popens with stdout=PIPE not run yet (see Popen)
_STREAMING = []  # Popens whose stdout Python reads as the tool writes it (see Popen._open)


def _flush_deferred():
    # A streaming tool is finished first (the rest of its output kept for its
    # reader): tools run in the order the driver started them, and the next run
    # could wait on the host the streaming one holds.
    while _STREAMING:
        _STREAMING[0]._settle()
    while _DEFERRED:
        _DEFERRED[0]._run()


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


class _StreamReader(io.RawIOBase):
    """A running tool's stdout, read as it is written: a pipe from the page
    (pipe.js PipeReader; its read() waits for the tool). drain() reads the rest
    ahead, for when the tool must finish before its reader has read it all."""

    _CHUNK = 1 << 20

    def __init__(self, reader):
        self._reader = reader
        self._chunk = js.Uint8Array.new(self._CHUNK)
        self._eof = False
        self._rest = None  # (drain) bytes and a position in them
        self._pos = 0

    def readable(self):
        return True

    def readinto(self, b):
        view = memoryview(b).cast("B")
        if self._rest is not None:
            n = min(len(view), len(self._rest) - self._pos)
            view[:n] = self._rest[self._pos:self._pos + n]
            self._pos += n
            return n
        if self._eof or self.closed or not len(view):
            return 0
        want = min(len(view), self._CHUNK)
        n = self._reader.read(self._chunk if want == self._CHUNK else self._chunk.subarray(0, want))
        if not n:
            self._eof = True
            return 0
        self._chunk.subarray(0, n).assign_to(view[:n])
        return n

    def drain(self):
        if self._rest is not None or self._eof or self.closed:
            return
        parts, buf = [], bytearray(self._CHUNK)
        while True:
            n = self.readinto(buf)
            if not n:
                break
            parts.append(bytes(buf[:n]))
        self._rest, self._pos = b"".join(parts), 0

    def close(self):
        if not self.closed and not self._eof:
            self._reader.close()  # (the tool's further output is discarded: SIGPIPE)
        super().close()


class _DeferredPipe:
    """stdout=PIPE of a Popen not run yet: reading it runs the Popen."""

    def __init__(self, owner):
        self._bio_owner = owner

    def _real(self):
        self._bio_owner._open()
        return self._bio_owner.stdout

    def close(self):
        # Flye closes its copy of minimap2's stdout after handing it on (as with
        # real processes); the consumer runs it. Otherwise this is the end of it.
        if not self._bio_owner._handed_on:
            self._real().close()

    def __getattr__(self, name):
        return getattr(self._real(), name)

    def __iter__(self):
        return iter(self._real())

    def __next__(self):
        return next(self._real())

    def __enter__(self):
        return self._real().__enter__()

    def __exit__(self, *exc):
        return self._real().__exit__(*exc)


class Popen:
    def __init__(self, args, stdin=None, stdout=None, stderr=None, text=None,
                 universal_newlines=None, cwd=None, **_kwargs):
        if isinstance(args, str):
            import shlex
            args = shlex.split(args)
        self.args = list(args)
        self._text_mode = bool(text or universal_newlines)
        self._stdout_arg, self._stderr_arg = stdout, stderr
        self._returncode = None
        self._handed_on = False
        self._upstream = None  # a Popen not run yet whose stdout is this one's stdin
        self._cwd = cwd
        self.pid = 0
        self.stdout = None
        self.stderr = None
        self.stdin = None
        source = getattr(stdin, "_bio_owner", None)
        if source is not None and source._returncode is None and source._handed_on:
            source = None  # (its output went to another Popen already)
        if source is not None and source._returncode is None:
            # The producer has not run: this one reads its output. Run them at
            # once through a pipe (now, or later if this one's output is piped on).
            source._handed_on = True
            if source in _DEFERRED:
                _DEFERRED.remove(source)
            self._upstream = source
            self._stdin_bytes = b""
            if stdout == _subprocess.PIPE and stderr != _subprocess.STDOUT:
                self.stdout = _DeferredPipe(self)
                _DEFERRED.append(self)
            else:
                self._run()
            return
        stdin_bytes = _read_stdin(stdin)
        if (stdout == _subprocess.PIPE and stderr != _subprocess.STDOUT
                and _is_wasm_tool(self.args) and getattr(js, "bioRunPipeline", None) is not None):
            # Wait: the next Popen may take this output as its stdin (see above).
            self._stdin_bytes = stdin_bytes
            self.stdout = _DeferredPipe(self)
            _DEFERRED.append(self)
            return
        self._finish(_run_tool(self.args, stdin_bytes, cwd))

    def _open(self):
        """Its stdout is wanted by Python: stream it (a tool on its own), else run."""
        if (self._returncode is None and self._upstream is None and self in _DEFERRED
                and getattr(js, "bioRunStreamed", None) is not None):
            self._stream()
        else:
            self._run()

    def _stream(self):
        _DEFERRED.remove(self)
        _flush_deferred()  # (tools started before this one first)
        stdin_js = to_js(memoryview(self._stdin_bytes)) if self._stdin_bytes else None
        cwd = os.path.abspath(self._cwd) if self._cwd else None
        handle = js.bioRunStreamed(_tool_name(str(self.args[0])), to_js([str(a) for a in self.args[1:]]),
                                   stdin_js, cwd)
        self._raw = _StreamReader(handle.reader)
        self._done = handle.done
        out = io.BufferedReader(self._raw, 1 << 16)
        self.stdout = io.TextIOWrapper(out, encoding="utf-8") if self._text_mode else out
        _STREAMING.append(self)

    def _settle(self):
        """A streamed run: wait for the tool to end (what it wrote and Python has
        not read yet is kept for its stdout); then its exit code and stderr."""
        if self not in _STREAMING:
            return
        _STREAMING.remove(self)
        self._raw.drain()
        res = _result(run_sync(self._done))
        self._returncode = res.code
        self._out, self._err = b"", res.stderr
        if self._stderr_arg == _subprocess.PIPE:
            self.stderr = (io.StringIO(self._err.decode("utf-8", "replace"))
                           if self._text_mode else io.BytesIO(self._err))
        else:
            _emit(self._stderr_arg, self._err, self._text_mode)

    def _run(self):
        """Run a Popen not run yet, with the ones that feed it."""
        if self in _STREAMING:
            self._settle()
            return
        if self._returncode is not None:
            return
        if self in _DEFERRED:
            _DEFERRED.remove(self)
        chain = [self]
        while chain[0]._upstream is not None:
            chain.insert(0, chain[0]._upstream)
        _run_chain(chain)

    def _finish(self, res):
        stdout, stderr, text_mode = self._stdout_arg, self._stderr_arg, self._text_mode
        self._returncode = res.code
        self._out, self._err = res.stdout, res.stderr
        if stderr == _subprocess.STDOUT:
            self._out = res.combined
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

    @property
    def returncode(self):
        self._run()
        return self._returncode

    @returncode.setter
    def returncode(self, value):
        self._returncode = value

    def wait(self, timeout=None):
        return self.returncode

    def poll(self):
        return self.returncode

    def communicate(self, input=None, timeout=None):
        self._run()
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


class _Pool:
    """Pool stand-in: runs work inline (the tools themselves are multithreaded)."""

    def __init__(self, processes=None, *a, **k):
        pass

    def map(self, func, iterable, chunksize=None):
        return [func(x) for x in iterable]

    def imap(self, func, iterable, chunksize=None):
        return (func(x) for x in iterable)

    imap_unordered = imap

    def starmap(self, func, iterable, chunksize=None):
        return [func(*x) for x in iterable]

    def apply(self, func, args=(), kwds=None):
        return func(*args, **(kwds or {}))

    def close(self):
        pass

    def join(self):
        pass

    terminate = close

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


class _InlineExecutor:
    """concurrent.futures ProcessPoolExecutor stand-in: runs each call at submit()."""

    def __init__(self, max_workers=None, *a, **k):
        pass

    def submit(self, fn, *args, **kwargs):
        import concurrent.futures as cf
        f = cf.Future()
        try:
            f.set_result(fn(*args, **kwargs))
        except BaseException as e:
            f.set_exception(e)
        return f

    def map(self, fn, *iterables, timeout=None, chunksize=1):
        return [fn(*args) for args in zip(*iterables)]

    def shutdown(self, wait=True, cancel_futures=False):
        pass

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


class _PoolFuture:
    """Future of a call batched by _PoolExecutor: waiting for it runs the batch."""

    def __init__(self, executor):
        import concurrent.futures as cf
        self._executor = executor
        self._f = cf.Future()

    def result(self, timeout=None):
        if not self._f.done():
            self._executor._flush()
        return self._f.result()

    def exception(self, timeout=None):
        if not self._f.done():
            self._executor._flush()
        return self._f.exception()

    def done(self):
        return self._f.done()

    def add_done_callback(self, fn):
        self._f.add_done_callback(lambda _f: fn(self))


class _PoolExecutor(_InlineExecutor):
    """concurrent.futures ProcessPoolExecutor: calls submitted together run in
    the helper Pythons (one job per call, in parallel) once a result is needed
    or the pool is closed; each call's function and arguments are pickled, as a
    process pool does. Without helpers, or for a single call, they run here."""

    def __init__(self, max_workers=None, *a, **k):
        self._pending = []

    def submit(self, fn, *args, **kwargs):
        if _parallel_workers <= 1:
            return _InlineExecutor.submit(self, fn, *args, **kwargs)
        f = _PoolFuture(self)
        self._pending.append((f, fn, args, kwargs))
        return f

    def map(self, fn, *iterables, timeout=None, chunksize=1):
        futures = [self.submit(fn, *args) for args in zip(*iterables)]
        return [f.result() for f in futures]

    def _flush(self):
        pending, self._pending = self._pending, []
        if not pending:
            return
        if len(pending) == 1:
            f, fn, args, kwargs = pending[0]
            try:
                f._f.set_result(fn(*args, **kwargs))
            except BaseException as e:
                f._f.set_exception(e)
            return
        ctx = _pickle.dumps([(fn, args, kwargs) for _, fn, args, kwargs in pending],
                            protocol=_pickle.HIGHEST_PROTOCOL)
        res = run_sync(js.bioParallelMap(_CALL_JOB, "", to_js(memoryview(ctx)),
                                         len(pending), to_js([]), _parallel_workers))
        for (f, *_), r in zip(pending, res):
            ok, value = _pickle.loads(bytes(r.to_py()))
            if ok:
                f._f.set_result(value)
            else:
                f._f.set_exception(value)

    def shutdown(self, wait=True, cancel_futures=False):
        self._flush()

    def __exit__(self, *exc):
        self._flush()
        return False


def _make_multiprocessing():
    mp = types.ModuleType("multiprocessing")
    mp.Process = _Process
    mp.Manager = _Manager
    mp.Lock = _Lock
    mp.Pool = _Pool
    mp.RLock = _Lock
    mp.Value = _Value
    mp.Queue = _queue.Queue
    mp.cpu_count = cpu_count
    mp.current_process = lambda: _Process(name="MainProcess")
    return mp


def install():
    """Patch subprocess and replace multiprocessing. Call before importing a driver."""
    _patch_subprocess()
    mp = _make_multiprocessing()
    # a package with the submodules drivers import (pyhmmer: multiprocessing.pool)
    mp.__path__ = []
    pool = types.ModuleType("multiprocessing.pool")
    pool.Pool = pool.ThreadPool = _Pool
    mp.pool = pool
    sys.modules["multiprocessing"] = mp
    sys.modules["multiprocessing.pool"] = pool
    import concurrent.futures as _cf
    _cf.ProcessPoolExecutor = _PoolExecutor
    _cf.ThreadPoolExecutor = _InlineExecutor  # Python cannot start threads in Pyodide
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
    # (keep False: Flye runs no such stage right after this one; each helper
    # ends as soon as it has no job left, see pool.js. False is the default too.)
    res = run_sync(js.bioParallelMap(key[0], key[1], to_js(memoryview(ctx)),
                                     len(jobs), to_js(externals), num_workers, False))
    del ctx

    # One job's result at a time, its text appended to the file and dropped before
    # the next (in job order, as before): this Python's memory never shrinks, and
    # taking them all at once (each copied twice, then joined) held four times
    # Flye's bubbles, 1.4 GB on a 480 Mb read set, for the rest of the run.
    # Native Flye's workers write to the file themselves.
    fout = None
    try:
        for i in range(len(res)):
            blob = res[i].to_bytes()
            res[i] = None  # (the page's copy can go)
            r = _pickle.loads(blob)
            del blob
            for item in r["results"]:
                results_q.put(item)
            for err in r["errors"]:
                errors_q.put(err)
            if outfile and r["append"]:
                if fout is None:
                    fout = open(outfile, "ab")
                fout.write(r["append"])
            del r
    finally:
        if fout is not None:
            fout.close()


class _OneChunk:
    """Chunk feeder that hands out a single region."""
    def __init__(self, region):
        self._region = region

    def get_chunk(self):
        region, self._region = self._region, None
        return region


_ctx_cache = {}


_CALL_JOB = "__call__"  # a job that is one pickled call (see _PoolExecutor)


def run_job(module, func, ctx_bytes, call_id, job_index):
    """Helper side: run one job of a parallel stage, return pickled results."""
    import importlib
    import os

    if module == _CALL_JOB:
        if call_id not in _ctx_cache:
            _ctx_cache.clear()
            raw = ctx_bytes.to_bytes() if hasattr(ctx_bytes, "to_bytes") else bytes(ctx_bytes)
            _ctx_cache[call_id] = _pickle.loads(raw)
        fn, args, kwargs = _ctx_cache[call_id][job_index]
        try:
            out = (True, fn(*args, **kwargs))
        except Exception as e:
            out = (False, e)
        return _pickle.dumps(out, protocol=_pickle.HIGHEST_PROTOCOL)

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
        with open(out_path, "rb") as f:  # (bytes: written to the file as they are, see _run_parallel)
            appended = f.read()
        os.remove(out_path)
    return _pickle.dumps({"results": list(results_q.queue), "errors": list(errors_q.queue),
                          "append": appended}, protocol=_pickle.HIGHEST_PROTOCOL)
