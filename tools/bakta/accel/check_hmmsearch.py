"""
Check bakta_fast.split_hmmsearch against one pyhmmer.hmmsearch call, as Bakta
makes them: AntiFam on CDS proteins, Pfam on hypothetical proteins (gathering
cutoffs). Compares the tblout and domtblout bytes (without headers) and the hit
attributes Bakta reads, for several job counts. Prints times.

    python check_hmmsearch.py <bakta db dir> <genome.faa> <genome.hypotheticals.faa>

Natively the jobs run in a process pool; in Pyodide (tools/bakta/pyodide-node.mjs
--script) they run inline through biobridge, in the browser in helper Pythons.
"""
import io
import sys
import time

import pyhmmer
from pyhmmer.easel import Alphabet, TextSequence, TextSequenceBlock

import bakta_fast

alpha = Alphabet.amino()


def read_faa(path):
    seqs = []
    for line in open(path):
        line = line.strip()
        if line.startswith(">"):
            seqs.append([line[1:].split()[0], ""])
        elif line:
            seqs[-1][1] += line
    block = TextSequenceBlock(TextSequence(sequence=s, name=n.encode()) for n, s in seqs)
    return block.digitize(alpha)


def run(hmm_db, proteins):
    t = time.time()
    tbl, dom, attrs = io.BytesIO(), io.BytesIO(), []
    with pyhmmer.plan7.HMMFile(hmm_db, alphabet=alpha) as fh:
        for hits in pyhmmer.hmmsearch(fh, proteins, bit_cutoffs="gathering", cpus=1):
            hits.write(tbl, format="targets", header=False)
            hits.write(dom, format="domains", header=False)
            for hit in hits:
                a = hit.best_domain.alignment
                attrs.append((hit.name, hit.evalue, hit.score, a.hmm_accession, a.hmm_name, a.hmm_from,
                              a.hmm_to, len(a.hmm_sequence), a.target_from, a.target_to))
    return (tbl.getvalue(), dom.getvalue(), attrs), time.time() - t


def main():
    db, faa, hypo_faa = sys.argv[1:4]
    searches = [("antifam", db + "/antifam", read_faa(faa)), ("pfam", db + "/pfam", read_faa(hypo_faa))]
    ref = {name: run(path, prot) for name, path, prot in searches}
    ok = True
    original = pyhmmer.hmmsearch
    for njobs in (8, 3):
        bakta_fast._original_hmmsearch = None
        pyhmmer.hmmsearch = original
        assert bakta_fast.split_hmmsearch(njobs)
        for name, path, prot in searches:
            got, t = run(path, prot)
            same = got == ref[name][0]
            ok = ok and same
            print("%-8s %d jobs: %s (%d hits; %.2f s, one search %.2f s)" % (
                name, njobs, "identical" if same else "DIFFERENT", len(got[2]), t, ref[name][1]), flush=True)
    return ok


if __name__ == "__main__":
    sys.exit(0 if main() else 1)
