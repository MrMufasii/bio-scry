"""
Faster versions of Panaroo's hot Python functions. Panaroo's source stays as it is.

    import panaroo_fast; panaroo_fast.install()

Each replacement returns what the function it replaces returns; where it cannot
(input it does not handle), Panaroo's own function runs. What is replaced:

* find_missing.search_gff: Panaroo turns every contig into a numpy array of single
  characters and back into a string without changing it in between (the masking
  line is commented out upstream). That round trip is most of the "refinding
  genes" step, and 4 bytes of memory per base. Here the contig stays a string.
* networkx.shortest_path_length as clean_network.collapse_paralogs calls it
  (two nodes, no weights, a plain Graph): a breadth-first search in C over the
  graph's own adjacency dictionaries (panaroo_accel.bfs_distance). Only if
  panaroo_accel can be imported.
"""

_installed = False
_checked = {}


def install(check=False):
    """check=True: every replaced call also runs Panaroo's own function on a copy of
    the arguments and raises if the two results differ (report() prints the counts)."""
    global _installed
    if _installed:
        return True
    _installed = True
    import copy
    import panaroo.find_missing as find_missing

    find_missing._search_gff_panaroo = find_missing.search_gff
    if check:
        def search_gff_checked(*args, **kwargs):
            theirs = find_missing._search_gff_panaroo(*copy.deepcopy(args), **copy.deepcopy(kwargs))
            ours = search_gff(*args, **kwargs)
            if ours != theirs:
                raise AssertionError("panaroo_fast.search_gff differs from Panaroo's for " + str(args[2]))
            _checked["search_gff"] = _checked.get("search_gff", 0) + 1
            return ours
        find_missing.search_gff = search_gff_checked
    else:
        find_missing.search_gff = search_gff

    try:
        import panaroo_accel as C
    except ImportError:
        return False

    import networkx
    import panaroo.clean_network as clean_network

    nx_shortest_path_length = networkx.shortest_path_length

    def shortest_path_length(G, source=None, target=None, weight=None, method="dijkstra", **backend_kwargs):
        if type(G) is networkx.Graph and weight is None and source is not None and target is not None \
                and not backend_kwargs:
            d = C.bfs_distance(G._adj, source, target)
            if check:
                try:
                    theirs = nx_shortest_path_length(G, source, target)
                except networkx.NetworkXNoPath:
                    theirs = -1
                if d != theirs or type(d) is not type(theirs):
                    raise AssertionError(f"panaroo_accel.bfs_distance({source}, {target}) = {d}, networkx: {theirs}")
                key = "shortest_path_length" if d >= 0 else "shortest_path_length (no path)"
                _checked[key] = _checked.get(key, 0) + 1
            if d is not None:
                if d < 0:
                    raise networkx.NetworkXNoPath(f"No path between {source} and {target}.")
                return d
        return nx_shortest_path_length(G, source, target, weight, method, **backend_kwargs)

    class _Networkx:
        """networkx as clean_network sees it: shortest_path_length swapped, the rest as is."""

        def __getattr__(self, name):
            return getattr(networkx, name)

    proxy = _Networkx()
    proxy.shortest_path_length = shortest_path_length
    clean_network.nx = proxy
    return True


def report():
    """After a run with install(check=True): how many calls were compared."""
    import sys
    for name in sorted(_checked):
        print(f"panaroo_fast check: {name}: {_checked[name]} calls, all the same as Panaroo's", file=sys.stderr)


