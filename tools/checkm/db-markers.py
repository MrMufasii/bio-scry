"""List the HMM accessions CheckM 1.2 can search for, so that only those models of
checkm.hmm (1.3 GB, all of Pfam 27 and TIGRFAMs 14) need to be packaged.

CheckM's searches use the markers of a marker set plus every Pfam model in the
same clans (MarkerGeneFinder._groupBinsByHmms: markerGenes | genesInSameClan).
Marker sets come from taxon_marker_sets.tsv (taxonomy_wf), selected_marker_sets.tsv
and the per-node marker sets of genome_tree.metadata.tsv (lineage_wf), so every
accession named in those files is kept, with its clan mates.

Usage: python db-markers.py <checkm data dir>  > accessions.txt
"""
import os
import re
import sys

data = sys.argv[1]
ACC = re.compile(r"\b(PF\d{5}\.\d+|TIGR\d{5})\b")

markers = set()
for rel in ("taxon_marker_sets.tsv", "selected_marker_sets.tsv",
            "genome_tree/genome_tree.metadata.tsv"):
    with open(os.path.join(data, rel)) as f:
        for line in f:
            markers.update(ACC.findall(line))

# Pfam clans, parsed as checkm/util/pfam.py does (#=GF AC, #=GF CL)
pfam_to_clan, clan_genes = {}, {}
acc = None
with open(os.path.join(data, "pfam", "Pfam-A.hmm.dat")) as f:
    for line in f:
        if line.startswith("#=GF AC"):
            acc = line.split()[2]
        elif line.startswith("#=GF CL"):
            clan = line.split()[2]
            pfam_to_clan[acc] = clan
            clan_genes.setdefault(clan, set()).add(acc)

keep = set(markers)
for m in markers:
    clan = pfam_to_clan.get(m)
    if clan:
        keep |= clan_genes[clan]

sys.stderr.write(f"{len(markers)} marker accessions, {len(keep)} with clan mates\n")
for a in sorted(keep):
    print(a)
