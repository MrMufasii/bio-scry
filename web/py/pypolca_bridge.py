"""
Run pypolca 0.5.0 (unmodified) inside Pyodide, with biobridge sending its
bwa / samtools / freebayes runs to the WebAssembly builds.

One adjustment, for memory only: pypolca captures `bwa mem` output through
Python (stdout redirected to temp_bwa.sam). Natively that is a pipe into a file;
here it would hold the whole SAM (about 0.5 GB for 650k read pairs) in Python's
32-bit heap several times over (tool output bytes, decoded text, file). Instead
bwa writes the same SAM itself with `-o temp_bwa.sam` (bwa's own option for its
output file; the alignments are byte-identical, only the @PG header line also
records `-o`). The command pypolca logs, and its log file names, are unchanged.

Used by the browser worker (web/js/engine/polish-worker.js) and by the Node
validation (tools/polish/pypolca-node.mjs), so both run the same code.
"""

import subprocess
import sys
from pathlib import Path


def install():
    from loguru import logger
    from pypolca.utils.external_tools import ExternalTool

    original = ExternalTool.run_to_stdout

    def run_to_stdout(self):
        if Path(self.tool_str).name != "bwa" or self.command[1:2] != ["mem"]:
            return original(self)
        command = self.command[:2] + ["-o", str(self.outfile)] + self.command[2:]
        with open(self.err_log, "w") as stderr_fh:
            print(f"Command line: {self.command_as_str}", file=stderr_fh)
            logger.info(f"Started running {self.command_as_str} ...")
            self._run_core(command, stdout_fh=subprocess.DEVNULL, stderr_fh=stderr_fh)
            logger.info(f"Done running {self.command_as_str}")

    ExternalTool.run_to_stdout = run_to_stdout


def run(argv, tool_names):
    """pypolca's command line (argv without the program name); returns the exit code."""
    # loguru (imported by pypolca) needs the real multiprocessing module at import
    # time; biobridge replaces it afterwards (Pyodide cannot start processes anyway).
    from pypolca import main_cli
    import biobridge
    biobridge.register_tools(*tool_names)
    biobridge.install()
    install()

    sys.argv = ["pypolca"] + list(argv)
    try:
        main_cli(prog_name="pypolca")
        return 0
    except SystemExit as e:
        if e.code is None:
            return 0
        if isinstance(e.code, int):
            return e.code
        print(e.code, file=sys.stderr)
        return 1
