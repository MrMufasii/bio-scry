/* fast-strtod.c against musl's strtod: same bits and same end pointer for every
 * string. Built and run by test-fast-strtod.sh (WebAssembly, node). */
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

double __real_strtod(const char *s, char **end);
/* strtod itself is the wrapped one (--wrap=strtod) */

static uint64_t rs = 88172645463325252ull;
static uint64_t rnd(void) { rs ^= rs << 13; rs ^= rs >> 7; rs ^= rs << 17; return rs; }
static long bad = 0, n = 0, fast = 0;

static void check(const char *s)
{
    char *e1 = (char *)1, *e2 = (char *)1;
    double a = __real_strtod(s, &e1), b = strtod(s, &e2);
    uint64_t x, y; memcpy(&x, &a, 8); memcpy(&y, &b, 8);
    n++;
    if (x != y || e1 != e2) { if (bad++ < 20) printf("DIFF \"%s\": musl %a end %d, fast %a end %d\n", s, a, (int)(e1 - s), b, (int)(e2 - s)); }
}

int main(void)
{
    static const char *fixed[] = { "", " ", ".", "+", "-", "-.", "0", "-0", "+0", "0.", ".0", "-0.0", "0e0", "0e", "1e", "1e+", "1e-",
        "1e5", "1E5", "1e+5", "1e-5", "1e22", "1e23", "1e-22", "1e-23", "123456789012345", "1234567890123456", "999999999999999e22",
        "999999999999999e-22", "0.000000000000000000001", "0x10", "0X1p3", "0x", "inf", "-inf", "INF", "infinity", "nan", "nan(1)",
        "1.5abc", "1..5", "1.5.5", "  \t\n1.25", "\v\f\r2.5", "1 2", "1e5e5", "1e0005", "1e00005", "1e99999", "0e99999", "-0e-99999",
        "00000000000000000001", "0.00000000000000000000000000000000000000001", "9007199254740993", "4.35", "2.68618", "0.00338",
        "1.7976931348623157e308", "4.9e-324", "2.2250738585072011e-308", "5e-324", "1e400", "1e-400", "*", "-", "e5", ".e5", "5.e5",
        "0.1", "0.2", "0.3", "0.7", "1.1", "8.5", "123.456", "1e1", "+1", "+-1", "--1", "1,5", "١", 0 };
    for (int i = 0; fixed[i]; i++) check(fixed[i]);
    char buf[128];
    /* every number an HMM file can hold in its usual form: d.ddddd, 0 to 99.99999 */
    for (long v = 0; v < 10000000; v++) { snprintf(buf, sizeof buf, "%ld.%05ld", v / 100000, v % 100000); check(buf); }
    /* random decimals: 1 to 20 digits, a point anywhere, with and without exponent, sign, spaces, trailing text */
    for (long i = 0; i < 20000000; i++) {
        int k = 0, nd = 1 + rnd() % 20, pt = rnd() % (nd + 2) - 1;
        if (rnd() % 16 == 0) buf[k++] = ' ';
        if (rnd() % 4 == 0) buf[k++] = (rnd() & 1) ? '-' : '+';
        for (int j = 0; j < nd; j++) { if (j == pt) buf[k++] = '.'; buf[k++] = '0' + ((rnd() % 4 == 0) ? 0 : rnd() % 10); }
        if (pt == nd) buf[k++] = '.';
        if (rnd() % 3 == 0) {
            buf[k++] = (rnd() & 1) ? 'e' : 'E';
            if (rnd() % 2) buf[k++] = (rnd() & 1) ? '-' : '+';
            int ne = rnd() % 4, ev = rnd() % 60;
            if (ne == 3) ev = rnd() % 400;
            if (ne) k += sprintf(buf + k, "%d", ev);
        }
        if (rnd() % 16 == 0) buf[k++] = "x e.-+ ,"[rnd() % 8];
        buf[k] = 0;
        check(buf);
    }
    /* doubles printed with 1 to 17 significant digits, both styles */
    for (long i = 0; i < 5000000; i++) {
        uint64_t b = rnd(); double d; memcpy(&d, &b, 8);
        if (d != d || d - d != 0) continue;
        snprintf(buf, sizeof buf, (rnd() & 1) ? "%.*g" : "%.*e", (int)(1 + rnd() % 17), d); check(buf);
        d = (double)(int64_t)(rnd() % 2000000000000ll) / 1e6;
        snprintf(buf, sizeof buf, "%.*f", (int)(rnd() % 12), d); check(buf);
    }
    printf("%ld strings, %ld differ\n", n, bad);
    return bad != 0;
}
