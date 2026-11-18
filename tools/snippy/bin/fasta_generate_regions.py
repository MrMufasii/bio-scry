#!/usr/bin/env perl
# fasta_generate_regions.py (freebayes) in Perl, for Snippy without Python:
# region specifiers chrom:start-end of a fixed size from a FASTA index (.fai).
# Same name as the original so Snippy finds it unchanged.
use strict;
use warnings;
if (@ARGV < 2) {
    print "usage: $0 <fasta file or index file> <region size>\n";
    print "generates a list of freebayes/bamtools region specifiers on stdout\n";
    print "intended for use in creating cluster jobs\n";
    exit 1;
}
my ($fai, $size) = @ARGV;
$fai .= '.fai' unless $fai =~ /\.fai$/;
open(my $fh, '<', $fai) or die "$fai: $!\n";
while (my $line = <$fh>) {
    $line =~ s/^\s+|\s+$//g;
    my ($chrom, $len) = split /\t/, $line;
    my $start = 0;
    while ($start < $len) {
        my $end = $start + $size;
        $end = $len if $end > $len;
        print "$chrom:$start-$end\n";
        $start = $end;
    }
}
