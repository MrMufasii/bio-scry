/* Force-included (-include) in the BLAST+ WebAssembly build.
 *  - Emscripten's SSE headers first: NCBI's ncbifloat.h later defines isnan as a
 *    macro (bool_isnan), which breaks those headers if they come after it.
 *  - POPCNT intrinsics (BitMagic, BMWASMSIMDOPT/SSE4.2 path): Emscripten's x86
 *    compatibility headers do not provide them; WebAssembly has popcnt itself. */
#ifndef BIO_WASM_PRELUDE_H
#define BIO_WASM_PRELUDE_H
#include <nmmintrin.h>
static __inline__ int _mm_popcnt_u32(unsigned int a) { return __builtin_popcount(a); }
static __inline__ long long _mm_popcnt_u64(unsigned long long a) { return __builtin_popcountll(a); }
#endif
