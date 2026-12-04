"""Compare two Bakta output directories file by file, apart from what legitimately
changes between runs: the run date and time, the run duration, log lines, and the
SVG plot's generated ids. Everything else must be identical, including every
score and E-value in genome.json (compared as parsed JSON, so a last-bit float
difference counts).

    python compare-outputs.py [--no-plot] <dir A> <dir B> [prefix]   (exit 1 on any difference)

--no-plot skips genome.png/genome.svg: native (Apple libm) and Pyodide (musl) sin/cos
differ in the last bit for a few % of angles, so the plot geometry differs slightly.

genome.png is compared by decoded pixels (needs matplotlib, as in Bakta's venv), so
PNG metadata does not count. genome.log is skipped (timestamps, paths, timings).
"""
import json
import os
import re
import sys

# Lines that carry the run date/time in the text outputs.
DATE_LINES = re.compile(
    r"^(#\s*(Annotated|Date)|(CC)?\s*Annotation Date\s*::|LOCUS\s|ID\s|DT\s|##date|#Date)"
)


def norm_text(path):
    with open(path, encoding="utf-8", errors="replace") as fh:
        lines = fh.read().splitlines()
    out = []
    for line in lines:
        if DATE_LINES.match(line):
            # Keep the line minus any date-like tokens, so other changes still show.
            line = re.sub(r"\d{1,4}[-/.]\w{2,3}[-/.]\d{2,4}(,?\s*\d\d:\d\d(:\d\d)?)?", "<date>", line)
        out.append(line)
    return out


def norm_json(path):
    with open(path) as fh:
        data = json.load(fh)
    data.pop("run", None)  # start, end, duration
    return data


def norm_svg(path):
    """matplotlib's SVG: drop the date metadata; renumber ids (random per run) in
    order of first appearance."""
    with open(path) as fh:
        text = fh.read()
    text = re.sub(r"<dc:date>.*?</dc:date>", "<dc:date/>", text, flags=re.S)
    ids = {}
    for m in re.finditer(r'\bid="([^"]+)"', text):
        ids.setdefault(m.group(1), "id%d" % len(ids))
    if ids:
        pat = re.compile(r"(?<![\w-])(" + "|".join(map(re.escape, sorted(ids, key=len, reverse=True))) + r")(?![\w-])")
        text = pat.sub(lambda m: ids[m.group(1)], text)
    return text.splitlines()


def png_pixels(path):
    import matplotlib.image
    return matplotlib.image.imread(path)


def first_json_diff(a, b, where="$"):
    if type(a) is not type(b):
        return "%s: %r != %r" % (where, a, b)
    if isinstance(a, dict):
        for k in sorted(set(a) | set(b)):
            if k not in a or k not in b:
                return "%s.%s: only in %s" % (where, k, "A" if k in a else "B")
            d = first_json_diff(a[k], b[k], "%s.%s" % (where, k))
            if d:
                return d
    elif isinstance(a, list):
        if len(a) != len(b):
            return "%s: length %d != %d" % (where, len(a), len(b))
        for i, (x, y) in enumerate(zip(a, b)):
            d = first_json_diff(x, y, "%s[%d]" % (where, i))
            if d:
                return d
    elif a != b:
        return "%s: %r != %r" % (where, a, b)
    return None


def count_json_diffs(a, b):
    if isinstance(a, dict) and isinstance(b, dict) and set(a) == set(b):
        return sum(count_json_diffs(a[k], b[k]) for k in a)
    if isinstance(a, list) and isinstance(b, list) and len(a) == len(b):
        return sum(count_json_diffs(x, y) for x, y in zip(a, b))
    return int(a != b or type(a) is not type(b))


def main():
    args = sys.argv[1:]
    no_plot = "--no-plot" in args
    args = [a for a in args if a != "--no-plot"]
    if len(args) < 2:
        sys.exit(__doc__)
    da, db = args[:2]
    prefix = args[2] if len(args) > 2 else "genome"
    names = sorted(set(os.listdir(da)) | set(os.listdir(db)))
    bad = 0
    for name in names:
        if not name.startswith(prefix + ".") or name.endswith(".log"):
            continue
        if no_plot and name.endswith((".png", ".svg")):
            print("[compare] %s skipped (--no-plot)" % name)
            continue
        a, b = os.path.join(da, name), os.path.join(db, name)
        if not (os.path.exists(a) and os.path.exists(b)):
            print("[compare] %s only in %s" % (name, da if os.path.exists(a) else db))
            bad += 1
            continue
        detail = None
        if name.endswith(".json"):
            ja, jb = norm_json(a), norm_json(b)
            if ja != jb:
                detail = "%d values differ, first: %s" % (count_json_diffs(ja, jb), first_json_diff(ja, jb))
        elif name.endswith(".png"):
            pa, pb = png_pixels(a), png_pixels(b)
            if pa.shape != pb.shape or (pa != pb).any():
                detail = "pixels differ" if pa.shape == pb.shape else "size %s != %s" % (pa.shape, pb.shape)
        else:
            la, lb = (norm_svg(a), norm_svg(b)) if name.endswith(".svg") else (norm_text(a), norm_text(b))
            if la != lb:
                n = sum(x != y for x, y in zip(la, lb)) + abs(len(la) - len(lb))
                i = next((i for i, (x, y) in enumerate(zip(la, lb)) if x != y), min(len(la), len(lb)))
                detail = "%d lines differ, first at line %d:\n  < %s\n  > %s" % (
                    n, i + 1, la[i][:160] if i < len(la) else "", lb[i][:160] if i < len(lb) else "")
        if detail:
            bad += 1
            print("[compare] %s DIFFERS: %s" % (name, detail))
        else:
            print("[compare] %s identical" % name)
    sys.exit(1 if bad else 0)


if __name__ == "__main__":
    main()
