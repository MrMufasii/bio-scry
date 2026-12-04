"""
Run MOB-suite (mob_recon, mob_typer) unmodified inside Pyodide.

biobridge turns MOB-suite's subprocess calls (blastn, tblastn, makeblastdb, mash)
into runs of the WebAssembly builds. MOB-suite checks its programs with
shutil.which before it starts; there is no PATH here, so the registered tools are
reported as present.

Used by the browser worker (web/js/engine/mobsuite-worker.js) and by the Node
validation runner (tools/mobsuite/run-pyodide.mjs).
"""

import importlib
import shutil
import sys

TOOLS = ("blastn", "tblastn", "makeblastdb", "mash")


def setup():
    import warnings
    warnings.filterwarnings("ignore", category=SyntaxWarning)  # ete3's old regex strings
    import biobridge
    biobridge.register_tools(*TOOLS)
    biobridge.install()
    which = shutil.which

    def _which(cmd, *args, **kwargs):
        if cmd in TOOLS:
            return "/usr/bin/" + cmd
        return which(cmd, *args, **kwargs)

    shutil.which = _which


def run(program, argv):
    """Run mob_suite.<program>.main() with this argv; returns the exit code."""
    sys.argv = [program] + [str(a) for a in argv]
    module = importlib.import_module("mob_suite." + program)
    try:
        module.main()
        rc = 0
    except SystemExit as e:
        rc = e.code
        if isinstance(rc, str):
            print(rc, file=sys.stderr)
    if rc is None:
        return 0
    return rc if isinstance(rc, int) else 1
