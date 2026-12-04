"""
Cut ete3's taxa.sqlite (NCBI taxonomy, ~780 MB) down to what MOB-suite can look up.

MOB-suite's host-range prediction (mob_suite.utils.hostrange) only asks ete3 about
taxids from two tables: clusters.txt (column taxid) and
host_range_literature_plasmidDB.txt (host_taxid, reported_host_range_taxid). For
each it reads the lineage (species.track), the ranks and names of the lineage's
taxa, and the merged table for taxids NCBI has renamed. The subset keeps, with
the same schema:

  species   every taxon on those lineages
  merged    the rows for referenced taxids that NCBI merged into others
  synonym   synonyms of the kept taxa
  stats     unchanged (ete3 checks the format version)

A name looked up later (getTaxid) is only passed on as a dict, which MOB-suite's
getHeirarchy ignores, so names outside the subset cannot change any output.

Usage: subset-taxa.py <full taxa.sqlite> <out taxa.sqlite> <clusters.txt> <literature table>
"""
import csv
import os
import sqlite3
import sys

full, out, clusters, lit = sys.argv[1:5]


def taxids(path, columns):
    found = set()
    with open(path, newline="") as fh:
        for row in csv.DictReader(fh, delimiter="\t"):
            for c in columns:
                try:
                    found.add(int(row[c]))
                except (TypeError, ValueError):
                    pass
    return found


wanted = taxids(clusters, ["taxid"]) | taxids(lit, ["host_taxid", "reported_host_range_taxid"])

src = sqlite3.connect(full)
keep, merged_rows = set(), []
for t in sorted(wanted):
    row = src.execute("SELECT track FROM species WHERE taxid=?", (t,)).fetchone()
    if row is None:
        m = src.execute("SELECT taxid_old, taxid_new FROM merged WHERE taxid_old=?", (t,)).fetchone()
        if m is None:
            continue  # unknown to NCBI: ete3 fails the same way with the full database
        merged_rows.append(m)
        row = src.execute("SELECT track FROM species WHERE taxid=?", (m[1],)).fetchone()
        if row is None:
            continue
    keep.update(int(x) for x in row[0].split(","))

if os.path.exists(out):
    os.remove(out)
dst = sqlite3.connect(out)
schema = src.execute("SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY rowid").fetchall()
for kind, name, sql in schema:
    if kind == "table":
        dst.execute(sql)
ids = sorted(keep)


def copy(table, where_col, values):
    cols = [r[1] for r in src.execute(f"PRAGMA table_info({table})")]
    q = ",".join("?" * len(cols))
    for i in range(0, len(values), 500):
        chunk = values[i:i + 500]
        rows = src.execute(f"SELECT * FROM {table} WHERE {where_col} IN ({','.join('?' * len(chunk))}) "
                           f"ORDER BY rowid", chunk).fetchall()
        dst.executemany(f"INSERT INTO {table} VALUES ({q})", rows)


copy("species", "taxid", ids)
copy("synonym", "taxid", ids)
dst.executemany("INSERT INTO merged VALUES (?, ?)", merged_rows)
dst.executemany("INSERT INTO stats VALUES (?)", src.execute("SELECT * FROM stats").fetchall())
for kind, name, sql in schema:
    if kind == "index":
        dst.execute(sql)
dst.commit()
dst.execute("VACUUM")
dst.close()
print(f"taxa: {len(wanted)} referenced, {len(merged_rows)} merged, {len(keep)} kept; "
      f"{os.path.getsize(full) / 1e6:.0f} MB -> {os.path.getsize(out) / 1e6:.1f} MB")
