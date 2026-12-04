/* tmmintrin.h for native arm64 builds: x86 SSE intrinsics through SIMDe, so the native
 * reference runs the same SSE code paths as the WebAssembly build. */
#pragma once
#define SIMDE_ENABLE_NATIVE_ALIASES
#include <simde/x86/ssse3.h>
