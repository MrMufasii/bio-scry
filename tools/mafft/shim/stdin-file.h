/* Included before every MAFFT source of the WebAssembly builds (-include).
 *
 * MAFFT's programs read their input twice (rewind(stdin)): the `mafft` script
 * gives them a file as stdin (`< infile`). A WebAssembly program's stdin is a
 * stream handed over by its host (the page's tool runner, or Node), which cannot
 * be rewound. So `stdin` becomes a variable, and main() a function that
 * stdin-file.c calls after it has copied a stream to a temporary file. */
#ifndef BIO_MAFFT_STDIN_FILE_H
#define BIO_MAFFT_STDIN_FILE_H
#include <stdio.h>
extern FILE *bio_mafft_stdin;
#undef stdin
#define stdin bio_mafft_stdin
#define main bio_mafft_main
#endif
