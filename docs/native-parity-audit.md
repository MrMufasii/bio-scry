# Native-parity audit (2026-12-07)

The rule: every port behaves like its native program, with native speed, native
memory use and the same output, in Chrome, Edge, Firefox and Safari, on Windows
as on macOS. Speed bought with memory doesn't count.

This audit measured every workflow in the browser and natively, on the same data,
on the same machine, at 7 threads, found the code behind each gap, and fixed what
it could. What is still open is listed at the end.

## Update, 8 December 2026

Every workflow was run once more in headless Chrome on the final builds, one
at a time on a quiet Mac (`wt/*-final.*` in the session scratch folder).
Results are identical to the 7 December baselines except where noted. Memory
is the peak for the run, less what the page held before it.

| Workflow | Browser now | Browser on 7 Dec | Native |
|---|---|---|---|
| Read QC, Illumina | 1.55 GB, 4 s | 1.51 GB, 7 s | 1.16 GB, 3.4 s |
| Read QC, nanopore | 0.54 GB, 8 s | 0.54 GB, 10 s | 0.24 GB, 15.2 s |
| Variants (Snippy) | 1.83 GB, 19 s | 1.88 GB, 22 s | 1.09 GB, 15.4 s |
| Reference assembly | 1.64 GB, 18 s | 1.96 GB, 19 s | 1.19 GB, 17.6 s |
| Polish | 2.73 GB, 30 s | 32 s | 25.6 s |
| Raven | 2.02 GB, 29 s | 30 s | 29.4 s |
| SPAdes, isolate | 2.44 GB, 48 s | 2.78 GB, 68 s | 2.62 GB, 47 s |
| SPAdes, with read correction | 3.40 GB, 90 s | 3.15 to 4.43 GB, 100 to 118 s | not measured |
| AMR | 0.90 GB, 26 s | 1.58 GB, 27 s | |
| Plasmids | 1.78 GB, 40 s | 2.11 GB, 42 s | 1.13 GB resident, 34 s |
| Quality (CheckM) | 1.03 GB, 15 s | 1.07 GB, 22 s | 16 s |
| Pangenome (Panaroo) | 1.12 GB, 33 s | 44 s | 28 s |
| Phylogeny | 3.54 GB, 28 s | 35 s | |
| Annotate (Bakta) | 3.84 GB, 95 s | 3.83 GB, 106 s | 3.3 GB, 101 s |
| Flye, small set | 1.68 GB, 61 s | 2.66 GB, 71 s | 1.91 GB, 73 s |
| Flye, 355 Mbp set | 3.27 GB, 132 s | 4.14 GB, 176 s | not measured |
| Flye, 1.29 Gbp set, 15 threads | 7.86 GB, 317 s | 12.07 GB, 404 s | 9.02 GB, 387.5 s |
| Unicycler | 3.19 GB, 845 s | 5.68 GB, 1066 s | 2.98 GB, 773 s |

What changed since the first audit:

- **Slow plain loops (cause 12).** V8 inlines only a limited amount of code
  into a WebAssembly function. Infernal's `cp9_Forward` calls a helper from
  another file 17 times a cell and got 2 of them inlined; the rest were real
  calls. Building Infernal, HMMER, SPAdes and Unicycler's seqan module with
  `-flto` removes them (22.4 to 5.3 ns a cell; native 10.2). It does nothing
  for Flye, whose hot loop is already in one file.
- **Flye**: edlib starts its band from the k-mer estimate, and its block loop
  has a shorter carry chain; the Python helpers keep only the SAM fields Flye
  reads, free alignments in slices and exit as soon as they are idle.
