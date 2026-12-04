/* Entry point for an OCaml program linked as C (ocamlc -output-obj -o prog.bc.c):
 * the bytecode is embedded in prog.bc.c, which defines caml_startup(). The same
 * file is linked natively (reference) and by Emscripten.
 *
 * -output-obj does not link std_exit, so the program's at_exit functions (which
 * flush stdout and open channels) are run here, as `exit 0` would run them. */
#define CAML_INTERNALS
#include <stdlib.h>
#include <caml/mlvalues.h>
#include <caml/callback.h>

int main(int argc, char **argv)
{
    const value *at_exit;
    (void)argc;
    caml_startup(argv);
    at_exit = caml_named_value("Pervasives.do_at_exit");
    if (at_exit != NULL) caml_callback_exn(*at_exit, Val_unit);
    exit(0);
}
