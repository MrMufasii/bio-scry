/* strtod and atof for the WebAssembly builds: the common case without musl's
 * 128-bit software floats.
 *
 * musl's strtod works in long double, which is a 128-bit software float in
 * WebAssembly: about 50 times slower than a native strtod. HMMER reads every
 * number of a profile file with atof (hmmfetch and hmmsearch on CheckM's 650
 * models: 30 million numbers).
 *
 * A decimal with at most 15 significant digits and a power of ten within
 * 10^-22..10^22 is the quotient or product of two doubles that are both exact
 * (digits < 10^15 < 2^53; 10^0..10^22 are exact doubles). IEEE division and
 * multiplication round correctly, so that one operation gives the correctly
 * rounded double: the same bits musl and every other correct strtod return
 * (Clinger 1990, the "fast path"). Everything else goes to musl unchanged:
 * longer numbers, larger exponents, hex floats, inf, nan, anything malformed.
 *
 * Linked with -Wl,--wrap=strtod,--wrap=atof (FAST_STRTOD_LINK in the build
 * scripts). Tested against musl's by tools/checkm/test-fast-strtod.sh.
 */
#include <stdint.h>
#include <stdlib.h>

double __real_strtod(const char *restrict s, char **restrict end);

static const double p10[23] = {
    1e0, 1e1, 1e2, 1e3, 1e4, 1e5, 1e6, 1e7, 1e8, 1e9, 1e10, 1e11,
    1e12, 1e13, 1e14, 1e15, 1e16, 1e17, 1e18, 1e19, 1e20, 1e21, 1e22
};

double __wrap_strtod(const char *restrict s, char **restrict end)
{
    const unsigned char *p = (const unsigned char *)s;
    uint64_t m = 0;
    int neg = 0, nd = 0, any = 0, frac = 0, e10 = 0;
    double r;

    while (*p == ' ' || (unsigned)(*p - '\t') < 5) p++;
    if (*p == '+' || *p == '-') { neg = (*p == '-'); p++; }
    if (p[0] == '0' && (p[1] | 32) == 'x') goto slow;          /* hex float */
    for (; (unsigned)(*p - '0') < 10; p++) {
        any = 1;
        if (m || *p != '0') { if (++nd > 15) goto slow; m = m * 10 + (*p - '0'); }
    }
    if (*p == '.') {
        for (p++; (unsigned)(*p - '0') < 10; p++) {
            any = 1; if (++frac > 40) goto slow;
            if (m || *p != '0') { if (++nd > 15) goto slow; m = m * 10 + (*p - '0'); }
        }
    }
    if (!any) goto slow;                                        /* inf, nan, nothing */
    if ((*p | 32) == 'e') {
        const unsigned char *q = p + 1;
        int eneg = 0, e = 0, ed = 0;
        if (*q == '+' || *q == '-') { eneg = (*q == '-'); q++; }
        for (; (unsigned)(*q - '0') < 10; q++) { if (++ed > 4) goto slow; e = e * 10 + (*q - '0'); }
        if (!ed) goto slow;                                     /* "1e", "1e+": musl decides */
        e10 = eneg ? -e : e; p = q;
    }
    e10 -= frac;
    if (m == 0) r = 0.0;
    else if (e10 < -22 || e10 > 22) goto slow;
    else r = e10 < 0 ? (double)m / p10[-e10] : (double)m * p10[e10];
    if (end) *end = (char *)p;
    return neg ? -r : r;
slow:
    return __real_strtod(s, end);
}

double __wrap_atof(const char *s)
{
    return __wrap_strtod(s, 0);
}