- **Unicycler**: helpers get the graph once and each job only its own bridges.
- **Variants**: vcflib's own vcfstreamsort and vcfuniq replace the Perl
  versions; the Snippy and reference-assembly tools start at 32 MB instead of
  256 MB (for Windows's commit charge, which is not measured).
- **minimap2** in reference assembly uses dlmalloc (1.28 to 0.93 GB).
- **Python start-up**: the standard library and the CheckM, MOB-suite and
  Panaroo drivers ship checked-hash bytecode (about 1 s a Python start).
- **BLAST** maps read-only database files by position (0.4 GB on Plasmids).
- **Files past 2 GB** move between workers in shared WebAssembly memory;
  Chrome cannot post a plain buffer that large.

Still above native: memory for Variants, Reference assembly, Read QC,
Plasmids and Bakta (DIAMOND copies its 1.25 GB reference block to sort it,
natively too); SPAdes read correction (2.98 against 1.84 GB: freed memory is
not reused); time for Unicycler's alignment rounds, Variants (Snippy's Perl
depth loop, samtools compression), Plasmids, Pangenome, cd-hit and cmscan's
vector filters. Flye's small set never matches native byte for byte: Flye
samples reads with an unseeded `rand()`. minimap2 differs from native by 1 in
the `ms:i` score of 3 alignments in about 70,000. Not run: Windows, Edge,
Safari; Firefox ran every workflow with the same results but without a
memory measurement.

## How it was measured

- `tools/web/memtrace.mjs` samples a whole process tree every 0.2 s
  (`tools/web/footprint.py`). The figure is macOS **physical footprint**, what
  Activity Monitor shows as "Memory". Resident size overstates a browser: it
  counts freed pages the system has not taken back yet and shared library code.
  The first version of this audit used resident size; its numbers were too high
  on the browser side by 0.5 to 1 GB.
- **Browser:** headless Google Chrome 158 with its own profile runs the app's dev
  autorun from the local server. No debugger is attached, because one slows
  WebAssembly about 4x. "Run" memory is the peak minus the footprint just before
  the run started (0.35 to 0.5 GB with the app open).
- **Native:** the native builds of the same sources, running the same commands
  as the browser run.
- **Machine:** M-series Mac, 15 cores, 24 GB, no memory pressure.
- `memtrace.mjs --tools` adds each tool's own time and the footprint while it
  ran. `MT_PORT` and `MT_DEBUG` move its ports, so two runs can go side by side.
- Other browsers: `&report=1` makes the dev autorun post its result to
  `tools/web/serve.mjs` (saved to `RESULT_FILE`), for browsers nothing can read
  the page of.

## Results

Memory is for the run alone; time is wall time. "Before" is the deployed engine
(93ba960).

| Workflow (data) | Before | Now | Native |
|---|---:|---:|---:|
| Bakta (MG1655) | **crashed** | 3.8 GB, 106 s | 3.3 GB (resident), 101 s |
| Quality, CheckM (MG1655) | 2.85 GB, 84 s | 1.07 GB, 22 s | 0.86 GB, 16 s |
| Plasmids, MOB-recon (HS11286) | 2.64 GB, 72 s | 2.11 GB, 42 s | 0.60 GB, 34 s |
| Read QC, ONT (Filtlong) | 1.73 GB, 10 s | 0.53 GB, 10 s | 0.24 GB, 15 s |
| Flye (ERR14686362, nano-hq) | 5.60 GB, 70 s | 2.66 GB, 72 s | 1.91 GB, 73 s |
| Reference-guided assembly | 3.75 GB, 20 s | 1.99 GB, 20 s | 1.19 GB, 18 s |
| Variants, Snippy (650k pairs) | 4.05 GB, 24 s | 1.82 GB, 22 s | 1.09 GB, 15 s |
| Polish (Polypolish + pypolca) | 4.41 GB, 34 s | 2.76 GB, 32 s | 1.03 GB, 26 s |
| Phylogeny (6 E. coli genomes) | 12.4 GB, 25 s | 3.6 GB, 35 s | 0.59 GB, 38 s |
| Raven (ERR14686362) | 2.10 GB, 32 s | 1.97 GB, 30 s | 2.20 GB, 29 s |
| Pangenome, Panaroo (7 genomes) | 1.60 GB, 52 s | 1.33 GB, 44 s | 1.77 GB, 28 s |
| Read QC, Illumina (fastp) | 2.11 GB, 8 s | 1.52 GB, 8 s | 1.16 GB, 3.4 s |
| AMR (AMRFinderPlus + ABRicate) | 1.42 GB, 28 s | 1.58 GB, 28 s | 0.15 GB, 129 s |
| SPAdes (650k MiSeq pairs) | 6.55 GB, 76 s | 2.78 GB, 68 s | 2.62 GB, 47 s |
| Unicycler (650k pairs + ONT) | not measured | 5.68 GB, 1065 s | 2.98 GB, 773 s |

