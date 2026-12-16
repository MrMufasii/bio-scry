# Bio-Scry

(Repository name: Bioinformatics Universal Porting. The web app is called Bio-Scry.)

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
| **Bakta 1.12.0** (light DB v6.0; pyrodigal, pyhmmer, Infernal, DIAMOND, Aragorn, PILER-CR, tRNAscan-SE 2.0.12, BLAST+ 2.17.0, AMRFinderPlus 4.2.7) | ✅ full annotation runs in the web app (nothing skipped) | ✅ identical to native on E. coli K-12 (all 4,753 features) | planned |
| **Snippy 4.6.0** (bwa 0.7.18, samtools/bcftools/htslib 1.25, freebayes 1.3.10, vt, seqtk; Perl 5.40.2) | ✅ runs in the web app | ✅ identical to native (all 292 variants) | planned |
| **Read QC**: fastp 1.4.0, Filtlong 0.3.1 | ✅ runs in the web app | ✅ identical to native (cleaned reads, fastp report) | planned |
| **Raven 1.8.3** (fast long-read assembly, Racon polishing) | ✅ runs in the web app | ✅ identical FASTA and GFA on real nanopore data | planned |
| **Core-genome tree**: Snippy + snippy-core, snp-sites 2.5.1, snp-dists 1.2.0, FastTree 2.2.0 or IQ-TREE 2.4.0 (ModelFinder, ultrafast bootstrap) | ✅ runs in the web app | ✅ identical alignment, distances and tree; IQ-TREE: identical tree, report and log with one thread (`tools/phylo/test-node.sh`) | planned |
| **Unicycler 0.5.1** (hybrid assembly; SPAdes, Racon 1.5.0, BLAST+) | ✅ runs in the web app | ✅ identical to native (`tools/unicycler/test-node.sh`) | planned |
| **Reference-guided assembly**: minimap2 2.30 or bwa + samtools `consensus`; RagTag 2.1.0 scaffolding | ✅ runs in the web app, as a tool and as a sample's assembly method | ✅ identical to native, both modes (`tools/refasm/test-node.sh`) | planned |
| **Polishing**: Polypolish 0.7.1, pypolca 0.5.0 | ✅ runs in the web app | compared with native by `tools/polish/test-node.sh` | planned |
| **More read QC**: chopper 0.15.0, Porechop_ABI 0.5.0 (C++ driver), species check (fracgather: sourmash's method in C, GTDB sketches) | ✅ runs in the web app | ✅ Porechop_ABI: identical reads; the rest compared by `tools/qc/test-node.sh` | planned |
| **Assembly quality**: CheckM 1.2.10 (Prodigal 2.6.3, HMMER, pplacer), QUAST's metrics ported to JavaScript | ✅ runs in the web app | compared with native by `tools/checkm/test-node.sh` | planned |
| **AMR and virulence**: AMRFinderPlus 4.2.7 with StxTyper, ABRicate 1.4.0 (CARD, ResFinder, PlasmidFinder, VFDB, ecoli_vf) | ✅ runs in the web app | compared with native by `tools/amr/test-node.sh` | planned |
| **Plasmids**: MOB-suite 3.1.9 (mob_recon, mob_typer), Mash 2.3 | ✅ runs in the web app | compared with native by `tools/mobsuite/test-node.sh` | planned |
| **Genome browser**: the app's own canvas browser (BAM, VCF, GFF3/GenBank, BED, wig read in JavaScript) with Primer3 2.6.1, in-silico PCR, motif and feature search, ORFs, restriction sites (REBASE), GC tracks, BLAST | ✅ in the web app | ✅ Primer3: 71 cases identical to native (`tools/primer3/test-node.sh`) | n/a |
| **Multiple sequence alignment**: MAFFT 7.526 (`--auto`, FFT-NS-2, L-INS-i, G-INS-i, E-INS-i; `--adjustdirection`, `--add`, `--addfragments`, `--keeplength`) | ✅ callable on the page (`web/js/lib/mafft.js`, which starts MAFFT's programs as its `mafft` script would), with the Alignment page on top of it | ✅ identical alignments, and the same programs and arguments as the script (`tools/mafft/test-node.sh`, DNA and protein) | planned |
| **Pan-genome**: Panaroo 1.8.1 (CD-HIT 4.8.1; edlib, intbitset, gffutils, NetworkX, SciPy), from the genomes' GFF3 annotations, without gene alignments | ✅ runs in the web app | ✅ same gene families, presence/absence matrix and counts as native; in the tables some cells list the same genes in another order (`tools/panaroo/test-node.sh`) | planned |
| **Sequence workbench** (written for this app, no port): sequence library, editor with circular and linear maps, feature editing, restriction sites, cloning (restriction/ligation, Gibson, Golden Gate, PCR), alignment viewer, Sanger `.ab1` traces with Mott trimming and a clone-verification report against a reference (where every read sits, what the reads covered, every difference with the feature it falls in and what it does to the protein, and the stretches nobody read), primer design and checking with Primer3 2.6.1 (around a selection, across a plasmid's origin, with in-silico PCR), a primer book of the lab's own oligos with their melting temperatures, hairpins and every place each one binds in the project (and what any pair of them would amplify), protein statistics (mass, pI, extinction, hydropathy), CRISPR guides with off-target search, codon optimisation against a real *E. coli* usage table, a virtual agarose gel of a digest (ladders, gel percentage, bands you can click back to the sequence), site-directed mutagenesis with its primers, annotation from a checked set of elements and tags and from your own annotated sequences, a search across the whole project (seed-and-extend, forward and reverse, across a plasmid's origin), Sanger reads assembled into a contig with the disagreements listed, maps, gels, trees, alignments and chromatograms exported as SVG or 300 dpi PNG, bulk import (including `.zip`) and export | ✅ in the web app | ✅ unit tests for the file formats, editing, cloning, alignment, ABIF, protein, CRISPR, codon usage, primer windows, gel mobility, sequence search, annotation, mutagenesis, assembly, clone verification, the oligo book and the zip reader (`node --test web/js/lib/test/*.test.mjs`); ABIF checked against Biopython's 310, 3100 and 3730 files; the codon table counted from this repo's own Bakta-annotated MG1655 | n/a |
| Kleborate, dnaapler, Gubbins | planned | | |

**Speed** (E. coli K-12, 8 threads, M-series Mac; browser = a normal Chrome tab, after the
one-time downloads):

| Workflow | Native | Browser | Browser / native |
|---|---|---|---|
| Snippy (650k MiSeq pairs vs MG1655) | 37 s | **37 s** | 1.0× |
| SPAdes (same reads) | 1 min 45 s | **1 min 57 s** | 1.1× |
| Bakta (full annotation, light DB) | ~1 min 40 s | **2 min 0 s** | 1.2× |
| Flye (46,733 nanopore reads, 128 Mb) | 1 min 8 s | **1 min 44 s** | 1.5× |
| Raven (same reads) | 29 s | **30 s** | 1.0× |
| fastp (MiSeq pairs) / Filtlong (nanopore reads) | 1.4 s / 2 s | **1.7 s / 3.2 s** | 1.2× / 1.6× |
| Core-genome tree (6 E. coli assemblies vs MG1655) | ~55 s | **1 min 26 s** ¹ | ~1.6× |

¹ measured in the app's preview pane on a heavily loaded machine; to be re-timed.

The C++ stages run at about native speed; what remains is mostly Python running in
Pyodide (parts of Bakta), which is about twice as slow as native CPython. Flye's
Python consensus and bubble stages now run their per-base loops in C (see *C loops
for Flye's Python stages* below), which took them from 18 s and 21 s to 4.5 s and
12 s; the Flye total above was measured before that change and is still to be
re-timed on an idle machine. See *Performance fixes* below for what closed the rest.

### Real data: E. coli K-12 nanopore (ENA ERR14686362)

46,733 MinION reads, 128 Mb, about 28× coverage, `--nano-hq`, 8 threads, M-series Mac.
Accuracy is identity to the MG1655 reference (NC_000913.3) over primary alignments
(`minimap2 -x asm5 -c --eqx`).

| Run | Chromosome | Total identity | Wall time |
|---|---|---|---|
| Native macOS Flye, run 1 | 4,622,750 bp, 99.6376% | 99.6388% (4,638,182 / 4,654,994) | 68 s |
| Native macOS Flye, run 2 | 4,622,749 bp, 99.6376% | 99.6388% (4,638,181 / 4,654,993) | 68 s |
| WebAssembly under Node | | 99.6386% (4,638,168) | 93 s |
| **Browser: normal Chrome tab** | 4,622,747 bp | (same 4 contigs) | **1 min 44 s** |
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
| Consensus: alignment (4 s) + Python (7 regions, 7 helper Pythons: 18 s) | 27 s | 13 s |
| Repeat graph + contigs (C++) | 7 s | 6 s |
| Polishing: alignment (4 s) + bubbles (14 regions, 8 helpers: 21 s) + C++ polisher (16 s) | 48 s | 30 s |
| **Total** | **1 min 44 s** | **68 s** |

**Parallel Python.** Natively Flye runs its Python consensus and bubble stages in 8
processes. In the browser each region now goes to a separate helper Pyodide worker
started by the page, and the results are merged back in region order, which is exactly
the order a single process produces. Tested: byte-identical to Flye's sequential path on
real data with jobs completing in reverse order (`tools/flye/test_parallel_merge.py`),
and byte-identical to native Flye end to end single-threaded.
Each samtools call no longer copies the alignment file either: the page keeps one copy
of each file version and tool calls refer to it.

**C loops for Flye's Python stages.** Each stage waits for its slowest region (the
last 1.6 Mb of the chromosome), and Python in Pyodide is about twice as slow as
native. `tools/flye/accel` is a small C extension, built with Pyodide's toolchain
(`tools/flye/build-accel.sh`), for the per-base loops: CIGAR parsing, gap shifting,
the bubble profile, partition and branches, and the consensus profile and its
flattening. `flye_fast.py` swaps them in at run time; Flye's source is unchanged.
Each C function computes exactly what the Python does, and returns None (so Flye's own
Python runs) on anything unusual. Tested on real data (ERR14686362), every region
of both stages, on both the draft assembly and the polishing contigs: byte-identical
results natively and inside Pyodide, including the fallback paths
(`tools/flye/accel/check-native.sh`, `check_equiv.py`).

| Slowest region | Python (native) | C (native) | Python (Pyodide) | C (Pyodide) |
|---|---|---|---|---|
| Bubbles | 11.9 s | 1.6 s | 22.3 s | 3.2 s |
| Consensus | 7.8 s | 0.5 s | 18.7 s | 0.8 s |

In Chrome the consensus stage went from 18 s to 4.5 s and the bubble stage from
21 s to 12 s. Those two numbers come from a run on a heavily loaded machine; on the
same run Flye's C++ stages were about 5× slower than usual.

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
| WebAssembly in Chrome (normal tab, web app) | 164 | 4,573,578 | 112,498 | same contigs | 1 min 57 s |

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

Bakta 1.12.0, full annotation with its light database v6.0 and the current
AMRFinderPlus database (2026-10-29.1; the light database's copy is too old for
AMRFinderPlus 4.2):

| Run | Protein genes | tRNA | rRNA | ncRNA | CRISPR | oriC | AMR hits | Output vs native |
|---|---|---|---|---|---|---|---|---|
| Native (macOS, 8 threads) | 4,295 | 88 | 22 | 232 | 2 | 2 | 11 | reference |
| Web app (Pyodide + WebAssembly) | 4,295 | 88 | 22 | 232 | 2 | 2 | 11 | all 4,753 features identical |

Timing, 8 threads: native about 1 min 40 s (1 min 27 s to 2 min 13 s over runs); web
app 2 min 0 s in a normal Chrome tab, after the one-time database install (2 min 51 s
before the fixes below). The web app's feature table has the same SHA-256 as native's.

The extra tools were validated one by one under Node against native builds:
tRNAscan-SE (89 tRNAs before Bakta's filtering, identical), blastn (oriC/oriT
searches identical), AMRFinderPlus with WebAssembly blastp and hmmsearch (identical
report, 11 hits). blastp differs from Homebrew's native ARM build in one alignment
out of 10,905: an equally good alignment with one gap shifted by one position, which
does not change AMRFinderPlus's results.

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

**Programs that start programs.** tRNAscan-SE and Snippy are Perl, and AMRFinderPlus
runs BLAST+ and HMMER through `system()`. Perl 5.40.2 is built as WebAssembly
(`tools/perl`), and `system`, backticks and pipe opens in Perl, and `system()` in
C/C++ (`tools/common/spawn-emscripten.c`), go to the process host: a small shell
(`web/js/engine/shell.js`: pipes, redirections, `&&`/`||`, background jobs, globs and
common builtins) that runs each command as a fresh WebAssembly instance, waiting with
JSPI.

**Bugs found while porting BLAST+, AMRFinderPlus and Snippy's tools** (patches in
`tools/*/patches`):

- **NCBI C++ Toolkit (BLAST+):** with Emscripten's `PROXY_TO_PTHREAD`, static
  constructors run on the JavaScript main thread and `main()` on a worker, so the
  toolkit decided the "main thread" had changed and logged an error while holding
  the lock the logger needs: every program deadlocked at startup. Also: `int64_t` is
  `long long` in 64-bit WebAssembly but the headers assumed `long` (duplicate
  overloads), x86 CRC32 and `cpuid` instructions, System V IPC and DNS functions
  used by the network load-balancer, and BLAST's usage report to NCBI, which is
  switched off in WebAssembly builds (it also hit an Emscripten `getaddrinfo` bug).
- **AMRFinderPlus:** read `/proc/cpuinfo` for the CPU count, and asserted a 64-bit
  `long` (so the driver is a 64-bit build).
- **bwa** called its worker through a function pointer of the wrong type, which
  WebAssembly traps on (`kt_for`).
- **vt** stored genome positions in 32-bit types; **samtools 1.21** wrote a `ms` tag
  that broke Snippy's duplicate marking (fixed by 1.25).
- Node's stdin decoded input as UTF-8 and pretended to be seekable, corrupting BAM
  streams in pipes (validation builds: `tools/common/node-stdin.js`).

### QC, typing, Raven and phylogeny (added November 2026)

Each tool is built twice from the same sources, natively and as WebAssembly, and the
outputs are compared byte for byte (`tools/{qc,typing,raven,phylo}/test-node.sh`):

- **fastp** on the MiSeq pairs: cleaned reads and the JSON report are identical.
  ISA-L is built without its assembly kernels on both sides. `--detect_adapter_for_pe`
  is an opt-in, because it adds about 25 s natively as well. Pairs are trimmed by
  overlap without it.
- **Filtlong** on the nanopore set (keep 90 %, ≥ 1 kb): identical output.
- **Raven** on the nanopore set: identical FASTA and GFA (9 contigs, 4.70 Mb). spoa
  runs its SSE4.1 engine through SIMDe on both sides. Native arm64 would otherwise use
  the scalar engine.
- **mlst** was ported and gave identical calls on five species, but it is no longer in
  the app: PubMLST data submitted from 1 January 2025 may not be redistributed in
  significant portions, so the typing database cannot be shipped (December 2026).
- **Core-genome tree** on six genomes simulated from MG1655 on a known tree:
  snippy-core's alignments, snp-dists' matrix and FastTree's tree are identical, and
  FastTree recovers the true topology. Two fixes were needed:
  - snp-dists 1.2.0 printed rows from its OpenMP threads, which scrambled the matrix
    with `-j` > 1, natively too. It is patched to print in order.
  - FastTree and snp-dists are built with `-ffp-contract=off`. Native arm64 fused
    multiply-adds, which WebAssembly can't, and that changed branch lengths in the
    last digits.
- **IQ-TREE 2.4.0** (December 2026; the second tree method of the core-genome tree) on
  the same six genomes and on IQ-TREE's own example alignment (17 taxa, 1998 sites),
  seed fixed: GTR+G with `-fconst`, GTR+G+ASC, and ModelFinder with 1000 ultrafast
  bootstraps. What it took to compute alike on both sides:
  - Its 128-bit SSE likelihood kernels on both: through sse2neon natively on arm64
    (upstream's own arm64 build), as WebAssembly SIMD in the browser. No AVX or FMA
    kernels, `-ffp-contract=off`, and Eigen's plain loops (`EIGEN_DONT_VECTORIZE`;
    its NEON code calls fused multiply-add itself).
  - One difference is left, and it is not in IQ-TREE: `exp`, `log` and `pow` of
    macOS's C library and of musl (WebAssembly's) round some results differently in
    the last bit. On the six genomes every run is identical all the same; on the
    example alignment branch lengths differ from the sixth digit (same topology, same
    model chosen, same log-likelihood to the three decimals printed). The native build
    linked with musl's functions (`iqtree2-musl-libm`, made by the build script) gives
    the WebAssembly build's trees, consensus trees, reports and logs byte for byte.
  - With several threads IQ-TREE's last digits vary from run to run, natively too
    (site patterns go to whichever thread is free and each thread's sum is added), so
    the test asks for the same topology and a log-likelihood within 0.01 there. The app
    gives it one thread per 100 site patterns, which is one thread for a small
    alignment, and those runs can be repeated exactly.
  - Emscripten's OpenMP runtime passes at most 32 shared variables to a parallel
    region and IQ-TREE's kernels have more; `tools/phylo/shim/kmp-invoke-microtask.cpp`
    replaces that one function.

### Pan-genome: Panaroo (added December 2026)

Panaroo 1.8.1 runs unchanged in Pyodide; CD-HIT 4.8.1 (`cd-hit`, `cd-hit-est`, OpenMP) is
WebAssembly; edlib and intbitset are compiled for Pyodide with pyodide-build
(`tools/panaroo/build.sh`). `tools/panaroo/test-node.sh` runs native Panaroo (CPython 3.14,
the package versions Pyodide ships) and the Pyodide build under Node on the same GFF3 files
(native Bakta, light database), both with `PYTHONHASHSEED=0` and `--remove-invalid-genes`
(Bakta annotates pseudogenes and very short ORFs, which Panaroo otherwise refuses):

| Genomes | Mode | Gene families (core / soft core / shell / cloud) | Native | Node | Browser |
|---|---|---|---|---|---|
| MG1655 + six genomes simulated from it (`test-data/phylo`) | strict | 4,308 (4,307 / 0 / 1 / 0) | 38 s (4 threads), 26 s (8) | 61 s (4) | 62 s (4), 42–44 s (8) |
| MG1655 + O157:H7 Sakai | strict | 5,800 (3,760 / 0 / 2,040 / 0) | 72 s (4) | 78 s (4) | 109 s (4) |
| all eight | sensitive, `-c 0.95` | 5,879 (3,781 / 0 / 523 / 1,575) | 68 s (4) | 96 s (4) | 67 s (8) |

(Times on a machine that was running other builds; browser = headless Chrome driven by
`tools/panaroo/test-browser.mjs`, including loading Pyodide, about 4 s.)

- `gene_presence_absence.Rtab`, `summary_statistics.txt`, `pan_genome_reference.fa`,
  `struct_presence_absence.Rtab`, CD-HIT's clusters and the gene counts are identical to
  native in all three runs. The browser's files are byte for byte those of the Node run.
- `gene_presence_absence.csv` (and the Roary one) and the two `.gml` graphs have the same
  content, but where a genome has several genes in one family the IDs inside that cell can
  come in another order (14, 28 and 62 lines of the CSV in the three runs). Panaroo keeps
  them in a Python set of strings and writes them in the set's order, which follows the
  string hash: 64-bit natively, 32-bit in Pyodide. Two native runs that differ only in
  `PYTHONHASHSEED` differ in the same way (the test shows it), so does native Panaroo from
  one run to the next when the seed is not set. The app sets the seed, so its output is
  repeatable. `tools/panaroo/compare-outputs.py` sorts those lists and compares the rest
  exactly.
- CD-HIT's clusters did not depend on the thread count here (1, 4 and 8 threads, native
  and WebAssembly).
- joblib's process pools are replaced by running the calls in order in the one Python
  (`tools/panaroo/panaroo_bridge.py`): they are a small part of a run (reading the GFF3
  files 3 s, searching for missed genes 9 s of 62 s for seven genomes), most of the rest
  is CD-HIT on its own threads, where the WebAssembly build takes 1.5 to 3 times as long
  as native.
- Not in this build: gene alignments (`-a core|pan`), GenBank input (Panaroo converts it
  with `biocode`, which is replaced by a placeholder), Panaroo's other programs
  (`panaroo-merge`, `panaroo-qc`, `panaroo-msa`, …). The core threshold only matters to
  the alignment in Panaroo; the results page uses it to count the families at that share.

### Performance fixes found on real data

Found by timing every tool a workflow runs, in the browser and natively (timing runs
record per-tool times, timestamped log lines and result checksums in
`localStorage["autorun-result"]`; `web/bench-io.html` times file I/O alone).

- **File I/O round trips.** With `PROXY_TO_PTHREAD` every `read()`/`write()` of a
  tool's threads is a synchronous round trip to the thread hosting the tool, and
  stdio's buffers are 1 KB (a line, if stdout looks like a terminal). samtools depth
  (100 MB of lines) took 112 s instead of 0.9 s; bwa wrote its SAM output in 200,000
  writes. Now every tool links `tools/common/stdio-buffers.c`: 1 MB stdin/stdout
  buffers, 256 KB for files opened with `fopen`, and a 1 MB `st_blksize` (htslib sizes
  its buffers by it; Emscripten always says 4 KB). The page reads stdin and takes
  stdout/stderr a block at a time instead of one byte per call. samtools depth: 1.4 s.
- **Tools in their own worker.** Those round trips used to go to the page's main
  thread, where they waited behind rendering, garbage collection, other workers'
  messages and Chrome's lower priority for background tabs. The tools now run in a
  dedicated worker (`web/js/engine/tool-host.js`); the page forwards to it.
- **Parallel shell jobs.** The page's shell runs `cmd &` jobs concurrently (`wait`
  joins them). Snippy's freebayes regions run `ncpus` at a time, as GNU parallel does
  natively (40 s to 8 s). AMRFinderPlus, built without threads, starts its chunked
  hmmsearch/tblastn runs as such jobs, and reads the browser's core count (Emscripten
  reports 1 in builds without threads): 36 s to 12 s, report identical.
