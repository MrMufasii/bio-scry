"""
Swap Bakta's slowest pure-Python loops for C (bakta_accel) or for faster
standard-library calls, with exactly the same results. Bakta's source is
unchanged; this patches its modules at run time:

    import bakta_fast; bakta_fast.install()   # before bakta.main.main()

* s_orf.extract: the six-frame translation of each sequence (Biopython's
  _translate_str, one dict lookup per codon) -> bakta_accel.translate, with a
  64-codon table taken from Biopython itself. Frames with a character other
  than A/C/G/T are translated by Biopython as before.
* s_orf.overlap_filter: filter_sorf's sORF x CDS loop -> bakta_accel.sorf_overlaps,
  in this process (no process pool needed). Same discarded set, same order of
  the returned lists.
* io.json.write_json: json.dump(indent=4) -> fp.write(json.dumps(indent=4)).
  The text is the same; dumps uses the C encoder (Python >= 3.14 also with indent),
  dump always runs the pure-Python one.

split_hmmsearch(n) (separate, opt-in; used in the browser): every
pyhmmer.hmmsearch over an HMM file (AntiFam on CDSs and sORFs, Pfam on
hypotheticals, user HMMs) runs as n jobs through concurrent.futures'
ProcessPoolExecutor (in the browser: biobridge's helper Pythons). Job j searches
HMMs j, j+n, j+2n, ... of the same file against the same sequences; the TopHits
come back in HMM order. Each HMM's search is independent of the others (a
pipeline is cleared after each query; Z and domZ default to the number of target
sequences and that query's own significant hits), so the results are those of
the single-threaded run.

When bakta_accel cannot be imported, or a C function returns None (input it does
not handle), Bakta's own code runs. install() returns False if bakta_accel is
missing.
"""

_installed = False


