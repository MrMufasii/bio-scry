/* musl-internal macros for compiling its libm natively (no symbol aliases on macOS) */
#pragma once
#define hidden
#define weak_alias(old, new)
