#!/usr/bin/env python3
"""What reads of the original genome show against the reference with planted differences.

MG1655-mut.fasta is MG1655 with the differences of MG1655-mut.truth.tsv planted
(position in the original, type, original base(s), new base(s); a deletion removes
the bases after the base at its position). Reads of the original strain mapped to
the mutated reference show the reverse of each: this writes them as a VCF in the
coordinates of the mutated reference.

usage: truth-on-mut.py original.fa mutated.fa truth.tsv > expected.vcf
       truth-on-mut.py --lift original.fa mutated.fa truth.tsv < "chrom pos ref alt" (original coordinates)
           > the same rows in the coordinates of the mutated reference (rows on a planted site are dropped)
"""
import bisect
import sys


def fasta(path):
    name, seq = None, []
    for line in open(path):
        if line.startswith(">"):
            name = name or line[1:].split()[0]
        else:
            seq.append(line.strip())
    return name, "".join(seq).upper()


lift = sys.argv[1] == "--lift"
args = sys.argv[2:] if lift else sys.argv[1:]
(_, orig), (mut_name, mut) = fasta(args[0]), fasta(args[1])
records, shifts, off = [], [], 0   # shifts: (original position of the event, first position after it, offset from there on)
for line in open(args[2]):
    if line.startswith("#") or not line.strip():
        continue
    p, kind, r, a = line.split()
    p = int(p)
    q = p + off
    if kind == "snp":
        assert orig[p - 1] == r and mut[q - 1] == a, line
        records.append((q, kind, a, r))
        shifts.append((p, p + 1, off))
    elif kind == "ins":
        assert mut[q - 1:q - 1 + len(a)] == a, line
        records.append((q, kind, a, r))
        off += len(a) - 1
        shifts.append((p, p + 1, off))
    else:
        for n in range(1, 50):
            if orig[p + n:p + n + 60] == mut[q:q + 60]:
                break
        else:
            raise SystemExit("deletion at %d not found" % p)
        records.append((q, kind, mut[q - 1], orig[p - 1:p + n]))
        off -= n
        shifts.append((p, p + n + 1, off))
assert off == len(mut) - len(orig)

if not lift:
    print("##fileformat=VCFv4.2\n##contig=<ID=%s,length=%d>" % (mut_name, len(mut)))
    print("#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO")
    for q, kind, ref, alt in records:
        print("\t".join([mut_name, str(q), kind, ref, alt, ".", ".", "."]))
else:
    starts = [s[0] for s in shifts]
    for line in sys.stdin:
        chrom, pos, ref, alt = line.split()
        pos = int(pos)
        i = bisect.bisect_right(starts, pos + len(ref) - 1) - 1
        o = 0
        if i >= 0:
            first, after, o = shifts[i]
            if pos + len(ref) - 1 >= first and pos < after:
                continue   # on a planted site
        print("\t".join([mut_name, str(pos + o), ref, alt]))
