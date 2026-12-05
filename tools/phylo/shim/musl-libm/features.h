/* What musl's math sources need from its src/include/features.h, on macOS. */
#define hidden __attribute__((visibility("hidden")))
