"""hmmsearch as Bakta calls it (pyhmmer, gathering cutoffs), timed; writes --tblout
and --domtblout rows without headers.

  python pyhmmer_search.py <hmmdb> <seqs.fa> <cpus> <out.tbl> [survivors.bin]

With survivors.bin (u32 nprof, u32 n, n (profile, sequence) pairs from the GPU
filter) each HMM is searched against its survivors only, with Z = all sequences.
"""
import sys
import time

import pyhmmer
from pyhmmer.easel import Alphabet, SequenceFile, DigitalSequenceBlock


def main():
    db, fa, cpus, out = sys.argv[1], sys.argv[2], int(sys.argv[3]), sys.argv[4]
    surv = sys.argv[5] if len(sys.argv) > 5 else None
    abc = Alphabet.amino()
    with SequenceFile(fa, digital=True, alphabet=abc) as f:
        seqs = f.read_block()
    t0 = time.perf_counter()
    results = []
    with pyhmmer.plan7.HMMFile(db) as hf:
        if surv is None:
            for hits in pyhmmer.hmmsearch(hf, seqs, bit_cutoffs='gathering', cpus=cpus):
                results.append(hits)
        else:
            import array
            a = array.array('I')
            with open(surv, 'rb') as fh:
                a.frombytes(fh.read())
            n = a[1]
            per = {}
            for j in range(n):
                per.setdefault(a[2 + 2 * j], []).append(a[3 + 2 * j])
            # one pipeline, cleared after each query (as pyhmmer's own workers do);
            # an HMM without survivors has no hits and is not searched
            pipeline = pyhmmer.plan7.Pipeline(abc, bit_cutoffs='gathering', Z=len(seqs))
            for p, hmm in enumerate(hf):
                idx = per.get(p)
                if not idx:
                    continue
                block = DigitalSequenceBlock(abc, [seqs[i] for i in idx])
                results.append(pipeline.search_hmm(hmm, block))
                pipeline.clear()
    t = time.perf_counter() - t0
    with open(out, 'wb') as fh, open(out + '.dom', 'wb') as fd:
        for hits in results:
            hits.write(fh, format='targets', header=False)
            hits.write(fd, format='domains', header=False)
    print(f'pyhmmer {pyhmmer.__version__}: {"survivors" if surv else "all pairs"}, cpus={cpus}, {t:.3f} s')


if __name__ == '__main__':
    main()