def install():
    global _installed
    if _installed:
        return True
    try:
        import bakta_accel as C
    except ImportError:
        return False

    import json as _json
    import types
    from collections import OrderedDict

    from Bio.Seq import Seq

    import bakta.config as cfg
    import bakta.constants as bc
    import bakta.features.orf as orf
    import bakta.features.s_orf as s_orf
    import bakta.io.json as bakta_json
    import bakta.so as so
    import bakta.utils as bu

    # --- s_orf.extract ------------------------------------------------------------
    codons = "".join(a + b + c for a in "ACGT" for b in "ACGT" for c in "ACGT")
    luts = {}

    def translate(seq_frame):
        table = cfg.translation_table
        lut = luts.get(table)
        if lut is None:
            lut = str(Seq(codons).translate(table=table, stop_symbol='*', to_stop=False, cds=False))
            lut = luts[table] = lut.encode("ascii") if len(lut) == 64 and lut.isascii() else b""
        r = C.translate(str(seq_frame), lut) if len(lut) == 64 else None
        if r is None:
            r = str(seq_frame.translate(table=table, stop_symbol='*', to_stop=False, cds=False))
        return r

    log = s_orf.log

    def extract(data: dict):
        """Predict open reading frames in mem via BioPython."""
        # Bakta 1.12.0 s_orf.extract; only the translation call differs.
        orfs = []
        for seq in data['sequences']:
            nt_seq = Seq(seq['nt'])
            for strand, strand_nt_seq in [(bc.STRAND_FORWARD, nt_seq), (bc.STRAND_REVERSE, nt_seq.reverse_complement())]:  # strands +/-
                for frame in range(3):  # frames 1/2/3 -> 0, 1, 2
                    seq_frame = strand_nt_seq[frame:]

                    # remove non-triplet tail nucleotides
                    residue = len(seq_frame) % 3
                    if(residue != 0):
                        seq_frame = seq_frame[:-residue]

                    aa_seq = translate(seq_frame)
                    aa_start = aa_seq.find('M')
                    aa_end = aa_seq.find('*', aa_start)
                    while aa_start > -1 and aa_end > -1:
                        orf_length = aa_end - aa_start
                        if(orf_length >= bc.MIN_SORF_LENGTH and orf_length < bc.MAX_SORF_LENGTH):  # get all CDS starts (M)
                            aa = aa_seq[aa_start:aa_end]
                            (aa_digest, aa_hexdigest) = bu.calc_aa_hash(aa)
                            if(strand == bc.STRAND_FORWARD):
                                dna_start = aa_start * 3 + frame + 1  # +1: 0 based idx to 1 based
                                dna_stop = aa_end * 3 + 2 + frame + 1
                            else:
                                dna_start = len(strand_nt_seq) - frame - (aa_end + 1) * 3 + 1
                                dna_stop = len(strand_nt_seq) - frame - aa_start * 3

                            sorf = OrderedDict()
                            sorf['type'] = bc.FEATURE_SORF
                            sorf['sequence'] = seq['id']
                            sorf['start'] = dna_start
                            sorf['stop'] = dna_stop
                            sorf['strand'] = strand
                            sorf['gene'] = None
                            sorf['product'] = None
                            sorf['frame'] = frame + 1
                            sorf['db_xrefs'] = [so.SO_SORF.id]
                            sorf['aa'] = aa
                            sorf['aa_digest'] = aa_digest
                            sorf['aa_hexdigest'] = aa_hexdigest

                            nt = bu.extract_feature_sequence(sorf, seq)  # extract nt sequences
                            sorf['nt'] = nt

                            orfs.append(sorf)
                            log.debug(
                                'seq=%s, start=%i, stop=%i, strand=%s, frame=%i, aa-length=%i, aa=%s, nt=[%s..%s]',
                                seq['id'], sorf['start'], sorf['stop'], strand, frame, len(aa), aa, nt[:10], nt[-10:]
                            )
                        aa_start = aa_seq.find('M', aa_start + 1)
                        if(aa_start > aa_end):
                            aa_end = aa_seq.find('*', aa_start)

        log.info('predicted=%i', len(orfs))
        return orfs

    # --- s_orf.overlap_filter ----------------------------------------------------------
    py_overlap_filter = s_orf.overlap_filter

    def discarded_keys(sorfs, cdss, r_rnas, t_rnas, crispr_arrays):
        """Keys filter_sorf would return (as a set), or None to run filter_sorf."""
        try:
            idx = C.sorf_overlaps(
                [(s['start'], s['stop'], s['frame']) for s in sorfs],
                [(c['start'], c['stop'], c['frame']) for c in cdss],
                [(f['start'], f['stop']) for f in (*r_rnas, *t_rnas, *crispr_arrays)])
        except KeyError:
            return None  # filter_sorf raises (or not) on its own terms
        if idx is None:
            return None
        return {orf.get_orf_key(sorfs[i]) for i in idx}

    def overlap_filter(data: dict, orfs_raw):
        """Filter in-mem ORFs by overlapping CDSs."""
        # Bakta 1.12.0 s_orf.overlap_filter, filter_sorf in C, no process pool.
        t_rnas_per_sequence = {seq['id']: [] for seq in data['sequences']}
        for t_rna in [feat for feat in data['features'] if feat['type'] == bc.FEATURE_T_RNA]:
            t_rnas_per_sequence[t_rna['sequence']].append(t_rna)
        for tm_rna in [feat for feat in data['features'] if feat['type'] == bc.FEATURE_TM_RNA]:
            t_rnas_per_sequence[tm_rna['sequence']].append(tm_rna)
        r_rna_per_sequence = {seq['id']: [] for seq in data['sequences']}
        for r_rna in [feat for feat in data['features'] if feat['type'] == bc.FEATURE_R_RNA]:
            r_rna_per_sequence[r_rna['sequence']].append(r_rna)
        crispr_arrays_per_sequence = {seq['id']: [] for seq in data['sequences']}
        for crispr_array in [feat for feat in data['features'] if feat['type'] == bc.FEATURE_CRISPR]:
            crispr_arrays_per_sequence[crispr_array['sequence']].append(crispr_array)
        cdss_per_sequence = {seq['id']: [] for seq in data['sequences']}
        for cds in [feat for feat in data['features'] if feat['type'] == bc.FEATURE_CDS]:
            cdss_per_sequence[cds['sequence']].append(cds)
        sorfs_per_sequence = {seq['id']: [] for seq in data['sequences']}
        for sorf in orfs_raw:
            sorfs_per_sequence[sorf['sequence']].append(sorf)

        discarded_sorf_keys = set()
        for seq in data['sequences']:
            sid = seq['id']
            log.debug('filter: seq=%s, # sORFs=%i', sid, len(sorfs_per_sequence[sid]))
            args = (sorfs_per_sequence[sid], cdss_per_sequence[sid], r_rna_per_sequence[sid],
                    t_rnas_per_sequence[sid], crispr_arrays_per_sequence[sid])
            keys = discarded_keys(*args)
            if keys is None:
                keys = [k for k in s_orf.filter_sorf(*args) if k is not None]
            discarded_sorf_keys.update(keys)

        valid_sorfs = []
        discarded_sorfs = []
        for sorfs in sorfs_per_sequence.values():
            for sorf in sorfs:
                key = orf.get_orf_key(sorf)
                if(key in discarded_sorf_keys):
                    discarded_sorfs.append(sorf)
                else:
                    valid_sorfs.append(sorf)

        log.info('sORF filter: # valid=%i, # discarded=%i', len(valid_sorfs), len(discarded_sorfs))
        return valid_sorfs, discarded_sorfs

    s_orf.extract = extract
    s_orf.overlap_filter = overlap_filter

    # --- io.json: one json.dumps instead of json.dump -----------------------------------
    fast_json = types.ModuleType("json")
    fast_json.__dict__.update(_json.__dict__)

    def dump(obj, fp, **kw):
        fp.write(_json.dumps(obj, **kw))

    fast_json.dump = dump
    bakta_json.json = fast_json

    _installed = True
    return True


