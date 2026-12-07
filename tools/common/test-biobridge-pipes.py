"""biobridge's subprocess pipes: streamed and one-after-another give the same results.

    node tools/common/pyodide-node.mjs --tools tr,sort,cat,sh,printf -- tools/common/test-biobridge-pipes.py
    PIPES=0 node tools/common/pyodide-node.mjs --tools tr,sort,cat,sh,printf -- tools/common/test-biobridge-pipes.py

With PIPES=0 the page "cannot stream" and biobridge runs each tool on its own.
With STREAM=0 a tool's stdout is not given to Python as it is written (runStreamed).
"""
import os
import subprocess
import tempfile

import js

streamed = str(getattr(js.process.env, "PIPES", "")) != "0"  # (the Node environment: Pyodide has its own)
read_live = str(getattr(js.process.env, "STREAM", "")) != "0"
checks = 0


def check(what, got, want):
    global checks
    checks += 1
    if got != want:
        raise SystemExit(f"FAIL {what}: {got!r} != {want!r}")
    print("ok  ", what)


def calls():
    return int(js.bioPipeCalls)


tmp = tempfile.mkdtemp(dir="/private/tmp")  # (a host folder: the tools are real processes)
err_path = os.path.join(tmp, "err.log")

# 1. two stages, Flye's shape (minimap2 | samtools view -o file)
out_file = os.path.join(tmp, "out.txt")
before = calls()
with open(err_path, "w") as err:
    p1 = subprocess.Popen(["printf", "b\\na\\nc\\n"], stdout=subprocess.PIPE, stderr=err)
    p2 = subprocess.Popen(["sh", "-c", f"tr a-z A-Z > {out_file}"], stdin=p1.stdout, stderr=err)
    p1.stdout.close()
    p2.communicate()
    p1.wait()
check("two stages: output file", open(out_file).read(), "B\nA\nC\n")
check("two stages: return codes", (p1.returncode, p2.returncode), (0, 0))
check("two stages: streamed once", calls() - before, 1 if streamed else 0)

# 2. three stages, upstream Flye's shape (minimap2 | view | sort -o file)
before = calls()
with open(err_path, "w") as err:
    a = subprocess.Popen(["printf", "b\\na\\nc\\n"], stdout=subprocess.PIPE, stderr=err)
    b = subprocess.Popen(["tr", "a-z", "A-Z"], stdin=a.stdout, stdout=subprocess.PIPE, stderr=err)
    a.stdout.close()
    c = subprocess.Popen(["sh", "-c", f"sort > {out_file}"], stdin=b.stdout, stderr=err)
    b.stdout.close()
    c.communicate()
    b.wait()
    a.wait()
check("three stages: output file", open(out_file).read(), "A\nB\nC\n")
check("three stages: return codes", (a.returncode, b.returncode, c.returncode), (0, 0, 0))
check("three stages: streamed once", calls() - before, 1 if streamed else 0)

# 3. last stage's stdout read by Python
a = subprocess.Popen(["printf", "x\\ny\\n"], stdout=subprocess.PIPE)
b = subprocess.Popen(["tr", "a-z", "A-Z"], stdin=a.stdout, stdout=subprocess.PIPE)
check("chain read by Python", b.stdout.read(), b"X\nY\n")

# 4. one tool, output read (check_output, iteration, communicate, text mode)
check("check_output", subprocess.check_output(["printf", "q\\n"]), b"q\n")
p = subprocess.Popen(["printf", "1\\n2\\n"], stdout=subprocess.PIPE, text=True)
check("iteration", [line for line in p.stdout], ["1\n", "2\n"])
p = subprocess.Popen(["printf", "z"], stdout=subprocess.PIPE)
check("communicate", p.communicate()[0], b"z")
check("run capture", subprocess.run(["printf", "r"], capture_output=True).stdout, b"r")

# 5. order: a deferred Popen runs before a later, unrelated tool
order_file = os.path.join(tmp, "order.txt")
p = subprocess.Popen(["sh", "-c", f"printf first >> {order_file}; printf out"], stdout=subprocess.PIPE)
subprocess.check_call(["sh", "-c", f"printf ,second >> {order_file}"])
check("order kept", open(order_file).read(), "first,second")
check("deferred output kept", p.stdout.read(), b"out")

# 6. failures are reported
a = subprocess.Popen(["sh", "-c", "printf data; exit 3"], stdout=subprocess.PIPE)
b = subprocess.Popen(["sh", "-c", "cat > /dev/null"], stdin=a.stdout)
b.wait()
check("failure code", (a.returncode, b.returncode), (3, 0))

# 7. stdin given as bytes
check("stdin bytes", subprocess.run(["tr", "a-z", "A-Z"], input=b"hi", capture_output=True).stdout, b"HI")

# 8. stderr=STDOUT: both streams in the order written (rebuilt from the write order)
interleaved = "printf a; sleep 0.2; printf b >&2; sleep 0.2; printf c"
p = subprocess.Popen(["sh", "-c", interleaved], stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
check("2>&1 order", p.stdout.read(), b"abc")
check("2>&1 check_output", subprocess.check_output(["sh", "-c", interleaved], stderr=subprocess.STDOUT), b"abc")
p = subprocess.Popen(["sh", "-c", interleaved], stdout=subprocess.PIPE, stderr=subprocess.PIPE)
check("separate streams", p.communicate(), (b"ac", b"b"))

# 9. stdout read by Python as the tool writes it (Flye: samtools view per region)
def stream_calls():
    return int(js.bioStreamCalls)


before = stream_calls()
aln = subprocess.Popen(["sh", "-c", "seq 1 300000"], stdout=subprocess.PIPE).stdout
lines = [line for line in aln]  # (Flye's get_alignments: never waits)
check("streamed: lines", (len(lines), lines[0], lines[-1]), (300000, b"1\n", b"300000\n"))
check("streamed: run that way", stream_calls() - before, 1 if read_live else 0)
p = subprocess.Popen(["sh", "-c", "seq 1 5; echo oops >&2; exit 4"], stdout=subprocess.PIPE,
                     stderr=subprocess.PIPE)
check("streamed: readline", p.stdout.readline(), b"1\n")
check("streamed: rest, code, stderr", (p.communicate(), p.returncode), ((b"2\n3\n4\n5\n", b"oops\n"), 4))
p = subprocess.Popen(["sh", "-c", f"printf a >> {order_file}.2; seq 1 200000"], stdout=subprocess.PIPE)
check("streamed: partial read", p.stdout.read(4), b"1\n2\n")
subprocess.check_call(["sh", "-c", f"printf b >> {order_file}.2"])  # (the streaming tool ends first)
check("streamed: order kept", open(order_file + ".2").read(), "ab")
check("streamed: rest kept", len(p.stdout.read()), len("".join(f"{i}\n" for i in range(3, 200001))))
p = subprocess.Popen(["sh", "-c", "seq 1 100000; exit 2"], stdout=subprocess.PIPE)
p.stdout.readline()
p.stdout.close()  # (reader gone: the rest is discarded)
check("streamed: closed early, code", p.wait(), 2)
p = subprocess.Popen(["sh", "-c", "printf 'x\ny\n'"], stdout=subprocess.PIPE, text=True)
check("streamed: text mode", p.stdout.read(), "x\ny\n")

print(f"all {checks} checks passed ({'streamed' if streamed else 'one after another'}, {'read live' if read_live else 'read whole'})")
