"""Make a small pplacer reference package from a large one, for quick tests: keep
every k-th sequence of the alignment and prune the tree to them (branch lengths of
merged edges are summed by DendroPy). The FastTree log (model, per-site rates) is
copied unchanged: pruning taxa does not change the sites.

Usage: python prune-refpkg.py <in.refpkg> <out.refpkg> <keep-every-k>
"""
import json
import os
import shutil
import sys

import dendropy

src, dst, k = sys.argv[1], sys.argv[2], int(sys.argv[3])
contents = json.load(open(os.path.join(src, "CONTENTS.json")))
files = contents["files"]
os.makedirs(dst, exist_ok=True)

names, seqs, cur = [], {}, None
for line in open(os.path.join(src, files["aln_fasta"])):
    if line.startswith(">"):
        cur = line[1:].split()[0]
        names.append(cur)
        seqs[cur] = []
    else:
        seqs[cur].append(line.strip())
keep = set(names[::k])

with open(os.path.join(dst, files["aln_fasta"]), "w") as out:
    for n in names:
        if n in keep:
            out.write(">%s\n%s\n" % (n, "".join(seqs[n])))

tree = dendropy.Tree.get(path=os.path.join(src, files["tree"]), schema="newick",
                         preserve_underscores=True)
tree.retain_taxa_with_labels(keep)
tree.write(path=os.path.join(dst, files["tree"]), schema="newick", suppress_rooting=True,
           suppress_internal_node_labels=True, unquoted_underscores=True)

for key in ("tree_stats", "phylo_model"):
    if key in files:
        shutil.copy(os.path.join(src, files[key]), os.path.join(dst, files[key]))
contents["md5"] = {}
json.dump(contents, open(os.path.join(dst, "CONTENTS.json"), "w"), indent=2)
print("kept %d of %d sequences" % (len(keep), len(names)))
