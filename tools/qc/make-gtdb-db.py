#!/usr/bin/env python3
"""
Convert a sourmash LCA database (JSON, e.g. gtdb-rs214-reps.k31.lca.json.gz) into
the compact file fracgather reads (.fgdb): every genome's FracMinHash sketch, name
and GTDB lineage. The hashes are exactly the database's; only the container
changes (a 742 MB JSON that Python needs ~10 GB of memory to load becomes a
~250 MB file read in one streaming pass).

Format (little-endian):
  "FGDB" u8 version=1, 3 zero bytes
  u32 ksize, u32 n_sigs, u64 scaled, u64 max_hash, u32 n_lineages
  n_lineages x (u32 len, utf-8 "d__...;p__...;...;s__...")
  n_sigs x (u32 lineage id or 0xffffffff, u32 name len, name,
            u32 n_hashes, u32 n_bytes, hashes sorted ascending as LEB128
            varints of the difference to the previous hash, the first from 0)
Signatures are stored in the database's own index order (idx 0, 1, ...).

Usage: make-gtdb-db.py in.lca.json.gz out.fgdb
"""
import gzip
import json
import re
import struct
import sys
from array import array


def varints(hashes):
    out = bytearray()
    prev = 0
    for h in hashes:
        d = h - prev
        prev = h
        while d >= 0x80:
            out.append((d & 0x7F) | 0x80)
            d >>= 7
        out.append(d)
    return bytes(out)


def main(src, dst):
    with gzip.open(src, "rb") as f:
        text = f.read()
    head = json.loads(text[: text.index(b', "lid_to_lineage": ')] + b"}")
    assert head["type"] == "sourmash_lca" and head["moltype"] == "DNA", head
    # the top-level values, parsed where they start (raw_decode stops at the end of
    # one); the big hash index is scanned with a regular expression instead
    dec = json.JSONDecoder()
    keys = ("lid_to_lineage", "hashval_to_idx", "ident_to_name", "ident_to_idx", "idx_to_lid")
    starts = {k: text.index(f'"{k}": '.encode()) + len(k) + 4 for k in keys}
    small, spans = {}, {}
    for k in keys:
        a = starts[k]
        b = min([v for v in starts.values() if v > a], default=len(text))
        if k == "hashval_to_idx":
            spans[k] = (a, b)
        else:
            small[k] = dec.raw_decode(text[a:b].decode())[0]
    lid_to_lineage = small["lid_to_lineage"]
    ident_to_name = small["ident_to_name"]
    ident_to_idx = small["ident_to_idx"]
    idx_to_lid = small["idx_to_lid"]
    n = max(ident_to_idx.values()) + 1
    idx_to_ident = {v: k for k, v in ident_to_idx.items()}
    assert len(idx_to_ident) == n

    lids = sorted(int(k) for k in lid_to_lineage)
    lid_index = {lid: i for i, lid in enumerate(lids)}
    lineages = [";".join(p[1] for p in lid_to_lineage[str(lid)]) for lid in lids]

    hashes = [array("Q") for _ in range(n)]
    a, b = spans["hashval_to_idx"]
    pat = re.compile(rb'"(\d+)": \[([\d, ]+)\]')
    count = 0
    for m in pat.finditer(text, a, b):
        h = int(m.group(1))
        for idx in m.group(2).split(b", "):
            hashes[int(idx)].append(h)
        count += 1
    print(f"{count:,} distinct hashes, {sum(len(x) for x in hashes):,} genome-hash pairs, {n:,} genomes",
          file=sys.stderr)
    del text

    scaled = head["scaled"]
    max_hash = int(round(18446744073709551615 / scaled, 0))
    with open(dst, "wb") as out:
        out.write(b"FGDB\x01\x00\x00\x00")
        out.write(struct.pack("<IIQQI", head["ksize"], n, scaled, max_hash, len(lineages)))
        for s in lineages:
            e = s.encode()
            out.write(struct.pack("<I", len(e)) + e)
        for idx in range(n):
            ident = idx_to_ident[idx]
            lid = idx_to_lid.get(str(idx))
            name = ident_to_name.get(ident, ident).encode()
            hs = sorted(hashes[idx])
            body = varints(hs)
            out.write(struct.pack("<II", lid_index[lid] if lid is not None else 0xFFFFFFFF, len(name)) + name)
            out.write(struct.pack("<II", len(hs), len(body)) + body)
            hashes[idx] = None


if __name__ == "__main__":
    main(*sys.argv[1:3])