- **Python process pools.** Bakta's `ProcessPoolExecutor` calls (the sORF overlap
  filter) run in helper Pythons started with the run, as native Bakta uses 8
  processes: 28 s to 4.7 s.
- **Flye's samtools 1.9 index** is slower and erratic with threads in WebAssembly
  (2–60 s for a 124 MB BAM, 1 s single-threaded); the browser build indexes
  single-threaded. samtools 1.25 (Snippy) is fine with threads.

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
reads (not for `--nano-hq`, which uses a minimizer index). Native Flye fills the
whole table too (8.1 GB on the 500 kb set, measured with `tools/flye/native-memory.py`),
and so does the browser (8.8 GB). Low-memory mode (`FLYE_HASH_KMER_COUNTER=1`, an option
in the web app) counts in Flye's hash table instead. The frequencies are the same, but
the table is iterated in a different order, so assemblies can differ by a few bases
(2 bp on the 500 kb set). The default stays exactly upstream.

## Layout

```
web/                          the web app (static files)
  index.html, css/app.css       page shell, one <template> per tool, styles
  js/app.js                     the app: sidebar, routes (#/, #/s/<sample>/<step>, #/compare,
                                #/tool/<id>, #/browser, #/data), views
  js/core/project.js            samples, their steps and how each step gets its input
  js/core/runner.js             a step (form, progress, results), the run queue, databases
  fonts/                        IBM Plex Sans and Mono (OFL-1.1), served locally
  js/engine/tools.js            runs WebAssembly tools as "processes" (page main thread)
  js/engine/flye-worker.js      Flye's Python driver in Pyodide (module worker)
  js/engine/pyenv.js            shared Pyodide setup + client for tool/parallel requests
  js/engine/pool.js             page side: helper Pythons for parallel stages
  js/engine/py-helper-worker.js a helper Python running single jobs
  js/engine/selftest-worker.js  diagnostics (nested workers, isolation)
  bench.html                    polisher speed benchmark (development)
  js/workflows/                 workflow definitions (one file per workflow)
  js/lib/tree.js                Newick parsing, midpoint rooting, phylogram (SVG)
  py/biobridge.py               subprocess/multiprocessing shims for Python drivers
  vendor/                       staged build outputs (git-ignored)
tools/flye/
  build-wasm.sh                 build flye-modules, flye-minimap2, flye-samtools
  test-node.sh                  run Flye's Python driver against the WebAssembly tools
  test_parallel_merge.py        parallel Python stages == sequential, byte for byte
  test-browser.mjs              the Flye page in headless Chrome: time and memory per stage
  native-memory.py              native Flye's memory per stage, measured the same way
  patch-web-alignment.py        web build: minimap2 | samtools view | sort streamed again
  check-batch-sizes.sh          minimap2 -K and samtools sort -m leave alignments unchanged
  patches/flye-mingw.patch      portability patch (from Flye-for-Windows)
  patches/flye-low-memory-kmer-counter.patch   runtime low-memory switch
  patches/flye-buffered-polisher-output.patch  no per-bubble flush in the polisher
  shim/                         POSIX header shims (execinfo.h, regex.h)
tools/qc/                     fastp, Filtlong, readstats (ours: read stats for the QC screens)
tools/raven/                  Raven + compat.h for Emscripten's libc++
tools/phylo/                  snp-sites, snp-dists (ordered-output patch), FastTree
tools/typing/                 Perl modules ABRicate needs (the mlst package it also builds is not shipped)
tools/panaroo/                Panaroo (Python, in Pyodide) and CD-HIT; edlib and intbitset built for Pyodide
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
TARGET=web tools/perl/build.sh        # Perl + process bridge (needs the native build first)
TARGET=web tools/trnascan/build.sh
TARGET=web tools/snippy/build-tools.sh
tools/blast/build.sh                  # BLAST+ (Node build, ~1 h), then:
tools/blast/test-node.sh <genome.fna> <proteins.faa> <bakta db> <amrfinder db>
TARGET=web tools/blast/build.sh       # relink blastn/blastp for the browser
tools/amrfinder/make-db.sh            # current AMRFinderPlus database
TARGET=node tools/amrfinder/build.sh && tools/amrfinder/test-node.sh <proteins.faa>
TARGET=web tools/amrfinder/build.sh
TARGET=web tools/qc/build.sh          # fastp, Filtlong, readstats (TARGET=native|node to test)
TARGET=web tools/raven/build.sh
TARGET=web tools/phylo/build.sh       # snp-sites, snp-dists, FastTree, IQ-TREE 2
tools/typing/build.sh                 # Perl modules for ABRicate (mlst is built but not staged)
TARGET=web tools/panaroo/build.sh     # Panaroo, CD-HIT, edlib and intbitset for Pyodide (TARGET=native|node to test)
# each tools/<x>/test-node.sh compares the WebAssembly build with native
npm run stage                         # copy into web/vendor
npm run dev                           # http://localhost:8080
```

