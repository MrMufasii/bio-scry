// Streaming zstd decompression for the web app's database installer
// (web/js/engine/zstd.js): one ZSTD_DStream, fed chunk by chunk from JavaScript.
// Windows up to 2 GB are accepted (databases are compressed with --long).
#include <emscripten/emscripten.h>
#include <stdlib.h>
#include "zstd.h"

EMSCRIPTEN_KEEPALIVE void *zs_create(void) {
    ZSTD_DStream *d = ZSTD_createDStream();
    if (!d) return NULL;
    ZSTD_DCtx_setParameter(d, ZSTD_d_windowLogMax, 31);
    return d;
}

// Decompress from src[*src_pos..src_size) into dst[*dst_pos..dst_cap); returns
// ZSTD_decompressStream's result (0 at a frame end, an error code, or a hint).
EMSCRIPTEN_KEEPALIVE size_t zs_decompress(void *d, void *dst, size_t dst_cap, size_t *dst_pos,
                                          const void *src, size_t src_size, size_t *src_pos) {
    ZSTD_outBuffer out = { dst, dst_cap, *dst_pos };
    ZSTD_inBuffer in = { src, src_size, *src_pos };
    size_t r = ZSTD_decompressStream((ZSTD_DStream *)d, &out, &in);
    *dst_pos = out.pos;
    *src_pos = in.pos;
    return r;
}

EMSCRIPTEN_KEEPALIVE int zs_is_error(size_t r) { return ZSTD_isError(r); }
EMSCRIPTEN_KEEPALIVE const char *zs_error_name(size_t r) { return ZSTD_getErrorName(r); }
EMSCRIPTEN_KEEPALIVE size_t zs_out_size(void) { return ZSTD_DStreamOutSize(); }
EMSCRIPTEN_KEEPALIVE void zs_free(void *d) { ZSTD_freeDStream((ZSTD_DStream *)d); }