def search_gff(node_search_dict,
               conflicts,
               gff_handle_name,
               merged_nodes,
               search_radius=10000,
               prop_match=0.2,
               pairwise_id_thresh=0.95,
               merge_id_thresh=0.7,
               only_valid_genes=False,
               n_cpu=1):
    # Panaroo 1.8.1 find_missing.search_gff. Only the contigs differ: a contig is
    # kept as the string it is read as, where Panaroo holds np.array(list(seq)),
    # slices that and joins the slice (and, at the end, the whole array) back into
    # a string. Slicing a string gives the same characters as slicing the array
    # and joining. numpy drops NUL characters at the end of a string element, so
    # a sequence with a NUL in it goes to Panaroo's own function.
    import gffutils as gff
    from io import StringIO
    from Bio import SeqIO
    import panaroo.find_missing as find_missing
    from panaroo.find_missing import is_valid_gene, translate

    gff_handle = open(gff_handle_name, 'r')

    # sort sets to fix order
    conflicts = sorted(conflicts)
    for node in node_search_dict:
        node_search_dict[node] = sorted(node_search_dict[node])

    split = gff_handle.read().replace(',', '').split("##FASTA\n")
    node_locs = {}

    if len(split) != 2:
        raise NameError("File does not appear to be in GFF3 format!")

    # load fasta
    contigs = {}
    max_seq_len = 0
    with StringIO(split[1]) as temp_fasta:
        for record in SeqIO.parse(temp_fasta, 'fasta'):
            contigs[record.id] = str(record.seq)
            if '\x00' in contigs[record.id]:
                gff_handle.close()
                # (Panaroo's own: saved by install(); not installed, it is still in place)
                return getattr(find_missing, "_search_gff_panaroo", find_missing.search_gff)(
                    node_search_dict, conflicts, gff_handle_name, merged_nodes, search_radius,
                    prop_match, pairwise_id_thresh, merge_id_thresh, only_valid_genes, n_cpu)
            max_seq_len = max(max_seq_len, len(contigs[record.id]))

    # load gff annotation
    parsed_gff = gff.create_db("\n".join(
        [l for l in split[0].splitlines() if '##sequence-region' not in l]),
                               dbfn=":memory:",
                               force=True,
                               keep_order=True,
                               from_string=True,
                               merge_strategy="create_unique")

    # mask regions that already have genes and convert back to string
    seen = set()
    for node, geneid in conflicts:
        gene = parsed_gff[geneid]
        start = min(gene.start, gene.end)
        end = max(gene.start, gene.end)

        if node in merged_nodes:
            db_seq = contigs[gene[0]][max(0, (start -
                                              search_radius)):(end +
                                                               search_radius)]

            hit, loc = find_missing.search_dna(db_seq,
                                               merged_nodes[node],
                                               prop_match=(end - start) /
                                               float(len(merged_nodes[node])),
                                               pairwise_id_thresh=merge_id_thresh,
                                               refind=False)

            # update location
            loc[0] = loc[0] + max(0, (start - search_radius))
            loc[1] = loc[1] + max(0, (start - search_radius))
            node_locs[node] = [gene[0], loc]
        else:
            node_locs[node] = [gene[0], [start - 1, end]]

    for node, geneid in conflicts:
        gene = parsed_gff[geneid]
        start = min(gene.start, gene.end)
        end = max(gene.start, gene.end)

        if (gene[0], start - 1, end) in seen:
            print(geneid, gene[0], start - 1, end, gene)
            raise NameError("Duplicate entry!!!")
        seen.add((gene[0], start - 1, end))

    # search for matches
    hits = []
    for node in node_search_dict:
        best_hit = ""
        best_loc = None
        for search in node_search_dict[node]:
            gene = parsed_gff[search[1]]
            start = min(gene.start, gene.end)
            end = max(gene.start, gene.end)
            db_seq = contigs[gene[0]][max(0, (start -
                                              search_radius)):(end +
                                                               search_radius)]

            hit, loc = find_missing.search_dna(db_seq,
                                               search[0],
                                               prop_match,
                                               pairwise_id_thresh,
                                               refind=True)
            # update location
            loc[0] = loc[0] + max(0, (start - search_radius))
            loc[1] = loc[1] + max(0, (start - search_radius))

            if len(hit) > len(best_hit):
                best_hit = hit
                best_loc = [gene[0], loc]

        if only_valid_genes:
            if not is_valid_gene(hit, translate(search[0])):
                continue

        hits.append((node, best_hit))
        if (best_loc is not None) and (best_hit != ""):
            node_locs[node] = best_loc

    gff_handle.close()

    return [hits, node_locs, max_seq_len]
