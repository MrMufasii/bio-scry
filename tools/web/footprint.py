#!/usr/bin/env python3
"""Memory of a process and all its descendants, sampled until it ends (macOS).

Usage: footprint.py <pid> [interval seconds]
Prints one line per sample: "<unix time> <physical footprint KiB> <resident KiB>".
The physical footprint is what Activity Monitor shows as Memory: resident size
counts pages a program has freed that the system has not taken back yet (a
browser has many), and shared library code. Used by memtrace.mjs.
"""
import ctypes, subprocess, sys, time

libproc = ctypes.CDLL("/usr/lib/libproc.dylib", use_errno=True)
BUF = (ctypes.c_uint64 * 64)()  # rusage_info_v2 and later: uuid[16], then u64 fields

def usage(pid):
    if libproc.proc_pid_rusage(pid, 2, ctypes.byref(BUF)) != 0:
        return 0, 0
    return BUF[9], BUF[8]  # ri_phys_footprint, ri_resident_size (after 16 bytes of uuid)

def tree(root):
    out = subprocess.run(["ps", "-axo", "pid=,ppid="], capture_output=True, text=True).stdout
    kids = {}
    for line in out.splitlines():
        pid, ppid = map(int, line.split())
        kids.setdefault(ppid, []).append(pid)
    todo, pids = [root], []
    while todo:
        p = todo.pop()
        pids.append(p)
        todo += kids.get(p, [])
    return pids

root = int(sys.argv[1])
interval = float(sys.argv[2]) if len(sys.argv) > 2 else 0.5
while True:
    pids = tree(root)
    fp = rs = 0
    for p in pids:
        f, r = usage(p)
        fp += f; rs += r
    if not fp and not rs:
        break
    print(f"{time.time():.2f} {fp // 1024} {rs // 1024}", flush=True)
    time.sleep(interval)
