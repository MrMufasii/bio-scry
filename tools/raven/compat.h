// Force-included in the WebAssembly build of Raven and its libraries.
// Emscripten's libc++ (LLVM 20+) has dropped std::result_of (removed in C++20,
// still used by thread_pool), and includes fewer headers transitively than
// Apple's libc++ (spoa uses std::abs and std::inserter without including them).
#pragma once
#ifdef __cplusplus
#include <cstdlib>
#include <cmath>
#include <iterator>
#include <type_traits>
#if defined(_LIBCPP_VERSION) && __cplusplus > 201703L && !defined(_LIBCPP_ENABLE_CXX20_REMOVED_TYPE_TRAITS)
namespace std {
template <class> struct result_of;
template <class F, class... A> struct result_of<F(A...)> { using type = invoke_result_t<F, A...>; };
}  // namespace std
#endif
#endif
