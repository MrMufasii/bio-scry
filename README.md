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

| Tool | WebAssembly | Matches native | Universal native |
|---|---|---|---|
| **Flye 2.9.6** (+ minimap2 2.24, samtools 1.9) | ✅ builds | ✅ **bit-identical** on the E. coli 500 kb test | planned |
| SPAdes, Bakta, QC, typing, Snippy-style variants, phylogeny | planned | | |

The Flye result: assembly from the WebAssembly build is byte-for-byte identical to native
macOS Flye built from the same source (1 contig, 418,481 bp,
SHA-256 `1af2ef75…aa0da0f`). Wall time 114 s vs 51 s native (8 threads, M-series Mac).
The test harness starts a fresh Node process per tool call, so some of that gap is harness overhead.

## Layout

```
tools/flye/
  build-wasm.sh          build flye-modules, flye-minimap2, flye-samtools as WebAssembly
  test-node.sh           run Flye's own Python driver against the WebAssembly tools
  patches/flye-mingw.patch   portability patch (from Flye-for-Windows)
  shim/                  POSIX header shims (execinfo.h, regex.h)
```

Build trees and outputs go to `~/.cache/bioinfo-universal` (override with `BUILD_ROOT`),
because Flye's Makefiles break on paths that contain spaces.

## Build and test

Needs the Emscripten SDK (`~/.local/emsdk`), Python 3 and Node 24+.

```bash
source ~/.local/emsdk/emsdk_env.sh
tools/flye/build-wasm.sh          # Node target, for validation
tools/flye/test-node.sh 8         # end-to-end Flye run on the bundled test set
TARGET=web tools/flye/build-wasm.sh   # browser modules
```

## Technical decisions

- **64-bit WebAssembly (Memory64).** Flye requires a 64-bit `size_t` (its k-mers are
  packed into one), and 64-bit memory removes the 4 GB cap. It needs Chrome/Edge 133+
  or Firefox 134+.
- **SIMD.** minimap2's SSE4.1 kernels compile to 128-bit WebAssembly SIMD
  (`-msimd128 -msse4.1`). The x86 CPU dispatch is not used.
- **Threads.** These are Web Workers via Emscripten pthreads. Pages must be served with
  `Cross-Origin-Opener-Policy: same-origin` and
  `Cross-Origin-Embedder-Policy: require-corp`.
- **Flye's Python stages** (orchestration, consensus, bubble detection; about 4,700 lines)
  run unchanged. In the browser they will run under Pyodide; hot paths may move to C++ later.

## Roadmap

1. Flye in the browser: Pyodide driver plus web build; drop in FASTQ, get `assembly.fasta`.
2. Web app shell: workflow runner, shared project file system (OPFS), assembly
   stats and assembly-graph viewer.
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
