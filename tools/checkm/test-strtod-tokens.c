/* Reads a text file (a CheckM / Pfam / TIGRFAM HMM file), splits it on white
 * space the way HMMER's file parser does, and prints for every token the bits
 * of strtod(token) and of atof(token) and how many characters strtod used.
 *
 * test-fast-strtod.sh builds this twice: natively against the system's strtod
 * (correctly rounded), and as WebAssembly with fast-strtod.c wrapped in. The two
 * outputs must be byte-identical. */
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static void put(const char *tok)
{
    char *end;
    double a = strtod(tok, &end), b = atof(tok);
    uint64_t x, y;
    memcpy(&x, &a, 8); memcpy(&y, &b, 8);
    printf("%016llx %016llx %d\n", (unsigned long long)x, (unsigned long long)y, (int)(end - tok));
}

int main(int argc, char **argv)
{
    FILE *f = argc > 1 ? fopen(argv[1], "r") : stdin;
    if (!f) { perror(argv[1]); return 2; }
    char tok[4096]; int k = 0, c;
    long n = 0;
    while ((c = getc(f)) != EOF) {
        if (c == ' ' || c == '\t' || c == '\n' || c == '\r') {
            if (k) { tok[k] = 0; put(tok); n++; k = 0; }
        } else if (k < (int)sizeof tok - 1) tok[k++] = (char)c;
    }
    if (k) { tok[k] = 0; put(tok); n++; }
    fprintf(stderr, "%ld tokens\n", n);
    return 0;
}