Phylogeny now maps two samples at once: 3.6 to 4.1 GB and 28 to 35 s (the slower
figure with another measurement running beside it). One at a time is 2.2 GB and
50 s, all at once 8.5 GB and 18 s.

Every result table and checksum is the same before and after (`refasm`,
`variants`, `amr`, `quality`, `phylo` by SHA-256 of their result files; the
others by their result tables). Flye's main contig differs by a few bases from
run to run, on the old engine as on the new: its polishing threads are not
deterministic.

The first version of this audit had the native MOB-recon run pointed at the
browser's packed database, where it found nothing and finished in 22 s. With the
real database native takes 34 s.

## What was wrong, and what changed

### Engine (`web/js/engine/tools.js`)

1. **A finished tool's memory stayed until the browser's next collection.**
   Chrome collects a worker's garbage when it sees fit: seconds later in a busy
   worker, later still in an idle one, whatever is allocated to hurry it. The
   next tool ran on top of the last one's memory. Ending a worker frees
   everything in it at once. A tool host that ran something large, or eight
   runs of anything, is now ended as soon as nothing runs on it, and the next
   run gets a new one. Files a driver's later runs need are kept on the page,
   not in a host.
2. **Chrome quietly gave tools a lower memory ceiling.** Every tool asked for a
   memory that may grow to 16 GB. Chrome sets that much address space aside per
   memory and allows a process 512 GB of it for WebAssembly. Past that it does
   not refuse: it makes a memory that cannot grow as far, and the tool stops when
   it needs more. **This is why Bakta crashed**: after tRNAscan-SE's 14 searches
   and the tools' version checks, the rRNA search got a 2 GB ceiling and needs a
   little more. Tools that never need 16 GB now ask for 4 or 8 GB (`ceilingsFor`,
   as Safari already did with tighter numbers), and Bakta's RNA searches run one
   after another as native Bakta runs them.
3. **Files grew by copying.** A file a tool writes grew in steps, each a new
   array and a copy, leaving the old ones as garbage; captured output likewise.
   They now grow in place (`ArrayBuffer.prototype.transfer`, with the copying
   path kept for browsers without it).
4. **An index beside a database file was not handed to the tool.** `hmmfetch`
   was given CheckM's 1.3 GB `checkm.hmm` without `checkm.hmm.ssi`, and read the
   whole file: 56 s of CheckM's 84 s.
5. **Output a later step only reads back as a file was held raw.** Read QC kept
   the filtered reads uncompressed beside their gzipped copy. Filtlong's and
   chopper's output now goes through a pipe straight into gzip
   (`gzip-sink.js`), and the statistics read the gzipped result.
6. Earlier in the same work: tools only get the outputs a workflow asks for
   (`opts.outputs`), inputs can be moved instead of copied (`opts.give`), and
   Phylogeny keeps three files per sample instead of the whole folder.

The first version of this audit said a child program gets a copy of its parent's
working folder. That was wrong: children share the parent's files as views. The
gap it was meant to explain is causes 1 and 3.

### Tools

7. **File positions cost a round trip each** (`tools/common/stdio-buffers.c`).
   A tool's file calls go from its thread to its host's thread. musl asks the
   file for its position at every `ftell` and reads again after every `fseek`.
   `hmmsearch` made 310,000 such calls over 104 models, most of its 12 s;
   `hmmfetch` 78,000. A file opened for reading now keeps its position itself,
   reads by position, serves a seek back into its buffer from the buffer (as
   glibc does), and holds a file of up to 2 MB whole. It goes back to the file's
   own position when the program asks for the descriptor. Tested by
   `tools/common/test-stdio-buffers.sh`. Only CheckM's HMMER tools and BLAST are
   rebuilt with it so far; every tool picks it up at its next build.