## Using the app

The app is organised around samples. Drop reads (FASTQ) or assemblies (FASTA) on the
window: files with the same name stem become one sample (`S1_R1`/`S1_R2` pair up,
`S1_long` or `S1_ont` join them, `S1.fasta` is its assembly). Each sample has a pipeline
whose steps feed each other:

    Read QC -> Assembly -> (Polish) -> Quality, Annotation, Resistance & virulence, Plasmids

- The assembly method follows the reads (long: Flye or Raven; short: SPAdes; both:
  Unicycler, or a long-read assembly polished with the short reads) and can be switched.
- Read QC's cleaned reads go to the assembler; the assembly (polished if there is one)
  goes to every later step as `<sample>.fasta`. Nothing is added twice.
- "Run pipeline" queues every step that has not run. Steps run one at a time, on any
  tab; the status bar and Activity show what is running. A step whose database is not installed is
  skipped and says so. A result made from an input that has since changed is marked out
  of date.
- Compare lines up the samples' resistance and virulence genes (one column per gene) and
  builds the core-genome tree; every tool is also available on its own under Tools, and
  databases are managed under Databases & storage.

The window works like a desktop application:

- **Navigator** (left): samples with their steps, analyses, tools. Drag its edge to
  resize; Ctrl/Cmd+B hides it.
