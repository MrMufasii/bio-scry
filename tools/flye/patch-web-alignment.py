"""Browser build only: Flye's read alignment with less memory, same output.

Usage: python3 tools/flye/patch-web-alignment.py <flye source>/flye/polishing/alignment.py

1. Stream "minimap2 | samtools view | samtools sort" again, as upstream Flye does.
   The Windows port splits it (an anonymous pipe breaks htslib's reader on
   native Windows) and keeps an uncompressed BAM of every alignment for sort to
   read: several GB on a large read set, which in the browser is memory. The
   browser's pipes (biobridge, tools.js: runDriverPipeline) have no such problem,
   and sort reads the same records from the pipe as from the file.
2. Smaller batches: minimap2 -K 1G holds a gigabase of reads and all their
   alignments at once, and samtools sort -m 1G x 4 threads up to 4 GB of records;
   on an ordinary 16 GB computer that is the run swapping. -K only sets how many reads are
   mapped per batch (each read is mapped on its own, output in input order) and
   -m when sort spills sorted runs to temporary files (merged stably, so ties keep
   their input order): neither changes the output (checked byte for byte:
   tools/flye/check-batch-sizes.sh).
"""
import sys

path = sys.argv[1]
src = open(path).read()


def swap(old, new):
    global src
    if src.count(old) != 1:
        sys.exit(f"{path}: expected exactly one of:\n{old}")
    src = src.replace(old, new)


swap('''    SORT_MEM = "4G" if os.path.getsize(reference_file) > 100 * 1024 * 1024 else "1G"
    BATCH = "5G" if os.path.getsize(reference_file) > 100 * 1024 * 1024 else "1G"''',
     '''    SORT_MEM = "256M"  # (browser: see tools/flye/patch-web-alignment.py)
    BATCH = "250M"''')

swap('''    view_cmd = [SAMTOOLS_BIN, "view", "-T", reference_file, "-u", "-o", unsorted_bam, "-"]
    sort_cmd = [SAMTOOLS_BIN, "sort", "-T", tmp_prefix, "-O", "bam",
                "-@", SORT_THREADS, "-l", "1", "-m", SORT_MEM, "-o", out_file, unsorted_bam]''',
     '''    view_cmd = [SAMTOOLS_BIN, "view", "-T", reference_file, "-u", "-"]
    sort_cmd = [SAMTOOLS_BIN, "sort", "-T", tmp_prefix, "-O", "bam",
                "-@", SORT_THREADS, "-l", "1", "-m", SORT_MEM, "-o", out_file, "-"]''')

swap('''            p_view = subprocess.Popen(view_cmd, stdin=p_mini.stdout, stderr=stderr_fp)
            p_mini.stdout.close()
            p_view.communicate()
            p_mini.wait()
            for tool_name, proc in (("minimap2", p_mini), ("samtools view", p_view)):''',
     '''            p_view = subprocess.Popen(view_cmd, stdin=p_mini.stdout,
                                      stdout=subprocess.PIPE, stderr=stderr_fp)
            p_mini.stdout.close()
            p_sort = subprocess.Popen(sort_cmd, stdin=p_view.stdout, stderr=stderr_fp)
            p_view.stdout.close()
            p_sort.communicate()
            p_view.wait()
            p_mini.wait()
            for tool_name, proc in (("minimap2", p_mini), ("samtools view", p_view),
                                    ("samtools sort", p_sort)):''')

swap('''            subprocess.check_call(sort_cmd, stderr=stderr_fp)
''', '')

open(path, "w").write(src)
print("patched", path)
