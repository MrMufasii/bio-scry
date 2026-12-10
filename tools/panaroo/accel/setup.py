from setuptools import Extension, setup

setup(
    name="panaroo_accel",
    version="1.0",
    py_modules=["panaroo_fast"],
    ext_modules=[Extension("panaroo_accel", ["panaroo_accel.c"], extra_compile_args=["-O3", "-ffp-contract=off"])],
)
