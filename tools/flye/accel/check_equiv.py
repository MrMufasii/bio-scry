"""
Check flye_fast against Flye's own Python on real data: every region of both
parallel stages (consensus and bubbles), compared result by result and byte by
byte, then again with the C functions forced to give up (the fallback paths).
Run from a directory with contigs.fasta, pol.bam(.csi); see check-native.sh.
"""
import sys, time, queue, os, collections
import flye.config.py_cfg as cfg
import flye.utils.fasta_parser as fp
from flye.utils.sam_parser import SynchronizedSamReader, SynchonizedChunkManager
from flye.polishing import bubbles, consensus
from flye.polishing.alignment import get_contigs_info
import flye_accel
# count fallbacks
NONE = collections.Counter()
for n in ["shift_gaps", "parse_cigar", "bubble_profile", "bubble_partition", "bubble_branches", "bubble_finish", "consensus_sequence"]:
    f = getattr(flye_accel, n)
    def w(*a, _f=f, _n=n):
        r = _f(*a)
        if r is None: NONE[_n] += 1
        return r
    setattr(flye_accel, n, w)
ctgs = fp.read_sequence_dict("contigs.fasta")
info = get_contigs_info("contigs.fasta")
jobs = list(SynchonizedChunkManager(ctgs, None, chunk_size=1000000).fetch_list)
class One:
    def __init__(s, r): s.r = r
    def get_chunk(s):
        r, s.r = s.r, None; return r
def run_all(tag):
    reader = SynchronizedSamReader("pol.bam", ctgs, None, cfg.vals["max_read_coverage"], use_secondary=True)
    out = {"bubbles": [], "consensus": []}
    t0 = time.time(); tb = 0
    for j in jobs:
        rq, eq = queue.Queue(), queue.Queue()
        path = "bub_%s.txt" % tag
        open(path, "w").close()
        t = time.time()
        bubbles._thread_worker(reader, One(j), info, "nano", rq, eq, path, None)
        tb = max(tb, time.time() - t)
        assert eq.empty(), list(eq.queue)
        out["bubbles"].append((list(rq.queue), open(path).read()))
    tc = 0
    for j in jobs:
        rq, eq = queue.Queue(), queue.Queue()
        t = time.time()
        consensus._thread_worker(reader, One(j), "nano", rq, eq)
        tc = max(tc, time.time() - t)
        assert eq.empty(), list(eq.queue)
        out["consensus"].append(list(rq.queue))
    print(tag, "slowest region: bubbles %.2f s, consensus %.2f s; all %.1f s" % (tb, tc, time.time() - t0))
    return out
ref = run_all("python")
import flye_fast; assert flye_fast.install()
fast = run_all("c")
# fallback paths: C partition/branches/finish/consensus give up after the C profile
real = {n: getattr(flye_accel, n) for n in ("bubble_partition", "bubble_branches", "bubble_finish", "consensus_sequence")}
for n in real: setattr(flye_accel, n, lambda *a: None)
fallback = run_all("fallback")
assert fallback == ref, "fallback differs"
for n, f in real.items(): setattr(flye_accel, n, f)
# and only the fused bubble finish giving up (C branches, Python postprocess/output)
flye_accel.bubble_finish = lambda *a: None
assert run_all("fallback-finish")["bubbles"] == ref["bubbles"], "finish fallback differs"
flye_accel.bubble_finish = real["bubble_finish"]
for st in ("bubbles", "consensus"):
    for i, (a, b) in enumerate(zip(ref[st], fast[st])):
        if a != b: print("MISMATCH", st, jobs[i])
print("compared", len(jobs), "regions x 2 stages; equal:", ref == fast)
print("C gave up (fallback run included):", dict(NONE))
sys.exit(0 if ref == fast else 1)

