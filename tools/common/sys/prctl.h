/* Linux prctl(2) for WebAssembly builds: no process attributes to set
 * (NCBI C++ Toolkit names threads with PR_SET_NAME). */
#pragma once
#define PR_SET_NAME 15
#define PR_GET_NAME 16
static inline int prctl(int option, ...) { (void) option; return 0; }