- **Tabs**: every sample, tool and page opens in a tab that keeps its state; the open
  tabs come back with the project.
- **Activity** (bottom, Ctrl/Cmd+J): every run of the session with its stage, time and
  log; stop a run, reorder or cancel queued ones, save a log.
- **Samples table**: sort by any column, filter, select with click, Shift and Ctrl/Cmd,
  right-click for the sample's menu; the inspector shows the selection's results, files
  and notes.
- **Menu bar and command palette** (Ctrl/Cmd+K): every command, sample and tool by name.
  `?` lists the keyboard shortcuts.
- **Projects** (File menu or the project name): each project has its own samples and
  results. Export results gives one .zip (`<sample>/<step>/<file>` plus `samples.tsv`
  and `report.html`). Report (a sample, a selection or the whole project) writes one
  self-contained HTML page: key figures, read, assembly, quality, annotation, resistance
  and plasmid results with charts, then the methods, program versions, reference data and
  references; it saves as HTML or prints to PDF on A4.
  The report also gives each input file's SHA-256 (worked out when the file is added),
  the record of every run of a step with its settings, the variants called from a
  sample's reads and, for a project, the core-genome tree with SNP distances.
- Pipeline (Analyses) is a board of samples against steps: state and time per cell,
  "Run N" in a column head runs that step for every sample ready for it. A sample's
  overview draws its pipeline as linked steps and lists its runs.
