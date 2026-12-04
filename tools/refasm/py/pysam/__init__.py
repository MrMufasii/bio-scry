"""
A small pure-Python stand-in for the part of pysam that RagTag 2.1.0 uses for
scaffolding and correction: ``pysam.FastaFile``.

Pyodide has no pysam wheel (pysam is a Cython wrapper around htslib), and RagTag
only needs indexed access to FASTA files:

    ragtag_scaffold.py     FastaFile(f).references, .get_reference_length(name), .close()
    ragtag_correct.py      the same three
    ragtag_agp2fa.py       FastaFile(f).fetch(name, start, end), .close()
    ragtag_break_query.py  FastaFile(f).fetch(name, start, end), .close()

This module gives those calls the answers htslib's faidx gives: sequence names are
the header up to the first white space, in file order; fetch() takes 0-based,
half-open coordinates, returns the bases as they are in the file (case kept, no
line ends) and clamps the end to the sequence length. The FASTA is read into memory
(a bacterial assembly is a few megabytes). A plain (not compressed) FASTA is
expected; unlike htslib, lines of different lengths are accepted and no .fai file
is written next to the input.

tools/refasm/test-node.sh shows RagTag's output with this module (in Pyodide) is
byte-identical to RagTag with the real pysam (native CPython).

RagTag's read-based validation (`ragtag.py correct -R`), which uses pysam's
samtools commands and AlignmentFile, is not covered and says so.
"""

__version__ = "0.0-refasm-standin"


class FastaFile:
    def __init__(self, filename, filepath_index=None, filepath_index_compressed=None, **_kwargs):
        self.filename = filename
        self._names = []
        self._seqs = {}
        self._open = True
        with open(filename, "rb") as fh:
            head = fh.read(2)
            if head == b"\x1f\x8b":
                raise OSError("pysam stand-in: %s is compressed; give a plain FASTA file" % filename)
            fh.seek(0)
            name, parts = None, []
            for raw in fh:
                line = raw.rstrip(b"\r\n")
                if line.startswith(b">"):
                    if name is not None:
                        self._add(name, parts)
                    fields = line[1:].split()
                    name = fields[0].decode("ascii") if fields else ""
                    parts = []
                elif name is not None:
                    parts.append(line)
            if name is not None:
                self._add(name, parts)
        if not self._names:
            raise ValueError("pysam stand-in: no sequences in %s" % filename)

    def _add(self, name, parts):
        if name in self._seqs:   # htslib keeps the first of two sequences with one name
            return
        self._names.append(name)
        # htslib's faidx returns the printable characters of the lines
        self._seqs[name] = b"".join(parts).translate(None, b" \t").decode("ascii")

    # --- what RagTag calls ---------------------------------------------------------------
    @property
    def references(self):
        return list(self._names)

    @property
    def nreferences(self):
        return len(self._names)

    @property
    def lengths(self):
        return [len(self._seqs[n]) for n in self._names]

    def get_reference_length(self, reference):
        try:
            return len(self._seqs[reference])
        except KeyError:
            raise KeyError("sequence '%s' not present" % reference) from None

    def fetch(self, reference=None, start=None, end=None, region=None):
        if not self._open:
            raise ValueError("I/O operation on closed file")
        if region is not None:
            reference, _, span = region.rpartition(":") if ":" in region else (region, "", "")
            if span:
                a, _, b = span.replace(",", "").partition("-")
                start, end = int(a) - 1, (int(b) if b else None)
        if reference is None:
            raise ValueError("no sequence/region supplied.")
        if reference not in self._seqs:
            raise KeyError("sequence '%s' not present" % reference)
        seq = self._seqs[reference]
        start = 0 if start is None else start
        end = len(seq) if end is None else min(end, len(seq))
        if start < 0:
            raise ValueError("start out of range (%i)" % start)
        if end < start:
            raise ValueError("invalid coordinates: start (%i) > stop (%i)" % (start, end))
        return seq[start:end]

    def close(self):
        self._open = False

    def is_open(self):
        return self._open

    def __contains__(self, reference):
        return reference in self._seqs

    def __len__(self):
        return len(self._names)

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()
        return False


Fastafile = FastaFile


def _not_available(what):
    def f(*_args, **_kwargs):
        raise NotImplementedError(
            "pysam.%s is not available in this build: RagTag's read-based validation "
            "(correct -R) is not supported here" % what)
    return f


AlignmentFile = _not_available("AlignmentFile")
view = _not_available("view")
sort = _not_available("sort")
index = _not_available("index")
stats = _not_available("stats")


class _Samtools:
    depth = staticmethod(_not_available("samtools.depth"))


samtools = _Samtools()
