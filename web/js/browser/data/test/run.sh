#!/usr/bin/env bash
#
# Tests of the genome browser's data layer (web/js/browser/data), under plain Node:
#
#   bgzf.test.mjs       the JavaScript inflater against zlib; the BGZF block reader
#   bam.test.mjs        reads(), pileup(), coverage() and the index built in
#                       JavaScript against the native samtools, on real Illumina and
#                       nanopore BAMs; long CIGARs (CG tag), unsorted input, CRAM
#   vcf.test.mjs        Snippy's VCFs and bcftools call output against bcftools
#   features.test.mjs   Bakta's GFF3 and GenBank, BED files, RefSeq-style GFF3
#   reference.test.mjs  sequence reads against samtools faidx
#
# The real files and the native samtools/bcftools come from the build cache
# ($BUILD_ROOT, default ~/.cache/bioinfo-universal: outputs of the Snippy, Bakta and
# reference-assembly test runs, tools in native/snippy-tools); a test whose file is
# missing is skipped and says so.
#
# Usage: web/js/browser/data/test/run.sh [bench]     (bench: timings, bench.mjs)
set -euo pipefail
T="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ "${1:-}" = bench ]; then exec node "$T/bench.mjs" "${@:2}"; fi
status=0
for t in bgzf bam vcf features reference; do
  node "$T/$t.test.mjs" || status=1
done
exit $status