- Result pages carry charts drawn from the result files (`web/js/ui/charts.js`):
  cumulative length and depth by contig length, completeness and contamination against
  the usual limits, protein lengths, resistance by drug class, plasmids by size,
  variants along the reference.
- File > Save the project to a file writes one `.bioscry` file (an uncompressed .zip:
  `project.json` and every stored file); Open a project file, or dropping one on the
  window, makes a new project from it. Reads are left out if the file would pass 4 GB.
- A sample has details (group, strain or isolate, host, isolation source, collection
  date, location) on its overview and in the samples table's side panel. "Set group"
  works on a selection; the samples table can list rows under group headings. Details
  go into `samples.tsv` and the report.
- **Pipeline settings** (Run menu): which steps "Run pipeline" includes, per project.
  **Preferences**: appearance, processor threads, a notification when runs finish.

Code: `web/js/app.js` (frame), `web/js/views/` (what a tab shows), `web/js/ui/` (menus,
dialogs, palette, helpers), `web/js/core/` (samples, queue, storage).

Samples, their files and every finished step's results are kept in this browser
(IndexedDB, `web/js/core/store.js`) and come back when the page is opened again. Files
over 512 MB (usually reads) are not kept: the sample keeps its assembly and results, and
asks for the reads again before a read step can be re-run. Runs on the Tools pages are
not kept. A running step has a Stop button; stopping it also stops its pipeline.

### Genome browser tools

The browser is written for this app (`web/js/browser/view`, drawing on canvas; file
readers in `web/js/browser/data`): drag to pan, pinch or Ctrl + wheel to zoom at the
pointer, drag on the ruler to select a range, click a gene, variant or read for its
details, type a position or a gene name to go there. It shows the sequence and its
six-frame translation, features packed by strand, coverage with per-base allele counts,
reads with their mismatches and indels, variants and signal tracks, in the light and
dark themes, and saves the view as SVG or PNG. A BAM is read by byte range through its
index (built here in one pass when missing), so its size does not matter.

A toolbar works on the region shown, a selected range or a clicked
gene: sequence and translation (table 11), primer design and in-silico PCR, feature / DNA
/ protein motif search, ORFs, restriction maps and digests, GC content and skew tracks,
BLAST against the reference, bookmarks, SVG/PNG export. Results are tables that navigate,
tracks in the browser, and TSV/BED/FASTA downloads.
On a wide window the open tool docks to the right of the genome view, so the view stays
in place while you work; on a narrow one it sits above it.

