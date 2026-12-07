"""Native Flye's memory, measured the way tools/flye/test-browser.mjs measures
Chrome's: the physical footprint (macOS top's MEM) of Flye and every process it
starts (flye-modules, minimap2, samtools, its consensus and bubble workers),
summed, every second. The peak, overall and per stage, is the target for the
browser build.

Usage: python3 tools/flye/native-memory.py <reads> <out dir> [threads] [flye options...]
       (default options: --nano-hq)
"""
import os
import re
import subprocess
import sys
import time

build_root = os.environ.get("BUILD_ROOT", os.path.expanduser("~/.cache/bioinfo-universal"))
reads, out = sys.argv[1], sys.argv[2]
threads = sys.argv[3] if len(sys.argv) > 3 else "8"
opts = sys.argv[4:] or ["--nano-hq"]
flye = os.path.join(build_root, "native/flye/bin/flye")
subprocess.run(["rm", "-rf", out])
t0 = time.time()
proc = subprocess.Popen([flye, *opts, reads, "-o", out, "-t", threads],
                        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
UNIT = {"K": 1 / 1024, "M": 1, "G": 1024, "B": 1 / 2**20}


def tree(root):
    rows = [l.split() for l in subprocess.run(["ps", "-A", "-o", "pid=,ppid="], capture_output=True,
                                              text=True).stdout.splitlines()]
    kids = {}
    for pid, ppid in rows:
        kids.setdefault(int(ppid), []).append(int(pid))
    out, stack = set(), [root]
    while stack:
        p = stack.pop()
        out.add(p)
        stack.extend(kids.get(p, []))
    return out


def footprint_mb(pids, per=None):
    total = 0.0
    for line in subprocess.run(["top", "-l", "1", "-s", "0", "-stats", "pid,mem"], capture_output=True,
                               text=True).stdout.splitlines():
        m = re.match(r"\s*(\d+)\s+([\d.]+)([KMGB])", line)
        if m and int(m.group(1)) in pids:
            mb = float(m.group(2)) * UNIT[m.group(3)]
            total += mb
            if per is not None:
                per[int(m.group(1))] = mb
    return total


def names(pids):
    rows = subprocess.run(["ps", "-A", "-o", "pid=,comm="], capture_output=True, text=True).stdout.splitlines()
    out = {}
    for row in rows:
        pid, _, comm = row.strip().partition(" ")
        if int(pid) in pids:
            out[int(pid)] = os.path.basename(comm.strip())
    return out


peak, peak_stage, stage_peak = 0.0, "", {}
while proc.poll() is None:
    pids = tree(proc.pid)
    per = {}
    fp = footprint_mb(pids, per)
    try:
        stages = re.findall(r">>>STAGE: (\w+)", open(os.path.join(out, "flye.log")).read())
        stage = stages[-1] if stages else "start"
    except OSError:
        stage = "start"
    if fp > peak:
        peak, peak_stage = fp, stage
    stage_peak[stage] = max(stage_peak.get(stage, 0), fp)
    if os.environ.get("TIMELINE"):  # every second: the total, and each process of 50 MB or more
        nm = names(pids)
        big = sorted(((mb, nm.get(pid, "?")) for pid, mb in per.items() if mb >= 50), reverse=True)
        print(f"[mem] {time.time() - t0:.0f} s {stage}: {fp / 1024:.2f} GB (" +
              ", ".join(f"{n} {mb:.0f}" for mb, n in big) + ")", flush=True)
    time.sleep(1)
print(f"[native] done in {time.time() - t0:.1f} s, exit {proc.returncode}")
print(f"[native] peak footprint {peak / 1024:.2f} GB (during {peak_stage})")
print("[native] peak footprint by stage: " + ", ".join(f"{s} {v / 1024:.2f}" for s, v in stage_peak.items()) + " GB")
