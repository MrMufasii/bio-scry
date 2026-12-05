/*
 * Two calls that clang makes on macOS in place of the C ones: pow(10, x) becomes
 * __exp10(x), and sin(x) with cos(x) one __sincos_stret(x). WebAssembly keeps
 * pow, sin and cos, so here they go to musl's as well.
 */
#include <math.h>
double __exp10(double x) { return pow(10.0, x); }
struct __double2 __sincos_stret(double x) { struct __double2 r = { sin(x), cos(x) }; return r; }
