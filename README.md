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

| Tool | In the browser | Matches native | Universal native |
|---|---|---|---|
| **Flye 2.9.6** (+ minimap2 2.24, samtools 1.9) | ✅ full pipeline runs in the web app | ✅ **bit-identical** (E. coli 500 kb test) | planned |
| SPAdes, Bakta, QC, typing, Snippy-style variants, phylogeny | planned | | |

Flye on its bundled E. coli 500 kb test (PacBio CLR, 8 threads, M-series Mac):

| Run | Result | SHA-256 of sequence | Wall time |
|---|---|---|---|
| Native macOS Flye | 1 contig, 418,481 bp | `1af2ef75…aa0da0f` | 51 s |
| WebAssembly under Node | identical | `1af2ef75…aa0da0f` | 108 s |
| **Browser (web app)** | identical | `1af2ef75…aa0da0f` | 4 min 42 s |
| Native, low-memory mode | 1 contig, 418,483 bp | `d0a1b6d3…ca89f0e` | |
| **Browser, low-memory mode** | identical to native low-memory | `d0a1b6d3…ca89f0e` | 2 min 49 s |

**Low-memory mode.** Flye counts k-mers in a fixed 8 GB table (4^17 / 2 bytes at k=17).
Natively the operating system only commits the pages it touches, but a browser tab has
to allocate the whole table and later scan it, which dominates the browser run time
and fails on machines with less memory. Low-memory mode (`FLYE_HASH_KMER_COUNTER=1`,
an option in the web app) counts in Flye's hash table instead. The frequencies are the
same, but the hash table is iterated in a different order, so the assembly can differ
from standard Flye by a few bases (here: 2 bp). The default stays exactly upstream.

## Layout

```
web/                          the web app (static files)
  index.html, css/, js/app.js   UI: workflows, progress, results
  js/engine/tools.js            runs WebAssembly tools as "processes" (page main thread)
  js/engine/flye-worker.js      Flye's Python driver in Pyodide (module worker)
  js/engine/selftest-worker.js  diagnostics (nested workers, isolation)
  js/workflows/                 workflow definitions (Flye now; others listed as planned)
  py/biobridge.py               subprocess/multiprocessing shims for Python drivers
  vendor/                       staged build outputs (git-ignored)
tools/flye/
  build-wasm.sh                 build flye-modules, flye-minimap2, flye-samtools
  test-node.sh                  run Flye's Python driver against the WebAssembly tools
  patches/flye-mingw.patch      portability patch (from Flye-for-Windows)
  patches/flye-low-memory-kmer-counter.patch   runtime low-memory switch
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
npm run stage                         # copy into web/vendor
npm run dev                           # http://localhost:8080
```

## How the browser version works

```
page (main thread)                         module worker
──────────────────                         ─────────────
UI, results                                Pyodide running Flye's unmodified Python
tools.js: runs flye-modules /   ◀─ tool ─  biobridge: subprocess → bioRunTool()
  minimap2 / samtools as fresh               (JSPI run_sync waits without blocking)
  WebAssembly instances; their    ─ files ▶ changed files written back
  pthreads are Web Workers
```

- Tools run on the page's main thread because Emscripten threads are Web Workers, and
  nested workers (a worker starting workers) are not reliable in every browser.
- Each tool call sends only the files named in its arguments (and their sibling files);
  the user's reads are read once and shared with every tool instance without copying.
- Flye's `multiprocessing` stages run sequentially in Python; the heavy parallel work
  is inside the C++ tools, which use real threads.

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
- **Python bridge.** Flye's Python stages (orchestration, consensus, bubble detection;
  about 4,700 lines) run unchanged under Pyodide 314.0.7. Synchronous tool calls use JSPI,
  which needs Chrome/Edge 137+. Firefox and Safari are not supported yet.

## Roadmap

1. ✅ Flye in the browser: drop in FASTQ, get `assembly.fasta`, stats and a contig map.
2. Web app: assembly-graph (GFA) viewer, project storage (OPFS), test on large real data
   (e.g. 4.6 Mb E. coli nanopore), Firefox/Safari support without JSPI.
3. Read QC: fastp, Filtlong, chopper, Porechop_ABI, sourmash.
4. Assembly and polishing: SPAdes (OpenMP replaced by a thread pool), Raven, Polypolish,
   pypolca, dnaapler.
5. Annotation and typing: Bakta-lite, then full Bakta; AMRFinderPlus, mlst, MOB-suite, Kleborate.
6. Variants: Snippy-style pipeline (bwa/minimap2, samtools/bcftools, freebayes,
   `bcftools csq`, core alignment).
7. Phylogeny: snp-dists, FastTree, IQ-TREE 2, Gubbins, Panaroo.
8. Viewers: igv.js, Open Vector Editor, tree viewer, combined report.
9. Universal native builds (Cosmopolitan) and website hand-off to them.

Deep-learning tools (Medaka, Clair3, CheckM2) are out of scope.

## Licences

Each tool keeps its upstream licence. Flye is BSD-3-Clause; minimap2 is MIT; samtools
and htslib are MIT/BSD. Translated or ported code is a derivative work and keeps the
original licence and attribution.
