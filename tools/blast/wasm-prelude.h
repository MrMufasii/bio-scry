/* Force-included (-include) in the BLAST+ WebAssembly build.
 *  - Emscripten's SSE headers first: NCBI's ncbifloat.h later defines isnan as a
 *    macro (bool_isnan), which breaks those headers if they come after it.
 *  - POPCNT intrinsics (BitMagic, BMWASMSIMDOPT/SSE4.2 path): Emscripten's x86
 *    compatibility headers do not provide them; WebAssembly has popcnt itself.
 *  - SSE4.2 CRC32 (CRC-32C) intrinsics, used by util/crc32_sse.cpp, checksum.cpp
 *    and the Cloudflare zlib hash: not in Emscripten's headers either, so in
 *    software, bit for bit what the instruction computes. */
#ifndef BIO_WASM_PRELUDE_H
#define BIO_WASM_PRELUDE_H
/* It is included before the source's own feature macros: ask for everything the
 * toolkit uses (memrchr and other GNU extensions) before the first libc header. */
#ifndef _GNU_SOURCE
#define _GNU_SOURCE 1
#endif
#include <nmmintrin.h>
static __inline__ int _mm_popcnt_u32(unsigned int a) { return __builtin_popcount(a); }
static __inline__ long long _mm_popcnt_u64(unsigned long long a) { return __builtin_popcountll(a); }

static __inline__ unsigned int bio_crc32c_bytes(unsigned int crc, unsigned long long v, int n) {
    for (int i = 0; i < n; i++) {
        crc ^= (unsigned int)(v & 0xff);
        v >>= 8;
        for (int k = 0; k < 8; k++) crc = (crc >> 1) ^ (0x82F63B78u & (0u - (crc & 1u)));
    }
    return crc;
}
static __inline__ unsigned int _mm_crc32_u8(unsigned int c, unsigned char v) { return bio_crc32c_bytes(c, v, 1); }
static __inline__ unsigned int _mm_crc32_u16(unsigned int c, unsigned short v) { return bio_crc32c_bytes(c, v, 2); }
static __inline__ unsigned int _mm_crc32_u32(unsigned int c, unsigned int v) { return bio_crc32c_bytes(c, v, 4); }
static __inline__ unsigned long long _mm_crc32_u64(unsigned long long c, unsigned long long v) {
    return bio_crc32c_bytes((unsigned int)c, v, 8);
}
#endif
