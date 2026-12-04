"""
Run RagTag 2.1.0 (unmodified) inside Pyodide.

RagTag is a set of Python scripts that start each other and minimap2 as
processes (`ragtag.py scaffold` -> `ragtag_scaffold.py` -> `minimap2`,
`ragtag_agp2fa.py`, `ragtag_stats.py`). Here:

* its scripts run in this interpreter, each as `__main__` with its own argv and
  with stdout/stderr going where the caller redirected them (a scaffold FASTA is
  written straight to its file);
* minimap2 goes through biobridge to the WebAssembly build;
* `import pysam` finds the stand-in next to this file (FastaFile only).

Used by the browser worker (web/js/engine/refasm-worker.js) and by the Node
validation (tools/refasm/ragtag-node.mjs), so both run the same code.
"""

import contextlib
import os
import runpy
import shutil
import subprocess
import sys
import traceback

# RagTag's scripts: in the web package next to py/ (see tools/refasm/setup.sh)
RAGTAG_DIR = os.environ.get("REFASM_RAGTAG_DIR") or os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "ragtag")
_installed = False
TOOLS = ("minimap2",)


def _run_script(path, args, stdout, stderr):
    """`python path args...` in this interpreter; returns the exit code."""
    saved = (sys.argv, list(sys.path))
    code = 0
    out = stdout if hasattr(stdout, "write") else sys.stdout
    err = stderr if hasattr(stderr, "write") else sys.stderr
    try:
        sys.argv = [path] + [str(a) for a in args]
        sys.path.insert(0, os.path.dirname(path))
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            try:
                runpy.run_path(path, run_name="__main__")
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
        for f in (out, err):
            f.flush()
    finally:
        sys.argv, sys.path[:] = saved
    return code


def install(ragtag_dir=RAGTAG_DIR):
    """Route RagTag's process starts: its own scripts here, minimap2 to WebAssembly."""
    global _installed
    if _installed:
        return
    _installed = True
    import biobridge
    biobridge.register_tools(*TOOLS)
    biobridge.install()

    tool_call = subprocess.call

    def call(cmd, stdin=None, stdout=None, stderr=None, **kwargs):
        program = os.path.basename(str(cmd[0]))
        script = os.path.join(ragtag_dir, program)
        if program.startswith("ragtag") and program.endswith(".py") and os.path.isfile(script):
            return _run_script(script, cmd[1:], stdout, stderr)
        return tool_call(cmd, stdin=stdin, stdout=stdout, stderr=stderr, **kwargs)

    subprocess.call = call

    # RagTag checks that its aligner is installed
    which = shutil.which

    def which_tool(name, *args, **kwargs):
        if os.path.basename(str(name)) in TOOLS:
            return "/usr/local/bin/" + os.path.basename(str(name))
        return which(name, *args, **kwargs)

    shutil.which = which_tool


def run(argv, ragtag_dir=RAGTAG_DIR):
    """RagTag's command line (argv without the program name, e.g. ["scaffold", ref,
    query, "-o", out]); returns the exit code."""
    install(ragtag_dir)
    here = os.path.dirname(os.path.abspath(__file__))
    for p in (here, ragtag_dir):   # the pysam stand-in, ragtag_utilities
        if p not in sys.path:
            sys.path.insert(0, p)
    return _run_script(os.path.join(ragtag_dir, "ragtag.py"), list(argv), None, None)
