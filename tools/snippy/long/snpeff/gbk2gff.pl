#!/usr/bin/env perl
# GenBank -> ref.fa and ref.gff, the two files Snippy 4.6.0 hands to "snpEff build -gff3":
# every feature except source, gene and misc_feature, ID = the locus tag, Name = the
# gene, frame 0 for a CDS. Needs BioPerl (perl -I<bioperl>/lib), as Snippy does.
#   gbk2gff.pl reference.gbk ref.fa ref.gff
use strict;
use warnings;
use Bio::SeqIO;
use Bio::Tools::GFF;

my ($gbk, $fa, $gffout) = @ARGV;
my $in = Bio::SeqIO->new(-file => $gbk, -format => 'genbank');
my $out = Bio::SeqIO->new(-file => ">$fa", -format => 'fasta');
my $gff = Bio::Tools::GFF->new(-file => ">$gffout", -gff_version => 3);
my %count;
while (my $seq = $in->next_seq) {
  my $dna = uc $seq->seq;
  $dna =~ s/[^AGTCN]/n/g;
  $seq->seq($dna);
  $out->write_seq($seq);
  for my $f ($seq->get_SeqFeatures) {
    my $type = $f->primary_tag;
    next if $type =~ m/^(source|gene|misc_feature)$/;
    $count{$type}++;
    $f->frame($type eq 'CDS' ? '0' : '.');
    $f->add_tag_value('ID', $f->has_tag('locus_tag') ? ($f->get_tag_values('locus_tag'))[0] : $type . '_' . $count{$type});
    $f->add_tag_value('Name', ($f->get_tag_values('gene'))[0]) if $f->has_tag('gene');
    $f->source_tag('snippy');
    $gff->write_feature($f);
  }
}
