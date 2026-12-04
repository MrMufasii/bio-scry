"""Rebuild the sORF set Bakta sends to AntiFam (extract + overlap filter) from a
finished Bakta run's JSON. Usage: python mksorf.py run.json out.faa"""
import json
import sys

import bakta.config as cfg
cfg.translation_table = 11
cfg.threads = 8
from bakta.features import s_orf  # noqa: E402


def main():
    j = json.load(open(sys.argv[1]))
    data = {'sequences': j['sequences'],
            'features': [f for f in j['features'] if f['type'] in ('cds', 'rRNA', 'tRNA', 'crispr')]}
    orfs = s_orf.extract(data)
    kept, disc = s_orf.overlap_filter(data, orfs)
    print('extracted', len(orfs), 'kept', len(kept), 'discarded', len(disc), file=sys.stderr)
    with open(sys.argv[2], 'w') as o:
        for i, x in enumerate(kept):
            o.write(f">sorf{i}\n{x['aa']}\n")


if __name__ == '__main__':
    main()