# --- pyhmmer.hmmsearch split by HMM across processes / helper Pythons ---------------

def _hmmsearch_stripe(path, job, njobs, sequences, options):
    """HMMs job, job+njobs, ... of the HMM file at path against sequences."""
    import itertools
    import pyhmmer
    with pyhmmer.plan7.HMMFile(path, alphabet=sequences.alphabet) as fh:
        hmms = itertools.islice(fh, job, None, njobs)
        search = _original_hmmsearch or pyhmmer.hmmsearch
        return list(search(hmms, sequences, cpus=1, **options))


_original_hmmsearch = None


def split_hmmsearch(njobs):
    """Run pyhmmer.hmmsearch over HMM files as njobs pool jobs (see above)."""
    global _original_hmmsearch
    import concurrent.futures as cf
    import pyhmmer
    from pyhmmer.easel import DigitalSequenceBlock
    from pyhmmer.plan7 import HMMFile
    if njobs <= 1 or _original_hmmsearch is not None:
        return False
    _original_hmmsearch = pyhmmer.hmmsearch

    def hmmsearch(queries, sequences, *, cpus=0, callback=None, **options):
        if not (type(queries) is HMMFile and type(sequences) is DigitalSequenceBlock
                and queries.name and callback is None and len(sequences) > 0
                and options.get("alphabet", sequences.alphabet) == sequences.alphabet):
            return _original_hmmsearch(queries, sequences, cpus=cpus, callback=callback, **options)
        try:
            with cf.ProcessPoolExecutor(max_workers=njobs) as pool:
                futures = [pool.submit(_hmmsearch_stripe, queries.name, j, njobs, sequences, options)
                           for j in range(njobs)]
                parts = [f.result() for f in futures]
        except Exception as e:  # e.g. a helper without the database: search here
            import logging
            logging.getLogger("bakta_fast").warning("split hmmsearch failed (%s); one search", e)
            return _original_hmmsearch(queries, sequences, cpus=cpus, callback=callback, **options)
        merged = []
        for i in range(max(len(p) for p in parts)):
            for p in parts:
                if i < len(p):
                    merged.append(p[i])
        return iter(merged)

    pyhmmer.hmmsearch = hmmsearch
    return True
