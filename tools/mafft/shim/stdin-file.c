/* main() of the WebAssembly builds of MAFFT's programs: see stdin-file.h. */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

FILE *bio_mafft_stdin;
int bio_mafft_main(int argc, char **argv);

int main(int argc, char **argv)
{
    int i, reads_stdin = 1;
    bio_mafft_stdin = stdin;
    /* With "-i file" a program reads that file and leaves stdin alone (the script
     * runs makedirectionlist and setdirection so, with its own stdin, which may
     * be a terminal: nothing to wait for there). */
    for (i = 1; i < argc; i++) if (strcmp(argv[i], "-i") == 0) reads_stdin = 0;
    if (reads_stdin && lseek(0, 0, SEEK_CUR) < 0) { /* not a file: copy it to one */
        static char buf[1 << 16];
        size_t n;
        FILE *tmp = tmpfile(); /* (removed when the program ends) */
        if (!tmp) { perror("mafft: temporary file for stdin"); return 1; }
        while ((n = fread(buf, 1, sizeof buf, stdin)) > 0) {
            if (fwrite(buf, 1, n, tmp) != n) { perror("mafft: temporary file for stdin"); return 1; }
        }
        rewind(tmp);
        bio_mafft_stdin = tmp;
    }
    return bio_mafft_main(argc, argv);
}
