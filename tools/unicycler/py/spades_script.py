"""
`spades.py ...` as Unicycler runs it (once per k-mer), inside the same Pyodide.

Natively each run is a new process. Here the interpreter is shared, so start each
run with SPAdes' modules unloaded and its logger without the previous run's
handlers (spades.py adds a console handler every time it starts).
"""
import logging
import os
import runpy
import sys

SPADES = os.environ["UNICYCLER_SPADES_PY"]
prefix = os.path.dirname(os.path.dirname(os.path.abspath(SPADES)))  # the install

for name, mod in list(sys.modules.items()):
    path = getattr(mod, "__file__", None) or ""
    if path.startswith(prefix + os.sep):
        del sys.modules[name]
for logger_name in ("spades",):
    logger = logging.getLogger(logger_name)
    for h in list(logger.handlers):
        logger.removeHandler(h)

sys.argv[0] = SPADES
sys.path.insert(0, os.path.dirname(SPADES))
runpy.run_path(SPADES, run_name="__main__")