- Primers are picked and scored by Primer3 2.6.1 compiled to 32-bit WebAssembly; 71
  Boulder-IO inputs give byte-identical output to the native build
  (`tools/primer3/test-node.sh`).
- The restriction table has 133 common enzymes, each checked against REBASE
  (`tools/browser/verify-enzymes.mjs`).
- Whole-genome scans run in a Web Worker (all 133 enzymes over 4.6 Mb in about 1.3 s).
- `tools/browser/test.sh` runs the known-answer tests (lambda and pUC19 digests, Cro/cI
  translation, MG1655 scans) and a scripted run through the whole panel under Node.
- Limits: contigs are treated separately (no PCR products across a circular origin);
  tracks show at most 50,000 features; no plasmid maps or cloning tools.

### Reference-guided assembly

`ref-asm` (Tools > Assembly) builds a genome along a reference in two ways, chosen from
the files: a consensus from reads (minimap2 2.30 for long reads or bwa mem 0.7.18 for
short reads, then samtools 1.25 `consensus`), or scaffolds from a draft assembly (RagTag
2.1.0, unmodified, in Pyodide with a small pure-Python stand-in for pysam's `FastaFile`).

- Consensus: positions below the minimum depth (10 for Illumina, 5 for long reads) are N;
  indels are applied by default; mixed positions are N or IUPAC codes. Outputs: FASTA,
  sorted BAM + index, per-sequence and depth tables, the differences as TSV and BED.
- Scaffolds: contigs are ordered and oriented, never edited (unless "correct" is ticked);
  unplaced contigs are kept. Outputs: FASTA, AGP, placement and unplaced tables.
- A consensus follows the reference: sequence absent from it and large rearrangements
  are not recovered.
- Build: `TARGET=native|node|web tools/refasm/build.sh`, then `tools/refasm/setup.sh`.
  `tools/refasm/test-node.sh` compares both modes on real E. coli and K. pneumoniae data,
  native vs Node WebAssembly, byte for byte (BAMs as SAM without `@PG`).
- It is also one of a sample's assembly methods: pick "Reference-guided" on the sample,
  add the reference genome when asked, and the consensus becomes the sample's assembly
  for annotation and the later steps. The reference is saved with the project.

## Publishing the site

The public site (bioscry.app) is a Cloudflare Worker with static assets, in `site/`:

```
tools/web/stage.sh
DATA_BASE=data tools/web/build-site.sh   # -> site/dist
tools/web/upload-data.sh                                      # databases -> R2 (once, and on updates)
(cd site && npx wrangler deploy)
```

- `site/dist` holds the web app at `/`, its own `/app-privacy` and `/app-terms`, and the
  iPhone app's pages at the addresses App Store Connect points to (`/privacy`, `/terms`,
  `/support`, `/acknowledgements`; sources in `site/ios/`, taken from the old site with
  its navigation trimmed). The old site's other pages redirect to the app. About 256 MB
  in 288 files, none over the 25 MiB limit for a static asset.
- The app needs cross-origin isolation, so `_headers` sends COOP/COEP on everything
  except the four iPhone pages, which load fonts and a script from other sites.
