from setuptools import Extension, setup

setup(
    name="flye_accel",
    version="1.0",
    py_modules=["flye_fast"],
    ext_modules=[Extension("flye_accel", ["flye_accel.c"], extra_compile_args=["-O3", "-ffp-contract=off"])],
)