8. **BLAST used an allocator with one lock** (`tools/blast/build.sh`). `tblastn`
   on 7 threads spent as long waiting for it as searching: 33 s where native
   takes 11 s. With the per-thread allocator the other tools already use: 9.5 s.

9. **A finished tool's threads kept its memory for 2 s** (`tools/common/thread-exit.c`).
   A thread pool's idle threads sleep inside a WebAssembly wait. When the tool
   exits, the browser can't end a worker that is inside one; Chrome gives up
   after 2 s and ends it by force, and until then the tool's whole memory sits
   under the next tool. This was SPAdes's 6.3 GB peak: the K55 stage's memory
   under K77. At exit every thread is now woken, and a thread leaving or
   entering a wait goes back to its worker's event loop, where it can be ended
   at once. SPAdes: 6.30 GB to 4.25 GB. Only `spades-core` is rebuilt with it so
   far.
10. **SPAdes's k-mer splitting buffers** (`tools/web/stage.sh`). SPAdes sizes
    them from the machine's memory, 512 MB a thread here. At 128 MB a thread
    the output is byte-identical and the time the same, and a stage holds
    1.8 GB where it held 3.5 GB. Native can give the memory back after the
    split; WebAssembly can't, so the buffers have to be smaller to begin with.
11. **Long loops stuck in slow code** (`tools/spades/patches/11-tier-up-loops.patch`).
    V8 compiles a WebAssembly function quickly first and swaps in the optimised
    version the next time the function is *called*; it can't swap in the middle
    of a running loop. A function entered once that loops for a minute (an
    OpenMP region's body) runs in the slow version to its end, about 3x slower.
    The loop's body now sits in a function called once per read, through a
    `volatile` pointer (Binaryen folds a single-caller function back in
    otherwise). `node --no-liftoff` shows whether a tool has this problem: if
    it runs faster with it, some loop is stuck.

### Workflows

12. ABRicate's databases run one after another, as native.
13. Phylogeny maps two samples at once, not eight.

## Other browsers

- **Firefox 160** (headless, macOS): Read QC (ONT), reference-guided assembly,
  Quality (CheckM), Variants, Plasmids and Bakta all finish, and every result
  digest is the same as Chrome's (Bakta's table: 4,753 rows, the same SHA-256).
  Memory was not measured there: the footprint sampler follows Chrome's
  process tree.
- **Edge** is Chromium with the same V8, so the Chrome results stand for it. It
  was not run: it is not installed on this machine.
- **Safari: not run.** This Mac has Safari 27.0, and the app needs 27.3 for
  64-bit WebAssembly, so the page stops at "This browser can't run the tools
  yet" before any tool starts. What was checked instead, by reading: the new
  code uses nothing Safari lacks (`ArrayBuffer.prototype.transfer` is tested
  for and has a copying fallback; `CompressionStream` was already in use), and
  Safari keeps its own, tighter memory ceilings; only `cmscan` and `cmsearch`
  were added to them. It needs a run on macOS with Safari 27.3 before release.
- **Windows: not run.** Nothing in these changes depends on the operating
  system: the engine is JavaScript and the tools are the same WebAssembly
  files. The address-space limit behind Bakta's crash (cause 2) is V8's, on
  every platform, and asking for less can only help there. It still needs one
  pass on a 16 GB Windows PC, Bakta and Flye first.

## Still open

- **SPAdes speed**: closed in isolate mode (48 s against 47 s, see the
  8 December update). An earlier version of this note blamed the missing
  128-bit multiply in XXH3 hashing; measured properly it is about 10% of the
  gap (4.9 against 12.7 ns a hash). The gains came from Bloom filters in
  front of the k-mer map and edge index, word-wise sequence comparison,
  loops that never left the baseline compiler, and link-time optimisation.
- **SPAdes between stages**: the floor rises from 0.87 to 1.33 GB as earlier
  stages' output files are held in memory.
