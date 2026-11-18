# Bioinformatics Universal Porting

A free bacterial-genomics platform that runs **on the user's own machine**, from:

1. **a website**: tools compiled to WebAssembly and run inside the browser, with no
   install and no upload; and
2. **a universal native build** (planned: Cosmopolitan) from the same source, for
   full-speed and large jobs. The website hands work off to it when it is installed.

Built on the native-Windows ports by MrMufasii
([Flye](https://github.com/MrMufasii/Flye-for-Windows),
[SPAdes](https://github.com/MrMufasii/SPAdes-for-Windows),
[Bakta](https://github.com/MrMufasii/Bakta-for-Windows)). Their portability fixes
(persistent thread pools, removal of shell pipelines, 64-bit integer fixes) carry
over directly to WebAssembly.

## Status

| Tool | In the browser | Accuracy vs native | Universal native |
|---|---|---|---|
| **Flye 2.9.6** (+ minimap2 2.24, samtools 1.9) | ✅ full pipeline runs in the web app | ✅ same accuracy on real nanopore data | planned |
| **SPAdes 4.3.0-dev** (hammer + core, OpenMP) | ✅ full pipeline runs in the web app | ✅ same contigs as native on real Illumina data | planned |
| **Bakta 1.12.0** (light DB v6.0; pyrodigal, pyhmmer, Infernal, DIAMOND, Aragorn, PILER-CR) | ✅ runs in the web app; tRNAs, AMR genes and oriC/oriT not yet | ✅ identical to native on E. coli K-12 (all 4,664 features) | planned |
| QC, typing, Snippy-style variants, phylogeny | planned | | |

### Real data: E. coli K-12 nanopore (ENA ERR14686362)

46,733 MinION reads, 128 Mb, about 28× coverage, `--nano-hq`, 8 threads, M-series Mac.
Accuracy is identity to the MG1655 reference (NC_000913.3) over primary alignments
(`minimap2 -x asm5 -c --eqx`).

| Run | Chromosome | Total identity | Wall time |
|---|---|---|---|
| Native macOS Flye, run 1 | 4,622,750 bp, 99.6376% | 99.6388% (4,638,182 / 4,654,994) | 68 s |
| Native macOS Flye, run 2 | 4,622,749 bp, 99.6376% | 99.6388% (4,638,181 / 4,654,993) | 68 s |
| WebAssembly under Node | | 99.6386% (4,638,168) | 93 s |
| **Browser: normal Chrome tab** | 4,622,747 bp | (same 4 contigs) | **1 min 50 s** |
| Browser under automation, final version | 4,622,738 bp, 99.6373% | 99.6386% (4,638,168) | 6 min 45 s |
| Browser under automation, first version | 4,622,746 bp, 99.6376% | 99.6389% (4,638,179) | 22 min 31 s |

All runs give the same 4 contigs (4.62 Mb chromosome, 85 kb, 13.5 kb, 4.7 kb).
**Native Flye is not deterministic with several threads**: two identical native runs
differ by a base. So on real data the right check is accuracy against the reference,
not byte equality, and on that the browser matches native (all runs within
4,638,168–4,638,182 matching bases).

**Measure in a normal tab.** Browser automation (the built-in app pane, or Chrome
controlled through the Claude in Chrome extension) attaches Chrome's debugger, and with a
debugger attached V8 runs WebAssembly about 4× slower. A 10,000-bubble polisher
benchmark (`web/bench.html`) shows it:

| Polisher, 10,000 bubbles | 1 thread | 8 threads |
|---|---|---|
| Native | 1.84 s | 0.36 s |
| WebAssembly under Node | 2.33 s | 0.55 s |
| Chrome with debugger attached | 7.27 s | 1.96 s |
| **Chrome, normal tab** | **1.81 s** | **0.33 s** |

So the browser build itself runs at native speed. For timing, open the app with
`?autorun=<reads URL>&type=--nano-hq&threads=8` (localhost only) in a tab no tool
controls; it stores the timings in `localStorage["autorun-result"]`.

Where the time goes in a normal Chrome tab:

| Stage | Chrome | Native |
|---|---|---|
| Assembly (C++) | 21 s | 18 s |
| Consensus: alignment + Python (7 regions, 7 helper Pythons: 17 s) | 28 s | 13 s |
| Repeat graph + contigs (C++) | 8 s | 6 s |
| Polishing: alignment + bubbles (14 regions, 8 helpers: 20 s) + C++ polisher (22 s) | 52 s | 30 s |
| **Total** | **1 min 50 s** | **68 s** |

**Parallel Python.** Natively Flye runs its Python consensus and bubble stages in 8
processes. In the browser each region now goes to a separate helper Pyodide worker
started by the page, and the results are merged back in region order, which is exactly
the order a single process produces. Tested: byte-identical to Flye's sequential path on
real data with jobs completing in reverse order (`tools/flye/test_parallel_merge.py`),
and byte-identical to native Flye end to end single-threaded.
Each samtools call no longer copies the alignment file either: the page keeps one copy
of each file version and tool calls refer to it.

### Small test: Flye's bundled E. coli 500 kb set (PacBio CLR)

**Single-threaded, the WebAssembly build is byte-identical to native at every stage**
(disjointigs, consensus, contigs and final assembly; 418,448 bp, SHA-256 of the
sequence `6f35c035764f9b58…`). With several threads Flye's results depend on thread
timing, natively too: native gives 418,448 bp with one thread and 418,481 bp with 8.
So the port computes exactly what Flye computes, and multithreaded runs vary the way
native ones do.

### Real data: E. coli K-12 Illumina MiSeq (SRA SRR4189641, 650k pairs, ~42×)

SPAdes default mode (error correction + assembly), 8 threads, same machine:

| Build | Contigs | Total | N50 | Identity to MG1655 | Wall time |
|---|---|---|---|---|---|
| Native | 164 | 4,573,578 | 112,498 | 99.7026% | 105 s |
| WebAssembly under Node | 164 | 4,573,578 | 112,498 | 99.7026% | 171 s |
| WebAssembly in Chrome (normal tab, web app) | 164 | 4,573,578 | 112,498 | same contigs | 2 min 3 s |

`contigs.fasta` and `scaffolds.fasta` from the Node run are byte-identical to native. In Chrome,
all 164 contigs match native in length and coverage. On SPAdes' 1 kb test set the browser
output is byte-identical to native in both isolate and standard mode.

**OpenMP lock bug.** Emscripten's OpenMP runtime (libomp) has broken default locks:
under contention `#pragma omp critical` lets two threads in at once and then deadlocks.
SPAdes takes a critical section per graph edge, so real data hung at "Collecting link
records" (the 1 kb test set has too few edges to trigger it). The binaries now default
to libomp's ticket lock (`tools/spades/shim/kmp-lock-default.c`; override with
`KMP_LOCK_KIND`).

### Annotation: Bakta on E. coli K-12 MG1655 (4.6 Mb)

Bakta 1.12.0 with its light database v6.0, `--skip-trna --skip-ori` and the
AMRFinderPlus placeholder on both sides (those three are not ported yet):

| Run | Protein genes | rRNA | ncRNA | CRISPR | Output vs native |
|---|---|---|---|---|---|
| Native (macOS, 8 threads) | 4,296 | 22 | 232 | 2 | reference |
| Native Bakta, WebAssembly tools under Node | 4,296 | 22 | 232 | 2 | TSV, FAA, FFN, GFF3 identical |
| Web app (Pyodide + WebAssembly) | 4,296 | 22 | 232 | 2 | all 4,664 features identical |

Timing, 8 threads: native 75 s; web app in a normal Chrome tab 2 min 31 s (after the
one-time database install).

The database (3.99 GB unpacked) lives in the browser's own storage (OPFS). It is
installed once, either from a `db-light` folder the user already downloaded or from a
mirror (`tools/bakta/make-db-mirror.sh`; Zenodo does not allow cross-site downloads, so
the site needs its own copy). Each run reads only what it needs from disk: SQLite
lookups and HMM searches in Python, and DIAMOND/Infernal databases on the page.

**Bugs found while porting Bakta's tools** (all fixed with patches in `tools/bakta/patches`):

- **HMMER's byte scores.** HMMER converts scores with `(uint8_t) sc` where `sc` can be
  negative. That is undefined behaviour in C: x86 wraps around and HMMER relies on it,
  but WebAssembly clamps to 0. The first SIMD filter (SSV/MSV) then rejected real hits:
  AntiFam found nothing, so Bakta kept 8 spurious genes. Cast through `int` instead
  (HMMER in pyhmmer and in Infernal).
- **Easel's threads** start functions that return `void` through a `void *` pointer type;
  Emscripten's thread-exit code turned the missing value into `NaN` and aborted.
- **PILER-CR** printed `size_t` values with `%d`; WebAssembly's variadic calls read the
  wrong bytes (repeat length 0, identity 0.0) and Bakta could not parse the output.
- **CPU feature checks** (`cpuid` assembly) in Easel and DIAMOND, and pyhmmer's
  platform module, which had no case for Emscripten.

### Performance fixes found on real data

- **Allocator.** Emscripten's default `malloc` (dlmalloc) uses one global lock. With 8
  threads allocating small strings and vectors, Flye's polisher ran **7× slower than
  single-threaded** (686 s vs 16 s native). Linking with `-sMALLOC=mimalloc`
  (per-thread heaps) cut a 10,000-bubble benchmark from 18.1 s to 0.55 s and the real
  polishing step from 686 s to 94 s. Output is unchanged.
- **Link-time optimisation.** The link step now uses `-O3`. Before, Emscripten linked at
  its debug default: runtime assertions (including a check that reads the browser version
  from the user-agent string and refused a current Chrome whose user-agent string was
  overridden) and no `wasm-opt` pass. The `.wasm` files are about 10% smaller.
- **Buffered output.** The polisher flushed its output file after every bubble
  (`std::endl`). Under WebAssembly each flush is a syscall relayed to the main thread.
  Replaced with `'\n'`; the bytes written are identical
  (`patches/flye-buffered-polisher-output.patch`).

### Low-memory mode

Flye counts k-mers in a fixed 8 GB table (4^17 / 2 bytes at k=17) for raw or older
reads (not for `--nano-hq`, which uses a minimizer index). Natively the operating
system only commits the pages it touches, but a browser tab has to allocate the
whole table and later scan it. Low-memory mode (`FLYE_HASH_KMER_COUNTER=1`, an option
in the web app) counts in Flye's hash table instead. The frequencies are the same, but
the table is iterated in a different order, so assemblies can differ by a few bases
(2 bp on the 500 kb set). The default stays exactly upstream.

## Layout

```
web/                          the web app (static files)
  index.html, css/, js/app.js   UI: workflows, progress, results
  js/engine/tools.js            runs WebAssembly tools as "processes" (page main thread)
  js/engine/flye-worker.js      Flye's Python driver in Pyodide (module worker)
  js/engine/pyenv.js            shared Pyodide setup + client for tool/parallel requests
  js/engine/pool.js             page side: helper Pythons for parallel stages
  js/engine/py-helper-worker.js a helper Python running single jobs
  js/engine/selftest-worker.js  diagnostics (nested workers, isolation)
  bench.html                    polisher speed benchmark (development)
  js/workflows/                 workflow definitions (Flye now; others listed as planned)
  py/biobridge.py               subprocess/multiprocessing shims for Python drivers
  vendor/                       staged build outputs (git-ignored)
tools/flye/
  build-wasm.sh                 build flye-modules, flye-minimap2, flye-samtools
  test-node.sh                  run Flye's Python driver against the WebAssembly tools
  test_parallel_merge.py        parallel Python stages == sequential, byte for byte
  patches/flye-mingw.patch      portability patch (from Flye-for-Windows)
  patches/flye-low-memory-kmer-counter.patch   runtime low-memory switch
  patches/flye-buffered-polisher-output.patch  no per-bubble flush in the polisher
  shim/                         POSIX header shims (execinfo.h, regex.h)
tools/web/
  stage.sh                      copy builds, Pyodide and example data into web/vendor
  serve.mjs                     local server with the required isolation headers
```

Build trees and outputs go to `~/.cache/bioinfo-universal` (override with `BUILD_ROOT`),
because Flye's Makefiles break on paths that contain spaces.

## Build, test, run

Needs the Emscripten SDK (`~/.local/emsdk`), Python 3 and Node 24+.

```bash
npm install
source ~/.local/emsdk/emsdk_env.sh
tools/flye/build-wasm.sh              # Node target, for validation
tools/flye/test-node.sh 8             # end-to-end Flye run, compare with native
TARGET=web tools/flye/build-wasm.sh   # browser modules
TARGET=web tools/spades/build-wasm.sh
TARGET=web tools/bakta/build-tools.sh # aragorn, pilercr, cmscan, diamond
tools/bakta/build-pyodide-wheels.sh   # pyhmmer for Pyodide + pure-Python wheels
tools/bakta/test-node.sh 8            # native Bakta with WebAssembly tools vs native
npm run stage                         # copy into web/vendor
npm run dev                           # http://localhost:8080
```

## How the browser version works

```
page (main thread)                         module worker
──────────────────                         ─────────────
UI, results                                Pyodide running the assembler's unmodified
tools.js: runs flye-modules /   ◀─ tool ─    Python driver (Flye, or SPAdes' spades.py)
  spades-core / … as fresh                 biobridge: subprocess → bioRunTool()
                                             (JSPI run_sync waits without blocking)
  WebAssembly instances; their    ─ files ▶ changed files written back
  pthreads are Web Workers
```

- Tools run on the page's main thread because Emscripten threads are Web Workers, and
  nested workers (a worker starting workers) are not reliable in every browser.
- Each tool call sends only the files named in its arguments (and their sibling files);
  the user's reads are read once and shared with every tool instance without copying.
  SPAdes' tools find their files through config files, so for SPAdes the whole output
  directory is synced instead; only files that changed cross between worker and page.
  The page keeps tool outputs, and large ones (corrected reads, hundreds of MB) stay
  there: Python gets an empty placeholder, since only the next tool reads them.
- `python script.py` commands (SPAdes' helper scripts) run inside the same Pyodide.
- Flye's parallel Python stages (consensus, bubbles) are split by region across helper
  Pyodide workers that the page starts (`pool.js`); other `multiprocessing` use runs
  in-process. The C++ tools use real threads.

## Technical decisions

- **64-bit WebAssembly (Memory64).** Flye requires a 64-bit `size_t` (its k-mers are
  packed into one), and 64-bit memory removes the 4 GB cap. It needs Chrome/Edge 133+
  or Firefox 134+.
- **SIMD.** minimap2's SSE4.1 kernels compile to 128-bit WebAssembly SIMD
  (`-msimd128 -msse4.1`). The x86 CPU dispatch is not used.
- **Threads.** These are Web Workers via Emscripten pthreads. Pages must be served with
  `Cross-Origin-Opener-Policy: same-origin` and
  `Cross-Origin-Embedder-Policy: require-corp`.
- **Exceptions.** Flye's C++ uses exceptions; built with native WebAssembly exceptions
  (`-fwasm-exceptions`).
- **Allocator.** `-sMALLOC=mimalloc` for multithreaded allocation (see above).
- **Python bridge.** Flye's Python stages (orchestration, consensus, bubble detection;
  about 4,700 lines) run unchanged under Pyodide 314.0.7. Synchronous tool calls use JSPI,
  which needs Chrome/Edge 137+. Firefox and Safari are not supported yet.

## Roadmap

1. ✅ Flye in the browser: drop in FASTQ, get `assembly.fasta`, stats and a contig map.
2. ✅ Real-data test: 4.6 Mb E. coli nanopore assembly in the browser, same accuracy as native.
3. ✅ Speed: real E. coli assembly in 1 min 50 s in a normal Chrome tab (native 68 s).
   Next: assembly-graph (GFA) viewer; Firefox/Safari without JSPI.
4. Read QC: fastp, Filtlong, chopper, Porechop_ABI, sourmash.
5. Assembly and polishing: ✅ SPAdes in the web app (isolate, standard, plasmid and meta
   modes; `--careful` needs the mismatch corrector, not built yet), Raven, Polypolish,
   pypolca, dnaapler.
6. Annotation and typing: ✅ Bakta with the light database (identical to native).
   Next: tRNAscan-SE (Perl), BLAST+ (oriC/oriT) and AMRFinderPlus for the remaining
   Bakta features; then mlst, MOB-suite, Kleborate. Full database later.
7. Variants: Snippy-style pipeline (bwa/minimap2, samtools/bcftools, freebayes,
   `bcftools csq`, core alignment).
8. Phylogeny: snp-dists, FastTree, IQ-TREE 2, Gubbins, Panaroo.
9. Viewers: igv.js, Open Vector Editor, tree viewer, combined report.
10. Universal native builds (Cosmopolitan) and website hand-off to them.

Deep-learning tools (Medaka, Clair3, CheckM2) are out of scope.

## Licences

Each tool keeps its upstream licence. Flye is BSD-3-Clause; minimap2 is MIT; samtools
and htslib are MIT/BSD; SPAdes is GPL-2.0; Bakta is GPL-3.0; HMMER, Infernal and Easel
are BSD; DIAMOND is GPL-3.0; pyhmmer is MIT; pyrodigal is GPL-3.0 (see each project).
Bakta's database has its own terms (Zenodo record 10.5281/zenodo.14916843) and its
component databases' licences apply to any mirror. Translated or ported code is a derivative work and keeps the
original licence and attribution.
