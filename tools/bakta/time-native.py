"""
Native counterpart of pyodide-node.mjs: run Bakta in this (native) Python and
print its progress lines with the elapsed time, so the two can be compared stage
by stage.

    $BUILD_ROOT/bakta-venv/bin/python tools/bakta/time-native.py [--profile out.txt]
        [--accel dir] [--inline-pools] -- <bakta args>

--accel: put dir (with bakta_accel built for this Python) on sys.path and install
bakta_fast. --inline-pools: run process pools inline in one process, as
pyodide-node.mjs does.
"""
import io
import os
import sys
import time

T0 = time.time()


class Stamp(io.TextIOBase):
    def __init__(self, out):
        self.out, self.buf = out, ""

    def writable(self):
        return True

    def write(self, s):
        self.buf += s
        while "\n" in self.buf:
            line, self.buf = self.buf.split("\n", 1)
            self.out.write("[%6.1f] %s\n" % (time.time() - T0, line))
            self.out.flush()
        return len(s)

    def flush(self):
        self.out.flush()


def main():
    argv = sys.argv[1:]
    profile = accel = None
    inline = False
    while argv and argv[0] != "--":
        a = argv.pop(0)
        if a == "--profile":
            profile = argv.pop(0)
        elif a == "--accel":
            accel = argv.pop(0)
        elif a == "--inline-pools":
            inline = True
        else:
            sys.exit("unknown option " + a)
    argv = argv[1:]
    sys.stdout = Stamp(sys.__stdout__)
    sys.stderr = Stamp(sys.__stderr__)
    if inline:
        import concurrent.futures as cf
        here = os.path.dirname(os.path.abspath(__file__))
        sys.path.insert(0, os.path.join(here, "..", "..", "web", "py"))

        class Inline(cf.Executor):
            def __init__(self, *a, **k):
                pass

            def submit(self, fn, *a, **k):
                f = cf.Future()
                try:
                    f.set_result(fn(*a, **k))
                except BaseException as e:
                    f.set_exception(e)
                return f
        cf.ProcessPoolExecutor = Inline
    if accel:
        sys.path.insert(0, accel)
        import bakta_fast
        assert bakta_fast.install()
    sys.argv = ["bakta"] + argv
    import bakta.main
    prof = None
    if profile:
        import cProfile
        prof = cProfile.Profile()
        prof.enable()
    rc = 0
    try:
        bakta.main.main()
    except SystemExit as e:
        rc = e.code
    if prof:
        prof.disable()
        import pstats
        s = io.StringIO()
        pstats.Stats(prof, stream=s).sort_stats("tottime").print_stats(60)
        s.write("\n")
        pstats.Stats(prof, stream=s).sort_stats("cumulative").print_stats(80)
        open(profile, "w").write(s.getvalue())
    print("exit", rc)
    sys.exit(rc if isinstance(rc, int) else 1)


if __name__ == "__main__":
    main()
