/* x86intrin.h for Emscripten: the umbrella x86 SIMD header. Emscripten ships the
 * per-level SSE headers (translated to WebAssembly SIMD) but not this one, which
 * HMMER/Easel include. Only the SSE levels Emscripten emulates are provided. */
#pragma once
#include <xmmintrin.h>
#include <emmintrin.h>
#include <pmmintrin.h>
#include <tmmintrin.h>
#include <smmintrin.h>
