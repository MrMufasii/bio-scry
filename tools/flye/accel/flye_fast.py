"""
Swap the per-base loops of Flye's Python polishing and consensus stages for the
C versions in flye_accel (see flye_accel.c). Flye's source stays as it is.

    import flye_fast; flye_fast.install()

Each replacement gives the same result as the function it replaces. When the C
code returns None (input it does not handle, or where the Python would raise),
Flye's own Python runs instead. install() does nothing if flye_accel cannot be
imported.
"""

_installed = False


def install():
    global _installed
    if _installed:
        return True
    try:
        import flye_accel as C
    except ImportError:
        return False

    import flye.config.py_cfg as cfg
    import flye.utils.fasta_parser as fp
    from flye.polishing import alignment, bubbles, consensus
    from flye.utils.sam_parser import SynchronizedSamReader

    # --- alignment.shift_gaps (also bound by name in bubbles and consensus) -----
    py_shift_gaps = alignment.shift_gaps

    def shift_gaps(seq_trg, seq_qry):
        r = C.shift_gaps(seq_trg, seq_qry) if type(seq_trg) is str and type(seq_qry) is str else None
        return py_shift_gaps(seq_trg, seq_qry) if r is None else r

    for mod in (alignment, bubbles, consensus):
        mod.shift_gaps = shift_gaps

    # --- SynchronizedSamReader._parse_cigar -------------------------------------
    py_parse_cigar = SynchronizedSamReader._parse_cigar

    def _parse_cigar(self, cigar_str, read_str, ctg_str, ctg_pos):
        if type(cigar_str) is bytes and type(read_str) is bytes and type(ctg_str) is bytes \
                and type(ctg_pos) is int:
            r = C.parse_cigar(cigar_str, read_str, ctg_str, ctg_pos)
            if r is not None:
                return r
        return py_parse_cigar(self, cigar_str, read_str, ctg_str, ctg_pos)

    SynchronizedSamReader._parse_cigar = _parse_cigar

    # --- SynchronizedSamReader.get_alignments: the region's SAM lines without QUAL --
    # Flye keeps every SAM line of a region (to shuffle them) before parsing any,
    # and uses only fields 1-10 of each (up to SEQ) and whether it has 11 or more.
    # QUAL is about half of a line: on 1.3 Gbp of nanopore reads, 280 MB per 1 Mb
    # region in each parallel job. A Python's memory only grows in the browser, so
    # each line is kept here as its first ten fields and a "*" for the rest: the
    # same tokens Flye reads, the same count test, the same order.
    import flye.utils.sam_parser as sam_parser

    def first_fields(line):
        at = -1
        for _ in range(10):
            at = line.find(b"\t", at + 1)
            if at < 0:
                return line  # (fewer than 11 fields: as it is)
        return line[:at] + b"\t*"

    class CompactLines(object):
        def __init__(self, stream):
            self._stream = stream

        def __iter__(self):
            for line in self._stream:
                yield first_fields(line)

        def __getattr__(self, name):
            return getattr(self._stream, name)

    class Subprocess(object):
        """sam_parser's subprocess: `samtools view <bam> <region>` read by lines,
        compacted; everything else as it is."""
        def __getattr__(self, name):
            return getattr(subprocess, name)

        def Popen(self, args, *a, **k):
            p = subprocess.Popen(args, *a, **k)
            if len(args) == 4 and args[1] == "view" and k.get("stdout") == subprocess.PIPE \
                    and p.stdout is not None:
                p.stdout = CompactLines(p.stdout)
            return p

    import subprocess
    if sam_parser.subprocess is subprocess:
        sam_parser.subprocess = Subprocess()

    def read_ids(alns):
        ids = {}
        return [(ids.setdefault(a.qry_id, len(ids)), a.trg_start, a.trg_seq, a.qry_seq)
                for a in alns]

    # --- bubbles: _compute_profile -> _get_partition -> _get_bubble_seqs ----------
    py_compute_profile = bubbles._compute_profile
    py_get_partition = bubbles._get_partition
    py_get_bubble_seqs = bubbles._get_bubble_seqs

    class FastProfile(object):
        """Per-position counts from C; becomes Flye's list of ProfileInfo on demand."""
        __slots__ = ("counts", "ref", "length", "_list")

        def __init__(self, counts, ref, length):
            self.counts, self.ref, self.length, self._list = counts, ref, length, None

        def as_list(self):
            if self._list is None:
                from array import array
                cov, dels, mm, pins = (array("i", c) for c in self.counts)
                out = []
                for i in range(self.length):
                    p = bubbles.ProfileInfo()
                    p.nucl = self.ref[i]
                    p.coverage, p.num_deletions = cov[i], dels[i]
                    p.num_missmatch, p.propagated_ins = mm[i], pins[i]
                    out.append(p)
                self._list = out
            return self._list

        # Flye only passes the profile to the two functions below; anything else
        # that looks at it gets the real list
        def __len__(self):
            return self.length

        def __getitem__(self, i):
            return self.as_list()[i]

        def __iter__(self):
            return iter(self.as_list())

    def _compute_profile(alignment, ref_sequence):
        if len(alignment) == 0 or type(ref_sequence) is not str:
            return py_compute_profile(alignment, ref_sequence)
        genome_len = alignment[0].trg_len
        if len(ref_sequence) < genome_len:
            return py_compute_profile(alignment, ref_sequence)
        min_aln_len = min(cfg.vals["min_polish_aln_len"], genome_len // 2)
        kept = [a for a in alignment if not len(a.qry_seq) < min_aln_len]
        counts = C.bubble_profile(read_ids(kept), genome_len)
        if counts is None:
            return py_compute_profile(alignment, ref_sequence)
        return FastProfile(counts, ref_sequence, genome_len), [a.err_rate for a in kept]

    def _get_partition(profile, err_mode):
        if isinstance(profile, FastProfile):
            modes = cfg.vals["err_modes"][err_mode]
            r = C.bubble_partition(*profile.counts, profile.ref,
                                   cfg.vals["solid_kmer_length"], cfg.vals["simple_kmer_length"],
                                   cfg.vals["max_bubble_length"],
                                   float(modes["solid_missmatch"]), float(modes["solid_indel"]))
            if r is not None:
                partition, long_bubbles = r
                return partition, long_bubbles
            profile = profile.as_list()
        return py_get_partition(profile, err_mode)

    def bubble_parts(alignment, profile, partition, contig_id):
        """_get_bubble_seqs: ("raw", ext_partition, branches) from C, or ("list", bubbles)."""
        if not isinstance(profile, FastProfile):
            return "list", py_get_bubble_seqs(alignment, profile, partition, contig_id)
        if not partition or not alignment:
            return "list", []
        ctg_len = alignment[0].trg_len
        ext_partition = [0] + partition + [ctg_len]
        branches = C.bubble_branches([(a.trg_start, a.trg_end, a.trg_seq, a.qry_seq) for a in alignment],
                                     ext_partition, fp.to_acgt)
        if branches is None:
            return "list", py_get_bubble_seqs(alignment, profile.as_list(), partition, contig_id)
        return "raw", ext_partition, branches

    def streamable(alignment, ctg_len):
        """bubble_branches cannot fall back to Python for these (it returns None
        only for alignments outside the contig or strings that do not match)."""
        for a in alignment:
            t, q, ts, te = a.trg_seq, a.qry_seq, a.trg_start, a.trg_end
            if not (type(t) is str and type(q) is str and type(ts) is int and type(te) is int
                    and 0 <= ts and te <= ctg_len and len(t) == len(q)
                    and t.isascii() and q.isascii() and len(t) - t.count("-") == te - ts):
                return False
        return True

    def bubble_parts_releasing(held, profile, partition, contig_id):
        """bubble_parts for the alignments in held[0] (the only reference to them):
        the same branches, made from consecutive slices of the alignments, each
        slice's alignments let go once its branches are made. The branches of a
        region are about as large as its alignments; all of both at once was the
        most a bubbles job held (1.8 GB of a 2.8 GB job on 280x nanopore reads)."""
        alignment = held[0]
        if not isinstance(profile, FastProfile) or not partition or not alignment \
                or not streamable(alignment, alignment[0].trg_len):
            return bubble_parts(held.pop(), profile, partition, contig_id)
        ctg_len = alignment[0].trg_len
        ext_partition = [0] + partition + [ctg_len]
        work = [(a.trg_start, a.trg_end, a.trg_seq, a.qry_seq) for a in alignment]
        held.pop()
        alignment = None  # (the Alignment objects go; their strings are in work only)
        branches = [[] for _ in range(len(ext_partition) - 1)]
        step = max(1024, len(work) // 32 + 1)
        for i in range(0, len(work), step):
            part = C.bubble_branches(work[i:i + step], ext_partition, fp.to_acgt)
            if part is None:  # (streamable() rules this out)
                raise RuntimeError("bubble_branches refused alignments it was checked to take")
            for b, more in zip(branches, part):
                if more:
                    b.extend(more)
            part = None
            work[i:i + step] = [None] * len(work[i:i + step])
        return "raw", ext_partition, branches

    def raw_bubbles(ext_partition, branches, ref, contig_id):
        out = []
        for i, (p_left, p_right) in enumerate(zip(ext_partition[:-1], ext_partition[1:])):
            b = bubbles.Bubble(contig_id, p_left)
            b.consensus = ref[p_left:p_right]
            b.branches = branches[i]
            out.append(b)
        return out

    def _get_bubble_seqs(alignment, profile, partition, contig_id):
        r = bubble_parts(alignment, profile, partition, contig_id)
        return r[1] if r[0] == "list" else raw_bubbles(r[1], r[2], profile.ref, contig_id)

    # --- bubbles._thread_worker: Flye 2.9.6's, with _postprocess_bubbles,
    # _split_long_bubbles, the position shift and _output_bubbles done by
    # C.bubble_finish in one pass when the bubbles come from C ------------------------
    def _thread_worker(aln_reader, chunk_feeder, contigs_info, err_mode,
                       results_queue, error_queue, bubbles_file,
                       bubbles_file_lock):
        try:
            while True:
                ctg_region = chunk_feeder.get_chunk()
                if ctg_region is None:
                    break
                ctg_aln = aln_reader.get_alignments(ctg_region.ctg_id, ctg_region.start,
                                                    ctg_region.end)
                ctg_id = ctg_region.ctg_id
                if len(ctg_aln) == 0:
                    continue
                ref_seq = aln_reader.get_region_sequence(ctg_region.ctg_id, ctg_region.start,
                                                         ctg_region.end)
                ctg_aln = aln_reader.trim_and_transpose(ctg_aln, ctg_region.start, ctg_region.end)
                ctg_aln, mean_cov = bubbles.get_uniform_alignments(ctg_aln)

                profile, aln_errors = bubbles._compute_profile(ctg_aln, ref_seq)
                partition, num_long_bubbles = bubbles._get_partition(profile, err_mode)
                held, ctg_aln = [ctg_aln], None
                parts = bubble_parts_releasing(held, profile, partition, ctg_id)

                coverage_cap = 0.9 * cfg.vals["max_read_coverage"]
                if mean_cov > coverage_cap:
                    mean_cov = aln_reader.get_median_depth(ctg_region.ctg_id, ctg_region.start,
                                                           ctg_region.end)

                finished = None
                max_bubble, max_branches = cfg.vals["max_bubble_length"], cfg.vals["max_bubble_branches"]
                if parts[0] == "raw" and type(max_bubble) is int and type(max_branches) is int \
                        and type(ctg_region.start) is int:
                    finished = C.bubble_finish(ctg_id, parts[1], profile.ref, parts[2],
                                               max_bubble, max_branches, ctg_region.start)
                if finished is not None:
                    text, num_bubbles, num_empty, num_long_branch = finished
                else:
                    ctg_bubbles = parts[1] if parts[0] == "list" else \
                        raw_bubbles(parts[1], parts[2], profile.ref, ctg_id)
                    ctg_bubbles, num_empty = bubbles._postprocess_bubbles(ctg_bubbles)
                    ctg_bubbles, num_long_branch = bubbles._split_long_bubbles(ctg_bubbles)
                    for b in ctg_bubbles:
                        b.position += ctg_region.start
                    num_bubbles = len(ctg_bubbles)

                if bubbles_file_lock:
                    bubbles_file_lock.acquire()
                with open(bubbles_file, "a") as fout:
                    if finished is not None:
                        fout.write(text)
                        fout.flush()
                    else:
                        bubbles._output_bubbles(ctg_bubbles, fout)
                results_queue.put((ctg_id, num_bubbles, num_long_bubbles,
                                   num_empty, num_long_branch, aln_errors,
                                   mean_cov))
                if bubbles_file_lock:
                    bubbles_file_lock.release()

                del profile
                parts = finished = None

        except Exception as e:
            bubbles.logger.error("Thread exception")
            bubbles.logger.error(bubbles.traceback.format_exc())
            error_queue.put(e)

    # biobridge's parallel stages and helpers find it by module and name
    _thread_worker.__module__ = bubbles.__name__
    _thread_worker.__qualname__ = _thread_worker.__name__ = "_thread_worker"
    bubbles._thread_worker = _thread_worker

    bubbles._compute_profile = _compute_profile
    bubbles._get_partition = _get_partition
    bubbles._get_bubble_seqs = _get_bubble_seqs

    # --- consensus: _contig_profile -> _flatten_profile -------------------------
    py_contig_profile = consensus._contig_profile
    py_flatten_profile = consensus._flatten_profile

    class FastConsensus(object):
        __slots__ = ("seq",)

        def __init__(self, seq):
            self.seq = seq

    def _contig_profile(alignment, platform):
        if not alignment:
            return py_contig_profile(alignment, platform)
        seq = C.consensus_sequence(read_ids(alignment), alignment[0].trg_len)
        if seq is None:
            return py_contig_profile(alignment, platform)
        return FastConsensus(seq), [a.err_rate for a in alignment]

    def _flatten_profile(profile):
        if isinstance(profile, FastConsensus):
            return profile.seq
        return py_flatten_profile(profile)

    consensus._contig_profile = _contig_profile
    consensus._flatten_profile = _flatten_profile

    _installed = True
    return True
