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

    def _get_bubble_seqs(alignment, profile, partition, contig_id):
        if not isinstance(profile, FastProfile):
            return py_get_bubble_seqs(alignment, profile, partition, contig_id)
        if not partition or not alignment:
            return []
        ctg_len = alignment[0].trg_len
        ext_partition = [0] + partition + [ctg_len]
        branches = C.bubble_branches([(a.trg_start, a.trg_end, a.trg_seq, a.qry_seq) for a in alignment],
                                     ext_partition, fp.to_acgt)
        if branches is None:
            return py_get_bubble_seqs(alignment, profile.as_list(), partition, contig_id)
        ref = profile.ref
        out = []
        for i, (p_left, p_right) in enumerate(zip(ext_partition[:-1], ext_partition[1:])):
            b = bubbles.Bubble(contig_id, p_left)
            b.consensus = ref[p_left:p_right]
            b.branches = branches[i]
            out.append(b)
        return out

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
