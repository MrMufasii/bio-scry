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
