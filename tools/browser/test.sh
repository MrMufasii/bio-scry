#!/usr/bin/env bash
#
# Tests of the genome browser's tools (web/js/browser), under Node:
#
#   seqtools.test.mjs   the sequence functions against known answers: translation of
#                       lambda cro and cI, lambda and pUC19 restriction maps against
#                       the published fragment sizes, motif search against regular
#                       expressions, ORFs, GC windows, in-silico PCR, the Primer3
#                       input and output (a live design with the native Primer3 when
#                       it is built), and whole-genome scans of E. coli K-12 with
#                       timings when MG1655.fasta is in the build cache
#   panel.test.mjs      the tool panel itself (browser-tools.js with the forms of
#                       tpl-browser) driven through every tool, with the Node
#                       WebAssembly builds of Primer3 and BLAST+ when they are built
#   verify-enzymes.mjs  the enzyme table against REBASE (with REBASE=1: downloads
#                       REBASE's bionet file, about 250 KB)
#
# Usage: [REBASE=1] tools/browser/test.sh
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
T="$HERE/../../web/js/browser/test"
node "$T/seqtools.test.mjs"
node "$T/panel.test.mjs" 2> /dev/null
if [ "${REBASE:-0}" = 1 ]; then node "$HERE/verify-enzymes.mjs"; fi
