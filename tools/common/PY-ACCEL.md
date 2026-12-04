# Taking the Pyodide penalty out of a Python tool

Python code runs about 2-3x slower in Pyodide (CPython compiled to WebAssembly) than in
native CPython, and per-call-heavy code (many small function calls, attribute lookups,
string formatting) is the worst case. Compiled extension code (pyhmmer, pyrodigal, our
own C) runs at roughly native speed. So: find the Python loops that matter, move them to
C (or to a faster standard-library call), and run what is still slow in the helper
Pythons the app already has. Done so far: Flye (`tools/flye/accel`), Bakta
(`tools/bakta/accel`).

## 1. Measure first, in Pyodide, with the real tools

- `tools/common/pyodide-node.mjs` runs any Python script in Pyodide under Node, with
  biobridge sending tool calls to the *native* tools on PATH, and host paths mounted
  at the same paths. The time difference to a native run is then Python alone.
  `--packages`, `--wheel`, `--path` (your tool's package, an accel build), `--tools`.
- `tools/bakta/pyodide-node.mjs` is the full-driver version for Bakta (timestamps on
  every progress line, `--profile` cProfile, `--helpers n` worker-thread helper
  Pythons like the browser's, `--script`); `tools/bakta/time-native.py` is its native
  twin. Copy the pattern for a new driver.
- cProfile inflates call-heavy code a lot (in Pyodide even more): use it to find
  candidates, then time without it. The machine is shared: interleave A/B runs.

## 2. Replace, don't edit: `<tool>_fast.py` + `<tool>_accel.c`

- The tool's source stays unchanged. `<tool>_fast.install()` patches module attributes
  at run time (functions are looked up through the module at call time, e.g.
  `s_orf.extract`, `bubbles._thread_worker`). Install it in the coordinator *and* in
  helper Pythons (their `helperSetup`).
- Each C function computes exactly what the Python computes: same order, same
  integer arithmetic, Python's true division as a double division of exact ints,
  stable sorts as (key, index) sorts, Python slice semantics. Anything it does not
  handle (non-ASCII str, unexpected type, int overflow) returns `None` and the caller
  runs the original Python. Copy a function body only when you must (keep "Bakta
  1.12.0 X, only Y differs" comments).
- Free speed-ups without C: e.g. `json.dump(..., indent=4)` always uses the pure-Python
  encoder; `fp.write(json.dumps(...))` gives the same text through the C encoder
  (CPython >= 3.14 supports `indent` in C).
- Build both sides from the same source: `tools/common/build-py-accel.sh <name> <dir>
  [native python]` (pyodide-build for Pyodide, cc -O3 for the native venv). Note that
  pyodide-build's default cflags/ldflags end in `-Oz`; put `-O3` in
  `extra_compile_args` (setup.py). Override the link with
  `SIDE_MODULE_LDFLAGS="$(pyodide config get ldflags | sed s/-Oz/-O3/)"` (expanded,
  not `$(VAR)`); for pyhmmer that gave ~10% on Pfam searches.
- Ship it: `tools/web/stage.sh` puts the `.so` and `<tool>_fast.py` at the root of the
  tool's Python zip, and the worker does `import <tool>_fast; <tool>_fast.install()`
  inside try/except ImportError so builds without it still run.

## 3. Prove it identical

- An equivalence script that runs the original and the replacement on real data and
  compares results (`tools/flye/accel/check_equiv.py`, `tools/bakta/accel/check_equiv.py`,
  `check_hmmsearch.py`), including the fallback paths (force the C functions to return
  None) and random/odd inputs (N, IUPAC, lower case, start > stop). Run it natively
  *and* inside Pyodide (`pyodide-node.mjs ... -- check_equiv.py`).
- Then a full run in Pyodide with and without the accel; compare every output file.
- Native vs Pyodide: compiled float code in the *native* wheels may differ in the last
  bit, because clang contracts `a*b+c` to fused multiply-add on arm64 by default
  (`-ffp-contract=on`) and wasm has no FMA. PyPI's pyhmmer arm64 wheel gave Pfam
  scores 1 float32 ulp off the browser's; rebuilt from the same sdist with
  `CFLAGS=-ffp-contract=off` it matches bit for bit (`tools/bakta/build-native-pyhmmer.sh`).
  Build native C accel modules with `-ffp-contract=off` too when they do float maths.
  What flags cannot fix: libm. Apple's libm and musl (Pyodide) disagree by an ulp on
  `sin`/`cos`/`exp`/`log`/`atan2` for a few % of inputs (numpy and `math` alike), so
  anything drawn from trig (Bakta's circular plot) differs in the 7th digit. Compare
  data outputs exactly (`tools/bakta/compare-outputs.py`, JSON value by value) and
  treat plots separately.

## 4. Parallel work in helper Pythons

The page starts helper Pyodide workers (`web/js/engine/pool.js`, `py-helper-worker.js`);
biobridge sends `concurrent.futures.ProcessPoolExecutor` calls to them (one pickled call
per job; every helper unpickles the whole call list, so keep arguments small) and
Flye's `process_in_parallel` regions. Use it for compiled work that only runs on one
thread in Pyodide: Bakta's `split_hmmsearch(n)` runs HMMs `j, j+n, ...` of an HMM file
in job `j` and merges the TopHits in HMM order (each HMM's search is independent:
pipeline cleared per query, Z/domZ per query), byte-identical tblout/domtblout. If a
job needs files of the database, the helpers mount it themselves
(`web/js/engine/dbmount.js`, Bakta's `helperSetup`).

## Results (E. coli K-12, loaded shared machine; see the commit messages)

| Stage | Pyodide before | Pyodide after |
|---|---|---|
| Bakta sORF six-frame translation | 10.2 s | 0.3-0.6 s |
| Bakta sORF overlap filter (one Python) | 37-73 s | 0.4-0.7 s |
| Bakta Pfam on hypotheticals (8 helpers) | 9.6 s | 6.8 s |
| Bakta AntiFam on CDSs / sORFs (8 helpers) | 3.3 s | 0.8 / 0.4 s |
| Flye bubbles, slowest region (after c9b18c0 -> + bubble_finish) | 7.9 s | 2.6 s (native 1.6 s) |
| pyhmmer built -O3 instead of -Oz (Pfam, one Python) | 9.35 s | 8.28 s |
