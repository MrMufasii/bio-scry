"""
Check bakta_fast against Bakta's own Python, result by result:

1. s_orf.extract on the real genome (and on a copy with N/IUPAC/lower-case
   bases, three contigs), compared as lists of sORF dicts.
2. s_orf.overlap_filter on the real genome with the real features (from a Bakta
   JSON), and on random features (edge-like start > stop, all frames).
3. translate() against Biopython on random sequences with odd characters.
4. io.json.write_json: same bytes.

    python check_equiv.py genome.json      (native, or inside Pyodide)

Needs bakta and bakta_accel/bakta_fast importable. Exits 1 on any difference.
"""
import concurrent.futures as cf
import copy
import io
import json
import random
import sys
import time
import pathlib
import tempfile

import bakta.config as cfg
import bakta.constants as bc
import bakta.features.s_orf as s_orf
import bakta.io.json as bakta_json


class Inline(cf.Executor):
    """Process pool stand-in (Pyodide has no processes); results are the same."""
    def __init__(self, *a, **k):
        pass

    def submit(self, fn, *a, **k):
        f = cf.Future()
        f.set_result(fn(*a, **k))
        return f


cf.ProcessPoolExecutor = Inline
cfg.translation_table = 11
cfg.threads = 8
ok = True


def check(name, a, b):
    global ok
    same = a == b
    ok &= same
    print("%-40s %s" % (name, "equal" if same else "DIFFERENT"))


def timed(f, *a):
    t = time.time()
    r = f(*a)
    return r, time.time() - t


with open(sys.argv[1]) as fh:
    genome = json.load(fh)
seqs = [{"id": s["id"], "nt": s["nt"]} for s in genome["sequences"]]
feats = [f for f in genome["features"] if f["type"] != bc.FEATURE_SORF]
data = {"sequences": seqs, "features": feats}

# odd copy: 3 contigs, N runs, IUPAC codes, a lower-case stretch
rnd = random.Random(7)
nt = list(seqs[0]["nt"][:600000])
for i in rnd.sample(range(len(nt)), 300):
    nt[i] = rnd.choice("NRYKMSWBDHV")
nt[1000:1100] = "N" * 100
nt[5000:5300] = [c.lower() for c in nt[5000:5300]]
nt = "".join(nt)
odd = {"sequences": [{"id": "c1", "nt": nt[:200001]}, {"id": "c2", "nt": nt[200001:400000]},
                     {"id": "c3", "nt": nt[400000:]}], "features": []}

py_extract, py_overlap = s_orf.extract, s_orf.overlap_filter
py_dump = bakta_json.json.dump
ref_sorfs, t_py_ext = timed(py_extract, data)
ref_odd = py_extract(odd)
ref_filter, t_py_filter = timed(py_overlap, data, copy.deepcopy(ref_sorfs))

import bakta_fast
assert bakta_fast.install(), "bakta_accel not importable"
import bakta_accel

fast_sorfs, t_c_ext = timed(s_orf.extract, data)
check("extract (genome, %d sORFs)" % len(ref_sorfs), ref_sorfs, fast_sorfs)
check("extract (N/IUPAC/lower case, 3 contigs)", ref_odd, s_orf.extract(odd))
fast_filter, t_c_filter = timed(s_orf.overlap_filter, data, copy.deepcopy(ref_sorfs))
check("overlap_filter (genome: %d valid, %d discarded)" % tuple(map(len, ref_filter)), ref_filter, fast_filter)

# random features: all frames, start > stop, few and many sORFs
for trial in range(20):
    n = rnd.choice([5, 50, 99, 100, 500, 3000])
    def feat(t, frame=True):
        a, b = rnd.randrange(1, 20000), rnd.randrange(1, 20000)
        if rnd.random() < 0.8:
            a, b = min(a, b), max(a, b)
        f = {"type": t, "sequence": "s%d" % rnd.randrange(2), "start": a, "stop": b,
             "strand": rnd.choice("+-"), "aa_hexdigest": "%x" % rnd.getrandbits(64)}
        if frame:
            f["frame"] = rnd.randrange(1, 4)
        return f
    sorfs = [feat(bc.FEATURE_SORF) for _ in range(n)]
    fs = [feat(bc.FEATURE_CDS) for _ in range(rnd.randrange(0, 200))]
    fs += [feat(t, False) for t in (bc.FEATURE_R_RNA, bc.FEATURE_T_RNA, bc.FEATURE_TM_RNA, bc.FEATURE_CRISPR)
           for _ in range(rnd.randrange(0, 4))]
    d = {"sequences": [{"id": "s0"}, {"id": "s1"}], "features": fs}
    a = py_overlap(d, sorfs)
    b = s_orf.overlap_filter(d, sorfs)
    if a != b:
        check("overlap_filter random trial %d" % trial, a, b)
check("overlap_filter (20 random sets)", True, True)

# translate vs Biopython
from Bio.Seq import Seq
bad = 0
for trial in range(2000):
    n = rnd.randrange(0, 40) * 3
    s = "".join(rnd.choice("ACGT" if rnd.random() < 0.9 else "ACGTNRYacgtU") for _ in range(n))
    want = str(Seq(s).translate(table=11, stop_symbol='*', to_stop=False, cds=False))
    lut = str(Seq("".join(a + b + c for a in "ACGT" for b in "ACGT" for c in "ACGT")).translate(table=11)).encode()
    got = bakta_accel.translate(s, lut)
    if got is not None and got != want:
        bad += 1
check("translate (2000 random, odd characters)", bad, 0)

# JSON
out = {}
for tag, dump in (("py", py_dump), ("fast", bakta_json.json.dump)):
    t = time.time()
    buf = io.StringIO()
    dump(genome, buf, indent=4)
    out[tag] = (buf.getvalue(), time.time() - t)
check("json dump (%d bytes)" % len(out["py"][0]), out["py"][0], out["fast"][0])

print("times (s): extract %.2f -> %.2f, overlap_filter %.2f -> %.2f, json %.2f -> %.2f"
      % (t_py_ext, t_c_ext, t_py_filter, t_c_filter, out["py"][1], out["fast"][1]))
sys.exit(0 if ok else 1)
