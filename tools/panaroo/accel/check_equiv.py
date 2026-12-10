"""
panaroo_accel / panaroo_fast against the code they replace.

    PYTHONPATH=$BUILD_ROOT/native/panaroo-accel $BUILD_ROOT/panaroo-venv/bin/python check_equiv.py [file.gff3]

* bfs_distance against networkx.shortest_path_length on random graphs: connected,
  in pieces, with isolated nodes, source == target, nodes that are missing, nodes
  that are not ints (handed back to networkx).
* search_gff against Panaroo's on a GFF3 file (default: none), with searches made
  from the file's own genes, and once with a NUL in a sequence (Panaroo's own
  function has to run then).
A whole run that compares every call: PANAROO_FAST=check (panaroo_bridge.py).
"""
import copy
import random
import sys

import networkx as nx
import panaroo_accel as C
import panaroo_fast


def check_bfs():
    rnd = random.Random(7)
    n_path = n_nopath = n_none = 0
    for trial in range(300):
        n = rnd.randint(1, 60)
        G = nx.Graph()
        G.add_nodes_from(range(0, 3 * n, 3))
        nodes = list(G.nodes())
        for _ in range(rnd.randint(0, 2 * n)):
            a, b = rnd.choice(nodes), rnd.choice(nodes)
            G.add_edge(a, b, size=1)          # self loops too
        for _ in range(40):
            s, t = rnd.choice(nodes + [1]), rnd.choice(nodes + [2])
            d = C.bfs_distance(G._adj, s, t)
            try:
                theirs = nx.shortest_path_length(G, s, t)
            except nx.NetworkXNoPath:
                theirs = -1
            except nx.NodeNotFound:
                theirs = None
            assert d == theirs and type(d) is type(theirs), (trial, s, t, d, theirs)
            if d is None: n_none += 1
            elif d < 0: n_nopath += 1
            else: n_path += 1
    G = nx.Graph([("a", "b"), ("b", "c")])
    assert C.bfs_distance(G._adj, "a", "c") is None            # not ints: networkx's turn
    G = nx.Graph([(1, 2), (2, "x"), ("x", 3)])
    assert C.bfs_distance(G._adj, 1, 3) is None
    assert C.bfs_distance([], 1, 3) is None
    assert C.bfs_distance({1: [2], 2: [1]}, 1, 2) is None
    print(f"bfs_distance: {n_path} with a path, {n_nopath} without, {n_none} with a missing node: all as networkx")


def check_search_gff(gff_file):
    import os, tempfile
    import gffutils as gff
    import panaroo.find_missing as fm
    theirs_fn = fm.search_gff
    text = open(gff_file).read()
    head, fasta = text.replace(',', '').split("##FASTA\n")
    db = gff.create_db("\n".join(l for l in head.splitlines() if '##sequence-region' not in l),
                       dbfn=":memory:", force=True, keep_order=True, from_string=True, merge_strategy="create_unique")
    from Bio import SeqIO
    from io import StringIO
    contigs = {r.id: str(r.seq) for r in SeqIO.parse(StringIO(fasta), 'fasta')}
    cds = [f for f in db.all_features(featuretype="CDS")]
    rnd = random.Random(11)
    picks = rnd.sample(cds, min(60, len(cds)))
    conflicts = set((1000 + i, f.id) for i, f in enumerate(cds))
    merged, search = {}, {}
    for i, f in enumerate(picks):
        seq = contigs[f.seqid][f.start - 1:f.end]
        if i % 3 == 0:                        # a node merged at the protein level
            merged[1000 + cds.index(f)] = seq[:len(seq) // 2 * 2]
        nb = cds[(cds.index(f) + 1) % len(cds)]
        mut = list(seq)
        for _ in range(len(mut) // 50): mut[rnd.randrange(len(mut))] = rnd.choice("ACGT")
        search[5000 + i] = {("".join(mut), nb.id), (seq[10:-10] or seq, f.id)}
    for label, path in (("as it is", gff_file), ("with a NUL in a sequence", None)):
        if path is None:
            fd, path = tempfile.mkstemp(suffix=".gff3"); os.close(fd)
            k = text.index("##FASTA\n"); k = text.index("\n", text.index(">", k)) + 20
            open(path, "w").write(text[:k] + "\x00" + text[k + 1:])
        a = theirs_fn(copy.deepcopy(search), set(conflicts), path, dict(merged))
        b = panaroo_fast.search_gff(copy.deepcopy(search), set(conflicts), path, dict(merged))
        assert a == b, label
        nhit = sum(1 for _, h in a[0] if h)
        print(f"search_gff, {os.path.basename(gff_file)} {label}: {len(a[0])} searches ({nhit} found), "
              f"{len(a[1])} locations: the same")


check_bfs()
for f in sys.argv[1:]:
    check_search_gff(f)
print("ALL THE SAME")