- **Unicycler** (5.7 GB against 3.0 GB, 1065 s against 773 s). About 450 s and
  the 6 GB peak are its 7 Python worker processes, each a full Python in its own
  memory. Not re-measured since the SPAdes fixes above.
- **Flye on a slow or full PC.** On this Mac Flye's assemble step is at native
  speed (355 Mbp: 96 s both). On a 4-core laptop with 2 GB free it is slow
  because native Flye would be too: 1.4 Gbp needs about 8.5 GB. The Flye form
  now offers Flye's own `--asm-coverage` and suggests it past 100x.
- **Phylogeny** per sample: 2 GB and 8 to 9 s against native's 0.5 GB and 6 s.
  The extra time is Perl in WebAssembly (shredding the genome, reading the depth
  table). Until that is lower, one sample at a time is slower than native and
  two at once take 4 GB.
- **Polish** (2.8 GB against 1.0 GB): the raw and filtered SAMs are held whole.
- **AMR** (1.6 GB against 0.15 GB): AMRFinderPlus's database and its search
  chunks' files. It is 4.6x faster than the native run measured here.
- **Plasmids** (2.1 GB against 0.6 GB): `blastn` reads the 410 MB plasmid
  database into its memory, where native maps the file.
- **Read QC, Illumina** (8 s against 3.4 s) and **Panaroo** (44 s against 28 s):
  time in Python and in loading, not in the tools (cd-hit is at native speed).
- **CheckM** has 6 s left: `hmmfetch` 3.9 s (native 0.2 s) and `hmmsearch`
  8.8 s. Number parsing (`strtod`) is about 50 times slower in WebAssembly than
  native, because musl does it in 128-bit software floats.
- **Bakta's** `cmscan` over ncRNA genes: 38 s against 30 s.
- **Unicycler**: not re-measured to the end in this round.
- `tblastn` differs from Homebrew's native build in one alignment of 1,462
  (length 1601 against 1602). It did before these changes too.
- The other tools have not been rebuilt with the new file layer (7), and the
  other threaded tools (Flye, Raven, minimap2, bwa, samtools, racon,
  spades-hammer) not with the thread layer (9). None has been checked for
  stuck loops (11).

## What WebAssembly can't do today, and the plan

1. **Memory can't shrink.** A tool keeps its peak until it exits. Plan: size
   buffers for the browser (10), and end tools promptly (1, 9). Done where
   measured; the remaining tools need the same pass.
2. **Files a tool writes live in memory.** Plan: put large intermediate files in
   the browser's private file system (OPFS, in all four browsers), so they sit
   on disk as they do natively. This is the main lever left for Polish,
   Phylogeny, Plasmids, AMR and SPAdes's rising floor.
3. **No 128-bit multiply.** The wide-arithmetic proposal adds it; no browser
   ships it yet. It is worth about 10% of SPAdes's hashing time, not the 1.4x
   first stated here, so a second build for it is a low priority.