- The reference databases (about 6 GB) are in the R2 bucket `bioscry-data` and served
  under `/data` by `site/worker.js`, on the same origin, so no CORS is involved. Files
  over 250 MB are stored in 200 MB parts (the upload tool's limit) and sent as one
  stream. Without `DATA_BASE` the app offers "use a folder" only.
- The licences page, the Help menu and the legal pages link to the source
  (github.com/MrMufasii/bio-scry; `SOURCE_URL` overrides it): the GPL programs require
  the source to be offered on a public site.
- `site/wrangler.jsonc` sets no custom domain: attaching bioscry.app is done by hand.
- `node tools/web/serve.mjs 8081 site/dist` serves the build locally the way the
  Worker's assets would (without `/data`).

## How the browser version works

```
page (main thread)          module worker (driver)             tool host worker
──────────────────          ──────────────────────             ────────────────
UI, results                 Pyodide running the unmodified     tools.js run(): flye-modules,
forwards tool requests ◀─── Python driver (Flye, spades.py,    spades-core, … as fresh
  and replies          ───▶ Bakta); biobridge: subprocess →    WebAssembly instances; their
                            bioRunTool() (JSPI run_sync)       pthreads are nested Web Workers
```

- Tools run in their own worker, not on the page: their threads' file calls are
  round trips to the thread hosting them, which must not wait behind the page.
  (Every browser with 64-bit WebAssembly and JSPI also supports nested workers.)
- Each tool call sends only the files named in its arguments (and their sibling files);
  the user's reads are read once and shared with every tool instance without copying.
  SPAdes' tools find their files through config files, so for SPAdes the whole output
  directory is synced instead; only files that changed cross between worker and page.
  The tool host keeps tool outputs, and large ones (corrected reads, hundreds of MB) stay
  there: Python gets an empty placeholder, since only the next tool reads them.
- `python script.py` commands (SPAdes' helper scripts) run inside the same Pyodide.
- Flye's parallel Python stages (consensus, bubbles) are split by region across helper
  Pyodide workers that the page starts (`pool.js`), and Bakta's `ProcessPoolExecutor`
  calls go to the same helpers (pickled, one job per call); other `multiprocessing`
  use runs in-process. The C++ tools use real threads.

## Technical decisions

- **64-bit WebAssembly (Memory64).** Flye requires a 64-bit `size_t` (its k-mers are
  packed into one), and 64-bit memory removes the 4 GB cap. It needs Chrome/Edge 133+,
  Firefox 134+ or Safari 27.3+.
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
  which needs Chrome/Edge 137+, Firefox 153+ or Safari 27+.
- **Browsers.** Chrome and Edge 137+, Firefox 153+ and Safari 27.3+ (the first Safari
  with 64-bit WebAssembly memory; earlier ones get a notice instead of the app). Tested
  in Chrome, in Firefox 160 (the example pipeline: QC, Flye, CheckM, Bakta, AMRFinderPlus,
  MOB-suite; SPAdes, Raven, Unicycler, both Variants callers) and in WebKit 27.2 with
  64-bit memory, the engine of Safari 27.3 (Flye, SPAdes, Raven, Unicycler, both Variants
  callers; the workflows that need an installed database were not run there, because the
  test build allows 1 GB of storage). Three things differ outside Chromium, all in
  `web/js/engine`:
  - A tool's threads are workers that the page starts for the tool's host, not workers
    of the host itself. In Firefox a worker that ends some of its own workers while it
    starts others can stop for good (Bakta's RNA searches hung on it); the page's main
    thread does not have the problem.
  - Safari's `Atomics.waitAsync` sometimes misses a wake-up (SPAdes stopped in one run
    of three), so the tools there are loaded without it and send a message instead.
  - Safari sets a memory's maximum aside as address space when the memory is made, about
    60 GB for a page in all, and gives it back only when the worker's garbage is
    collected. Tools there get a ceiling by what they need (16 GB for assemblers and
    mappers, 1 to 8 GB for the others) instead of 16 GB each, and idle hosts are made to
    collect when a tool waits for memory. A tool that outgrows its ceiling stops with an
    out-of-memory error.
- **Memory.** Memory, not CPU, decides whether a large run works on an ordinary
  16 GB computer. On a 480 Mb nanopore read set (Flye, 8 threads, Chrome on a Mac; the
  physical footprint of all of Chrome's processes, sampled every second) the browser
  now peaks at 5.5 GB against native Flye's 4.0 GB, in the same time (245 s and 244 s).
  It peaked at 13.3 GB before. By stage: assembly 2.7 GB (native 2.4), consensus 4.6 (3.5),
  repeat graph 1.5 (0.5), polishing 5.5 (4.0). The rest is Chrome itself (0.6 GB for an idle
  page), the Python runtimes, and intermediate files that native Flye keeps on disk.
  The output is unchanged: single-threaded, `assembly.fasta` and `assembly_graph.gfa` are
  byte-identical to before. The changes, all in the engine, so every tool gets them:
  - A finished tool's memory goes back at once. Chrome returns it only at the tool host's
    next full garbage collection, 15 to 30 s later, even when the worker is ended; one large
    ArrayBuffer that is never touched makes V8 collect straight away (`tools.js: release`).
  - Piped tools run at the same time, joined by shared-memory pipes, as in a shell (Flye's
    `minimap2 | samtools view | samtools sort`, which the web build had split into steps
    holding every alignment in memory).
  - Python reads a tool's output as the tool writes it (`samtools view` per region), as
    from a real process, instead of getting it whole and copying it.
  - Large inputs and databases are read from their file as tools read them, not loaded first.
  - Files of 1 MB or more pass between a Python driver and the tools in shared memory (one
    copy, not one each), and the page drops its copy when the driver deletes or changes a file.
  - Helper Pythons end after each parallel stage (a Python's memory never shrinks), and the
    coordinator takes their results one at a time.

## Roadmap

1. ✅ Flye in the browser: drop in FASTQ, get `assembly.fasta`, stats and a contig map.
2. ✅ Real-data test: 4.6 Mb E. coli nanopore assembly in the browser, same accuracy as native.
3. ✅ Speed: Snippy as fast as native, SPAdes 1.1× and Bakta 1.2× of native, Flye 1.5×
   (real E. coli data, normal Chrome tab).
   ✅ Firefox 153+ and Safari 27.3+ (see Technical decisions: Browsers).
4. Read QC: ✅ fastp and Filtlong (identical to native), ✅ chopper, Porechop_ABI and a
   species check (sourmash's gather method, re-implemented in C).
5. Assembly and polishing: ✅ SPAdes in the web app (isolate, standard, plasmid and meta
   modes; `--careful` needs the mismatch corrector, not built yet), ✅ Raven,
   ✅ Unicycler (hybrid), ✅ reference-guided assembly (consensus and RagTag scaffolding),
   ✅ Polypolish and pypolca, ✅ CheckM and QUAST-style metrics. Next: dnaapler.
6. Annotation and typing: ✅ Bakta with the light database, every feature type
   (tRNAscan-SE, BLAST+, AMRFinderPlus; identical to native). ✅ AMRFinderPlus with
   StxTyper and ABRicate. ✅ MOB-suite plasmid reconstruction and typing. Next: Kleborate; MLST again once
   a typing database with redistributable terms is settled (mlst was removed over PubMLST's terms). Full database later.
7. Variants: ✅ Snippy (bwa, samtools/bcftools, freebayes; identical to native).
   ✅ Long reads (Nanopore, PacBio): `tools/snippy/bin/snippy-long` runs minimap2 2.30,
   samtools sort, `bcftools mpileup -X ont-sup | pacbio-ccs | ont` + `bcftools call -m
   --ploidy 1` (1.25) in 250 kb pieces, filters (depth, allele fraction, QUAL) and
   `bcftools consensus`; it writes Snippy's file names and `snps.tab` columns.
   Nanopore reads often show a run of one base shorter than it is, so in runs of 4 or
   more identical bases insertions are kept and a deletion only when QUAL is 60 or more,
   90 % of the counted reads and 75 % of all reads at the site show it; what is left out
   is written to `snps.homopolymer.vcf` and counted in the log, the summary and on the
   page (options: leave all out, keep all).
   `tools/snippy/test-long-node.sh` (read sets: `tools/snippy/long/fetch-data.sh`): native
   and Node WebAssembly outputs identical, except minimap2's `ms` tag in 1 of 49,456
   alignments of the CLR reads. Reads of E. coli K-12 against MG1655 with 297 planted
   differences (239 substitutions, 58 insertions and deletions), and against MG1655 with
   167 planted homopolymer length changes (runs of 4 to 10); other calls are those not
   planted, nearly all of them also called against the unmodified reference:

   | Reads | Planted differences found | Other calls | Homopolymer changes found |
   |---|---|---|---|
   | Nanopore, MinION, older basecalling (ERR14686362, 26x) | 294/297 (substitutions 239/239, indels 55/58) | 34 | 47/167 |
   | Nanopore R10.4.1, dorado sup v5 (SRR30993108, 30x) | 293/297 (236/239, 57/58; the 4 missed lie where this strain has no reads) | 22 | 157/167 |
   | PacBio HiFi (SRR10971019, 50x) | 297/297 | 8 | 166/167 |
   | PacBio CLR, RS II P5-C3 (SRR1284073, 26x aligned) | substitutions 218/239; insertions and deletions are not called | 1 | not called |

   With the older nanopore reads the homopolymer rule lets 3 false deletions by on the
   unmodified reference (5 on a 74x run of the same kind, ERR14686261), and only 89 of
   the 167 planted homopolymer changes are among the calls before the filters (at 38
   more sites a change of another length is called). Leaving all homopolymer indels
   out, as before, found 0 of 167 with either nanopore set. 8.8 s native, 18.9 s Node (26x nanopore).
   ✅ Gene effects: with a GenBank reference (or FASTA + GFF3, or Bakta's GFF3)
   `web/js/lib/variant-effects.js` fills Snippy's FTYPE, STRAND, NT_POS, AA_POS, EFFECT
   (snpEff's effect names, HGVS `c.`/`p.`), LOCUS_TAG, GENE and PRODUCT, names the
   nearest genes for intergenic variants, and writes `snps.annotated.tab` and
   `snps.annotated.vcf` (ANN field). It is this project's code, not snpEff. It has been
   compared with snpEff 4.3t (the version Snippy uses) and 5.2 on 14,379 made-up variants
   against E. coli K-12 MG1655 (`node tools/snippy/long/snpeff/compare.mjs`, needs Java
   and snpEff in the build cache): substitutions, insertions and deletions inside genes
   get the same effect, notation and positions, and every remaining difference is listed
   there with the reason (no `splice_region_variant`, `p.Met1?` for start codons,
   pseudogenes not translated, HGVS's 3' rule at gene ends). Tests:
   `node web/js/lib/test/variant-effects.test.mjs` (hand-checked cases; a sample of
   snpEff's rows; 4,300 MG1655 proteins equal the GenBank `/translation`; Bakta `.gbff`
   and `.gff3` agree).
   ✅ snippy-core alignment (in the core-genome tree workflow).
   Next: snpEff annotation (Java), minimap2 for long reads.
8. Phylogeny: ✅ snp-sites, snp-dists, FastTree, with a tree viewer. ✅ IQ-TREE 2 (2.4.0) as
   a second tree method: GTR+G or ModelFinder, ultrafast bootstrap, and the constant
   sites of the whole-genome alignment given back with `-fconst` (or `+ASC`). ✅ Panaroo
   (pan-genome from GFF3 annotations: gene presence/absence, core/shell/cloud counts, graph;
   no gene alignments yet: `-a` needs MAFFT wired into Panaroo's driver). Next: Gubbins,
   Panaroo's core-gene alignment.
9. Viewers: ✅ tree viewer (midpoint-rooted phylogram, SNP distance heat map). ✅ genome
   browser (own canvas renderer and file readers) with its tool panel (primer design, in-silico PCR, search, ORFs, restriction
   sites, GC tracks, BLAST) and an assembly-graph view. Next: Open Vector Editor,
   combined report.
10. Universal native builds (Cosmopolitan) and website hand-off to them.

Deep-learning tools (Medaka, Clair3, CheckM2) are out of scope.

## Licences

The code written for this project is under the MIT licence (`LICENSE`): use it freely,
keeping the copyright notice. That file also lists what it does not cover: patches to
other projects, the QUAST port, the iPhone app's pages and the Bio-Scry name and logos.

Each tool keeps its upstream licence. The complete list (every program, library,
database and font, with version, licence, source link and citation) is in
`web/js/core/credits.js` and is shown in the app under Help > Licences and references.
In short:

- **GPL-2.0-only**: SPAdes, Snippy, ABRicate. **GPL-2.0-or-later**: FastTree,
  Primer3.
- **GPL-3.0** (only or or-later, see the list): Bakta, Unicycler, Polypolish, Filtlong,
  Porechop_ABI, Pyrodigal, tRNAscan-SE, ARAGORN, DIAMOND, CheckM, pplacer, Prodigal, BWA,
  samclip, any2fasta, SNP-sites, snp-dists, GSL, ETE 3.
- **MIT**: minimap2, SAMtools, BCFtools (MIT or GPL), Raven, Racon, spoa, RagTag, pypolca,
  fastp, chopper, PyHMMER, freebayes, vcflib, vt, seqtk, mimalloc, libdeflate,
  SIMDe, Cap'n Proto. HTSlib is MIT and BSD-3-Clause.
- **BSD-3-Clause**: Flye, HMMER, Infernal and Easel, Mash, ISA-L, NumPy, pandas, DendroPy.
  **Apache-2.0**: MOB-suite, Highway (or BSD-3). **Zlib**: zlib, zlib-ng. Zstandard is
  BSD-3-Clause or GPL-2.0.
- **Public domain** (US government works): BLAST+, AMRFinderPlus, StxTyper; also SQLite
  and PILER-CR.
- **Runtimes**: Pyodide (MPL-2.0), CPython (PSF-2.0), Perl and BioPerl (Artistic or GPL),
  OCaml (LGPL-2.1 with linking exception), Emscripten (MIT or NCSA), libomp (Apache-2.0
  with LLVM exception).
- freebayes and vt are MIT but link GPL-2.0-or-later parts (Rmath, libdisorder), so those
  builds are distributed under the GPL.
- The QUAST metrics (`web/js/lib/quast.js`) are a JavaScript port of QUAST's own code and
  stay GPL-2.0-only. No code is taken from sourmash or Bandage; their methods are
  re-implemented and
  they are cited.

Because GPL programs are shipped, the source of every build is in this repository
(`tools/*/build.sh` and patches) and must stay available wherever the app is hosted.

**Data have their own terms**, and some limit use or redistribution:

- Bakta database (light, Zenodo 10.5281/zenodo.14916843): CC BY 4.0; its component
  databases' licences apply to any mirror (UniProt CC BY 4.0, Rfam CC0, NCBI data
  unrestricted, Pfam and AntiFam CC0; DoriC states no licence and ISfinder's terms could
  not be read). KEGG-derived data are not in the light database.
- **Non-commercial only**: CARD (commercial use needs a licence from McMaster
  University) and VFDB (CC BY-NC 4.0), which also covers ecoli_vf's sequences. The app
  is free, which fits these terms; it labels the three databases where they are chosen
  and adds `DATA-TERMS.txt` to exported results so commercial users know to check.
- PubMLST schemes are not shipped: data submitted after 31 December 2024 may not be
  redistributed in significant part, so MLST was taken out of the app.
- GTDB sketches: CC BY-SA 4.0. ResFinder: Apache-2.0. MOB-suite and CheckM data:
  CC BY 4.0. REBASE: open database, to be cited and kept open. PlasmidFinder states no
  licence.
- Three entries are still marked "to be confirmed" on the licences page: ISfinder's
  terms (its site could not be reached), whether ecoli_vf's VFDB-derived sequences may be
  used commercially, and the Emscripten version, which must be recorded for each release.
- DoriC and PlasmidFinder state no licence at all, so permission to redistribute them is
  not in writing; ask their maintainers before hosting the databases publicly.

The app's fonts, IBM Plex Sans and IBM Plex Mono, are under the SIL Open Font License 1.1
(web/fonts/LICENSE-IBM-Plex.txt). Translated or ported code is a derivative work and
keeps the original licence and attribution.