4. **Python is slower** (Panaroo, Unicycler's workers, parts of CheckM and
   fastp's wrapper). Plan: move the hot functions to C, not the programs.
5. If 2 and 3 are not enough for the largest runs, the fallback is a small
   native helper the page talks to. Not started, and not needed for bacterial
   genomes on a 16 GB PC by the numbers above.

## Update, 10 December 2026: the disk file layer (OPFS), switched off

An unfinished change added `web/js/engine/diskfs.js` (files in the browser's
private file system, written through synchronous access handles) and
`web/js/engine/diskfiles.js` (a tool's large files moved to disk as they grow,
handed on as references, read back on demand), and wired the second into
`tools.js`. It was never run end to end. What it was, as found:

- **The part that saves memory was not connected.** Nothing called
  `startDisk`, `patchFS` or `spill`, so no tool wrote to disk and no reference
  was ever made. The only live changes were a rewritten reader for large inputs
  (`lazyNode`, the same logic as before), reference checks that never matched,
  and one real hazard: `applyChanges` now waited before writing a tool's files
  into the driver's filesystem, while `pyenv.js` calls it without waiting, so a
  Python driver could read a file before it was there.

What changed:

- **A switch, off by default.** `?disk=1` on the page or
  `localStorage["bio.diskFiles"] = "1"` turns it on; tool hosts get it from their
  own URL (`tool-host.js?disk=1`), because a worker's `location` is its script's,
  not the page's. Off is the engine as it was before the layer: the old input
  reader, no reference handling. A missing OPFS, sync access handle,
  `FileReaderSync` or `localStorage` leaves it off.
- `applyChanges` waits only when a file is on disk, so off (and on, with no
  references) writes the files before it returns, as before; `pyenv.js` now
  awaits it anyway.
- `dev-autorun.js` records the size and SHA-256 of every download (`files`), so
  two engine paths can be compared byte for byte.

**Byte identity, off against `&disk=1`** (headless Chrome, `memtrace.mjs`, same
inputs as above). Every result file is the same size in both; the ones that
differ carry the wall clock and nothing else:

| Workflow | Same bytes | Differ (why) |
|---|---|---|
| Read QC, Illumina | both `.qc.fastq.gz`, `fastp.json` | `fastp.html`, `qc.log` (fastp's "time used: 3/4 seconds") |
| SPAdes, isolate | contigs, scaffolds, graph | `spades.log` (timestamps) |
| Variants | BAM, BAI, raw VCF, consensus, aligned, `snps.tab`, html | `snps.vcf` (bcftools `Date=`), `snps.txt` (`DateTime`), `snps.log` |
| Bakta | tsv, gff3, faa, ffn, txt | gbff, embl, json, svg (run date) |
| Flye, 355 Mbp | assembly, graph, info | `flye.log` (timestamps) |

**Time and memory, off against on** (memory for the run, as above):

| Workflow | Off | On | 8 Dec |
|---|---|---|---|
| Read QC, Illumina | 1.53 GB, 6.0 s | 1.46 GB, 6.0 s | 1.55 GB, 4 s |
| SPAdes, isolate | 2.46 GB, 70 s | 2.46 GB, 64 s | 2.44 GB, 48 s |
| Variants | 1.73 GB, 26 s | 1.74 GB, 26 s | 1.83 GB, 19 s |
| Bakta | 4.36 GB peak, 118 s | 4.45 GB peak, 118 s | 3.84 GB, 95 s |
| Flye, 355 Mbp, 15 threads | 3.06 GB, 172 s | 3.06 GB, 178 s | 3.27 GB, 132 s |

Off and on are the same within noise, as they must be: on changes nothing but
the input reader. Bakta is shown as the whole peak because the off run
installed the database first and started from a higher floor. Every run here
is slower than on 8 December, off as much as on: other work was running on the
Mac (it was not quiet), so these times are for the comparison only, not
against native. The 1.29 Gbp Flye set is no longer on this machine; the
355 Mbp set was the largest there.

**Default: off in every browser** (Chrome, Edge, Firefox, Safari, on Windows
and macOS), because on brings nothing yet. Only Chrome on macOS ran it.

Still open, for the layer:

- Connecting the spill: `startDisk` in `tool-host.js`; `patchFS` per instance,
  with the spill done in its write (`expandFileStorage` is too late: MEMFS
  writes into `node.contents` right after it); `takeRef` before
  `ownedBytes`/`fileView`/`sharedView` read a node; and every page consumer of
  `res.changed` (raven, snippy, phylo, qc, refasm, mafft, browser-tools) taking
  a reference or a `File` instead of bytes. Then the comparison above again,
  plus Polish and Phylogeny, where it should help most.
- Firefox and Safari: whether a sync access handle takes a view of shared
  WebAssembly memory (the code copies through a staging buffer, so it should
  not matter), and Safari's OPFS quota for a multi-GB BAM.
- The memory gaps listed on 8 December (Variants, Reference assembly, Read QC,
  Plasmids, Bakta/DIAMOND, SPAdes read correction) are unchanged: each waits on
  the spill above or on its own fix, and none was attempted in this round.
